//! Wall-clock instants with the UTC offset they were recorded in, and their
//! RFC 3339 text: `startedAt` on the wire and in `session.json`, the
//! transcript's frontmatter and line times, and line events' `t0`.
//!
//! The text is written by hand rather than by jiff's printer so the bytes
//! stay exactly those Notey wrote before it moved from chrono to jiff:
//! seconds always shown, fractions of 0, 3, 6 or 9 digits, and the offset as
//! `±hh:mm` (its seconds rounded to the nearest minute).

use std::cmp::Ordering;
use std::fmt;
use std::hash::{Hash, Hasher};
use std::str::FromStr;

use jiff::fmt::temporal::{Pieces, PiecesOffset};
use jiff::tz::{Offset, TimeZone};
use jiff::{SignedDuration, Timestamp, Zoned};
use serde::de::{self, Deserializer, Visitor};
use serde::{Deserialize, Serialize, Serializer};

/// An instant and the UTC offset it is shown in.
///
/// Equality, ordering and hashing look at the instant only:
/// `14:30:00+01:00` equals `13:30:00Z`.
#[derive(Clone, Copy)]
pub struct OffsetTime {
    timestamp: Timestamp,
    offset: Offset,
}

/// How the fractional second is written.
#[derive(Clone, Copy)]
enum Fraction {
    /// None.
    Seconds,
    /// None, 3, 6 or 9 digits: the fewest that lose nothing.
    Auto,
}

impl OffsetTime {
    /// `timestamp` shown in `offset`.
    pub fn new(timestamp: Timestamp, offset: Offset) -> Self {
        Self { timestamp, offset }
    }

    /// Now, in the system time zone's current offset (`TZ`, else
    /// `/etc/localtime`; UTC when neither can be read).
    pub fn now_local() -> Self {
        let now = Zoned::now();
        Self::new(now.timestamp(), now.offset())
    }

    /// Parses an RFC 3339 date-time with a numeric offset or `Z`, e.g.
    /// `2026-12-12T14:30:00+01:00` or `2026-12-12T13:30:00.25Z`.
    pub fn parse_rfc3339(text: &str) -> Result<Self, ParseError> {
        let pieces = Pieces::parse(text).map_err(|e| ParseError(e.to_string()))?;
        if pieces.time_zone_annotation().is_some() {
            return Err(ParseError("time zone annotations are not RFC 3339".into()));
        }
        let time = pieces
            .time()
            .ok_or_else(|| ParseError("missing time of day".into()))?;
        let offset = match pieces.offset() {
            Some(PiecesOffset::Zulu) => Offset::UTC,
            Some(PiecesOffset::Numeric(numeric)) => numeric.offset(),
            Some(_) | None => return Err(ParseError("missing UTC offset".into())),
        };
        let timestamp = offset
            .to_timestamp(pieces.date().to_datetime(time))
            .map_err(|e| ParseError(e.to_string()))?;
        Ok(Self::new(timestamp, offset))
    }

    pub fn timestamp(self) -> Timestamp {
        self.timestamp
    }

    pub fn offset(self) -> Offset {
        self.offset
    }

    /// `self + duration` in the same offset, `None` past jiff's range
    /// (years -9999 to 9999).
    pub fn checked_add(self, duration: SignedDuration) -> Option<Self> {
        let timestamp = self.timestamp.checked_add(duration).ok()?;
        Some(Self::new(timestamp, self.offset))
    }

    /// `self - earlier`, negative when `earlier` is later.
    pub fn duration_since(self, earlier: Self) -> SignedDuration {
        self.timestamp.duration_since(earlier.timestamp)
    }

    /// RFC 3339 with whole seconds, e.g. `2026-12-12T14:30:00+01:00`
    /// (fractions are truncated; UTC is `+00:00`).
    pub fn to_rfc3339_secs(self) -> String {
        self.render(Fraction::Seconds, false)
    }

    /// RFC 3339 with the fewest fraction digits of 0, 3, 6 and 9 that lose
    /// nothing, e.g. `2026-12-12T14:30:00.500+01:00` (UTC is `+00:00`).
    pub fn to_rfc3339(self) -> String {
        self.render(Fraction::Auto, false)
    }

    /// The local wall-clock time as `hh:mm:ss`.
    pub fn hms(self) -> String {
        let dt = self.offset.to_datetime(self.timestamp);
        format!("{:02}:{:02}:{:02}", dt.hour(), dt.minute(), dt.second())
    }

    fn render(self, fraction: Fraction, zulu: bool) -> String {
        let dt = self.offset.to_datetime(self.timestamp);
        let year = dt.year();
        let mut out = if (0..=9999).contains(&year) {
            format!("{year:04}")
        } else {
            format!("{year:+05}")
        };
        out.push_str(&format!(
            "-{:02}-{:02}T{:02}:{:02}:{:02}",
            dt.month(),
            dt.day(),
            dt.hour(),
            dt.minute(),
            dt.second()
        ));
        // The civil time's fraction, never negative (unlike a pre-1970
        // timestamp's).
        let nanos = dt.subsec_nanosecond();
        if let Fraction::Auto = fraction {
            if nanos == 0 {
            } else if nanos % 1_000_000 == 0 {
                out.push_str(&format!(".{:03}", nanos / 1_000_000));
            } else if nanos % 1_000 == 0 {
                out.push_str(&format!(".{:06}", nanos / 1_000));
            } else {
                out.push_str(&format!(".{nanos:09}"));
            }
        }
        let seconds = self.offset.seconds();
        if zulu && seconds == 0 {
            out.push('Z');
        } else {
            let sign = if seconds < 0 { '-' } else { '+' };
            let minutes = (seconds.unsigned_abs() + 30) / 60;
            out.push_str(&format!("{sign}{:02}:{:02}", minutes / 60, minutes % 60));
        }
        out
    }
}

impl From<Zoned> for OffsetTime {
    fn from(zoned: Zoned) -> Self {
        Self::new(zoned.timestamp(), zoned.offset())
    }
}

impl From<OffsetTime> for Zoned {
    fn from(time: OffsetTime) -> Self {
        time.timestamp.to_zoned(TimeZone::fixed(time.offset))
    }
}

impl PartialEq for OffsetTime {
    fn eq(&self, other: &Self) -> bool {
        self.timestamp == other.timestamp
    }
}

impl Eq for OffsetTime {}

impl PartialOrd for OffsetTime {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for OffsetTime {
    fn cmp(&self, other: &Self) -> Ordering {
        self.timestamp.cmp(&other.timestamp)
    }
}

impl Hash for OffsetTime {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.timestamp.hash(state);
    }
}

/// [`to_rfc3339`](OffsetTime::to_rfc3339).
impl fmt::Display for OffsetTime {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.to_rfc3339())
    }
}

impl fmt::Debug for OffsetTime {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.to_rfc3339())
    }
}

impl FromStr for OffsetTime {
    type Err = ParseError;

    fn from_str(text: &str) -> Result<Self, ParseError> {
        Self::parse_rfc3339(text)
    }
}

/// As in `session.json`: like [`to_rfc3339`](OffsetTime::to_rfc3339), but a
/// zero offset is written `Z`.
impl Serialize for OffsetTime {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.render(Fraction::Auto, true))
    }
}

impl<'de> Deserialize<'de> for OffsetTime {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Rfc3339;

        impl Visitor<'_> for Rfc3339 {
            type Value = OffsetTime;

            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("an RFC 3339 date-time with an offset")
            }

            fn visit_str<E: de::Error>(self, text: &str) -> Result<OffsetTime, E> {
                OffsetTime::parse_rfc3339(text).map_err(E::custom)
            }
        }

        deserializer.deserialize_str(Rfc3339)
    }
}

/// Text that is not an RFC 3339 date-time with an offset.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParseError(String);

impl fmt::Display for ParseError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for ParseError {}

#[cfg(test)]
mod tests;
