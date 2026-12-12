// Ported from Handy (https://github.com/cjpais/Handy), MIT License,
// Copyright (c) 2025 CJ Pais. Upstream commit
// da0efb5e43273ce8bd5901362079726b9843d62d, file
// src-tauri/src/audio_toolkit/chunking.rs (itself ported from pi-voice's
// `chunking.ts`). Kept: Silero's speech-segment rules (`speech_segments`),
// whole-frame incremental scoring, the pause score of `plan_cuts`.
// Changed for live meeting transcription (spec 001, SDD "Chunker retuning"):
// cuts happen as soon as the rules allow instead of only past the maximum;
// 12 s target, 5-20 s chunks, 0.8 s lookahead; short chunks close after 2 s
// of silence; chunks without speech are dropped; silence is trimmed so the
// watermark advances; a VAD failure falls back to hard cuts.

//! Cuts a 16 kHz mono stream into chunks at pauses, as the audio arrives.
//!
//! Rules, in samples of 16 kHz audio (never frames, so any detector's frame
//! size works):
//! 1. Once a chunk holds ≥ 5 s of audio, a pause of ≥ 0.8 s closes it.
//! 2. A pause before 5 s does not close it; the next speech joins the chunk.
//! 3. Unless the stream then stays silent for 2 s: then the short chunk is
//!    closed anyway, so a short remark is not held back.
//! 4. Chunks without speech are dropped.
//!
//! A chunk never exceeds 20 s: without a closing pause it is cut at the best
//! short pause near 12 s, or at the quietest frame. A closing pause is cut
//! 0.4 s after the speech ends; leading silence is trimmed to 0.4 s.

use std::ops::Range;

use log::{debug, warn};

use crate::vad::{SAMPLE_RATE, SpeechScorer, VadError};

const RATE: usize = SAMPLE_RATE;

/// Preferred chunk length when a cut has to be chosen among pauses.
const TARGET_SECONDS: f64 = 12.0;
const MAX_CHUNK_SAMPLES: usize = 20 * RATE;
const MIN_CHUNK_SAMPLES: usize = 5 * RATE;
/// A pause this long closes a chunk of at least the minimum length, and the
/// hard cut waits this long past the maximum so pauses near it are complete.
const LOOKAHEAD_SAMPLES: usize = 800 * RATE / 1000;
/// Silence that closes a chunk shorter than the minimum (rule 3).
const SHORT_CHUNK_SILENCE_SAMPLES: usize = 2 * RATE;
/// Silence kept before speech and after it at a closing pause.
const PREROLL_SAMPLES: usize = LOOKAHEAD_SAMPLES / 2;

// Silero's `get_speech_timestamps` defaults, as `VadSession::run` applies them.
const THRESHOLD: f32 = 0.5;
const NEG_THRESHOLD: f32 = THRESHOLD - 0.15;
const MIN_SPEECH_SAMPLES: usize = 250 * RATE / 1000;
const MIN_SILENCE_SAMPLES: usize = 100 * RATE / 1000;
const SPEECH_PAD_SAMPLES: usize = 30 * RATE / 1000;

/// How far behind the scored audio silence is trimmed while no speech is
/// known: speech not yet reported started at most `MIN_SPEECH_SAMPLES` ago
/// and is padded by `SPEECH_PAD_SAMPLES`, so trimming here never takes its
/// pre-roll, and live trims match those of the whole clip.
const SILENCE_HOLD_SAMPLES: usize = PREROLL_SAMPLES + MIN_SPEECH_SAMPLES + SPEECH_PAD_SAMPLES;

/// Speech segments, in absolute samples, from per-frame speech probabilities:
/// Silero's `get_speech_timestamps` without a maximum speech length. `probs[0]`
/// scores the frame starting at sample `offset`, which must be outside speech;
/// `end` is where the scored audio ends.
fn speech_segments(probs: &[f32], frame: usize, offset: usize, end: usize) -> Vec<Range<usize>> {
    let mut segments: Vec<Range<usize>> = Vec::new();
    let mut triggered = false;
    let mut start = 0;
    let mut temp_end: Option<usize> = None;
    for (i, &prob) in probs.iter().enumerate() {
        let at = offset + i * frame;
        if prob >= THRESHOLD {
            temp_end = None;
            if !triggered {
                triggered = true;
                start = at;
            }
            continue;
        }
        if prob < NEG_THRESHOLD && triggered {
            let speech_end = *temp_end.get_or_insert(at);
            if at - speech_end < MIN_SILENCE_SAMPLES {
                continue;
            }
            if speech_end - start > MIN_SPEECH_SAMPLES {
                segments.push(start..speech_end);
            }
            triggered = false;
            temp_end = None;
        }
    }
    if triggered && end.saturating_sub(start) > MIN_SPEECH_SAMPLES {
        segments.push(start..end);
    }

    for i in 0..segments.len() {
        if i == 0 {
            segments[0].start = segments[0].start.saturating_sub(SPEECH_PAD_SAMPLES);
        }
        if i + 1 == segments.len() {
            segments[i].end = (segments[i].end + SPEECH_PAD_SAMPLES).min(end);
            continue;
        }
        let silence = segments[i + 1].start - segments[i].end;
        let pad = if silence < 2 * SPEECH_PAD_SAMPLES {
            silence / 2
        } else {
            SPEECH_PAD_SAMPLES
        };
        segments[i].end = (segments[i].end + pad).min(end);
        segments[i + 1].start = segments[i + 1].start.saturating_sub(pad);
    }
    segments
}

/// Handy's pause score: long pauses (up to 1 s) near the target win.
fn pause_score(position_seconds: f64, gap_seconds: f64) -> f64 {
    let off_target = if position_seconds > TARGET_SECONDS {
        0.1 * (position_seconds - TARGET_SECONDS)
    } else {
        0.05 * (TARGET_SECONDS - position_seconds)
    };
    gap_seconds.min(1.0) - off_target
}

/// A finished chunk: `samples` start at sample `t0_samples` of the stream.
#[derive(Debug, Clone, PartialEq)]
pub struct Chunk {
    pub t0_samples: u64,
    pub samples: Vec<f32>,
}

/// Cuts one stream into chunks at pauses as it arrives, and hands each back
/// once its cut is certain. Pushed all at once, a stream is cut exactly as it
/// is live.
///
/// If the audio can't be scored (the VAD fails), nothing more is dropped and
/// the rest is cut every 20 s at the quietest frame: the audio is still
/// transcribed, as it would be without a VAD. [`Chunker::degraded`] tells
/// whether that happened, so the caller can report it.
pub struct Chunker<S> {
    scorer: S,
    frame: usize,
    /// The VAD's error, set when scoring fails: hard cuts only, from then on.
    vad_error: Option<String>,
    /// Audio from `start` on; everything before it is chunked or dropped.
    pending: Vec<f32>,
    /// Speech probabilities of the frames from `probs_frame` on.
    probs: Vec<f32>,
    probs_frame: usize,
    start: usize,
    len: usize,
    /// End of the latest speech segment found so far.
    speech_end: usize,
}

impl<S: SpeechScorer> Chunker<S> {
    /// `scorer` must be fresh: scores carry on from what it saw before.
    ///
    /// # Panics
    ///
    /// If the scorer's frame size is zero.
    pub fn new(scorer: S) -> Self {
        let frame = scorer.frame_samples();
        assert!(frame > 0, "VAD frame size must be non-zero");
        Self {
            scorer,
            frame,
            vad_error: None,
            pending: Vec::new(),
            probs: Vec::new(),
            probs_frame: 0,
            start: 0,
            len: 0,
            speech_end: 0,
        }
    }

    /// Samples of this stream that are fully chunked: no future chunk starts
    /// before it. Advances through silence.
    pub fn watermark(&self) -> u64 {
        self.start as u64
    }

    /// End (in samples) of the latest speech the VAD found so far, 0 before
    /// any. It only moves forward, and only when new speech is heard, so a
    /// caller can tell speech from silence (auto-stop). Not updated once the
    /// chunker is [`degraded`](Self::degraded).
    pub fn speech_end(&self) -> u64 {
        self.speech_end as u64
    }

    /// The VAD's error if scoring failed: from then on chunks are no longer
    /// filtered for speech, only cut every 20 s.
    pub fn degraded(&self) -> Option<&str> {
        self.vad_error.as_deref()
    }

    /// Adds audio. Returns the chunks whose cuts this made certain, in order.
    pub fn push(&mut self, pcm: &[f32]) -> Vec<Chunk> {
        self.pending.extend_from_slice(pcm);
        self.len += pcm.len();
        if self.vad_error.is_some() {
            return self.hard_cuts(MAX_CHUNK_SAMPLES);
        }
        match self.score(false) {
            Ok(scored) => self.cut(scored, false),
            Err(e) => {
                self.stop_scoring(&e);
                self.hard_cuts(MAX_CHUNK_SAMPLES)
            }
        }
    }

    /// Cuts what is left and returns the remaining chunks, in order. Nothing
    /// more is pushed after.
    pub fn finish(&mut self) -> Vec<Chunk> {
        let mut chunks = Vec::new();
        if self.vad_error.is_none() {
            match self.score(true) {
                Ok(_) => {
                    chunks = self.cut(self.len, true);
                    let segments = self.segments(self.len);
                    if let Some(last) = segments.last() {
                        // `cut` left no speech past the maximum (its final
                        // pass cuts whenever `last.end` exceeds it), so the
                        // clamp only takes tail silence, dropped below.
                        let end = (last.end + PREROLL_SAMPLES)
                            .min(self.len)
                            .min(self.start + MAX_CHUNK_SAMPLES);
                        chunks.push(self.take_until(end));
                    }
                }
                Err(e) => self.stop_scoring(&e),
            }
        }
        if self.vad_error.is_some() {
            chunks.extend(self.hard_cuts(MAX_CHUNK_SAMPLES + 1));
            if self.len > self.start {
                chunks.push(self.take_until(self.len));
            }
        }
        // Whatever is left holds no speech.
        self.advance(self.len);
        chunks
    }

    /// Applies the rules to the audio scored up to `scored`. With `last`, the
    /// stream ends there, so pauses at the end are complete.
    fn cut(&mut self, scored: usize, last: bool) -> Vec<Chunk> {
        let mut chunks = Vec::new();
        loop {
            let segments = self.segments(scored);
            if let Some(last) = segments.last() {
                self.speech_end = self.speech_end.max(last.end);
            }
            let Some(first) = segments.first() else {
                // No speech: trim the silence.
                let to = if last {
                    scored
                } else {
                    scored.saturating_sub(SILENCE_HOLD_SAMPLES)
                };
                self.advance(to.max(self.start));
                return chunks;
            };
            self.advance(first.start.saturating_sub(PREROLL_SAMPLES).max(self.start));

            if let Some(cut) = self.closing_pause(&segments, scored) {
                chunks.push(self.take_until(cut));
                continue;
            }
            let over_max = if last {
                segments
                    .last()
                    .is_some_and(|s| s.end > self.start + MAX_CHUNK_SAMPLES)
            } else {
                scored >= self.start + MAX_CHUNK_SAMPLES + LOOKAHEAD_SAMPLES
            };
            if over_max {
                let cut = self.max_cut(&segments);
                chunks.push(self.take_until(cut));
                continue;
            }
            return chunks;
        }
    }

    /// The first pause that closes the chunk by rule 1 or 3, as the cut.
    fn closing_pause(&self, segments: &[Range<usize>], scored: usize) -> Option<usize> {
        let max_end = self.start + MAX_CHUNK_SAMPLES;
        segments.iter().enumerate().find_map(|(i, segment)| {
            let gap_start = segment.end;
            let gap_end = segments.get(i + 1).map_or(scored, |next| next.start);
            let gap = gap_end.saturating_sub(gap_start);
            let long_enough = gap_start - self.start >= MIN_CHUNK_SAMPLES;
            let closes =
                (long_enough && gap >= LOOKAHEAD_SAMPLES) || gap >= SHORT_CHUNK_SILENCE_SAMPLES;
            (closes && gap_start <= max_end).then(|| (gap_start + PREROLL_SAMPLES).min(max_end))
        })
    }

    /// The cut for a chunk with no closing pause by the maximum: the best
    /// pause 5-20 s in by Handy's score, else the quietest frame.
    fn max_cut(&self, segments: &[Range<usize>]) -> usize {
        let window = self.start + MIN_CHUNK_SAMPLES..=self.start + MAX_CHUNK_SAMPLES;
        let mut best: Option<(usize, f64)> = None;
        for pair in segments.windows(2) {
            let (gap_start, gap_end) = (pair[0].end, pair[1].start);
            let cut = (gap_start + gap_end) / 2;
            if gap_end <= gap_start || !window.contains(&cut) {
                continue;
            }
            let score = pause_score(seconds(cut - self.start), seconds(gap_end - gap_start));
            if best.is_none_or(|(_, b)| score > b) {
                best = Some((cut, score));
            }
        }
        best.map_or_else(|| self.quietest_frame(), |(cut, _)| cut)
    }

    /// The middle of the lowest-energy whole frame 5-20 s into the chunk;
    /// ties go to the frame nearest the target, then the earliest.
    fn quietest_frame(&self) -> usize {
        let frame = self.frame;
        let lo = (self.start + MIN_CHUNK_SAMPLES).next_multiple_of(frame);
        let hi = (self.start + MAX_CHUNK_SAMPLES).min(self.len);
        let target = self.start + (TARGET_SECONDS * RATE as f64) as usize;
        (lo..)
            .step_by(frame)
            .take_while(|at| at + frame <= hi)
            .map(|at| {
                let from = at - self.start;
                let energy: f64 = self.pending[from..from + frame]
                    .iter()
                    .map(|&x| f64::from(x) * f64::from(x))
                    .sum();
                let mid = at + frame / 2;
                (energy, mid.abs_diff(target), mid)
            })
            .min_by(|a, b| a.0.total_cmp(&b.0).then(a.1.cmp(&b.1)).then(a.2.cmp(&b.2)))
            .map_or(hi, |(_, _, mid)| mid)
    }

    /// Without a VAD: cut at the quietest frame while at least `over`
    /// samples wait.
    fn hard_cuts(&mut self, over: usize) -> Vec<Chunk> {
        let mut chunks = Vec::new();
        while self.len - self.start >= over {
            let cut = self.quietest_frame();
            chunks.push(self.take_until(cut));
        }
        chunks
    }

    /// Speech segments from `start` to `scored`, clipped to `start`.
    fn segments(&self, scored: usize) -> Vec<Range<usize>> {
        let mut segments = speech_segments(
            &self.probs,
            self.frame,
            self.probs_frame * self.frame,
            scored,
        );
        segments.retain(|segment| segment.end > self.start);
        if let Some(first) = segments.first_mut() {
            first.start = first.start.max(self.start);
        }
        segments
    }

    /// Scores every frame not yet scored: whole frames only, or with
    /// `pad_last` the partial last frame too, zero padded. Returns where the
    /// scored audio ends (at most the audio's end).
    fn score(&mut self, pad_last: bool) -> Result<usize, VadError> {
        let frame = self.frame;
        let scored = (self.probs_frame + self.probs.len()) * frame;
        // Cuts and trims only fall in scored audio, so its unscored rest is
        // pending.
        let from = scored - self.start;
        let whole = (self.len - scored) / frame * frame;
        if whole > 0 {
            let probs = self.scorer.score(&self.pending[from..from + whole])?;
            self.probs.extend(probs);
        }
        if pad_last && self.len > scored + whole {
            let mut tail = self.pending[from + whole..].to_vec();
            tail.resize(frame, 0.0);
            let probs = self.scorer.score(&tail)?;
            self.probs.extend(probs);
            return Ok(self.len);
        }
        Ok(scored + whole)
    }

    fn stop_scoring(&mut self, e: &VadError) {
        warn!(
            "Voice activity detection failed at {:.1}s; cutting every 20 s from here: {e}",
            seconds(self.len)
        );
        self.vad_error = Some(e.to_string());
    }

    fn take_until(&mut self, cut: usize) -> Chunk {
        debug!("Chunk: {:.1}-{:.1}s", seconds(self.start), seconds(cut));
        let t0_samples = self.start as u64;
        let samples = self.pending.drain(..cut - self.start).collect();
        self.start = cut;
        self.drop_old_probs();
        Chunk {
            t0_samples,
            samples,
        }
    }

    /// Drops audio up to `to` without a chunk.
    fn advance(&mut self, to: usize) {
        if to > self.start {
            self.pending.drain(..to - self.start);
            self.start = to;
            self.drop_old_probs();
        }
    }

    /// Frames wholly before `start` are never read again.
    fn drop_old_probs(&mut self) {
        let keep_from = self.start / self.frame;
        let n = keep_from
            .saturating_sub(self.probs_frame)
            .min(self.probs.len());
        self.probs.drain(..n);
        self.probs_frame += n;
    }
}

fn seconds(samples: usize) -> f64 {
    samples as f64 / RATE as f64
}

#[cfg(test)]
mod tests;
