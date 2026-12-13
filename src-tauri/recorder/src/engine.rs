//! Speech engine (seam S3): turns one chunk of 16 kHz mono audio into text.
//! The session calls it from a single thread, one chunk at a time.
//!
//! # Availability
//!
//! An engine may not be usable yet when the session starts: with the model
//! missing, capture starts at once and the model is downloaded meanwhile.
//! [`SpeechEngine::availability`] tells the session whether to call the
//! engine at all; while it is [`Availability::Pending`] chunks just queue up
//! (no call, so no failure counted towards `ENGINE_FAILED`). [`gate`] makes
//! such an engine: the sidecar hands the [`GatedEngine`] to the session and
//! [`EngineGate::open`]s it with the real engine once the model is
//! downloaded and loaded (the load runs on the sidecar's model thread, so
//! the gated engine stays pending meanwhile), or [`EngineGate::fail`]s it
//! when loading failed or timed out: the engine is then
//! [`Availability::Failed`].

use std::collections::VecDeque;
use std::mem;
use std::sync::{Arc, Mutex, PoisonError};
use std::thread;
use std::time::Duration;

/// What the engine heard in a chunk.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Transcription {
    /// May be empty or whitespace (no words); the writer drops such lines.
    pub text: String,
    /// Detected language (e.g. `de`), when the engine reports one.
    pub language: Option<String>,
}

#[derive(Debug, thiserror::Error)]
pub enum EngineError {
    #[error("the speech engine failed: {0}")]
    Failed(String),
}

/// Whether an engine can take a chunk now; see the [module docs](self).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Availability {
    /// Calls go through (and may still fail).
    Ready,
    /// Not usable yet (model downloading, or a failed download waiting for
    /// a retry): the session queues chunks without calling the engine.
    Pending,
    /// Will never become usable: the session stops calling it and keeps the
    /// audio for recovery, as after `ENGINE_FAILED`, but without that notice
    /// (whoever gave up has reported why).
    Unavailable,
    /// Will never become usable because the engine itself failed (e.g. its
    /// model did not load): like [`Self::Unavailable`], but the session
    /// reports `ENGINE_FAILED` with this detail.
    Failed(String),
}

/// Transcribes chunks one at a time.
pub trait SpeechEngine: Send {
    fn transcribe(&mut self, samples: &[f32]) -> Result<Transcription, EngineError>;

    /// Asked before every call and while chunks wait; must not block.
    fn availability(&mut self) -> Availability {
        Availability::Ready
    }
}

/// The engine a [`GatedEngine`] waits for.
enum Slot {
    Pending,
    Ready(Box<dyn SpeechEngine>),
    /// Moved into the [`GatedEngine`].
    Taken,
    /// Given up on.
    Closed,
    /// The engine could not be made (its model did not load): this detail.
    Failed(String),
}

/// Sets the engine of the [`GatedEngine`] made with it by [`gate`].
#[derive(Clone)]
pub struct EngineGate(Arc<Mutex<Slot>>);

/// A [`SpeechEngine`] that is [`Availability::Pending`] until its
/// [`EngineGate`] opens it, then forwards to the engine it was opened with.
pub struct GatedEngine {
    slot: Arc<Mutex<Slot>>,
    engine: Option<Box<dyn SpeechEngine>>,
}

/// A pending engine and the gate that later provides (or gives up on) it.
pub fn gate() -> (EngineGate, GatedEngine) {
    let slot = Arc::new(Mutex::new(Slot::Pending));
    (
        EngineGate(Arc::clone(&slot)),
        GatedEngine { slot, engine: None },
    )
}

impl EngineGate {
    /// Makes the gated engine [`Availability::Ready`] with `engine`. Ignored
    /// once opened or closed.
    pub fn open(&self, engine: Box<dyn SpeechEngine>) {
        let mut slot = lock(&self.0);
        if matches!(*slot, Slot::Pending) {
            *slot = Slot::Ready(engine);
        }
    }

    /// Gives up: a still pending engine becomes
    /// [`Availability::Unavailable`]. Ignored once opened, closed or failed.
    pub fn close(&self) {
        let mut slot = lock(&self.0);
        if matches!(*slot, Slot::Pending) {
            *slot = Slot::Closed;
        }
    }

    /// The engine could not be made: a still pending engine becomes
    /// [`Availability::Failed`] with `detail`, which the session reports
    /// with `ENGINE_FAILED`. Ignored once opened, closed or failed; returns
    /// whether it applied.
    pub fn fail(&self, detail: String) -> bool {
        let mut slot = lock(&self.0);
        if !matches!(*slot, Slot::Pending) {
            return false;
        }
        *slot = Slot::Failed(detail);
        true
    }
}

/// The slot holds no invariant a panic could break: recover from poison.
fn lock(slot: &Mutex<Slot>) -> std::sync::MutexGuard<'_, Slot> {
    slot.lock().unwrap_or_else(PoisonError::into_inner)
}

impl SpeechEngine for GatedEngine {
    fn transcribe(&mut self, samples: &[f32]) -> Result<Transcription, EngineError> {
        if self.availability() != Availability::Ready {
            return Err(EngineError::Failed(
                "the speech engine is not available".to_owned(),
            ));
        }
        match &mut self.engine {
            Some(engine) => engine.transcribe(samples),
            None => Err(EngineError::Failed(
                "the speech engine is not available".to_owned(),
            )),
        }
    }

    fn availability(&mut self) -> Availability {
        if let Some(engine) = &mut self.engine {
            return engine.availability();
        }
        let mut slot = lock(&self.slot);
        match mem::replace(&mut *slot, Slot::Taken) {
            Slot::Ready(mut engine) => {
                let availability = engine.availability();
                self.engine = Some(engine);
                availability
            }
            Slot::Pending => {
                *slot = Slot::Pending;
                Availability::Pending
            }
            Slot::Failed(detail) => {
                *slot = Slot::Failed(detail.clone());
                Availability::Failed(detail)
            }
            Slot::Closed | Slot::Taken => {
                *slot = Slot::Closed;
                Availability::Unavailable
            }
        }
    }
}

/// Test fake: answers each call with the next scripted text, after an
/// optional delay that simulates a slow engine. A call past the end of the
/// script fails, so a test notices chunks it did not expect.
#[derive(Debug, Clone)]
pub struct ScriptedEngine {
    script: VecDeque<String>,
    language: Option<String>,
    delay: Duration,
}

impl ScriptedEngine {
    pub fn new<I>(texts: I) -> Self
    where
        I: IntoIterator,
        I::Item: Into<String>,
    {
        Self {
            script: texts.into_iter().map(Into::into).collect(),
            language: None,
            delay: Duration::ZERO,
        }
    }

    /// Sleeps this long in every call.
    #[must_use]
    pub fn with_delay(mut self, delay: Duration) -> Self {
        self.delay = delay;
        self
    }

    /// Reports this language with every text.
    #[must_use]
    pub fn with_language(mut self, language: &str) -> Self {
        self.language = Some(language.to_owned());
        self
    }
}

impl SpeechEngine for ScriptedEngine {
    fn transcribe(&mut self, _samples: &[f32]) -> Result<Transcription, EngineError> {
        if !self.delay.is_zero() {
            thread::sleep(self.delay);
        }
        let text = self
            .script
            .pop_front()
            .ok_or_else(|| EngineError::Failed("the script has no more texts".to_owned()))?;
        Ok(Transcription {
            text,
            language: self.language.clone(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scripted_engine_answers_in_order_then_fails() {
        let mut engine = ScriptedEngine::new(["eins", "zwei"]).with_language("de");
        let first = engine.transcribe(&[0.0; 10]).expect("first");
        assert_eq!(first.text, "eins");
        assert_eq!(first.language.as_deref(), Some("de"));
        assert_eq!(engine.transcribe(&[]).expect("second").text, "zwei");
        assert!(engine.transcribe(&[]).is_err());
    }

    #[test]
    fn a_gated_engine_is_pending_until_opened_then_forwards() {
        let (gate, mut engine) = gate();
        assert_eq!(engine.availability(), Availability::Pending);
        assert!(engine.transcribe(&[]).is_err());
        gate.open(Box::new(ScriptedEngine::new(["eins"])));
        assert_eq!(engine.availability(), Availability::Ready);
        assert_eq!(engine.transcribe(&[]).expect("text").text, "eins");
        // Opened engines stay: closing later changes nothing.
        gate.close();
        assert_eq!(engine.availability(), Availability::Ready);
    }

    #[test]
    fn a_closed_gate_is_unavailable_for_good() {
        let (gate, mut engine) = gate();
        gate.close();
        gate.open(Box::new(ScriptedEngine::new(["eins"])));
        assert_eq!(engine.availability(), Availability::Unavailable);
        assert!(engine.transcribe(&[]).is_err());
    }

    #[test]
    fn a_failed_gate_is_failed_for_good_with_its_detail() {
        let (gate, mut engine) = gate();
        assert!(gate.fail("loading timed out".to_owned()), "applied");
        let failed = Availability::Failed("loading timed out".to_owned());
        assert_eq!(engine.availability(), failed);
        // A load that ends late changes nothing.
        gate.open(Box::new(ScriptedEngine::new(["late"])));
        gate.close();
        assert_eq!(engine.availability(), failed);
        assert!(engine.transcribe(&[]).is_err());
    }

    #[test]
    fn failing_an_opened_gate_changes_nothing() {
        let (gate, mut engine) = gate();
        gate.open(Box::new(ScriptedEngine::new(["eins"])));
        assert!(!gate.fail("too late".to_owned()), "ignored");
        assert_eq!(engine.availability(), Availability::Ready);
        assert_eq!(engine.transcribe(&[]).expect("text").text, "eins");
    }

    #[test]
    fn scripted_engine_waits_its_delay() {
        let mut engine = ScriptedEngine::new(["x"]).with_delay(Duration::from_millis(30));
        let start = std::time::Instant::now();
        engine.transcribe(&[]).expect("text");
        assert!(start.elapsed() >= Duration::from_millis(30));
    }
}
