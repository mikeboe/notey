use super::*;
use crate::vad::{SileroVad, VadError};

const FRAME: usize = 512;
/// A fake-scored frame whose first sample is this is speech; 0.0 is silence.
const SPEECH: f32 = 0.9;
const SILENT: f32 = 0.0;
/// Pieces as small as the recorder's (10 ms), splitting frames.
const PIECE: usize = 160;

fn s(seconds: f64) -> usize {
    (seconds * RATE as f64).round() as usize
}

/// Audio from `(seconds, level)` parts. The fake scorer reads each frame's
/// first sample as its speech probability, so a clip carries its own scores.
fn clip(parts: &[(f64, f32)]) -> Vec<f32> {
    parts
        .iter()
        .flat_map(|&(seconds, level)| std::iter::repeat_n(level, s(seconds)))
        .collect()
}

/// Scores each frame with its first sample; fails from the `fail_on`th call
/// (counting from 0) on.
struct FakeScorer {
    calls: usize,
    fail_on: Option<usize>,
}

impl SpeechScorer for FakeScorer {
    fn frame_samples(&self) -> usize {
        FRAME
    }

    fn score(&mut self, frames: &[f32]) -> Result<Vec<f32>, VadError> {
        assert!(frames.len().is_multiple_of(FRAME), "whole frames only");
        self.calls += 1;
        if self.fail_on.is_some_and(|n| self.calls > n) {
            return Err(VadError::ProbabilityCount {
                expected: frames.len() / FRAME,
                got: 0,
            });
        }
        Ok(frames.chunks(FRAME).map(|frame| frame[0]).collect())
    }
}

fn fake() -> Chunker<FakeScorer> {
    Chunker::new(FakeScorer {
        calls: 0,
        fail_on: None,
    })
}

/// What a live run produced: each chunk with the number of samples pushed
/// when it came out (`finish` counts as the whole clip), and the watermark
/// after every push.
struct Run {
    chunks: Vec<(usize, Chunk)>,
    watermarks: Vec<(usize, u64)>,
    finished_watermark: u64,
}

impl Run {
    fn chunks(&self) -> Vec<Chunk> {
        self.chunks.iter().map(|(_, c)| c.clone()).collect()
    }

    /// `(t0, end)` of every chunk, in samples.
    fn spans(&self) -> Vec<(usize, usize)> {
        self.chunks
            .iter()
            .map(|(_, c)| {
                (
                    c.t0_samples as usize,
                    c.t0_samples as usize + c.samples.len(),
                )
            })
            .collect()
    }
}

fn run<S: SpeechScorer>(mut chunker: Chunker<S>, pcm: &[f32], piece: usize) -> Run {
    let mut chunks = Vec::new();
    let mut watermarks = Vec::new();
    let mut pushed = 0;
    for p in pcm.chunks(piece) {
        pushed += p.len();
        chunks.extend(chunker.push(p).into_iter().map(|c| (pushed, c)));
        watermarks.push((pushed, chunker.watermark()));
    }
    chunks.extend(chunker.finish().into_iter().map(|c| (pcm.len(), c)));
    Run {
        chunks,
        watermarks,
        finished_watermark: chunker.watermark(),
    }
}

/// Where a pause after speech ending at `speech_end` is cut, with the fake
/// scorer: the end of the last speech frame, Silero's padding, then half the
/// lookahead.
fn cut_after(speech_end: usize) -> usize {
    speech_end.next_multiple_of(FRAME) + SPEECH_PAD_SAMPLES + LOOKAHEAD_SAMPLES / 2
}

/// Every chunk is the audio at its position, chunks are in order and do not
/// overlap, none is longer than the maximum, and every speech sample is in
/// one.
fn assert_well_formed(pcm: &[f32], run: &Run) {
    let mut covered = vec![false; pcm.len()];
    let mut last_end = 0;
    for (_, chunk) in &run.chunks {
        let t0 = chunk.t0_samples as usize;
        let end = t0 + chunk.samples.len();
        assert!(t0 >= last_end, "chunks overlap or are out of order");
        assert!(chunk.samples.len() <= MAX_CHUNK_SAMPLES, "chunk over 20 s");
        assert_eq!(chunk.samples, pcm[t0..end], "chunk audio is the clip's");
        covered[t0..end].iter_mut().for_each(|c| *c = true);
        last_end = end;
    }
    // Runs under Silero's minimum speech length are not speech.
    let mut run_start = 0;
    for i in 0..=pcm.len() {
        let speech = pcm.get(i).is_some_and(|&level| level != SILENT);
        if !speech {
            if i - run_start > MIN_SPEECH_SAMPLES {
                let lost = (run_start..i).find(|&j| !covered[j]);
                assert!(lost.is_none(), "speech sample {lost:?} lost");
            }
            run_start = i + 1;
        }
    }
}

#[test]
fn seven_seconds_then_a_pause_is_one_chunk() {
    let pcm = clip(&[(7.0, SPEECH), (1.0, SILENT)]);
    let run = run(fake(), &pcm, PIECE);
    assert_eq!(run.spans(), vec![(0, cut_after(s(7.0)))]);
    assert_well_formed(&pcm, &run);
}

#[test]
fn the_first_chunk_comes_out_within_a_second_of_the_pause() {
    let pcm = clip(&[(7.0, SPEECH), (5.0, SILENT)]);
    let run = run(fake(), &pcm, PIECE);
    assert_eq!(run.chunks.len(), 1);
    let (pushed, _) = run.chunks[0];
    assert!(
        pushed <= s(8.0),
        "emitted {:.3} s after the pause",
        (pushed - s(7.0)) as f64 / RATE as f64
    );
}

#[test]
fn a_pause_before_five_seconds_does_not_cut() {
    let pcm = clip(&[(3.0, SPEECH), (1.0, SILENT), (4.0, SPEECH), (1.0, SILENT)]);
    let run = run(fake(), &pcm, PIECE);
    assert_eq!(run.spans(), vec![(0, cut_after(s(8.0)))]);
    assert_well_formed(&pcm, &run);
}

#[test]
fn a_short_chunk_without_a_long_silence_waits_for_finish() {
    let pcm = clip(&[(3.0, SPEECH), (1.5, SILENT), (1.0, SPEECH)]);
    let run = run(fake(), &pcm, PIECE);
    assert_eq!(run.spans(), vec![(0, pcm.len())]);
    assert_eq!(run.chunks[0].0, pcm.len(), "only finish closes it");
}

#[test]
fn twenty_five_seconds_of_speech_is_cut_at_most_at_twenty() {
    let pcm = clip(&[(25.0, SPEECH)]);
    let run = run(fake(), &pcm, PIECE);
    assert_eq!(run.chunks.len(), 2);
    let (pushed, first) = &run.chunks[0];
    assert!(first.samples.len() <= MAX_CHUNK_SAMPLES);
    assert!(first.samples.len() >= MIN_CHUNK_SAMPLES);
    assert!(*pushed < pcm.len(), "the cut comes out live");
    // Without any pause or quieter frame, the cut goes nearest the 12 s target.
    assert!(first.samples.len().abs_diff(s(12.0)) <= FRAME);
    assert_eq!(
        run.chunks().concat_samples(),
        pcm,
        "every sample once, in order"
    );
}

#[test]
fn a_hard_cut_goes_at_the_quietest_frame() {
    let pcm = clip(&[(15.0, SPEECH), (0.1, 0.6), (9.9, SPEECH)]);
    let run = run(fake(), &pcm, PIECE);
    let cut = run.spans()[0].1;
    assert!((s(15.0)..=s(15.1)).contains(&cut), "cut at {cut}");
    assert_well_formed(&pcm, &run);
}

#[test]
fn a_hard_cut_prefers_a_short_pause_near_twelve_seconds() {
    let pcm = clip(&[
        (9.0, SPEECH),
        (0.3, SILENT),
        (3.7, SPEECH),
        (0.3, SILENT),
        (11.7, SPEECH),
    ]);
    let run = run(fake(), &pcm, PIECE);
    let cut = run.spans()[0].1;
    assert!((s(13.0)..=s(13.3)).contains(&cut), "cut at {cut}");
    assert_well_formed(&pcm, &run);
}

#[test]
fn a_short_remark_is_closed_after_two_seconds_of_silence() {
    let pcm = clip(&[(1.5, SPEECH), (3.0, SILENT)]);
    let run = run(fake(), &pcm, PIECE);
    assert_eq!(run.spans(), vec![(0, cut_after(s(1.5)))]);
    let (pushed, _) = run.chunks[0];
    assert!(pushed <= s(1.5 + 2.1), "closed at {pushed}");
}

#[test]
fn pure_silence_yields_no_chunk() {
    let pcm = clip(&[(30.0, SILENT)]);
    let run = run(fake(), &pcm, PIECE);
    assert!(run.chunks.is_empty());
}

#[test]
fn chunks_without_speech_frames_are_dropped() {
    // 0.1 s is under Silero's 250 ms minimum speech.
    let pcm = clip(&[(5.0, SILENT), (0.1, SPEECH), (5.0, SILENT)]);
    assert!(run(fake(), &pcm, PIECE).chunks.is_empty());
}

#[test]
fn the_watermark_advances_through_silence() {
    let pcm = clip(&[(10.0, SILENT), (7.0, SPEECH), (3.0, SILENT)]);
    let run = run(fake(), &pcm, PIECE);
    let at = |pushed: usize| {
        run.watermarks
            .iter()
            .find(|(p, _)| *p >= pushed)
            .map(|(_, w)| *w as usize)
            .unwrap()
    };
    assert!(at(s(10.0)) >= s(9.2), "watermark {} at 10 s", at(s(10.0)));
    assert!(at(s(20.0)) >= s(19.2), "watermark {} at 20 s", at(s(20.0)));
    assert_eq!(run.finished_watermark, pcm.len() as u64);
}

#[test]
fn no_chunk_starts_before_an_earlier_watermark() {
    let pcm = mixed_clip();
    let run = run(fake(), &pcm, PIECE);
    let mut last = 0;
    for &(_, w) in &run.watermarks {
        assert!(w >= last, "the watermark never goes back");
        last = w;
    }
    for (emitted, chunk) in &run.chunks {
        for &(pushed, w) in &run.watermarks {
            if pushed < *emitted {
                assert!(
                    chunk.t0_samples >= w,
                    "chunk at {} < watermark {w}",
                    chunk.t0_samples
                );
            }
        }
    }
}

/// Silence, a short pause before 5 s, a long run with short pauses, a blip,
/// a short remark.
fn mixed_clip() -> Vec<f32> {
    clip(&[
        (2.0, SILENT),
        (3.0, SPEECH),
        (1.0, SILENT),
        (4.0, SPEECH),
        (0.9, SILENT),
        (8.0, SPEECH),
        (0.2, SILENT),
        (9.0, SPEECH),
        (0.3, SILENT),
        (10.0, SPEECH),
        (3.0, SILENT),
        (0.1, SPEECH),
        (5.0, SILENT),
        (1.5, SPEECH),
        (2.5, SILENT),
    ])
}

#[test]
fn mixed_audio_is_chunked_by_the_rules() {
    let pcm = mixed_clip();
    let run = run(fake(), &pcm, PIECE);
    assert_well_formed(&pcm, &run);
    let spans = run.spans();
    // 3 s + 1 s + 4 s, cut 0.9 s after; then 27.5 s split once; then the remark.
    let onset = s(2.0).next_multiple_of(FRAME) - SPEECH_PAD_SAMPLES - PREROLL_SAMPLES;
    assert_eq!(spans[0], (onset, cut_after(s(10.0))));
    assert_eq!(spans.len(), 4, "{spans:?}");
    assert_eq!(spans[3].1, cut_after(s(48.0)));
}

#[test]
fn pushed_at_once_or_in_pieces_the_cuts_are_the_same() {
    let pcm = mixed_clip();
    let live = run(fake(), &pcm, FRAME * 3 + 7).chunks();
    let once = run(fake(), &pcm, pcm.len()).chunks();
    assert_eq!(live, once);
}

#[test]
fn a_vad_failure_falls_back_to_hard_cuts_without_losing_audio() {
    let pcm = mixed_clip();
    let chunker = Chunker::new(FakeScorer {
        calls: 0,
        fail_on: Some(500),
    });
    let run = run(chunker, &pcm, PIECE);
    assert!(run.chunks.len() >= 2);
    let mut end = run.spans()[0].0;
    for (t0, e) in run.spans() {
        assert!(e - t0 <= MAX_CHUNK_SAMPLES);
        assert!(t0 >= end);
        end = e;
    }
    // Once scoring fails, everything from the last cut on is kept.
    let failed_from = run.spans()[1].0;
    let tail: Vec<f32> = run.chunks()[1..].concat_samples();
    assert_eq!(tail, pcm[failed_from..]);
}

#[test]
fn degraded_reports_the_vad_error_once_scoring_failed() {
    let mut chunker = Chunker::new(FakeScorer {
        calls: 0,
        fail_on: Some(1),
    });
    chunker.push(&[SILENT; FRAME]);
    assert_eq!(chunker.degraded(), None, "scoring still works");
    chunker.push(&[SILENT; FRAME]);
    assert_eq!(
        chunker.degraded(),
        Some("VAD returned 0 probabilities for 1 frames")
    );
    chunker.finish();
    assert!(chunker.degraded().is_some(), "degraded for good");
}

#[test]
fn silero_chunks_nothing_from_silence() {
    let vad = SileroVad::new(crate::vad::tests::MODEL).unwrap();
    let pcm = vec![0.0; s(10.0)];
    let run = run(Chunker::new(vad), &pcm, PIECE);
    assert!(run.chunks.is_empty());
    assert!(run.watermarks.last().unwrap().1 >= s(9.0) as u64);
    assert_eq!(run.finished_watermark, pcm.len() as u64);
}

trait ConcatSamples {
    fn concat_samples(&self) -> Vec<f32>;
}

impl ConcatSamples for [Chunk] {
    fn concat_samples(&self) -> Vec<f32> {
        self.iter()
            .flat_map(|c| c.samples.iter().copied())
            .collect()
    }
}

#[test]
fn the_last_chunk_never_exceeds_twenty_seconds() {
    // Too short a pause to close live, under 20.8 s so no hard cut: finish
    // must not stretch the tail silence past 20 s.
    let pcm = clip(&[(19.8, SPEECH), (0.5, SILENT)]);
    let run = run(fake(), &pcm, PIECE);
    assert_eq!(run.chunks.len(), 1);
    assert_well_formed(&pcm, &run);
}

#[test]
fn speech_end_moves_only_when_new_speech_is_heard() {
    let mut chunker = fake();
    chunker.push(&clip(&[(3.0, SILENT)]));
    assert_eq!(chunker.speech_end(), 0, "silence is not speech");

    chunker.push(&clip(&[(1.0, SPEECH)]));
    let heard = chunker.speech_end();
    assert!(heard > s(3.5) as u64, "speech heard: {heard}");

    // Silence long enough to close the chunk: no new speech.
    let mut before = heard;
    for _ in 0..30 {
        chunker.push(&clip(&[(0.1, SILENT)]));
        assert!(chunker.speech_end() >= before, "never moves back");
        before = chunker.speech_end();
    }
    // Only the speech's own padding may follow it.
    assert!(chunker.speech_end() <= s(4.1) as u64);
    let settled = chunker.speech_end();
    chunker.push(&clip(&[(2.0, SILENT)]));
    assert_eq!(chunker.speech_end(), settled);

    chunker.push(&clip(&[(1.0, SPEECH)]));
    assert!(chunker.speech_end() > settled, "the next speech moves it");
}
