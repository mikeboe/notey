//! System audio that is silent because of a missing permission (SDD "Error
//! Handling › System audio silent", "Known Technical Issues"; PRD F7).
//!
//! macOS does not fail a process tap whose "Screen & System Audio Recording"
//! permission is missing: it delivers exact digital zeros. A forum report
//! adds that a tap can deliver zeros even with the permission until tap and
//! aggregate device are rebuilt. So, on the *Them* stream:
//!
//! 1. [`SILENT_AFTER`] of exact zeros while *Me* spoke → [`ZeroAction::Rebuild`]
//!    the system-audio source, once; until the owner reports it done with
//!    [`ZeroWatch::rebuilt`], nothing more is judged;
//! 2. another [`SILENT_AFTER`] of exact zeros after that rebuild while *Me*
//!    spoke again → [`ZeroAction::Notice`] (`SYSTEM_AUDIO_SILENT`), once per
//!    watch; transcription goes on with *Me*.
//!
//! Only exact zeros count: quiet but non-zero audio (a real tap's noise
//! floor, dithering) is not silence. A non-zero sample ends the run and
//! re-arms the rebuild (the tap works, so a later run of zeros, e.g. after a
//! device change, may be the rebuild bug again); the notice is never repeated.
//!
//! Everything is measured in stream samples (16 kHz since session start),
//! never in wall-clock time: the two streams share that time line, and tests
//! run it as fast as they like.
//!
//! *Me* speech comes from the session's own VAD: the *Me* capture thread
//! publishes the end of the latest speech its chunker found in a
//! [`SpeechMark`]; the *Them* capture thread reads it when it feeds a
//! [`ZeroWatch`]. No second speech detector.

use std::sync::atomic::{AtomicU64, Ordering};

use crate::vad::SAMPLE_RATE;

/// Exact zeros for this long (with *Me* speech) trigger the next action.
pub const SILENT_AFTER: u64 = 60 * SAMPLE_RATE as u64;

/// What the owner of the *Them* source has to do after [`ZeroWatch::observe`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[must_use = "a rebuild or notice that is not acted on is lost"]
pub enum ZeroAction {
    Continue,
    /// Rebuild the system-audio capture (tap + aggregate device); see
    /// [`AudioSource::rebuild`](super::AudioSource::rebuild).
    Rebuild,
    /// Emit `notice SYSTEM_AUDIO_SILENT`.
    Notice,
}

/// Watches one *Them* stream for runs of exact zeros; see the module docs.
#[derive(Debug, Clone, Default)]
pub struct ZeroWatch {
    /// Stream position just past the last observed sample.
    position: u64,
    /// Start of the current run of exact zeros (`position` right after a
    /// non-zero sample, or the position of the last rebuild).
    zeros_since: u64,
    /// The current run already caused a rebuild.
    rebuilt: bool,
    /// A rebuild was asked for and not yet reported done.
    rebuild_pending: bool,
    /// The notice was given; it is never repeated.
    noticed: bool,
}

impl ZeroWatch {
    pub fn new() -> Self {
        Self::default()
    }

    /// Feeds *Them* audio whose first sample is at stream position `t0`.
    /// `me_speech_end` is the end of the latest *Me* speech known so far
    /// (stream position, see [`SpeechMark::get`]), `None` before any.
    ///
    /// While a rebuild is pending, the audio only advances the position.
    ///
    /// Gaps and overlaps are handled defensively: the session already lines
    /// frames up with the stream (gaps filled with zeros, overlaps dropped)
    /// before they get here. Should another owner pass them anyway, a gap
    /// before `t0` counts as zeros (the session spools it as silence, and an
    /// idle tap reports time this way), and samples before the current
    /// position are ignored.
    pub fn observe(&mut self, t0: u64, samples: &[f32], me_speech_end: Option<u64>) -> ZeroAction {
        // A gap is silence: the run simply goes on through it.
        let start = t0.max(self.position);
        let skip = usize::try_from(start - t0).unwrap_or(usize::MAX);
        let fresh = samples.get(skip..).unwrap_or_default();
        if self.rebuild_pending {
            // The source that delivered this is about to be replaced.
            self.position = start + fresh.len() as u64;
            return ZeroAction::Continue;
        }
        // `== 0.0` also holds for -0.0; NaN counts as (broken) non-silence.
        if let Some(last) = fresh.iter().rposition(|&s| s != 0.0) {
            self.zeros_since = start + last as u64 + 1;
            self.rebuilt = false;
        }
        self.position = start + fresh.len() as u64;

        let long_enough = self.position - self.zeros_since >= SILENT_AFTER;
        let me_spoke = me_speech_end.is_some_and(|end| end > self.zeros_since);
        if !(long_enough && me_spoke) {
            return ZeroAction::Continue;
        }
        if !self.rebuilt {
            self.rebuilt = true;
            self.rebuild_pending = true;
            return ZeroAction::Rebuild;
        }
        if self.noticed {
            return ZeroAction::Continue;
        }
        self.noticed = true;
        ZeroAction::Notice
    }

    /// The rebuild asked for by [`ZeroAction::Rebuild`] was done: the
    /// rebuilt source gets a fresh run of its own, from the current
    /// position on (not from where the rebuild was asked for, which may lie
    /// a long gap behind).
    pub fn rebuilt(&mut self) {
        self.rebuild_pending = false;
        self.zeros_since = self.position;
    }

    /// A [`ZeroAction::Rebuild`] was returned and [`rebuilt`](Self::rebuilt)
    /// not yet called.
    pub fn rebuild_pending(&self) -> bool {
        self.rebuild_pending
    }

    /// Stream position just past the last observed sample.
    pub fn position(&self) -> u64 {
        self.position
    }
}

/// The end of the latest *Me* speech, shared from the *Me* capture thread
/// (writer) to the *Them* capture thread (reader). Only moves forward.
#[derive(Debug, Default)]
pub struct SpeechMark(AtomicU64);

impl SpeechMark {
    pub fn new() -> Self {
        Self::default()
    }

    /// *Me* speech was heard up to stream position `end`.
    pub fn heard_until(&self, end: u64) {
        // A lone monotonic value, read on its own: no ordering with other
        // memory is needed.
        self.0.fetch_max(end, Ordering::Relaxed);
    }

    /// The end of the latest *Me* speech, `None` before any.
    pub fn get(&self) -> Option<u64> {
        Some(self.0.load(Ordering::Relaxed)).filter(|&end| end > 0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 100 ms, as the real and test sources deliver.
    const BATCH: usize = SAMPLE_RATE / 10;

    fn zeros() -> Vec<f32> {
        vec![0.0; BATCH]
    }

    /// Feeds `seconds` of `batch` from the watch's position on, *Me*
    /// speaking throughout (its speech ends where the batch ends), and
    /// returns every non-`Continue` action with the position after its batch.
    fn feed(
        watch: &mut ZeroWatch,
        seconds: u64,
        batch: &[f32],
        me: impl Fn(u64) -> Option<u64>,
    ) -> Vec<(u64, ZeroAction)> {
        let mut actions = Vec::new();
        let end = watch.position() + seconds * SAMPLE_RATE as u64;
        while watch.position() < end {
            let t0 = watch.position();
            let after = t0 + batch.len() as u64;
            match watch.observe(t0, batch, me(after)) {
                ZeroAction::Continue => {}
                action => actions.push((after, action)),
            }
            if watch.rebuild_pending() {
                watch.rebuilt();
            }
        }
        actions
    }

    fn me_speaking(at: u64) -> Option<u64> {
        Some(at)
    }

    fn secs(s: u64) -> u64 {
        s * SAMPLE_RATE as u64
    }

    #[test]
    fn exact_zeros_with_me_speech_rebuild_at_60_s_then_notice_60_s_later() {
        let mut watch = ZeroWatch::new();
        let actions = feed(&mut watch, 200, &zeros(), me_speaking);
        assert_eq!(
            actions,
            vec![
                (secs(60), ZeroAction::Rebuild),
                (secs(120), ZeroAction::Notice)
            ]
        );
    }

    #[test]
    fn tiny_nonzero_noise_is_not_silence() {
        let mut watch = ZeroWatch::new();
        // One quantisation step of PCM16, alternating sign: as quiet as audio
        // gets without being digital silence.
        let noise: Vec<f32> = (0..BATCH)
            .map(|i| if i % 2 == 0 { 1.0 } else { -1.0 } / 32768.0)
            .collect();
        assert!(feed(&mut watch, 300, &noise, me_speaking).is_empty());
        // A single non-zero sample per batch is enough, too.
        let mut sparse = zeros();
        sparse[BATCH / 2] = f32::MIN_POSITIVE;
        assert!(feed(&mut watch, 300, &sparse, me_speaking).is_empty());
    }

    #[test]
    fn negative_zero_is_an_exact_zero() {
        let mut watch = ZeroWatch::new();
        let actions = feed(&mut watch, 61, &[-0.0; BATCH], me_speaking);
        assert_eq!(actions, vec![(secs(60), ZeroAction::Rebuild)]);
    }

    #[test]
    fn zeros_without_me_speech_never_trigger() {
        let mut watch = ZeroWatch::new();
        assert!(feed(&mut watch, 600, &zeros(), |_| None).is_empty());
    }

    #[test]
    fn me_speech_only_before_the_zero_run_does_not_count() {
        let mut watch = ZeroWatch::new();
        let mut noise = zeros();
        noise[0] = 0.001;
        // Them audible for 10 s while Me speaks until 5 s, then zeros only.
        feed(&mut watch, 10, &noise, |_| Some(secs(5)));
        assert!(feed(&mut watch, 600, &zeros(), |_| Some(secs(5))).is_empty());
    }

    #[test]
    fn me_speech_late_in_the_run_triggers_once_it_is_known() {
        let mut watch = ZeroWatch::new();
        // Me starts speaking only at 90 s: the run is long enough, the
        // speech makes it count.
        let actions = feed(&mut watch, 100, &zeros(), |at| {
            (at >= secs(90)).then_some(at)
        });
        assert_eq!(actions, vec![(secs(90), ZeroAction::Rebuild)]);
    }

    #[test]
    fn after_the_rebuild_me_must_speak_again() {
        let mut watch = ZeroWatch::new();
        // Me speaks during the first 30 s only.
        let me = |at: u64| Some(at.min(secs(30)));
        let actions = feed(&mut watch, 600, &zeros(), me);
        assert_eq!(actions, vec![(secs(60), ZeroAction::Rebuild)]);
    }

    #[test]
    fn rebuild_happens_once_and_the_notice_once() {
        let mut watch = ZeroWatch::new();
        let actions = feed(&mut watch, 3600, &zeros(), me_speaking);
        let rebuilds = actions
            .iter()
            .filter(|(_, a)| *a == ZeroAction::Rebuild)
            .count();
        let notices = actions
            .iter()
            .filter(|(_, a)| *a == ZeroAction::Notice)
            .count();
        assert_eq!((rebuilds, notices), (1, 1));
    }

    #[test]
    fn audio_returning_after_the_rebuild_resets_the_watch() {
        let mut watch = ZeroWatch::new();
        assert_eq!(
            feed(&mut watch, 70, &zeros(), me_speaking),
            vec![(secs(60), ZeroAction::Rebuild)]
        );
        // The rebuild helped: audio arrives.
        let mut sound = zeros();
        sound[BATCH - 1] = 0.2;
        assert!(feed(&mut watch, 5, &sound, me_speaking).is_empty());
        // Silent again later: the run starts over and may rebuild again
        // (e.g. after a device change) before any notice.
        let actions = feed(&mut watch, 130, &zeros(), me_speaking);
        assert_eq!(
            actions,
            vec![
                (secs(75 + 60), ZeroAction::Rebuild),
                (secs(75 + 120), ZeroAction::Notice)
            ]
        );
    }

    #[test]
    fn a_short_run_broken_by_audio_never_triggers() {
        let mut watch = ZeroWatch::new();
        let mut sound = zeros();
        sound[0] = 0.1;
        for _ in 0..20 {
            assert!(feed(&mut watch, 59, &zeros(), me_speaking).is_empty());
            assert!(feed(&mut watch, 1, &sound, me_speaking).is_empty());
        }
    }

    #[test]
    fn the_notice_is_not_repeated_after_audio_returns() {
        let mut watch = ZeroWatch::new();
        assert_eq!(feed(&mut watch, 120, &zeros(), me_speaking).len(), 2);
        let mut sound = zeros();
        sound[0] = 0.1;
        feed(&mut watch, 1, &sound, me_speaking);
        // A new run may rebuild again, but the user was told already.
        assert_eq!(
            feed(&mut watch, 300, &zeros(), me_speaking),
            vec![(secs(121 + 60), ZeroAction::Rebuild)]
        );
    }

    #[test]
    fn a_gap_counts_as_zeros_and_an_overlap_is_ignored() {
        let mut watch = ZeroWatch::new();
        // An idle tap reporting 61 s of time with empty frames.
        assert_eq!(
            watch.observe(secs(61), &[], Some(secs(61))),
            ZeroAction::Rebuild
        );
        assert_eq!(watch.position(), secs(61));
        watch.rebuilt();
        // Overlapping audio (already seen) is ignored, even when non-zero.
        let mut overlap = zeros();
        overlap[0] = 0.5;
        assert_eq!(
            watch.observe(secs(61) - BATCH as u64, &overlap, Some(secs(61))),
            ZeroAction::Continue
        );
        assert_eq!(watch.position(), secs(61));
        assert_eq!(
            watch.observe(secs(121), &[], Some(secs(121))),
            ZeroAction::Notice
        );
    }

    #[test]
    fn nothing_is_judged_until_the_rebuild_was_done_and_the_run_restarts_there() {
        let mut watch = ZeroWatch::new();
        // Me speaks at 125 s; an idle tap reports 130 s at once, which the
        // session feeds in 1 s pieces.
        let me = Some(secs(125));
        let mut actions = Vec::new();
        for s in 0..130 {
            match watch.observe(secs(s), &vec![0.0; SAMPLE_RATE], me) {
                ZeroAction::Continue => {}
                action => actions.push((secs(s + 1), action)),
            }
        }
        assert_eq!(actions, vec![(secs(60), ZeroAction::Rebuild)]);
        assert!(watch.rebuild_pending());
        // Rebuilt at 130 s: the new source's run starts there.
        watch.rebuilt();
        assert!(!watch.rebuild_pending());
        let actions = feed(&mut watch, 70, &zeros(), me_speaking);
        assert_eq!(actions, vec![(secs(190), ZeroAction::Notice)]);
    }

    #[test]
    fn the_speech_mark_only_moves_forward() {
        let mark = SpeechMark::new();
        assert_eq!(mark.get(), None);
        mark.heard_until(0);
        assert_eq!(mark.get(), None, "no speech ends at sample 0");
        mark.heard_until(500);
        mark.heard_until(300);
        assert_eq!(mark.get(), Some(500));
    }
}
