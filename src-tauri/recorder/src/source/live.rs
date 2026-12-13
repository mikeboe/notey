//! What the real-time sources (macOS mic and system audio) share: the
//! hand-off from the audio thread, the downmix, the resampler to 16 kHz and
//! the stream time line. Platform-independent, so it is tested everywhere.
//!
//! # Hand-off from the audio thread
//!
//! Core Audio IO procs run on real-time threads: no allocation, no locks
//! (SDD Implementation Gotchas). The audio callback downmixes to mono at the
//! device rate and pushes into a [`ring`]: a single-producer
//! single-consumer ring buffer of preallocated atomic slots, so a push is a
//! few relaxed stores and one release store, never a lock, an allocation or
//! a syscall. A full ring drops the newest samples and counts them. The
//! capture thread drains it in a [`Feed`] by polling every 10 ms; a blocking
//! wake-up (condvar, channel) would need a lock or a syscall on the audio
//! thread, and 10 ms polling costs nothing measurable.
//!
//! Resampling (rubato) runs on the capture thread, not the audio thread.
//!
//! # Time line
//!
//! A stream's position counts the samples delivered since the session's
//! origin. While audio flows it only follows on; when nothing arrives
//! within a `next_frames` call (a device change, a rebuild, a stalled
//! device) it catches up with the wall clock less [`IDLE_SLACK`], which the
//! session fills with silence. Device clocks drift a little against the wall
//! clock; within a meeting that is well under a second.
//!
//! # Platform threads
//!
//! Core Audio and AVFAudio calls can block for as long as a permission
//! prompt is up (creating or tearing down a process tap waits for the
//! "System Audio Recording" answer). So the platform objects live on a
//! [`Worker`] thread, and the protocol and capture threads only ever wait
//! for it a bounded time:
//!
//! - `start` (the factory, on the protocol thread): at most about 73 s:
//!   up to 60 s for the user to answer the microphone prompt (asked only if
//!   never answered), up to 10 s for the first microphone engine to start,
//!   up to 3 s for the process tap (past that the session starts and *Them*
//!   is silent until the tap is there). Notey's own `START_FAILED` limit is
//!   120 s.
//! - A *Them* rebuild (capture thread): at most 5 s; past that it counts as
//!   done and the tap's audio arrives when it is.
//! - Dropping a source (end of a stream): at most 2 s per source; past that
//!   its thread is left to finish its teardown, or the process exit does.

use std::io;
use std::sync::Arc;
use std::sync::atomic::{AtomicU32, AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use log::warn;
use rubato::audioadapter_buffers::direct::InterleavedSlice;
use rubato::{Fft, FixedSync, Resampler};

use super::{Frames, SourceError};
use crate::vad::SAMPLE_RATE;

/// Samples per delivery the [`Feed`] aims for: 100 ms at 16 kHz.
pub(crate) const BATCH: usize = SAMPLE_RATE / 10;

/// How far behind the wall clock idle time is reported: audio still on its
/// way through the device, ring and resampler must not land before the
/// stream's position (the session drops audio it has already passed).
pub(crate) const IDLE_SLACK: u64 = SAMPLE_RATE as u64 * 3 / 10;

/// How often a [`Feed`] looks into its ring.
const POLL: Duration = Duration::from_millis(10);

/// Ring capacity of a real-time source in samples at the device rate:
/// about 5 s at 48 kHz, far more than the capture thread ever lags.
pub(crate) const RING_CAPACITY: usize = 1 << 18;

// --- Downmix -------------------------------------------------------------

/// Frame `frame` of planar (one slice per channel) audio, averaged to mono.
pub(crate) fn mix_planar(channels: &[&[f32]], frame: usize) -> f32 {
    if channels.is_empty() {
        return 0.0;
    }
    channels.iter().map(|c| c[frame]).sum::<f32>() / channels.len() as f32
}

/// Frame `frame` of interleaved audio with `channels` channels, averaged to
/// mono.
pub(crate) fn mix_interleaved(data: &[f32], channels: usize, frame: usize) -> f32 {
    if channels == 0 {
        return 0.0;
    }
    let start = frame * channels;
    data[start..start + channels].iter().sum::<f32>() / channels as f32
}

// --- Ring ----------------------------------------------------------------

/// The shared slots of a [`ring`]. `written` and `read` count samples
/// since creation (wrapping); slot `n % len` holds sample `n`.
struct Slots {
    samples: Box<[AtomicU32]>,
    written: AtomicUsize,
    read: AtomicUsize,
    dropped: AtomicU64,
}

/// The audio thread's end of a [`ring`]. Not `Clone`: one producer only.
pub(crate) struct Producer(Arc<Slots>);

/// The capture thread's end of a [`ring`]. Not `Clone`: one consumer only.
pub(crate) struct Consumer(Arc<Slots>);

/// A lock-free single-producer single-consumer ring of `capacity` samples.
pub(crate) fn ring(capacity: usize) -> (Producer, Consumer) {
    let slots = Arc::new(Slots {
        samples: (0..capacity.max(1)).map(|_| AtomicU32::new(0)).collect(),
        written: AtomicUsize::new(0),
        read: AtomicUsize::new(0),
        dropped: AtomicU64::new(0),
    });
    (Producer(Arc::clone(&slots)), Consumer(slots))
}

impl Producer {
    /// Pushes `n` samples, the `i`-th being `sample(i)`, as far as there is
    /// room; returns how many went in (the rest is counted as dropped).
    /// Real-time safe: no allocation, no lock, no syscall.
    pub(crate) fn push(&self, n: usize, sample: impl Fn(usize) -> f32) -> usize {
        let slots = &*self.0;
        let len = slots.samples.len();
        // Only this producer writes `written`.
        let written = slots.written.load(Ordering::Relaxed);
        // Acquire: the consumer is done with the slots it released.
        let read = slots.read.load(Ordering::Acquire);
        let free = len - written.wrapping_sub(read);
        let take = n.min(free);
        for i in 0..take {
            let slot = written.wrapping_add(i) % len;
            slots.samples[slot].store(sample(i).to_bits(), Ordering::Relaxed);
        }
        // Release: the slots above are visible before the new count.
        slots
            .written
            .store(written.wrapping_add(take), Ordering::Release);
        if take < n {
            slots
                .dropped
                .fetch_add((n - take) as u64, Ordering::Relaxed);
        }
        take
    }
}

impl Consumer {
    /// Appends every sample pushed so far to `out`.
    pub(crate) fn pop_into(&mut self, out: &mut Vec<f32>) {
        let slots = &*self.0;
        let len = slots.samples.len();
        let read = slots.read.load(Ordering::Relaxed);
        let written = slots.written.load(Ordering::Acquire);
        let available = written.wrapping_sub(read);
        out.reserve(available);
        out.extend((0..available).map(|i| {
            f32::from_bits(slots.samples[read.wrapping_add(i) % len].load(Ordering::Relaxed))
        }));
        slots
            .read
            .store(read.wrapping_add(available), Ordering::Release);
    }

    /// Samples dropped on a full ring since the last call.
    pub(crate) fn take_dropped(&mut self) -> u64 {
        self.0.dropped.swap(0, Ordering::Relaxed)
    }
}

// --- Resampler -----------------------------------------------------------

/// Device-rate mono to 16 kHz mono, fed with slices of any length.
pub(crate) struct To16k {
    /// `None` when the device already runs at 16 kHz.
    fft: Option<FftState>,
}

struct FftState {
    fft: Fft<f32>,
    /// Input not yet resampled (less than a chunk).
    pending: Vec<f32>,
    /// Output of one chunk.
    chunk_out: Vec<f32>,
    /// Output samples still to drop: the resampler's startup delay, so the
    /// stream's positions stay aligned with the input.
    skip: usize,
}

/// Input chunk of the FFT resampler: 10 ms at 48 kHz.
const CHUNK: usize = 480;

/// A resampler (or rate) the platform reported that cannot be used.
fn unavailable(detail: impl std::fmt::Display) -> SourceError {
    SourceError::Unavailable(io::Error::other(detail.to_string()))
}

impl To16k {
    pub(crate) fn new(rate_hz: u32) -> Result<Self, SourceError> {
        if rate_hz == 0 {
            return Err(unavailable("the device reports a sample rate of 0 Hz"));
        }
        if rate_hz as usize == SAMPLE_RATE {
            return Ok(Self { fft: None });
        }
        let fft = Fft::new(rate_hz as usize, SAMPLE_RATE, CHUNK, 1, FixedSync::Input)
            .map_err(|e| unavailable(format!("cannot resample {rate_hz} Hz: {e}")))?;
        Ok(Self {
            fft: Some(FftState {
                pending: Vec::with_capacity(fft.input_frames_max() * 2),
                chunk_out: vec![0.0; fft.output_frames_max()],
                skip: fft.output_delay(),
                fft,
            }),
        })
    }

    /// Resamples `input` and appends what is ready to `out`.
    pub(crate) fn process(&mut self, input: &[f32], out: &mut Vec<f32>) -> Result<(), SourceError> {
        let Some(state) = &mut self.fft else {
            out.extend_from_slice(input);
            return Ok(());
        };
        state.pending.extend_from_slice(input);
        let mut used = 0;
        loop {
            let need = state.fft.input_frames_next();
            if state.pending.len() - used < need {
                break;
            }
            let chunk = &state.pending[used..used + need];
            let frames_out = state.chunk_out.len();
            let adapter_in = InterleavedSlice::new(chunk, 1, need).map_err(unavailable)?;
            let mut adapter_out = InterleavedSlice::new_mut(&mut state.chunk_out, 1, frames_out)
                .map_err(unavailable)?;
            let (consumed, produced) = state
                .fft
                .process_into_buffer(&adapter_in, &mut adapter_out, None)
                .map_err(unavailable)?;
            used += consumed;
            let skipped = state.skip.min(produced);
            state.skip -= skipped;
            out.extend_from_slice(&state.chunk_out[skipped..produced]);
        }
        state.pending.drain(..used);
        Ok(())
    }
}

// --- Time line -----------------------------------------------------------

/// A stream's position in 16 kHz samples since the session's origin.
#[derive(Debug, Default)]
pub(crate) struct Timeline {
    position: u64,
}

impl Timeline {
    #[cfg(test)]
    pub(crate) fn position(&self) -> u64 {
        self.position
    }

    /// The position of `n` samples that follow on; moves past them.
    pub(crate) fn deliver(&mut self, n: usize) -> u64 {
        let t0 = self.position;
        self.position += n as u64;
        t0
    }

    /// Nothing arrived: catches up with `clock` (samples since the origin)
    /// less [`IDLE_SLACK`], never moving back; returns the position.
    pub(crate) fn idle(&mut self, clock: u64) -> u64 {
        self.position = self.position.max(clock.saturating_sub(IDLE_SLACK));
        self.position
    }
}

/// Wall-clock time from `origin` to `now` in 16 kHz samples (0 before it).
pub(crate) fn clock_samples(origin: Instant, now: Instant) -> u64 {
    let elapsed = now.saturating_duration_since(origin);
    (elapsed.as_micros() * SAMPLE_RATE as u128 / 1_000_000) as u64
}

// --- Feed ----------------------------------------------------------------

/// One run of a device (until it is rebuilt): its ring and resampler, and
/// when it started, which is where its audio belongs on the time line.
pub(crate) struct Generation {
    consumer: Consumer,
    resampler: To16k,
    started: Instant,
}

impl Generation {
    /// A run starting now: create it with the ring, before the device
    /// starts filling it.
    pub(crate) fn new(consumer: Consumer, rate_hz: u32) -> Result<Self, SourceError> {
        Self::starting_at(consumer, rate_hz, Instant::now())
    }

    pub(crate) fn starting_at(
        consumer: Consumer,
        rate_hz: u32,
        started: Instant,
    ) -> Result<Self, SourceError> {
        Ok(Self {
            consumer,
            resampler: To16k::new(rate_hz)?,
            started,
        })
    }
}

/// The capture-thread side of a real-time source: drains the current
/// generation's ring, resamples, and keeps the stream's time line.
pub(crate) struct Feed {
    origin: Instant,
    timeline: Timeline,
    current: Option<Generation>,
    /// Device-rate samples of one poll.
    scratch: Vec<f32>,
}

impl Feed {
    /// A feed whose stream time starts at `origin` (the session's start,
    /// shared by both streams so their positions compare).
    pub(crate) fn new(origin: Instant) -> Self {
        Self {
            origin,
            timeline: Timeline::default(),
            current: None,
            scratch: Vec::with_capacity(RING_CAPACITY),
        }
    }

    /// Continues with a new device run. Whatever the old ring still held is
    /// dropped (it was torn down; the gap is fine); the new run's audio
    /// starts where the run started on the time line (less the idle slack),
    /// however late the first read comes, and never before the stream's
    /// current position.
    pub(crate) fn switch(&mut self, generation: Generation) {
        self.detach();
        self.timeline
            .idle(clock_samples(self.origin, generation.started));
        self.current = Some(generation);
    }

    /// Stops reading the current generation (it is being torn down).
    pub(crate) fn detach(&mut self) {
        self.current = None;
    }

    /// The next frames: at least [`BATCH`] samples, or what arrived within
    /// `max_wait`, or, if nothing did, empty frames at the idle position.
    pub(crate) fn next(&mut self, max_wait: Duration) -> Result<Frames, SourceError> {
        let deadline = Instant::now() + max_wait;
        let mut samples = Vec::with_capacity(BATCH * 2);
        loop {
            if let Some(generation) = &mut self.current {
                self.scratch.clear();
                generation.consumer.pop_into(&mut self.scratch);
                let dropped = generation.consumer.take_dropped();
                if dropped > 0 {
                    warn!("audio ring overflowed; dropped {dropped} samples");
                }
                generation.resampler.process(&self.scratch, &mut samples)?;
            }
            let now = Instant::now();
            if samples.len() >= BATCH || now >= deadline {
                break;
            }
            thread::sleep(POLL.min(deadline - now));
        }
        let t0_samples = if samples.is_empty() {
            self.timeline
                .idle(clock_samples(self.origin, Instant::now()))
        } else {
            self.timeline.deliver(samples.len())
        };
        Ok(Frames {
            t0_samples,
            samples,
        })
    }
}

// --- Worker --------------------------------------------------------------

/// A thread that owns platform audio objects (see "Platform threads").
pub(crate) struct Worker {
    name: String,
    handle: Option<JoinHandle<()>>,
    /// Gets a message (or disconnects, on a panic) when the body is done.
    done: Receiver<()>,
}

impl Worker {
    /// Runs `body` on a new thread called `name`.
    pub(crate) fn spawn(name: &str, body: impl FnOnce() + Send + 'static) -> io::Result<Self> {
        let (done_tx, done) = mpsc::sync_channel(1);
        let handle = thread::Builder::new()
            .name(name.to_owned())
            .spawn(move || {
                body();
                let _ = done_tx.send(());
            })?;
        Ok(Self {
            name: name.to_owned(),
            handle: Some(handle),
            done,
        })
    }

    /// Waits up to `wait` for the body to end (the caller told it to) and
    /// joins it; past that, leaves the thread to end on its own (it then
    /// still tears its objects down, or the process exit does). Returns
    /// whether it ended in time.
    pub(crate) fn finish(&mut self, wait: Duration) -> bool {
        let Some(handle) = self.handle.take() else {
            return true;
        };
        match self.done.recv_timeout(wait) {
            Ok(()) | Err(RecvTimeoutError::Disconnected) => {
                if handle.join().is_err() {
                    warn!("the {} thread panicked", self.name);
                }
                true
            }
            Err(RecvTimeoutError::Timeout) => {
                warn!(
                    "the {} thread did not end within {} ms; leaving it",
                    self.name,
                    wait.as_millis()
                );
                false
            }
        }
    }
}

#[cfg(test)]
mod tests;
