//! The microphone (*Me*) through AVAudioEngine.
//!
//! The engine lives on its own thread ("mic-engine"), which owns every
//! Objective-C object (none of them is `Send`); [`MicSource`] only holds
//! the channel the thread hands each engine run's ring through. A tap on
//! the input node's bus 0, in the node's own output format (voice
//! processing gives it an unusual channel layout; SDD Implementation
//! Gotchas), downmixes each buffer into the lock-free ring (see
//! [`super::live`]); the capture thread resamples to 16 kHz.
//!
//! With echo cancellation, voice processing is enabled on the input node and
//! other-audio ducking set to its minimum (macOS 14+), so a call's audio is
//! not turned down. `AVAudioEngineConfigurationChangeNotification` (default
//! input or output changed, device gone) makes the thread build a new engine;
//! the stream's time line goes on, the gap is silence.
//!
//! Permission: [`MicSource::open`] checks `AVAudioApplication`'s record
//! permission first and asks if it was never asked; a denial is
//! [`MicError::Denied`], which the factory turns into `MIC_DENIED` before
//! `started`.

use std::io;
use std::ptr::NonNull;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender, SyncSender, TryRecvError};
use std::time::{Duration, Instant};

use block2::RcBlock;
use log::{info, warn};
use notey_recorder_protocol::Stream;
use objc2::rc::Retained;
use objc2::runtime::{AnyObject, Bool, NSObjectProtocol, ProtocolObject};
use objc2_avf_audio::{
    AVAudioApplication, AVAudioApplicationRecordPermission, AVAudioEngine,
    AVAudioEngineConfigurationChangeNotification, AVAudioInputNode, AVAudioPCMBuffer, AVAudioTime,
    AVAudioVoiceProcessingOtherAudioDuckingConfiguration,
    AVAudioVoiceProcessingOtherAudioDuckingLevel,
};
use objc2_foundation::{NSNotification, NSNotificationCenter};

use super::live::{
    Feed, Generation, Producer, RING_CAPACITY, Worker, mix_interleaved, mix_planar, ring,
};
use super::{AudioSource, Frames, SourceError};

/// How long one `next_frames` call waits for audio.
const MAX_WAIT: Duration = Duration::from_millis(100);

/// How long `open` waits for the user to answer the microphone prompt.
const PERMISSION_WAIT: Duration = Duration::from_secs(60);

/// How long the engine thread waits before trying again when a new engine
/// cannot start (e.g. no input device for the moment).
const RETRY_AFTER: Duration = Duration::from_secs(1);

/// How long `open` waits for the first engine to start.
const START_WAIT: Duration = Duration::from_secs(10);

/// How long dropping the source waits for the engine to stop.
const STOP_WAIT: Duration = Duration::from_secs(2);

/// Tap buffer size requested from AVAudioEngine (a hint): 100 ms at 48 kHz.
const TAP_FRAMES: u32 = 4800;

/// Planar channels the tap mixes at most.
const MAX_CHANNELS: usize = 16;

/// Why the microphone cannot be opened.
#[derive(Debug, thiserror::Error)]
pub enum MicError {
    /// The user denied (or never answered) the microphone permission.
    #[error("{0}")]
    Denied(String),
    /// No usable input device, or the engine would not start.
    #[error("{0}")]
    Unavailable(String),
}

/// The *Me* stream: the default input device.
pub struct MicSource {
    feed: Feed,
    /// Each engine run's ring, from the engine thread.
    generations: Receiver<Generation>,
    /// Dropping it stops the engine thread.
    stop: Option<Sender<()>>,
    worker: Worker,
}

impl MicSource {
    /// Checks (or asks for) the permission and starts the engine; the
    /// stream's time starts at `origin`.
    pub fn open(echo_cancellation: bool, origin: Instant) -> Result<Self, MicError> {
        check_permission()?;
        let (generation_tx, generations) = mpsc::channel();
        let (stop, stop_rx) = mpsc::channel();
        let (ready_tx, ready) = mpsc::sync_channel(1);
        let mut worker = Worker::spawn("mic-engine", move || {
            engine_thread(echo_cancellation, &generation_tx, ready_tx, &stop_rx);
        })
        .map_err(|e| MicError::Unavailable(format!("cannot start the microphone thread: {e}")))?;
        let failed = match ready.recv_timeout(START_WAIT) {
            Ok(Ok(())) => {
                return Ok(Self {
                    feed: Feed::new(origin),
                    generations,
                    stop: Some(stop),
                    worker,
                });
            }
            Ok(Err(e)) => e,
            Err(RecvTimeoutError::Timeout) => MicError::Unavailable(format!(
                "the microphone did not start within {} s",
                START_WAIT.as_secs()
            )),
            Err(RecvTimeoutError::Disconnected) => {
                MicError::Unavailable("the microphone thread ended during start".to_owned())
            }
        };
        drop(stop);
        worker.finish(STOP_WAIT);
        Err(failed)
    }
}

impl AudioSource for MicSource {
    fn stream(&self) -> Stream {
        Stream::Me
    }

    fn next_frames(&mut self) -> Result<Option<Frames>, SourceError> {
        loop {
            match self.generations.try_recv() {
                Ok(generation) => self.feed.switch(generation),
                Err(TryRecvError::Empty) => break,
                Err(TryRecvError::Disconnected) => {
                    return Err(SourceError::Unavailable(io::Error::other(
                        "the microphone thread ended",
                    )));
                }
            }
        }
        self.feed.next(MAX_WAIT).map(Some)
    }
}

impl Drop for MicSource {
    fn drop(&mut self) {
        self.stop = None;
        self.worker.finish(STOP_WAIT);
    }
}

/// The record permission, asking the user if they were never asked.
fn check_permission() -> Result<(), MicError> {
    let denied = || {
        MicError::Denied(
            "microphone access denied; allow Notey under System Settings › Privacy & Security › Microphone"
                .to_owned(),
        )
    };
    // SAFETY: the shared instance and its permission getter have no
    // preconditions.
    let permission = unsafe { AVAudioApplication::sharedInstance().recordPermission() };
    if permission == AVAudioApplicationRecordPermission::Granted {
        return Ok(());
    }
    if permission == AVAudioApplicationRecordPermission::Denied {
        return Err(denied());
    }
    info!("asking for microphone permission");
    let (tx, rx) = mpsc::sync_channel(1);
    let answer = RcBlock::new(move |granted: Bool| {
        let _ = tx.try_send(granted.as_bool());
    });
    // SAFETY: the block is a valid `void (^)(BOOL)`; AVFAudio copies it.
    unsafe { AVAudioApplication::requestRecordPermissionWithCompletionHandler(&answer) };
    match rx.recv_timeout(PERMISSION_WAIT) {
        Ok(true) => Ok(()),
        Ok(false) => Err(denied()),
        Err(_) => Err(MicError::Denied(format!(
            "no answer to the microphone permission prompt within {} s",
            PERMISSION_WAIT.as_secs()
        ))),
    }
}

/// The engine thread: runs engines until `stop` is dropped, a new one after
/// each configuration change. Reports the first start on `ready`.
fn engine_thread(
    echo_cancellation: bool,
    generations: &Sender<Generation>,
    ready: SyncSender<Result<(), MicError>>,
    stop: &Receiver<()>,
) {
    let mut ready = Some(ready);
    loop {
        let changed = Arc::new(AtomicBool::new(false));
        match Engine::start(echo_cancellation, &changed) {
            Ok((engine, generation)) => {
                if let Some(ready) = ready.take() {
                    let _ = ready.send(Ok(()));
                }
                if generations.send(generation).is_err() {
                    return;
                }
                loop {
                    match stop.recv_timeout(Duration::from_millis(100)) {
                        Err(RecvTimeoutError::Timeout) => {}
                        Ok(()) | Err(RecvTimeoutError::Disconnected) => return,
                    }
                    if changed.load(Ordering::Acquire) {
                        info!("audio configuration changed; rebuilding the microphone engine");
                        break;
                    }
                }
                drop(engine);
            }
            Err(e) => {
                if let Some(ready) = ready.take() {
                    let _ = ready.send(Err(e));
                    return;
                }
                warn!("microphone engine did not start, retrying: {e}");
                match stop.recv_timeout(RETRY_AFTER) {
                    Err(RecvTimeoutError::Timeout) => {}
                    Ok(()) | Err(RecvTimeoutError::Disconnected) => return,
                }
            }
        }
    }
}

/// One running AVAudioEngine with its tap and notification observer;
/// dropping it stops everything.
struct Engine {
    engine: Retained<AVAudioEngine>,
    input: Retained<AVAudioInputNode>,
    observer: Retained<ProtocolObject<dyn NSObjectProtocol>>,
}

impl Engine {
    fn start(
        echo_cancellation: bool,
        changed: &Arc<AtomicBool>,
    ) -> Result<(Self, Generation), MicError> {
        let unavailable =
            |what: &str, detail: String| MicError::Unavailable(format!("{what}: {detail}"));
        // SAFETY: a fresh engine; its input node getter has no
        // preconditions (it creates the node on first use).
        let engine = unsafe { AVAudioEngine::new() };
        // SAFETY: as above.
        let input = unsafe { engine.inputNode() };
        if echo_cancellation {
            // SAFETY: the engine is stopped, as voice processing requires.
            unsafe { input.setVoiceProcessingEnabled_error(true) }.map_err(|e| {
                unavailable(
                    "enabling voice processing",
                    e.localizedDescription().to_string(),
                )
            })?;
            let ducking = AVAudioVoiceProcessingOtherAudioDuckingConfiguration {
                enableAdvancedDucking: Bool::NO,
                duckingLevel: AVAudioVoiceProcessingOtherAudioDuckingLevel::Min,
            };
            // SAFETY: a plain setter (macOS 14+) on the voice-processing
            // input node.
            unsafe { input.setVoiceProcessingOtherAudioDuckingConfiguration(ducking) };
        }
        // SAFETY: bus 0 exists on the input node.
        let format = unsafe { input.outputFormatForBus(0) };
        // SAFETY: plain getters.
        let (rate, channels, interleaved) = unsafe {
            (
                format.sampleRate(),
                format.channelCount(),
                format.isInterleaved(),
            )
        };
        if rate <= 0.0 || channels == 0 {
            return Err(MicError::Unavailable(format!(
                "no usable input device ({channels} channels at {rate} Hz)"
            )));
        }
        info!(
            "microphone: {rate} Hz, {channels} channel(s){}, voice processing {}",
            if interleaved { " interleaved" } else { "" },
            if echo_cancellation { "on" } else { "off" }
        );
        let (producer, consumer) = ring(RING_CAPACITY);
        let generation = Generation::new(consumer, rate.round() as u32)
            .map_err(|e| MicError::Unavailable(e.to_string()))?;
        let tap = RcBlock::new(
            move |buffer: NonNull<AVAudioPCMBuffer>, _when: NonNull<AVAudioTime>| {
                // SAFETY: AVAudioEngine passes a valid buffer for the duration
                // of the call.
                push_buffer(&producer, unsafe { buffer.as_ref() });
            },
        );
        // SAFETY: bus 0 exists; the format is the node's own output format;
        // the block matches AVAudioNodeTapBlock and is copied by the node.
        unsafe {
            input.installTapOnBus_bufferSize_format_block(
                0,
                TAP_FRAMES,
                Some(&format),
                RcBlock::as_ptr(&tap),
            );
        }
        let flag = Arc::clone(changed);
        let on_change = RcBlock::new(move |_note: NonNull<NSNotification>| {
            flag.store(true, Ordering::Release);
        });
        // SAFETY: the notification name is an immutable framework constant;
        // the observer is removed in `drop`; the block is copied by the
        // notification center and only sets an atomic flag.
        let observer = unsafe {
            NSNotificationCenter::defaultCenter().addObserverForName_object_queue_usingBlock(
                Some(AVAudioEngineConfigurationChangeNotification),
                Some(engine.as_ref() as &AnyObject),
                None,
                &on_change,
            )
        };
        let running = Self {
            engine,
            input,
            observer,
        };
        // SAFETY: a configured engine; `prepare` and `start` have no other
        // preconditions.
        unsafe { running.engine.prepare() };
        // SAFETY: as above.
        if let Err(e) = unsafe { running.engine.startAndReturnError() } {
            let detail = e.localizedDescription().to_string();
            // SAFETY: as in `check_permission`.
            let permission = unsafe { AVAudioApplication::sharedInstance().recordPermission() };
            return Err(
                if permission == AVAudioApplicationRecordPermission::Denied {
                    MicError::Denied(format!("microphone access denied: {detail}"))
                } else {
                    unavailable("starting the audio engine", detail)
                },
            );
        }
        Ok((running, generation))
    }
}

impl Drop for Engine {
    fn drop(&mut self) {
        // SAFETY: the observer was added in `start`; removing the tap on the
        // bus it was installed on and stopping the engine have no other
        // preconditions.
        unsafe {
            NSNotificationCenter::defaultCenter()
                .removeObserver(AsRef::<AnyObject>::as_ref(&*self.observer));
            self.input.removeTapOnBus(0);
            self.engine.stop();
        }
    }
}

/// Downmixes one tap buffer into the ring.
fn push_buffer(producer: &Producer, buffer: &AVAudioPCMBuffer) {
    // SAFETY: plain getters on a valid buffer.
    let (data, frames, stride, format) = unsafe {
        (
            buffer.floatChannelData(),
            buffer.frameLength() as usize,
            buffer.stride(),
            buffer.format(),
        )
    };
    if data.is_null() || frames == 0 {
        return;
    }
    // SAFETY: plain getters on the buffer's format.
    let (channels, interleaved) =
        unsafe { (format.channelCount() as usize, format.isInterleaved()) };
    if interleaved {
        // SAFETY: an interleaved float buffer has one data pointer holding
        // `frameLength * stride` samples.
        let samples = unsafe { std::slice::from_raw_parts((*data).as_ptr(), frames * stride) };
        producer.push(frames, |i| mix_interleaved(samples, stride, i));
    } else {
        let mut planes: [&[f32]; MAX_CHANNELS] = [&[]; MAX_CHANNELS];
        let count = channels.min(MAX_CHANNELS);
        for (c, plane) in planes.iter_mut().enumerate().take(count) {
            // SAFETY: a non-interleaved float buffer has `channelCount` data
            // pointers, each holding `frameLength` samples, valid for the
            // duration of the tap call.
            *plane = unsafe { std::slice::from_raw_parts((*data.add(c)).as_ptr(), frames) };
        }
        let planes = &planes[..count];
        producer.push(frames, |i| mix_planar(planes, i));
    }
}
