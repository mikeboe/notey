//! Auto-stop (PRD F8, SDD "Auto-stop and sleep detection"): a forgotten
//! session ends itself.
//!
//! - **Silence**: no speech on any stream for [`SILENCE_TIMEOUT`] → the
//!   session stops with `notice AUTO_STOPPED` and finishes normally. Each
//!   capture thread marks the [`Clock::now`] at which its chunker found new
//!   speech; a stream whose VAD failed counts as speaking (it can't tell, and
//!   a session must not stop while people talk).
//! - **Sleep**: the controller ticks every [`TICK_INTERVAL`]; if
//!   [`Clock::sleep_offset`] grew by more than [`SLEEP_THRESHOLD`] since the
//!   last tick, the machine slept → `notice SLEEP_STOPPED`. Each capture
//!   thread runs the same check before it feeds a batch of frames, so the
//!   transcript ends with the audio up to the event, precisely: **a stream
//!   holds every batch its source delivered before the jump was observable;
//!   the first batch handed over after it, and every later one, is dropped**
//!   — post-wake audio, the silence or gap a source may report for the time
//!   asleep, and audio it buffered before sleeping but delivered only after
//!   waking (at most its buffer, ~100 ms). The transcript's `ended` is the
//!   end of the kept audio.
//!
//! Both only apply to live sessions; recovery reads files and never stops
//! itself.

use std::fmt;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant};

use notey_recorder_protocol::NoticeCode;

/// No speech on any stream for this long stops the session.
pub const SILENCE_TIMEOUT: Duration = Duration::from_secs(15 * 60);
/// How often the session controller checks for silence and sleep.
pub const TICK_INTERVAL: Duration = Duration::from_secs(5);
/// Sleep offset growth between two ticks that counts as a sleep.
pub const SLEEP_THRESHOLD: Duration = Duration::from_secs(2);

/// Time as auto-stop sees it.
pub trait Clock: Send + Sync + fmt::Debug {
    /// Monotonic time since an arbitrary epoch; does not advance while the
    /// machine sleeps.
    fn now(&self) -> Duration;

    /// Continuous time (counts sleep) minus monotonic time (does not): grows
    /// only while the machine sleeps.
    fn sleep_offset(&self) -> Duration;
}

/// The machine's clocks: `mach_continuous_time` − `mach_absolute_time` on
/// macOS, `CLOCK_BOOTTIME` − `CLOCK_MONOTONIC` on Linux; elsewhere the
/// sleep offset is always zero (no sleep detection).
#[derive(Debug, Clone, Copy)]
pub struct SystemClock {
    epoch: Instant,
}

impl SystemClock {
    pub fn new() -> Self {
        Self {
            epoch: Instant::now(),
        }
    }
}

impl Default for SystemClock {
    fn default() -> Self {
        Self::new()
    }
}

impl Clock for SystemClock {
    fn now(&self) -> Duration {
        // `Instant` is `CLOCK_MONOTONIC` / `mach_absolute_time`-based.
        self.epoch.elapsed()
    }

    fn sleep_offset(&self) -> Duration {
        sys::sleep_offset()
    }
}

#[cfg(target_os = "macos")]
mod sys {
    use std::sync::OnceLock;
    use std::time::Duration;

    #[repr(C)]
    struct MachTimebaseInfo {
        numer: u32,
        denom: u32,
    }

    // libSystem, linked by default. libc lacks `mach_continuous_time`.
    unsafe extern "C" {
        safe fn mach_absolute_time() -> u64;
        safe fn mach_continuous_time() -> u64;
        fn mach_timebase_info(info: *mut MachTimebaseInfo) -> i32;
    }

    pub(super) fn sleep_offset() -> Duration {
        // Absolute first: the later continuous reading only adds the
        // nanoseconds between the two calls.
        let absolute = mach_absolute_time();
        let continuous = mach_continuous_time();
        let Some((numer, denom)) = timebase() else {
            return Duration::ZERO;
        };
        let ticks = u128::from(continuous.saturating_sub(absolute));
        let nanos = ticks * u128::from(numer) / u128::from(denom);
        Duration::from_nanos(u64::try_from(nanos).unwrap_or(u64::MAX))
    }

    /// `(numer, denom)` of mach ticks → ns; fixed per boot, asked once.
    /// `None` if the call failed (no sleep detection then).
    fn timebase() -> Option<(u32, u32)> {
        static TIMEBASE: OnceLock<Option<(u32, u32)>> = OnceLock::new();
        *TIMEBASE.get_or_init(|| {
            let mut info = MachTimebaseInfo { numer: 0, denom: 0 };
            // SAFETY: `info` is a live, writable `mach_timebase_info_data_t`
            // (two u32, repr(C)) for the duration of the call.
            let status = unsafe { mach_timebase_info(&mut info) };
            (status == 0 && info.denom != 0).then_some((info.numer, info.denom))
        })
    }
}

#[cfg(target_os = "linux")]
mod sys {
    use std::time::Duration;

    pub(super) fn sleep_offset() -> Duration {
        // Monotonic first: the later boottime reading only adds the
        // nanoseconds between the two calls.
        let monotonic = clock(libc::CLOCK_MONOTONIC);
        let boottime = clock(libc::CLOCK_BOOTTIME);
        match (monotonic, boottime) {
            (Some(m), Some(b)) => b.saturating_sub(m),
            // A kernel without CLOCK_BOOTTIME: no sleep detection.
            _ => Duration::ZERO,
        }
    }

    fn clock(id: libc::clockid_t) -> Option<Duration> {
        let mut ts = libc::timespec {
            tv_sec: 0,
            tv_nsec: 0,
        };
        // SAFETY: `ts` is a live, writable timespec for the duration of the
        // call; clock_gettime writes nothing else.
        let status = unsafe { libc::clock_gettime(id, &mut ts) };
        if status != 0 {
            return None;
        }
        let secs = u64::try_from(ts.tv_sec).ok()?;
        let nanos = u32::try_from(ts.tv_nsec).ok()?;
        Some(Duration::new(secs, nanos))
    }
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
mod sys {
    use std::time::Duration;

    pub(super) fn sleep_offset() -> Duration {
        Duration::ZERO
    }
}

/// Test clock: time only passes when told to.
#[derive(Debug, Clone, Default)]
pub struct FakeClock(Arc<FakeTime>);

#[derive(Debug, Default)]
struct FakeTime {
    now: AtomicU64,
    offset: AtomicU64,
}

impl FakeClock {
    pub fn new() -> Self {
        Self::default()
    }

    /// Awake time passes: [`Clock::now`] advances.
    pub fn advance(&self, by: Duration) {
        self.0.now.fetch_add(nanos(by), Ordering::SeqCst);
    }

    /// The machine sleeps for `slept`: only the sleep offset grows, as the
    /// monotonic clock stands still meanwhile.
    pub fn sleep(&self, slept: Duration) {
        self.0.offset.fetch_add(nanos(slept), Ordering::SeqCst);
    }
}

impl Clock for FakeClock {
    fn now(&self) -> Duration {
        Duration::from_nanos(self.0.now.load(Ordering::SeqCst))
    }

    fn sleep_offset(&self) -> Duration {
        Duration::from_nanos(self.0.offset.load(Ordering::SeqCst))
    }
}

/// How a live session stops itself: its clock and the controller's tick.
#[derive(Debug, Clone)]
pub struct AutoStop {
    pub clock: Arc<dyn Clock>,
    /// Real time between two controller checks.
    pub tick: Duration,
}

impl AutoStop {
    /// `clock` with the standard [`TICK_INTERVAL`].
    pub fn new(clock: Arc<dyn Clock>) -> Self {
        Self {
            clock,
            tick: TICK_INTERVAL,
        }
    }

    /// Checks every `tick` instead (tests).
    #[must_use]
    pub fn with_tick(mut self, tick: Duration) -> Self {
        self.tick = tick;
        self
    }
}

impl Default for AutoStop {
    fn default() -> Self {
        Self::new(Arc::new(SystemClock::new()))
    }
}

/// Auto-stop state shared by a session's controller and capture threads.
#[derive(Debug)]
pub(crate) struct Watch {
    clock: Arc<dyn Clock>,
    /// `clock.now()` of the latest speech on any stream (or of the start).
    last_speech: AtomicU64,
    /// Sleep offset at the last tick.
    baseline: AtomicU64,
    /// A sleep was seen; sticky.
    slept: AtomicBool,
}

impl Watch {
    pub(crate) fn new(clock: Arc<dyn Clock>) -> Self {
        Self {
            last_speech: AtomicU64::new(nanos(clock.now())),
            baseline: AtomicU64::new(nanos(clock.sleep_offset())),
            slept: AtomicBool::new(false),
            clock,
        }
    }

    /// A capture thread heard speech just now.
    pub(crate) fn speech(&self) {
        self.last_speech
            .fetch_max(nanos(self.clock.now()), Ordering::SeqCst);
    }

    /// Whether the machine slept since the last tick (or before: once seen,
    /// it stays seen).
    pub(crate) fn slept(&self) -> bool {
        self.jumped(nanos(self.clock.sleep_offset()))
    }

    /// The controller's periodic check: why the session must stop, if it
    /// must.
    pub(crate) fn tick(&self) -> Option<NoticeCode> {
        // One reading for both the check and the new baseline, so a sleep
        // between two readings can't be skipped.
        let offset = nanos(self.clock.sleep_offset());
        if self.jumped(offset) {
            return Some(NoticeCode::SleepStopped);
        }
        self.baseline.store(offset, Ordering::SeqCst);
        let silent =
            nanos(self.clock.now()).saturating_sub(self.last_speech.load(Ordering::SeqCst));
        (silent >= nanos(SILENCE_TIMEOUT)).then_some(NoticeCode::AutoStopped)
    }

    fn jumped(&self, offset: u64) -> bool {
        if self.slept.load(Ordering::SeqCst) {
            return true;
        }
        let grown = offset.saturating_sub(self.baseline.load(Ordering::SeqCst));
        if grown > nanos(SLEEP_THRESHOLD) {
            self.slept.store(true, Ordering::SeqCst);
            return true;
        }
        false
    }
}

fn nanos(d: Duration) -> u64 {
    // Saturates ~584 years in.
    u64::try_from(d.as_nanos()).unwrap_or(u64::MAX)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn watch() -> (FakeClock, Watch) {
        let clock = FakeClock::new();
        let watch = Watch::new(Arc::new(clock.clone()));
        (clock, watch)
    }

    #[test]
    fn silence_stops_at_fifteen_minutes_not_before() {
        let (clock, watch) = watch();
        clock.advance(SILENCE_TIMEOUT - Duration::from_nanos(1));
        assert_eq!(watch.tick(), None);
        clock.advance(Duration::from_nanos(1));
        assert_eq!(watch.tick(), Some(NoticeCode::AutoStopped));
    }

    #[test]
    fn speech_restarts_the_silence_timer() {
        let (clock, watch) = watch();
        clock.advance(SILENCE_TIMEOUT - Duration::from_secs(1));
        watch.speech();
        clock.advance(SILENCE_TIMEOUT - Duration::from_secs(1));
        assert_eq!(watch.tick(), None);
        clock.advance(Duration::from_secs(1));
        assert_eq!(watch.tick(), Some(NoticeCode::AutoStopped));
    }

    #[test]
    fn an_offset_jump_over_two_seconds_is_a_sleep_and_stays_one() {
        let (clock, watch) = watch();
        clock.sleep(SLEEP_THRESHOLD);
        assert!(!watch.slept(), "exactly the threshold is not a sleep");
        assert_eq!(watch.tick(), None);
        clock.sleep(Duration::from_secs(30));
        assert!(watch.slept());
        assert_eq!(watch.tick(), Some(NoticeCode::SleepStopped));
        assert!(watch.slept(), "sticky");
        assert_eq!(watch.tick(), Some(NoticeCode::SleepStopped));
    }

    #[test]
    fn small_offset_growth_is_forgiven_tick_by_tick() {
        let (clock, watch) = watch();
        for _ in 0..10 {
            clock.sleep(Duration::from_millis(1500));
            assert_eq!(watch.tick(), None);
        }
        assert!(!watch.slept());
    }

    #[test]
    fn small_steps_between_two_ticks_add_up() {
        let (clock, watch) = watch();
        clock.sleep(Duration::from_millis(1500));
        assert!(!watch.slept());
        clock.sleep(Duration::from_millis(1500));
        assert!(watch.slept(), "3 s since the last tick");
    }

    #[test]
    fn the_system_clock_reports_no_sleep_while_awake() {
        let clock = SystemClock::new();
        let before = clock.sleep_offset();
        let t0 = clock.now();
        std::thread::sleep(Duration::from_millis(5));
        assert!(clock.now() > t0);
        assert!(clock.sleep_offset().saturating_sub(before) < SLEEP_THRESHOLD);
    }
}
