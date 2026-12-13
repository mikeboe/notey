use super::*;
use crate::spool::SessionRecord;

fn at(text: &str) -> OffsetTime {
    OffsetTime::parse_rfc3339(text).expect("valid RFC 3339")
}

#[test]
fn whole_seconds_keep_the_offset() {
    let t = at("2026-12-12T14:30:00+01:00");
    assert_eq!(t.to_rfc3339_secs(), "2026-12-12T14:30:00+01:00");
    assert_eq!(t.to_rfc3339(), "2026-12-12T14:30:00+01:00");
    assert_eq!(t.to_string(), "2026-12-12T14:30:00+01:00");
    assert_eq!(t.hms(), "14:30:00");
    assert_eq!(at("2026-07-01T09:05:07-04:30").hms(), "09:05:07");
}

#[test]
fn fractions_use_the_fewest_of_three_six_or_nine_digits() {
    for (input, auto) in [
        (
            "2026-12-12T14:30:00.5+01:00",
            "2026-12-12T14:30:00.500+01:00",
        ),
        (
            "2026-12-12T14:30:00.062500+01:00",
            "2026-12-12T14:30:00.062500+01:00",
        ),
        (
            "2026-12-12T14:30:00.1234567+01:00",
            "2026-12-12T14:30:00.123456700+01:00",
        ),
        (
            "2026-12-12T14:30:00.000000001+01:00",
            "2026-12-12T14:30:00.000000001+01:00",
        ),
    ] {
        assert_eq!(at(input).to_rfc3339(), auto, "{input}");
        assert_eq!(
            at(input).to_rfc3339_secs(),
            "2026-12-12T14:30:00+01:00",
            "{input}"
        );
    }
}

#[test]
fn utc_is_plus_zero_in_text_and_z_in_json() {
    for input in [
        "2026-12-12T13:30:00Z",
        "2026-12-12t13:30:00z",
        "2026-12-12T13:30:00-00:00",
    ] {
        let t = at(input);
        assert_eq!(t.to_rfc3339(), "2026-12-12T13:30:00+00:00", "{input}");
        assert_eq!(
            serde_json::to_string(&t).expect("serialize"),
            r#""2026-12-12T13:30:00Z""#,
            "{input}"
        );
    }
}

#[test]
fn equality_and_order_are_by_instant() {
    assert_eq!(at("2026-12-12T14:30:00+01:00"), at("2026-12-12T13:30:00Z"));
    assert!(at("2026-12-12T14:30:00+01:00") < at("2026-12-12T13:30:01Z"));
}

#[test]
fn arithmetic_keeps_the_offset() {
    let start = at("2026-12-12T14:30:00+01:00");
    let later = start
        .checked_add(SignedDuration::from_nanos(1_062_500_000))
        .expect("in range");
    assert_eq!(later.to_rfc3339(), "2026-12-12T14:30:01.062500+01:00");
    assert_eq!(later.duration_since(start).as_nanos(), 1_062_500_000);
    assert_eq!(start.duration_since(later).as_millis(), -1_062);
}

#[test]
fn rejects_text_without_a_time_or_offset() {
    for input in [
        "2026-12-12",
        "2026-12-12T14:30:00",
        "2026-12-12T14:30:00+01:00[Europe/Berlin]",
        "2026-12-12T14:30:00+01:00 trailing",
        "",
    ] {
        assert!(
            OffsetTime::parse_rfc3339(input).is_err(),
            "{input:?} accepted"
        );
        assert!(
            serde_json::from_str::<OffsetTime>(&format!("{input:?}")).is_err(),
            "{input:?} deserialized"
        );
    }
}

#[test]
fn a_session_json_round_trips_byte_for_byte() {
    for started in [
        "2026-12-12T14:30:00+01:00",
        "2026-12-12T13:30:00Z",
        "2026-06-01T08:00:00.250-07:00",
    ] {
        let json = format!(
            r#"{{"id":"s1","transcriptPath":"/vault/transcripts/t.md","source":"../meetings/weekly.md","startedAt":"{started}","model":"cohere-transcribe-2.0","echoCancellation":true,"streams":{{"me":{{"transcribedSamples":16000,"present":true}},"them":{{"transcribedSamples":0,"present":false}}}},"state":"running"}}"#
        );
        let record: SessionRecord = serde_json::from_str(&json).expect("parse");
        assert_eq!(serde_json::to_string(&record).expect("serialize"), json);
    }
}
