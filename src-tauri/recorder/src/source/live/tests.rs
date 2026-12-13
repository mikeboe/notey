use super::*;

const RATE: u64 = SAMPLE_RATE as u64;

fn sine(rate_hz: u32, freq: f32, len: usize) -> Vec<f32> {
    (0..len)
        .map(|i| (std::f32::consts::TAU * freq * i as f32 / rate_hz as f32).sin() * 0.5)
        .collect()
}

/// Sign changes per second of `samples` at 16 kHz.
fn crossings_per_second(samples: &[f32]) -> f32 {
    let changes = samples
        .windows(2)
        .filter(|w| (w[0] < 0.0) != (w[1] < 0.0))
        .count();
    changes as f32 * SAMPLE_RATE as f32 / samples.len() as f32
}

fn resample_all(rate_hz: u32, input: &[f32], pieces: &[usize]) -> Vec<f32> {
    let mut resampler = To16k::new(rate_hz).expect("resampler");
    let mut out = Vec::new();
    let mut rest = input;
    for &n in pieces.iter().cycle() {
        if rest.is_empty() {
            break;
        }
        let (head, tail) = rest.split_at(n.min(rest.len()));
        resampler.process(head, &mut out).expect("process");
        rest = tail;
    }
    out
}

// --- Downmix -------------------------------------------------------------

#[test]
fn planar_channels_are_averaged() {
    let left = [1.0, 0.5, -1.0];
    let right = [0.0, 0.5, 1.0];
    let mixed: Vec<f32> = (0..3).map(|i| mix_planar(&[&left, &right], i)).collect();
    assert_eq!(mixed, vec![0.5, 0.5, 0.0]);
}

#[test]
fn interleaved_frames_are_averaged() {
    let data = [1.0, 0.0, 0.5, 0.5, -1.0, 1.0];
    let mixed: Vec<f32> = (0..3).map(|i| mix_interleaved(&data, 2, i)).collect();
    assert_eq!(mixed, vec![0.5, 0.5, 0.0]);
}

#[test]
fn a_single_channel_passes_unchanged() {
    let mono = [0.25, -0.75];
    assert_eq!(mix_planar(&[&mono], 1), -0.75);
    assert_eq!(mix_interleaved(&mono, 1, 0), 0.25);
}

#[test]
fn no_channels_mix_to_silence() {
    assert_eq!(mix_planar(&[], 0), 0.0);
    assert_eq!(mix_interleaved(&[], 0, 0), 0.0);
}

// --- Ring ----------------------------------------------------------------

#[test]
fn the_ring_hands_samples_over_in_order() {
    let (tx, mut rx) = ring(8);
    assert_eq!(tx.push(3, |i| i as f32), 3);
    let mut out = Vec::new();
    rx.pop_into(&mut out);
    assert_eq!(out, vec![0.0, 1.0, 2.0]);
    rx.pop_into(&mut out);
    assert_eq!(out.len(), 3, "nothing new");
}

#[test]
fn the_ring_wraps_around() {
    let (tx, mut rx) = ring(4);
    let mut out = Vec::new();
    for round in 0..5 {
        tx.push(3, |i| (round * 3 + i) as f32);
        rx.pop_into(&mut out);
    }
    let expected: Vec<f32> = (0..15).map(|i| i as f32).collect();
    assert_eq!(out, expected);
}

#[test]
fn a_full_ring_drops_the_newest_samples_and_counts_them() {
    let (tx, mut rx) = ring(4);
    assert_eq!(tx.push(6, |i| i as f32), 4);
    assert_eq!(rx.take_dropped(), 2);
    assert_eq!(rx.take_dropped(), 0, "counted once");
    let mut out = Vec::new();
    rx.pop_into(&mut out);
    assert_eq!(out, vec![0.0, 1.0, 2.0, 3.0]);
}

#[test]
fn the_ring_is_consistent_across_threads() {
    let (tx, mut rx) = ring(64);
    let total = 100_000_usize;
    let producer = std::thread::spawn(move || {
        let mut next = 0;
        while next < total {
            let n = (total - next).min(7);
            next += tx.push(n, |i| (next + i) as f32);
            std::thread::yield_now();
        }
    });
    let mut out = Vec::with_capacity(total);
    while out.len() < total {
        rx.pop_into(&mut out);
        std::thread::yield_now();
    }
    producer.join().expect("producer");
    assert!(out.iter().enumerate().all(|(i, &s)| s == i as f32));
}

// --- Resampler -----------------------------------------------------------

#[test]
fn sixteen_khz_passes_through_untouched() {
    let input = sine(16_000, 440.0, 1000);
    assert_eq!(resample_all(16_000, &input, &[333]), input);
}

#[test]
fn forty_eight_khz_becomes_a_third_as_many_samples_at_the_same_pitch() {
    let input = sine(48_000, 1000.0, 48_000);
    let out = resample_all(48_000, &input, &[480]);
    // All but the last partial chunk come out.
    assert!(
        (15_000..=16_000).contains(&out.len()),
        "got {} samples",
        out.len()
    );
    let rate = crossings_per_second(&out[1000..]);
    assert!((1950.0..2050.0).contains(&rate), "{rate} crossings/s");
}

#[test]
fn chunking_of_the_input_does_not_change_the_output() {
    let input = sine(48_000, 300.0, 20_000);
    let whole = resample_all(48_000, &input, &[20_000]);
    let pieces = resample_all(48_000, &input, &[1, 17, 480, 999, 5]);
    assert_eq!(whole.len(), pieces.len());
    assert!(whole.iter().zip(&pieces).all(|(a, b)| (a - b).abs() < 1e-6));
}

#[test]
fn the_startup_delay_is_trimmed() {
    // An impulse at input sample 4800 (100 ms) lands near output 1600.
    let mut input = vec![0.0; 48_000];
    input[4800] = 1.0;
    let out = resample_all(48_000, &input, &[480]);
    let peak = out
        .iter()
        .enumerate()
        .max_by(|a, b| a.1.abs().total_cmp(&b.1.abs()))
        .map(|(i, _)| i)
        .expect("output");
    assert!(peak.abs_diff(1600) <= 2, "peak at {peak}");
}

#[test]
fn other_device_rates_are_supported() {
    for rate in [44_100, 24_000, 96_000, 8_000] {
        let input = sine(rate, 500.0, rate as usize);
        let out = resample_all(rate, &input, &[512]);
        assert!(
            out.len().abs_diff(SAMPLE_RATE) < SAMPLE_RATE / 10,
            "{rate} Hz gave {} samples",
            out.len()
        );
    }
}

#[test]
fn a_zero_rate_is_refused() {
    assert!(To16k::new(0).is_err());
}

// --- Timeline ------------------------------------------------------------

#[test]
fn deliveries_follow_on_without_gaps() {
    let mut timeline = Timeline::default();
    assert_eq!(timeline.deliver(1600), 0);
    assert_eq!(timeline.deliver(800), 1600);
    assert_eq!(timeline.position(), 2400);
}

#[test]
fn idling_within_the_slack_reports_no_time() {
    let mut timeline = Timeline::default();
    timeline.deliver(1600);
    assert_eq!(timeline.idle(1600 + IDLE_SLACK), 1600);
}

#[test]
fn idling_catches_up_with_the_clock_minus_the_slack() {
    let mut timeline = Timeline::default();
    timeline.deliver(1600);
    // Two seconds of nothing (a device change): the stream jumps ahead and
    // the next delivery starts there, a gap the session fills with silence.
    assert_eq!(timeline.idle(2 * RATE), 2 * RATE - IDLE_SLACK);
    assert_eq!(timeline.deliver(160), 2 * RATE - IDLE_SLACK);
}

#[test]
fn idling_never_moves_the_stream_back() {
    let mut timeline = Timeline::default();
    timeline.deliver(10 * RATE as usize);
    assert_eq!(timeline.idle(RATE), 10 * RATE);
}

#[test]
fn clock_samples_count_from_the_origin() {
    let origin = Instant::now();
    assert_eq!(clock_samples(origin, origin), 0);
    assert_eq!(
        clock_samples(origin, origin + Duration::from_millis(250)),
        RATE / 4
    );
    assert_eq!(clock_samples(origin + Duration::from_secs(1), origin), 0);
}

// --- Feed ----------------------------------------------------------------

/// Calls `feed.next` and returns the frames with the idle position the
/// clock allowed during the call: `(clock before, clock after) - slack`.
fn next_with_bounds(feed: &mut Feed, origin: Instant, wait: Duration) -> (Frames, u64, u64) {
    let before = clock_samples(origin, Instant::now()).saturating_sub(IDLE_SLACK);
    let frames = feed.next(wait).expect("frames");
    let after = clock_samples(origin, Instant::now()).saturating_sub(IDLE_SLACK);
    (frames, before, after)
}

#[test]
fn a_feed_without_audio_reports_idle_time() {
    let origin = Instant::now() - Duration::from_secs(3);
    let mut feed = Feed::new(origin);
    let (frames, lo, hi) = next_with_bounds(&mut feed, origin, Duration::from_millis(5));
    assert!(frames.samples.is_empty());
    assert!(
        (lo..=hi).contains(&frames.t0_samples),
        "{lo}..={hi}: {frames:?}"
    );
}

#[test]
fn audio_after_an_idle_stretch_follows_on_from_the_idle_position() {
    // The device ran from the start, then went quiet (a tap while nothing
    // plays): idle frames report time; when audio comes back it continues
    // at the idle position, never before it.
    let origin = Instant::now() - Duration::from_secs(2);
    let (tx, rx) = ring(1 << 16);
    let mut feed = Feed::new(origin);
    feed.switch(Generation::starting_at(rx, 16_000, origin).expect("generation"));
    let (idle, lo, hi) = next_with_bounds(&mut feed, origin, Duration::from_millis(5));
    assert!(idle.samples.is_empty());
    assert!(
        (lo..=hi).contains(&idle.t0_samples),
        "{lo}..={hi}: {idle:?}"
    );
    tx.push(1600, |_| 0.3);
    let resumed = feed.next(Duration::from_millis(20)).expect("frames");
    assert_eq!(resumed.t0_samples, idle.t0_samples);
    assert_eq!(resumed.samples.len(), 1600);
    let next = feed.next(Duration::from_millis(1)).expect("frames");
    assert!(next.t0_samples >= idle.t0_samples + 1600, "{next:?}");
}

#[test]
fn a_feed_delivers_resampled_audio_with_follow_on_positions() {
    let (tx, rx) = ring(1 << 16);
    let origin = Instant::now();
    let mut feed = Feed::new(origin);
    feed.switch(Generation::starting_at(rx, 48_000, origin).expect("generation"));
    let input = sine(48_000, 440.0, 9600);
    tx.push(input.len(), |i| input[i]);
    let first = feed.next(Duration::from_millis(50)).expect("frames");
    assert_eq!(first.t0_samples, 0);
    assert!(
        first.samples.len() >= BATCH,
        "{} samples",
        first.samples.len()
    );
    tx.push(input.len(), |i| input[i]);
    let second = feed.next(Duration::from_millis(50)).expect("frames");
    assert_eq!(second.t0_samples, first.samples.len() as u64);
}

#[test]
fn a_device_that_starts_late_starts_at_its_start_time() {
    let origin = Instant::now() - Duration::from_secs(10);
    let (tx, rx) = ring(1 << 16);
    let mut feed = Feed::new(origin);
    let started = origin + Duration::from_secs(5);
    feed.switch(Generation::starting_at(rx, 16_000, started).expect("generation"));
    tx.push(1600, |_| 0.1);
    let frames = feed.next(Duration::from_millis(20)).expect("frames");
    assert_eq!(frames.t0_samples, 5 * RATE - IDLE_SLACK);
}

#[test]
fn audio_buffered_before_the_first_read_keeps_its_place() {
    // The device ran from the session's start while the session was still
    // being set up; the first read comes a second later. The buffered audio
    // starts at the device's start, not at the read.
    let origin = Instant::now() - Duration::from_secs(1);
    let (tx, rx) = ring(1 << 16);
    let generation = Generation::starting_at(rx, 16_000, origin).expect("generation");
    tx.push(16_000, |_| 0.1);
    let mut feed = Feed::new(origin);
    feed.switch(generation);
    let frames = feed.next(Duration::from_millis(20)).expect("frames");
    assert_eq!(frames.t0_samples, 0);
    assert_eq!(frames.samples.len(), 16_000);
}

#[test]
fn a_feed_keeps_its_time_line_across_generations() {
    let origin = Instant::now();
    let (tx, rx) = ring(1 << 16);
    let mut feed = Feed::new(origin);
    feed.switch(Generation::starting_at(rx, 16_000, origin).expect("generation"));
    tx.push(3200, |_| 0.1);
    let before = feed.next(Duration::from_millis(20)).expect("frames");
    assert_eq!((before.t0_samples, before.samples.len()), (0, 3200));
    // A rebuild: a new device run at another rate. Its audio follows on
    // (the stream time never goes back), the old ring is not read again.
    let (tx2, rx2) = ring(1 << 16);
    // Started within the slack of the stream's position: no jump.
    feed.switch(Generation::starting_at(rx2, 48_000, origin).expect("generation"));
    tx.push(1600, |_| 0.9);
    tx2.push(9600, |_| 0.2);
    let after = feed.next(Duration::from_millis(20)).expect("frames");
    assert_eq!(after.t0_samples, 3200);
    assert!(after.samples.iter().all(|&s| s < 0.5), "old ring read");
}

// --- Worker --------------------------------------------------------------

#[test]
fn a_worker_that_ends_is_joined() {
    let (tx, rx) = mpsc::channel::<()>();
    let mut worker = Worker::spawn("test-worker", move || {
        let _ = rx.recv();
    })
    .expect("spawn");
    drop(tx);
    assert!(worker.finish(Duration::from_secs(5)));
    assert!(worker.finish(Duration::ZERO), "finishing twice is fine");
}

#[test]
fn a_blocked_worker_is_left_after_the_wait() {
    let (tx, rx) = mpsc::channel::<()>();
    let mut worker = Worker::spawn("test-worker", move || {
        let _ = rx.recv();
    })
    .expect("spawn");
    let start = Instant::now();
    assert!(!worker.finish(Duration::from_millis(50)));
    assert!(start.elapsed() < Duration::from_secs(2));
    drop(tx);
}

#[test]
fn a_panicking_worker_counts_as_ended() {
    let mut worker = Worker::spawn("test-worker", || panic!("boom")).expect("spawn");
    assert!(worker.finish(Duration::from_secs(5)));
}
