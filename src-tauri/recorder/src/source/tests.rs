use super::*;
use tempfile::TempDir;

fn write_pcm16(
    dir: &TempDir,
    name: &str,
    spec_rate: u32,
    channels: u16,
    samples: &[i16],
) -> PathBuf {
    let path = dir.path().join(name);
    let spec = hound::WavSpec {
        channels,
        sample_rate: spec_rate,
        bits_per_sample: 16,
        sample_format: hound::SampleFormat::Int,
    };
    let mut w = hound::WavWriter::create(&path, spec).expect("create wav");
    for &s in samples {
        w.write_sample(s).expect("write sample");
    }
    w.finalize().expect("finalize");
    path
}

fn drain(source: &mut WavSource) -> Vec<Frames> {
    let mut out = Vec::new();
    while let Some(frames) = source.next_frames().expect("read") {
        out.push(frames);
    }
    out
}

#[test]
fn pcm16_is_delivered_as_f32_with_consecutive_offsets() {
    let dir = tempfile::tempdir().expect("temp dir");
    let samples: Vec<i16> = (0..4000).map(|i| (i % 100) as i16 * 100).collect();
    let path = write_pcm16(&dir, "me.wav", 16_000, 1, &samples);
    let mut source = WavSource::open(&path, Stream::Me).expect("open");
    assert_eq!(source.stream(), Stream::Me);

    let frames = drain(&mut source);
    let mut expected_t0 = 0;
    for f in &frames {
        assert_eq!(f.t0_samples, expected_t0);
        assert!(!f.samples.is_empty());
        expected_t0 += f.samples.len() as u64;
    }
    let all: Vec<f32> = frames.into_iter().flat_map(|f| f.samples).collect();
    let expected: Vec<f32> = samples.iter().map(|&s| f32::from(s) / 32768.0).collect();
    assert_eq!(all, expected);
    assert!(source.next_frames().expect("after end").is_none());
}

#[test]
fn f32_wav_is_read_as_is() {
    let dir = tempfile::tempdir().expect("temp dir");
    let path = dir.path().join("them.wav");
    let spec = hound::WavSpec {
        channels: 1,
        sample_rate: 16_000,
        bits_per_sample: 32,
        sample_format: hound::SampleFormat::Float,
    };
    let mut w = hound::WavWriter::create(&path, spec).expect("create wav");
    for s in [0.25f32, -0.5, 0.75] {
        w.write_sample(s).expect("write");
    }
    w.finalize().expect("finalize");

    let mut source = WavSource::open(&path, Stream::Them).expect("open");
    let all: Vec<f32> = drain(&mut source)
        .into_iter()
        .flat_map(|f| f.samples)
        .collect();
    assert_eq!(all, vec![0.25, -0.5, 0.75]);
}

#[test]
fn starting_at_an_offset_skips_to_that_sample() {
    let dir = tempfile::tempdir().expect("temp dir");
    let samples: Vec<i16> = (0..5000).map(|i| i as i16).collect();
    let path = write_pcm16(&dir, "me.wav", 16_000, 1, &samples);
    let mut source = WavSource::open_at(&path, Stream::Me, 3000).expect("open at");
    let frames = drain(&mut source);
    assert_eq!(frames[0].t0_samples, 3000);
    let all: Vec<f32> = frames.into_iter().flat_map(|f| f.samples).collect();
    assert_eq!(all.len(), 2000);
    assert_eq!(all[0], 3000.0 / 32768.0);
}

#[test]
fn an_offset_past_the_end_yields_nothing() {
    let dir = tempfile::tempdir().expect("temp dir");
    let path = write_pcm16(&dir, "me.wav", 16_000, 1, &[1, 2, 3]);
    let mut source = WavSource::open_at(&path, Stream::Me, 10).expect("open at");
    assert!(source.next_frames().expect("read").is_none());
}

#[test]
fn read_span_reads_exactly_the_span_or_fails_past_the_end() {
    let dir = tempfile::tempdir().expect("temp dir");
    let path = write_pcm16(&dir, "me.wav", 16_000, 1, &[1, 2, 3, 4, 5]);
    let span = WavSource::read_span(&path, 1, 3).expect("in the file");
    let want: Vec<f32> = [2_i16, 3, 4]
        .iter()
        .map(|&s| f32::from(s) / 32768.0)
        .collect();
    assert_eq!(span, want);
    assert!(WavSource::read_span(&path, 5, 0).expect("empty").is_empty());
    assert!(matches!(
        WavSource::read_span(&path, 3, 3),
        Err(SourceError::Short { len: 5, end: 6, .. })
    ));
    assert!(matches!(
        WavSource::read_span(&path, 9, 1),
        Err(SourceError::Short { .. })
    ));
}

#[test]
fn other_formats_are_rejected() {
    let dir = tempfile::tempdir().expect("temp dir");
    let rate = write_pcm16(&dir, "44k.wav", 44_100, 1, &[0; 10]);
    assert!(matches!(
        WavSource::open(&rate, Stream::Me),
        Err(SourceError::Format { .. })
    ));
    let stereo = write_pcm16(&dir, "stereo.wav", 16_000, 2, &[0; 10]);
    assert!(matches!(
        WavSource::open(&stereo, Stream::Me),
        Err(SourceError::Format { .. })
    ));
    assert!(matches!(
        WavSource::open(&dir.path().join("missing.wav"), Stream::Me),
        Err(SourceError::Wav { .. })
    ));
}

#[test]
fn a_paced_source_takes_real_time() {
    let dir = tempfile::tempdir().expect("temp dir");
    // 0.3 s of audio.
    let path = write_pcm16(&dir, "me.wav", 16_000, 1, &[0; 4800]);
    let mut source = WavSource::open(&path, Stream::Me).expect("open").paced();
    let start = std::time::Instant::now();
    drain(&mut source);
    assert!(start.elapsed() >= std::time::Duration::from_millis(200));
}

#[test]
fn a_zero_source_delivers_exact_zeros_and_records_rebuilds() {
    let mut source = ZeroSource::new(Stream::Them, 4000);
    assert_eq!(source.stream(), Stream::Them);
    let rebuilds = source.rebuilds();
    let first = source.next_frames().expect("read").expect("frames");
    assert_eq!(first.t0_samples, 0);
    source.rebuild().expect("rebuild");
    let mut frames = vec![first];
    while let Some(f) = source.next_frames().expect("read") {
        frames.push(f);
    }
    let mut expected_t0 = 0;
    for f in &frames {
        assert_eq!(f.t0_samples, expected_t0);
        assert!(f.samples.iter().all(|&s| s.to_bits() == 0), "exact +0.0");
        expected_t0 += f.samples.len() as u64;
    }
    assert_eq!(expected_t0, 4000);
    assert_eq!(rebuilds.positions(), vec![1600]);
}

#[test]
fn a_wav_source_rebuilds_as_a_no_op() {
    let dir = tempfile::tempdir().expect("temp dir");
    let path = write_pcm16(&dir, "me.wav", 16_000, 1, &[5; 3200]);
    let mut source = WavSource::open(&path, Stream::Me).expect("open");
    source.next_frames().expect("read");
    source.rebuild().expect("no-op");
    let next = source.next_frames().expect("read").expect("frames");
    assert_eq!(next.t0_samples, 1600, "the stream goes on where it was");
}
