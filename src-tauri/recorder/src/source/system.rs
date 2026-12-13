//! System audio (*Them*) through a Core Audio process tap (macOS 14.2+).
//!
//! The sequence follows insidegui/AudioCap: the pids to leave out (Notey's,
//! from `start`, and the sidecar's own) become process objects
//! (`kAudioHardwarePropertyTranslatePIDToProcessObject`); a private
//! `CATapDescription` taps the stereo mix of every other process; a private
//! aggregate device on the default output device carries the tap; an IO proc
//! on it receives the tap's audio in the format `kAudioTapPropertyFormat`
//! reports. Teardown runs in the opposite order: stop and destroy the IO
//! proc, destroy the aggregate device, then the tap (SDD Implementation
//! Gotchas).
//!
//! The IO proc runs on a real-time thread: it only downmixes into the
//! lock-free ring (see [`super::live`]); resampling happens on the capture
//! thread. A change of the default output device (a listener on
//! `kAudioHardwarePropertyDefaultOutputDevice`) rebuilds tap and aggregate,
//! keeping the stream's time line; so does [`AudioSource::rebuild`], and so
//! does an excluded pid that had no process object when the tap was made
//! gaining one (a listener on `kAudioHardwarePropertyProcessObjectList`),
//! so Notey is excluded even if it first plays audio mid-session.
//!
//! Without the "Screen & System Audio Recording" permission the tap simply
//! delivers zeros; the session's [`ZeroWatch`](super::ZeroWatch) deals with
//! that. While no process plays anything, macOS (seen on 27) does not run
//! the aggregate device at all: the IO proc is not called and the stream
//! reports idle time, which the session also counts as zeros.
//!
//! The tap lives on its own thread: on a first use, creating (and tearing
//! down) the tap blocks inside coreaudiod until the user answers the
//! system-audio permission prompt (seen on macOS 27), and the protocol and
//! capture threads must not block with it.

use std::ffi::{CStr, c_void};
use std::io;
use std::mem::{MaybeUninit, size_of};
use std::ptr::NonNull;
use std::sync::Arc;
use std::sync::Once;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender, SyncSender, TryRecvError};
use std::thread;
use std::time::{Duration, Instant};

use log::{info, warn};
use notey_recorder_protocol::Stream;
use objc2::AllocAnyThread;
use objc2::rc::Retained;
use objc2::runtime::AnyObject;
use objc2_core_audio::{
    AudioDeviceCreateIOProcID, AudioDeviceDestroyIOProcID, AudioDeviceIOProcID, AudioDeviceStart,
    AudioDeviceStop, AudioHardwareCreateAggregateDevice, AudioHardwareCreateProcessTap,
    AudioHardwareDestroyAggregateDevice, AudioHardwareDestroyProcessTap,
    AudioObjectAddPropertyListener, AudioObjectGetPropertyData, AudioObjectID,
    AudioObjectPropertyAddress, AudioObjectRemovePropertyListener, AudioObjectSetPropertyData,
    CATapDescription, CATapMuteBehavior, kAudioAggregateDeviceIsPrivateKey,
    kAudioAggregateDeviceIsStackedKey, kAudioAggregateDeviceMainSubDeviceKey,
    kAudioAggregateDeviceNameKey, kAudioAggregateDeviceSubDeviceListKey,
    kAudioAggregateDeviceTapAutoStartKey, kAudioAggregateDeviceTapListKey,
    kAudioAggregateDeviceUIDKey, kAudioDevicePropertyDeviceUID,
    kAudioHardwarePropertyDefaultOutputDevice, kAudioHardwarePropertyProcessObjectList,
    kAudioHardwarePropertyTranslatePIDToProcessObject, kAudioObjectPropertyElementMain,
    kAudioObjectPropertyScopeGlobal, kAudioObjectSystemObject, kAudioObjectUnknown,
    kAudioSubDeviceUIDKey, kAudioSubTapDriftCompensationKey, kAudioSubTapUIDKey,
    kAudioTapPropertyFormat,
};
use objc2_core_audio_types::{
    AudioBuffer, AudioBufferList, AudioStreamBasicDescription, AudioTimeStamp,
    kAudioFormatFlagIsFloat, kAudioFormatFlagIsNonInterleaved, kAudioFormatLinearPCM,
};
use objc2_foundation::{NSArray, NSDictionary, NSNumber, NSString, NSUUID};

use super::live::{
    Feed, Generation, Producer, RING_CAPACITY, Worker, mix_interleaved, mix_planar, ring,
};
use super::{AudioSource, Frames, SourceError};

/// How long one `next_frames` call waits for audio.
const MAX_WAIT: Duration = Duration::from_millis(100);

/// How long a default-output change may keep failing to rebuild (e.g.
/// Bluetooth headphones still connecting) before the stream ends.
const REBUILD_GRACE: Duration = Duration::from_secs(10);

/// How long `open` waits for the first tap before going on without it.
const OPEN_WAIT: Duration = Duration::from_secs(3);

/// How long `rebuild` waits for the tap thread.
const REBUILD_WAIT: Duration = Duration::from_secs(5);

/// How long dropping the source waits for the tap's teardown.
const STOP_WAIT: Duration = Duration::from_secs(2);

/// Planar channels the IO proc mixes at most (a stereo tap has two).
const MAX_CHANNELS: usize = 16;

/// Core Audio's status code, shown as its four characters when printable.
fn os_error(what: &str, status: i32) -> SourceError {
    let bytes = status.to_be_bytes();
    let code = if bytes.iter().all(|b| b.is_ascii_graphic()) {
        format!("'{}'", String::from_utf8_lossy(&bytes))
    } else {
        status.to_string()
    };
    SourceError::Unavailable(io::Error::other(format!("{what} failed: OSStatus {code}")))
}

fn check(what: &str, status: i32) -> Result<(), SourceError> {
    if status == 0 {
        Ok(())
    } else {
        Err(os_error(what, status))
    }
}

fn global(selector: u32) -> AudioObjectPropertyAddress {
    AudioObjectPropertyAddress {
        mSelector: selector,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain,
    }
}

/// The system object (the HAL itself).
const SYSTEM: AudioObjectID = kAudioObjectSystemObject as AudioObjectID;

/// `kAudioHardwarePropertyRunLoop` ('rnlp'; in the crate's deprecated
/// feature, so spelled out here).
const HARDWARE_PROPERTY_RUN_LOOP: u32 = u32::from_be_bytes(*b"rnlp");

/// Makes the HAL deliver its notifications on a thread of its own instead
/// of the main run loop, which this process never runs (its main thread
/// runs the protocol loop). Without it, a tap's aggregate device starts
/// but its IO proc is never called.
fn hal_notifications_on_own_thread() -> Result<(), SourceError> {
    let address = global(HARDWARE_PROPERTY_RUN_LOOP);
    let run_loop: *const c_void = std::ptr::null();
    // SAFETY: the property is a CFRunLoopRef; NULL is the documented value
    // for "the HAL's own thread". All pointers are live locals.
    let status = unsafe {
        AudioObjectSetPropertyData(
            SYSTEM,
            NonNull::from(&address),
            0,
            std::ptr::null(),
            size_of::<*const c_void>() as u32,
            NonNull::from(&run_loop).cast(),
        )
    };
    check("moving HAL notifications off the main run loop", status)
}

/// [`hal_notifications_on_own_thread`] once per process, before the first
/// capture (the factory calls it before opening the microphone; the tap
/// thread calls it too, for a `SystemSource` opened on its own).
pub fn prepare_hal() {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        if let Err(e) = hal_notifications_on_own_thread() {
            warn!("{e}");
        }
    });
}

/// Reads property `selector` of `object`, with an optional qualifier.
///
/// # Safety
///
/// `T` must be the property's value type (plain data, any bit pattern the
/// HAL writes is valid), and `Q` the qualifier type the property expects.
unsafe fn property<T, Q>(
    object: AudioObjectID,
    selector: u32,
    qualifier: Option<&Q>,
    what: &str,
) -> Result<T, SourceError> {
    let address = global(selector);
    let mut value = MaybeUninit::<T>::uninit();
    let mut size = size_of::<T>() as u32;
    let (q_size, q_ptr) = match qualifier {
        Some(q) => (
            size_of::<Q>() as u32,
            std::ptr::from_ref(q).cast::<c_void>(),
        ),
        None => (0, std::ptr::null()),
    };
    // SAFETY: every pointer is valid for the call: the address and size
    // live on this stack frame, `value` has room for `size` bytes, the
    // qualifier (if any) is a live reference of `q_size` bytes.
    let status = unsafe {
        AudioObjectGetPropertyData(
            object,
            NonNull::from(&address),
            q_size,
            q_ptr,
            NonNull::from(&mut size),
            NonNull::from(&mut value).cast(),
        )
    };
    check(what, status)?;
    if size as usize != size_of::<T>() {
        return Err(SourceError::Unavailable(io::Error::other(format!(
            "{what}: the HAL returned {size} bytes, expected {}",
            size_of::<T>()
        ))));
    }
    // SAFETY: the HAL filled all `size_of::<T>()` bytes (checked above), and
    // the caller guarantees `T` is the property's plain-data type.
    Ok(unsafe { value.assume_init() })
}

/// The process object of `pid`, if the process has one (a process gets it
/// once it uses audio).
fn process_object(pid: u32) -> Result<Option<AudioObjectID>, SourceError> {
    let pid = pid as libc::pid_t;
    // SAFETY: the property is an AudioObjectID, qualified by a pid_t.
    let object: AudioObjectID = unsafe {
        property(
            SYSTEM,
            kAudioHardwarePropertyTranslatePIDToProcessObject,
            Some(&pid),
            "translating a pid to its process object",
        )
    }?;
    Ok((object != kAudioObjectUnknown).then_some(object))
}

/// The UID of the default output device, if there is one.
fn default_output_uid() -> Result<Option<Retained<NSString>>, SourceError> {
    // SAFETY: the property is an AudioObjectID, without qualifier.
    let device: AudioObjectID = unsafe {
        property::<_, ()>(
            SYSTEM,
            kAudioHardwarePropertyDefaultOutputDevice,
            None,
            "reading the default output device",
        )
    }?;
    if device == kAudioObjectUnknown {
        return Ok(None);
    }
    // SAFETY: the property is a CFStringRef, without qualifier.
    let uid: *mut NSString = unsafe {
        property::<_, ()>(
            device,
            kAudioDevicePropertyDeviceUID,
            None,
            "reading the output device's UID",
        )
    }?;
    // SAFETY: the HAL hands out a +1 retained CFString (the caller releases
    // it), toll-free bridged to NSString; `from_raw` takes over that
    // reference (or yields `None` for null).
    Ok(unsafe { Retained::from_raw(uid) })
}

fn key(name: &CStr) -> Retained<NSString> {
    NSString::from_str(&name.to_string_lossy())
}

fn yes() -> Retained<AnyObject> {
    NSNumber::numberWithBool(true).into()
}

fn no() -> Retained<AnyObject> {
    NSNumber::numberWithBool(false).into()
}

fn dictionary(
    entries: Vec<(&CStr, Retained<AnyObject>)>,
) -> Retained<NSDictionary<NSString, AnyObject>> {
    let (keys, values): (Vec<_>, Vec<_>) = entries.into_iter().map(|(k, v)| (key(k), v)).unzip();
    let keys: Vec<&NSString> = keys.iter().map(|k| &**k).collect();
    NSDictionary::from_retained_objects(&keys, &values)
}

/// What the IO proc needs: the ring and the tap's layout. Shared with the
/// HAL's IO thread through a pointer; [`Tap`] keeps it alive until the IO
/// proc is destroyed.
struct TapClient {
    producer: Producer,
    channels: usize,
    interleaved: bool,
}

/// The IO proc: downmixes the tap's input into the ring. Real-time thread:
/// no allocation, no lock.
unsafe extern "C-unwind" fn io_proc(
    _device: AudioObjectID,
    _now: NonNull<AudioTimeStamp>,
    input: NonNull<AudioBufferList>,
    _input_time: NonNull<AudioTimeStamp>,
    _output: NonNull<AudioBufferList>,
    _output_time: NonNull<AudioTimeStamp>,
    client: *mut c_void,
) -> i32 {
    // SAFETY: `client` is the `TapClient` registered with this IO proc;
    // `Tap` keeps it alive until after `AudioDeviceDestroyIOProcID`.
    let client = unsafe { &*client.cast::<TapClient>() };
    // SAFETY: the HAL passes a valid buffer list for the duration of the
    // call.
    let list = unsafe { input.as_ref() };
    // SAFETY: `mBuffers` is a C flexible array member holding
    // `mNumberBuffers` buffers.
    let buffers: &[AudioBuffer] =
        unsafe { std::slice::from_raw_parts(list.mBuffers.as_ptr(), list.mNumberBuffers as usize) };
    let data = |buffer: &AudioBuffer| -> &[f32] {
        if buffer.mData.is_null() {
            return &[];
        }
        // SAFETY: a non-null `mData` holds `mDataByteSize` bytes of the
        // tap's 32-bit float samples (format checked in `Tap::create`),
        // valid for the duration of the call.
        unsafe {
            std::slice::from_raw_parts(
                buffer.mData.cast::<f32>(),
                buffer.mDataByteSize as usize / size_of::<f32>(),
            )
        }
    };
    if client.interleaved {
        if let Some(buffer) = buffers.first() {
            let samples = data(buffer);
            let channels = (buffer.mNumberChannels as usize).max(1);
            client.producer.push(samples.len() / channels, |i| {
                mix_interleaved(samples, channels, i)
            });
        }
    } else {
        let mut planes: [&[f32]; MAX_CHANNELS] = [&[]; MAX_CHANNELS];
        let count = buffers.len().min(client.channels).min(MAX_CHANNELS);
        for (plane, buffer) in planes.iter_mut().zip(&buffers[..count]) {
            *plane = data(buffer);
        }
        let planes = &planes[..count];
        let frames = planes.iter().map(|p| p.len()).min().unwrap_or(0);
        client.producer.push(frames, |i| mix_planar(planes, i));
    }
    0
}

/// A running tap: the tap, its private aggregate device and the IO proc.
/// Dropping it tears them down in the order Core Audio needs.
struct Tap {
    /// Pids to exclude that had no process object when the tap was made.
    missing: Vec<u32>,
    tap: AudioObjectID,
    aggregate: AudioObjectID,
    proc_id: AudioDeviceIOProcID,
    started: bool,
    /// Read by the IO proc until it is destroyed (in `drop`).
    client: Option<Arc<TapClient>>,
}

impl Tap {
    /// Creates and starts a tap on everything but `exclude_pids`; returns
    /// it with its ring and the tap's sample rate.
    fn create(exclude_pids: &[u32]) -> Result<(Self, Generation), SourceError> {
        let mut excluded = Vec::new();
        let mut missing = Vec::new();
        for &pid in exclude_pids {
            match process_object(pid)? {
                Some(object) => excluded.push(NSNumber::numberWithUnsignedInt(object)),
                None => {
                    info!("pid {pid} has no audio process object yet; excluded once it has one");
                    missing.push(pid);
                }
            }
        }
        let excluded = NSArray::from_retained_slice(&excluded);
        // SAFETY: a freshly allocated description initialised with an array
        // of NSNumbers holding process object IDs, as the initialiser
        // expects.
        let description = unsafe {
            CATapDescription::initStereoGlobalTapButExcludeProcesses(
                CATapDescription::alloc(),
                &excluded,
            )
        };
        // The aggregate device refers to the tap by this UUID; set it
        // explicitly, as AudioCap does, rather than relying on a default.
        let uuid = NSUUID::new();
        // SAFETY: plain property setters on a description we own.
        unsafe {
            description.setUUID(&uuid);
            description.setName(&NSString::from_str("Notey transcription"));
            description.setPrivate(true);
            description.setMuteBehavior(CATapMuteBehavior::Unmuted);
        }
        let mut tap = Self {
            missing,
            tap: kAudioObjectUnknown,
            aggregate: kAudioObjectUnknown,
            proc_id: None,
            started: false,
            client: None,
        };
        // SAFETY: a valid description and a pointer to a live AudioObjectID.
        let status = unsafe { AudioHardwareCreateProcessTap(Some(&description), &raw mut tap.tap) };
        check("creating the process tap", status)?;
        let tap_uid = uuid.UUIDString();

        let mut aggregate: Vec<(&CStr, Retained<AnyObject>)> = vec![
            (
                kAudioAggregateDeviceNameKey,
                NSString::from_str("Notey transcription").into(),
            ),
            (
                kAudioAggregateDeviceUIDKey,
                NSString::from_str(&format!("notey-transcription-{tap_uid}")).into(),
            ),
            (kAudioAggregateDeviceIsPrivateKey, yes()),
            (kAudioAggregateDeviceIsStackedKey, no()),
            (kAudioAggregateDeviceTapAutoStartKey, yes()),
            (
                kAudioAggregateDeviceTapListKey,
                NSArray::from_retained_slice(&[dictionary(vec![
                    (kAudioSubTapDriftCompensationKey, yes()),
                    (kAudioSubTapUIDKey, tap_uid.clone().into()),
                ])])
                .into(),
            ),
        ];
        if let Some(output) = default_output_uid()? {
            aggregate.push((kAudioAggregateDeviceMainSubDeviceKey, output.clone().into()));
            aggregate.push((
                kAudioAggregateDeviceSubDeviceListKey,
                NSArray::from_retained_slice(&[dictionary(vec![(
                    kAudioSubDeviceUIDKey,
                    output.into(),
                )])])
                .into(),
            ));
        }
        let aggregate = dictionary(aggregate);
        // SAFETY: NSDictionary is toll-free bridged to CFDictionary, and the
        // dictionary outlives the call; the out pointer is a live field.
        let status = unsafe {
            AudioHardwareCreateAggregateDevice(
                &*Retained::as_ptr(&aggregate).cast(),
                NonNull::from(&mut tap.aggregate),
            )
        };
        check("creating the aggregate device", status)?;

        // SAFETY: the tap's format is an AudioStreamBasicDescription.
        let format: AudioStreamBasicDescription = unsafe {
            property::<_, ()>(
                tap.tap,
                kAudioTapPropertyFormat,
                None,
                "reading the tap format",
            )
        }?;
        let float = format.mFormatFlags & kAudioFormatFlagIsFloat != 0;
        if format.mFormatID != kAudioFormatLinearPCM || !float || format.mBitsPerChannel != 32 {
            return Err(SourceError::Unavailable(io::Error::other(format!(
                "unsupported tap format {format:?}"
            ))));
        }
        let rate = format.mSampleRate.round() as u32;
        let (producer, consumer) = ring(RING_CAPACITY);
        let client = Arc::new(TapClient {
            producer,
            channels: format.mChannelsPerFrame as usize,
            interleaved: format.mFormatFlags & kAudioFormatFlagIsNonInterleaved == 0,
        });
        let generation = Generation::new(consumer, rate)?;
        // SAFETY: `io_proc` matches AudioDeviceIOProc; the client pointer
        // stays valid while the IO proc exists (`tap.client` holds the Arc
        // until `drop` destroyed it); the out pointer is a live field.
        let status = unsafe {
            AudioDeviceCreateIOProcID(
                tap.aggregate,
                Some(io_proc),
                Arc::as_ptr(&client).cast_mut().cast(),
                NonNull::from(&mut tap.proc_id),
            )
        };
        tap.client = Some(client);
        check("creating the IO proc", status)?;
        // SAFETY: the device and IO proc were created above.
        check("starting the aggregate device", unsafe {
            AudioDeviceStart(tap.aggregate, tap.proc_id)
        })?;
        tap.started = true;
        info!(
            "system audio tap running: {rate} Hz, {} channels, {} excluded process(es)",
            format.mChannelsPerFrame,
            excluded.len()
        );
        Ok((tap, generation))
    }
}

impl Drop for Tap {
    fn drop(&mut self) {
        // SAFETY (all calls): IDs this tap created, each undone only if it
        // was created, in the order Core Audio requires.
        unsafe {
            if self.started {
                log_status(
                    "stopping the aggregate device",
                    AudioDeviceStop(self.aggregate, self.proc_id),
                );
            }
            if self.proc_id.is_some() {
                let status = AudioDeviceDestroyIOProcID(self.aggregate, self.proc_id);
                log_status("destroying the IO proc", status);
                if status != 0 {
                    // The IO proc may still be registered and called: its
                    // client must outlive it, so it is leaked, never freed.
                    if let Some(client) = self.client.take() {
                        std::mem::forget(client);
                    }
                }
            }
            if self.aggregate != kAudioObjectUnknown {
                log_status(
                    "destroying the aggregate device",
                    AudioHardwareDestroyAggregateDevice(self.aggregate),
                );
            }
            if self.tap != kAudioObjectUnknown {
                log_status(
                    "destroying the process tap",
                    AudioHardwareDestroyProcessTap(self.tap),
                );
            }
        }
        // Only reached with the IO proc destroyed (or never created): it is
        // not called any more, so the client may go.
        self.client = None;
    }
}

fn log_status(what: &str, status: i32) {
    if status != 0 {
        warn!("{}", os_error(what, status));
    }
}

/// Sets the flag it is registered with (the watched property changed).
unsafe extern "C-unwind" fn on_property_change(
    _object: AudioObjectID,
    _count: u32,
    _addresses: NonNull<AudioObjectPropertyAddress>,
    client: *mut c_void,
) -> i32 {
    // SAFETY: `client` is the leaked `&'static AtomicBool` of the tap
    // thread that registered this listener.
    let flag = unsafe { &*client.cast::<AtomicBool>() };
    flag.store(true, Ordering::Release);
    0
}

/// Whether one of the `missing` pids (excluded, but without a process
/// object when the tap was made) has one now: then the tap must be rebuilt
/// to exclude it. Pids that still have none (or fail to translate) do not
/// count, so this never asks for a rebuild the rebuild cannot satisfy.
fn missing_pid_appeared(
    missing: &[u32],
    mut object_of: impl FnMut(u32) -> Result<Option<AudioObjectID>, SourceError>,
) -> bool {
    missing
        .iter()
        .any(|&pid| matches!(object_of(pid), Ok(Some(_))))
}

/// What the capture thread asks of the tap thread.
enum Request {
    /// Tear down and build again; the result goes back on the channel.
    Rebuild(SyncSender<Result<(), SourceError>>),
}

/// The *Them* stream: everything the Mac plays except Notey and the
/// sidecar. The tap lives on its own thread ("system-tap"): creating or
/// destroying it blocks while the system-audio permission prompt is up, and
/// the protocol and capture threads must not.
pub struct SystemSource {
    feed: Feed,
    /// Each tap run's ring, from the tap thread.
    generations: Receiver<Generation>,
    /// Why the tap thread gave up (it ended the stream).
    failure: Receiver<SourceError>,
    /// Dropping it tells the tap thread to tear down and end.
    requests: Option<Sender<Request>>,
    worker: Worker,
}

impl SystemSource {
    /// Starts the tap on everything but `exclude_pids` and the sidecar
    /// itself; the stream's time starts at `origin`. Fails if the tap cannot
    /// be created; if creating it takes longer than `OPEN_WAIT` (3 s) (a pending
    /// permission prompt), returns anyway: the stream is silent until the
    /// tap is there.
    pub fn open(exclude_pids: &[u32], origin: Instant) -> Result<Self, SourceError> {
        let mut exclude: Vec<u32> = exclude_pids.to_vec();
        exclude.push(std::process::id());
        exclude.sort_unstable();
        exclude.dedup();
        let (generation_tx, generations) = mpsc::channel();
        let (failure_tx, failure) = mpsc::channel();
        let (requests, request_rx) = mpsc::channel();
        let (ready_tx, ready) = mpsc::sync_channel(1);
        let thread = TapThread {
            exclude_pids: exclude,
            generations: generation_tx,
            tap: None,
        };
        let worker = Worker::spawn("system-tap", move || {
            thread.run(&ready_tx, &request_rx, &failure_tx);
        })
        .map_err(SourceError::Unavailable)?;
        let mut source = Self {
            feed: Feed::new(origin),
            generations,
            failure,
            requests: Some(requests),
            worker,
        };
        match ready.recv_timeout(OPEN_WAIT) {
            Ok(Ok(())) => {}
            Ok(Err(e)) => return Err(e),
            Err(RecvTimeoutError::Timeout) => warn!(
                "the system audio tap is not running after {} s (permission prompt?); continuing, it starts when ready",
                OPEN_WAIT.as_secs()
            ),
            Err(RecvTimeoutError::Disconnected) => {
                return Err(SourceError::Unavailable(io::Error::other(
                    "the system audio thread ended during start",
                )));
            }
        }
        source.take_generations()?;
        Ok(source)
    }

    /// Switches to the newest tap run, if the tap thread built one; fails
    /// if the tap thread gave up.
    fn take_generations(&mut self) -> Result<(), SourceError> {
        while let Ok(generation) = self.generations.try_recv() {
            self.feed.switch(generation);
        }
        match self.failure.try_recv() {
            Ok(e) => Err(e),
            Err(TryRecvError::Empty) => Ok(()),
            Err(TryRecvError::Disconnected) => Err(SourceError::Unavailable(io::Error::other(
                "the system audio thread ended",
            ))),
        }
    }
}

impl AudioSource for SystemSource {
    fn stream(&self) -> Stream {
        Stream::Them
    }

    fn next_frames(&mut self) -> Result<Option<Frames>, SourceError> {
        self.take_generations()?;
        self.feed.next(MAX_WAIT).map(Some)
    }

    /// Waits up to `REBUILD_WAIT` (5 s) for the tap thread; a rebuild still
    /// blocked then (a permission prompt) counts as done, its audio arrives
    /// when it is.
    fn rebuild(&mut self) -> Result<(), SourceError> {
        let gone = || SourceError::Unavailable(io::Error::other("the system audio thread ended"));
        let (reply_tx, reply) = mpsc::sync_channel(1);
        self.requests
            .as_ref()
            .ok_or_else(gone)?
            .send(Request::Rebuild(reply_tx))
            .map_err(|_| gone())?;
        self.feed.detach();
        match reply.recv_timeout(REBUILD_WAIT) {
            Ok(result) => result?,
            Err(RecvTimeoutError::Timeout) => {
                warn!(
                    "the system audio tap rebuild is still running after {} s; continuing",
                    REBUILD_WAIT.as_secs()
                );
            }
            Err(RecvTimeoutError::Disconnected) => return Err(gone()),
        }
        self.take_generations()
    }
}

impl Drop for SystemSource {
    fn drop(&mut self) {
        self.requests = None;
        self.worker.finish(STOP_WAIT);
    }
}

/// The tap thread's state.
struct TapThread {
    exclude_pids: Vec<u32>,
    generations: Sender<Generation>,
    tap: Option<Tap>,
}

impl TapThread {
    fn run(
        mut self,
        ready: &SyncSender<Result<(), SourceError>>,
        requests: &Receiver<Request>,
        failure: &Sender<SourceError>,
    ) {
        // Leaked on purpose (one pair per tap thread, one per sidecar
        // process): a listener call still in flight while the listener is
        // removed can never see them freed.
        let output_changed: &'static AtomicBool = Box::leak(Box::new(AtomicBool::new(false)));
        let processes_changed: &'static AtomicBool = Box::leak(Box::new(AtomicBool::new(false)));
        prepare_hal();
        let output_listener = PropertyListener::add(
            kAudioHardwarePropertyDefaultOutputDevice,
            output_changed,
            "watching the default output device",
        );
        let process_listener = PropertyListener::add(
            kAudioHardwarePropertyProcessObjectList,
            processes_changed,
            "watching the audio process list",
        );
        match self.build() {
            Ok(()) => {
                // `open` may have stopped waiting already; that is fine.
                let _ = ready.send(Ok(()));
            }
            Err(e) => {
                // If `open` stopped waiting, the capture thread learns it
                // from `failure` on its next call.
                if let Err(mpsc::SendError(Err(e))) = ready.send(Err(e)) {
                    let _ = failure.send(e);
                }
                return;
            }
        }
        let mut failing_since: Option<Instant> = None;
        loop {
            match requests.recv_timeout(Duration::from_millis(100)) {
                Ok(Request::Rebuild(reply)) => {
                    info!("rebuilding the system audio tap");
                    if !answer_rebuild(self.build(), &reply, failure) {
                        break;
                    }
                }
                Err(RecvTimeoutError::Timeout) => {
                    let output = output_changed.swap(false, Ordering::Acquire);
                    let processes = processes_changed.swap(false, Ordering::Acquire)
                        && self
                            .tap
                            .as_ref()
                            .is_some_and(|tap| missing_pid_appeared(&tap.missing, process_object));
                    if !output && !processes && failing_since.is_none() {
                        continue;
                    }
                    if output {
                        info!("default output device changed; rebuilding the system audio tap");
                    }
                    if processes {
                        info!(
                            "an excluded process now uses audio; rebuilding the system audio tap"
                        );
                    }
                    match self.build() {
                        Ok(()) => failing_since = None,
                        Err(e) => {
                            let since = *failing_since.get_or_insert_with(Instant::now);
                            if since.elapsed() >= REBUILD_GRACE {
                                let _ = failure.send(e);
                                break;
                            }
                            warn!("system audio tap rebuild failed, retrying: {e}");
                            thread::sleep(Duration::from_millis(500));
                        }
                    }
                }
                Err(RecvTimeoutError::Disconnected) => break,
            }
        }
        self.tap = None;
        drop(process_listener);
        drop(output_listener);
    }

    /// Tears the tap down (if any) and creates it again, handing the new
    /// run's ring to the capture thread.
    fn build(&mut self) -> Result<(), SourceError> {
        self.tap = None;
        let (tap, generation) = Tap::create(&self.exclude_pids)?;
        self.tap = Some(tap);
        // A closed channel means the source is gone; the loop ends next.
        let _ = self.generations.send(generation);
        Ok(())
    }
}

/// Answers a `rebuild` request with `result`; returns whether the tap
/// thread goes on. A failure always ends it and always goes on `failure`
/// too: `rebuild` may have stopped waiting (even just after the answer was
/// buffered), and the SDD wants a failed rebuild to end *Them* with
/// `SOURCE_FAILED` either way.
fn answer_rebuild(
    result: Result<(), SourceError>,
    reply: &SyncSender<Result<(), SourceError>>,
    failure: &Sender<SourceError>,
) -> bool {
    let Err(e) = result else {
        let _ = reply.send(Ok(()));
        return true;
    };
    let detail = e.to_string();
    let for_stream = match reply.send(Err(e)) {
        Err(mpsc::SendError(Err(e))) => e,
        _ => SourceError::Unavailable(io::Error::other(detail)),
    };
    let _ = failure.send(for_stream);
    false
}

/// A listener on a property of the system object that sets a flag;
/// removed on drop.
struct PropertyListener {
    selector: u32,
    flag: &'static AtomicBool,
}

impl PropertyListener {
    fn add(selector: u32, flag: &'static AtomicBool, what: &str) -> Option<Self> {
        let address = global(selector);
        // SAFETY: `on_property_change` matches
        // AudioObjectPropertyListenerProc and its client data is a
        // `'static` flag.
        let status = unsafe {
            AudioObjectAddPropertyListener(
                SYSTEM,
                NonNull::from(&address),
                Some(on_property_change),
                std::ptr::from_ref(flag).cast_mut().cast(),
            )
        };
        if status == 0 {
            Some(Self { selector, flag })
        } else {
            warn!("{}", os_error(what, status));
            None
        }
    }
}

impl Drop for PropertyListener {
    fn drop(&mut self) {
        let address = global(self.selector);
        // SAFETY: removes exactly the listener `add` registered (same
        // object, address, proc and client data).
        let status = unsafe {
            AudioObjectRemovePropertyListener(
                SYSTEM,
                NonNull::from(&address),
                Some(on_property_change),
                std::ptr::from_ref(self.flag).cast_mut().cast(),
            )
        };
        log_status("removing a HAL property listener", status);
    }
}

#[cfg(test)]
mod tests {
    use std::io;

    use super::*;

    #[test]
    fn a_rebuild_is_due_only_when_a_missing_pid_gained_a_process_object() {
        let objects = |pid: u32| -> Result<Option<AudioObjectID>, SourceError> {
            match pid {
                1 => Ok(Some(77)),
                2 => Ok(None),
                _ => Err(SourceError::Unavailable(io::Error::other("gone"))),
            }
        };
        assert!(!missing_pid_appeared(&[], objects));
        assert!(!missing_pid_appeared(&[2], objects));
        assert!(!missing_pid_appeared(&[3], objects), "errors do not count");
        assert!(missing_pid_appeared(&[2, 1], objects));
    }

    fn failed() -> Result<(), SourceError> {
        Err(SourceError::Unavailable(io::Error::other("tap gone")))
    }

    #[test]
    fn a_successful_rebuild_is_answered_and_the_thread_goes_on() {
        let (reply_tx, reply) = mpsc::sync_channel(1);
        let (failure_tx, failure) = mpsc::channel();
        assert!(answer_rebuild(Ok(()), &reply_tx, &failure_tx));
        assert!(reply.try_recv().expect("answered").is_ok());
        assert!(failure.try_recv().is_err());
    }

    #[test]
    fn a_failed_rebuild_ends_the_thread_and_reaches_the_stream_even_if_unread() {
        // The answer lands in the reply buffer just as `rebuild` stops
        // waiting, so nobody reads it: the stream still learns it.
        let (reply_tx, _unread) = mpsc::sync_channel(1);
        let (failure_tx, failure) = mpsc::channel();
        assert!(!answer_rebuild(failed(), &reply_tx, &failure_tx));
        let e = failure.try_recv().expect("failure sent");
        assert!(e.to_string().contains("tap gone"), "{e}");
    }

    #[test]
    fn a_failed_rebuild_nobody_waits_for_reaches_the_stream() {
        let (reply_tx, reply) = mpsc::sync_channel(1);
        drop(reply);
        let (failure_tx, failure) = mpsc::channel();
        assert!(!answer_rebuild(failed(), &reply_tx, &failure_tx));
        assert!(
            failure
                .try_recv()
                .expect("failure sent")
                .to_string()
                .contains("tap gone")
        );
    }
}
