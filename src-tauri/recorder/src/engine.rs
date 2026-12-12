//! Speech engine (seam S3): turns one chunk of 16 kHz mono audio into text.
//! The session calls it from a single thread, one chunk at a time.

use std::collections::VecDeque;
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

/// Transcribes chunks one at a time.
pub trait SpeechEngine: Send {
    fn transcribe(&mut self, samples: &[f32]) -> Result<Transcription, EngineError>;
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
    fn scripted_engine_waits_its_delay() {
        let mut engine = ScriptedEngine::new(["x"]).with_delay(Duration::from_millis(30));
        let start = std::time::Instant::now();
        engine.transcribe(&[]).expect("text");
        assert!(start.elapsed() >= Duration::from_millis(30));
    }
}
