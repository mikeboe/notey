use super::*;
use std::fs;
use tempfile::TempDir;

const BOTH: &[Stream] = &[Stream::Me, Stream::Them];

fn at(rfc3339: &str) -> OffsetTime {
    OffsetTime::parse_rfc3339(rfc3339).expect("valid test timestamp")
}

/// 2026-12-12 at hh:mm:ss, Berlin winter time (the SDD walkthrough's clock).
fn t(hms: &str) -> OffsetTime {
    at(&format!("2026-12-12T{hms}+01:00"))
}

fn frontmatter(source: Option<&str>) -> Frontmatter {
    Frontmatter {
        source: source.map(str::to_owned),
        started: t("14:30:00"),
        model: "cohere-transcribe-2.0".to_owned(),
    }
}

const HEADER: &str = "---\n\
type: \"Meeting Note\"\n\
title: \"2026-12-12 1430 Weekly\"\n\
source: \"../meetings/weekly.md\"\n\
started: 2026-12-12T14:30:00+01:00\n\
model: \"cohere-transcribe-2.0\"\n\
transcription: transcribing\n\
---\n";

fn result(stream: Stream, hms: &str, text: &str) -> TranscriptLine {
    TranscriptLine {
        stream,
        t0: t(hms),
        text: text.to_owned(),
    }
}

struct Fixture {
    _dir: TempDir,
    path: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().expect("temp dir");
        let path = dir.path().join("2026-12-12 1430 Weekly.md");
        Self { _dir: dir, path }
    }

    fn create(&self, streams: &[Stream]) -> TranscriptWriter {
        TranscriptWriter::create(
            &self.path,
            frontmatter(Some("../meetings/weekly.md")),
            streams,
        )
        .expect("create transcript")
    }

    fn contents(&self) -> String {
        fs::read_to_string(&self.path).expect("read transcript")
    }
}

#[test]
fn create_writes_frontmatter_with_status_transcribing() {
    let f = Fixture::new();
    let _w = f.create(BOTH);
    assert_eq!(f.contents(), HEADER);
}

#[test]
fn source_is_omitted_when_absent() {
    let f = Fixture::new();
    TranscriptWriter::create(&f.path, frontmatter(None), BOTH).expect("create");
    assert_eq!(
        f.contents(),
        "---\n\
         type: \"Meeting Note\"\n\
         title: \"2026-12-12 1430 Weekly\"\n\
         started: 2026-12-12T14:30:00+01:00\n\
         model: \"cohere-transcribe-2.0\"\n\
         transcription: transcribing\n\
         ---\n"
    );
}

#[test]
fn source_with_special_characters_is_quoted() {
    let f = Fixture::new();
    let source = "../a: b #1/\"quoted\" \\ back\ttab\u{7}.md";
    TranscriptWriter::create(&f.path, frontmatter(Some(source)), BOTH).expect("create");
    assert_eq!(
        f.contents(),
        "---\n\
         type: \"Meeting Note\"\n\
         title: \"2026-12-12 1430 Weekly\"\n\
         source: \"../a: b #1/\\\"quoted\\\" \\\\ back\\ttab\\x07.md\"\n\
         started: 2026-12-12T14:30:00+01:00\n\
         model: \"cohere-transcribe-2.0\"\n\
         transcription: transcribing\n\
         ---\n"
    );
}

#[test]
fn yaml_quote_escapes_line_breaks_and_non_printables() {
    assert_eq!(yaml_quote("plain"), "\"plain\"");
    assert_eq!(yaml_quote("a\nb\r"), "\"a\\nb\\r\"");
    assert_eq!(
        yaml_quote("\u{85}\u{2028}\u{2029}"),
        "\"\\x85\\u2028\\u2029\""
    );
    assert_eq!(yaml_quote("\u{feff}x\u{7f}"), "\"\\ufeffx\\x7f\"");
    assert_eq!(yaml_quote("Grüße ✓"), "\"Grüße ✓\"");
}

#[test]
fn create_on_an_existing_path_errors_and_leaves_the_file_alone() {
    let f = Fixture::new();
    fs::write(&f.path, "my notes\n").expect("seed file");
    let err =
        TranscriptWriter::create(&f.path, frontmatter(None), BOTH).expect_err("must not overwrite");
    assert!(
        matches!(err, WriterError::Exists(ref p) if p == &f.path),
        "{err:?}"
    );
    assert_eq!(f.contents(), "my notes\n");
}

/// The SDD's traced walkthrough: Me speaks 14:30:12–18, Them 14:30:15–40.
#[test]
fn sdd_walkthrough_interleaves_by_start_time() {
    let f = Fixture::new();
    let mut w = f.create(BOTH);

    // Them's speech started at :15 and is still open: its watermark stays there.
    w.watermark(Stream::Them, t("14:30:15")).expect("watermark");
    // 14:30:19: Me's chunk [12–18] is transcribed; 15 ≥ 12, so it is written.
    w.submit(result(Stream::Me, "14:30:12", "Hallo zusammen"))
        .expect("submit");
    assert_eq!(
        f.contents(),
        format!("{HEADER}\n**[14:30:12] Me:** Hallo zusammen\n")
    );
    // Me is silent; its watermark follows the clock.
    w.watermark(Stream::Me, t("14:30:35")).expect("watermark");
    // 14:30:35: Them's chunk [15–35] closes; Me's watermark 35 ≥ 15.
    w.submit(result(
        Stream::Them,
        "14:30:15",
        "Quick update from our side",
    ))
    .expect("submit");

    assert_eq!(
        f.contents(),
        format!(
            "{HEADER}\n**[14:30:12] Me:** Hallo zusammen\n\n\
             **[14:30:15] Them:** Quick update from our side\n"
        )
    );
}

#[test]
fn a_result_waits_until_the_other_stream_has_passed_its_start() {
    let f = Fixture::new();
    let mut w = f.create(BOTH);
    w.submit(result(Stream::Me, "14:30:12", "Hallo"))
        .expect("submit");
    assert_eq!(f.contents(), HEADER, "Them could still start before :12");
    w.watermark(Stream::Them, t("14:30:11")).expect("watermark");
    assert_eq!(f.contents(), HEADER);
    w.watermark(Stream::Them, t("14:30:12")).expect("watermark");
    assert_eq!(
        f.contents(),
        format!("{HEADER}\n**[14:30:12] Me:** Hallo\n")
    );
}

#[test]
fn a_silent_stream_never_blocks() {
    let f = Fixture::new();
    let mut w = f.create(BOTH);
    for (i, hms) in ["14:30:05", "14:30:25", "14:30:45"].iter().enumerate() {
        w.submit(result(Stream::Me, hms, &format!("Satz {i}")))
            .expect("submit");
        // Them stays silent; the chunker still advances its watermark.
        w.watermark(
            Stream::Them,
            t(hms)
                .checked_add(jiff::SignedDuration::from_secs(1))
                .expect("in range"),
        )
        .expect("watermark");
    }
    assert_eq!(
        f.contents(),
        format!(
            "{HEADER}\n**[14:30:05] Me:** Satz 0\n\n\
             **[14:30:25] Me:** Satz 1\n\n\
             **[14:30:45] Me:** Satz 2\n"
        )
    );
}

#[test]
fn an_absent_stream_does_not_block() {
    let f = Fixture::new();
    let mut w = f.create(&[Stream::Me]);
    w.submit(result(Stream::Me, "14:30:12", "Allein hier"))
        .expect("submit");
    assert_eq!(
        f.contents(),
        format!("{HEADER}\n**[14:30:12] Me:** Allein hier\n")
    );
}

#[test]
fn removing_a_stream_releases_waiting_results() {
    let f = Fixture::new();
    let mut w = f.create(BOTH);
    w.submit(result(Stream::Me, "14:30:12", "Hallo"))
        .expect("submit");
    assert_eq!(f.contents(), HEADER);
    w.remove_stream(Stream::Them).expect("remove");
    assert_eq!(
        f.contents(),
        format!("{HEADER}\n**[14:30:12] Me:** Hallo\n")
    );
    // Later results no longer wait for Them either.
    w.submit(result(Stream::Me, "14:31:00", "Weiter"))
        .expect("submit");
    assert_eq!(
        f.contents(),
        format!("{HEADER}\n**[14:30:12] Me:** Hallo\n\n**[14:31:00] Me:** Weiter\n")
    );
}

#[test]
fn whitespace_only_text_writes_nothing() {
    let f = Fixture::new();
    let mut w = f.create(&[Stream::Me]);
    w.submit(result(Stream::Me, "14:30:12", " \n\t "))
        .expect("submit");
    w.submit(result(Stream::Me, "14:30:13", ""))
        .expect("submit");
    assert_eq!(f.contents(), HEADER);
}

#[test]
fn text_is_trimmed_and_kept_on_one_line() {
    let f = Fixture::new();
    let mut w = f.create(&[Stream::Me]);
    w.submit(result(
        Stream::Me,
        "14:30:12",
        "  Erste Zeile\n\nzweite  Zeile \n",
    ))
    .expect("submit");
    assert_eq!(
        f.contents(),
        format!("{HEADER}\n**[14:30:12] Me:** Erste Zeile zweite Zeile\n")
    );
}

#[test]
fn out_of_order_submission_is_written_in_start_order() {
    let f = Fixture::new();
    let mut w = f.create(BOTH);
    // Them's result arrives first, but Me's watermark is still at the start.
    w.submit(result(Stream::Them, "14:30:15", "Them first"))
        .expect("submit");
    assert_eq!(f.contents(), HEADER);
    // Me's earlier chunk arrives later (slow engine).
    w.submit(result(Stream::Me, "14:30:12", "Me earlier"))
        .expect("submit");
    w.watermark(Stream::Them, t("14:30:40")).expect("watermark");
    w.watermark(Stream::Me, t("14:30:40")).expect("watermark");
    assert_eq!(
        f.contents(),
        format!(
            "{HEADER}\n**[14:30:12] Me:** Me earlier\n\n\
             **[14:30:15] Them:** Them first\n"
        )
    );
}

#[test]
fn watermarks_never_move_back() {
    let f = Fixture::new();
    let mut w = f.create(BOTH);
    w.watermark(Stream::Them, t("14:30:20")).expect("watermark");
    w.watermark(Stream::Them, t("14:30:10")).expect("watermark");
    w.submit(result(Stream::Me, "14:30:15", "Hallo"))
        .expect("submit");
    assert_eq!(
        f.contents(),
        format!("{HEADER}\n**[14:30:15] Me:** Hallo\n")
    );
}

#[test]
fn time_is_rendered_in_the_timestamps_offset() {
    let f = Fixture::new();
    let mut w = f.create(&[Stream::Me]);
    let mut line = result(Stream::Me, "14:30:12", "Hallo");
    // Same instant as 14:30:12+01:00, but carrying UTC: renders as 13:30:12.
    line.t0 = at("2026-12-12T13:30:12+00:00");
    w.submit(line).expect("submit");
    assert_eq!(
        f.contents(),
        format!("{HEADER}\n**[13:30:12] Me:** Hallo\n")
    );
}

#[test]
fn a_deleted_file_is_recreated_with_the_original_frontmatter() {
    let f = Fixture::new();
    let mut w = f.create(&[Stream::Me]);
    w.submit(result(Stream::Me, "14:30:12", "Vorher"))
        .expect("submit");
    fs::remove_file(&f.path).expect("user deletes the transcript");
    w.submit(result(Stream::Me, "14:30:30", "Nachher"))
        .expect("submit");
    assert_eq!(
        f.contents(),
        format!("{HEADER}\n**[14:30:30] Me:** Nachher\n")
    );
}

#[test]
fn a_renamed_file_is_recreated_at_the_original_path() {
    let f = Fixture::new();
    let mut w = f.create(&[Stream::Me]);
    w.submit(result(Stream::Me, "14:30:12", "Vorher"))
        .expect("submit");
    let moved = f.path.with_file_name("renamed.md");
    fs::rename(&f.path, &moved).expect("user renames the transcript");
    w.submit(result(Stream::Me, "14:30:30", "Nachher"))
        .expect("submit");
    assert_eq!(
        f.contents(),
        format!("{HEADER}\n**[14:30:30] Me:** Nachher\n")
    );
    assert_eq!(
        fs::read_to_string(&moved).expect("read moved"),
        format!("{HEADER}\n**[14:30:12] Me:** Vorher\n"),
        "the renamed copy is left alone"
    );
}

#[test]
fn finish_flushes_pending_in_start_order_and_sets_done_and_ended() {
    let f = Fixture::new();
    let mut w = f.create(BOTH);
    w.submit(result(
        Stream::Them,
        "14:30:15",
        "Quick update from our side",
    ))
    .expect("submit");
    w.submit(result(Stream::Me, "14:30:12", "Hallo zusammen"))
        .expect("submit");
    assert_eq!(f.contents(), HEADER, "both still wait on the other stream");

    w.finish(FinishStatus::Done, t("15:02:07")).expect("finish");

    assert_eq!(
        f.contents(),
        "---\n\
         type: \"Meeting Note\"\n\
         title: \"2026-12-12 1430 Weekly\"\n\
         source: \"../meetings/weekly.md\"\n\
         started: 2026-12-12T14:30:00+01:00\n\
         ended: 2026-12-12T15:02:07+01:00\n\
         model: \"cohere-transcribe-2.0\"\n\
         transcription: done\n\
         ---\n\
         \n**[14:30:12] Me:** Hallo zusammen\n\
         \n**[14:30:15] Them:** Quick update from our side\n"
    );
}

#[test]
fn finish_recovered_sets_status_recovered() {
    let f = Fixture::new();
    let mut w = f.create(&[Stream::Me]);
    w.submit(result(Stream::Me, "14:30:12", "Hallo"))
        .expect("submit");
    w.finish(FinishStatus::Recovered, t("14:45:00"))
        .expect("finish");
    assert_eq!(
        f.contents(),
        "---\n\
         type: \"Meeting Note\"\n\
         title: \"2026-12-12 1430 Weekly\"\n\
         source: \"../meetings/weekly.md\"\n\
         started: 2026-12-12T14:30:00+01:00\n\
         ended: 2026-12-12T14:45:00+01:00\n\
         model: \"cohere-transcribe-2.0\"\n\
         transcription: recovered\n\
         ---\n\
         \n**[14:30:12] Me:** Hallo\n"
    );
}

/// The frontmatter after `finish(Done, 14:31:00)`.
const DONE_1431: &str = "---\n\
type: \"Meeting Note\"\n\
title: \"2026-12-12 1430 Weekly\"\n\
source: \"../meetings/weekly.md\"\n\
started: 2026-12-12T14:30:00+01:00\n\
ended: 2026-12-12T14:31:00+01:00\n\
model: \"cohere-transcribe-2.0\"\n\
transcription: done\n\
---\n";

#[test]
fn finish_preserves_the_body_exactly() {
    let f = Fixture::new();
    let mut w = f.create(&[Stream::Me]);
    // Whatever is below the frontmatter stays byte for byte, even odd content.
    let body = "\n**[14:30:12] Me:** a\n---\nnot: frontmatter\n---\n\n\n";
    fs::write(&f.path, format!("{HEADER}{body}")).expect("seed body");
    w.finish(FinishStatus::Done, t("14:31:00")).expect("finish");
    assert_eq!(f.contents(), format!("{DONE_1431}{body}"));
}

#[test]
fn finish_keeps_a_file_without_frontmatter_as_body() {
    let f = Fixture::new();
    let mut w = f.create(&[Stream::Me]);
    fs::write(&f.path, "frontmatter gone\n").expect("user rewrote the file");
    w.finish(FinishStatus::Done, t("14:31:00")).expect("finish");
    assert_eq!(f.contents(), format!("{DONE_1431}frontmatter gone\n"));
}

#[test]
fn equal_start_times_keep_arrival_order() {
    let f = Fixture::new();
    let mut w = f.create(BOTH);
    w.submit(result(Stream::Them, "14:30:12", "Them arrived first"))
        .expect("submit");
    w.submit(result(Stream::Me, "14:30:12", "Me arrived second"))
        .expect("submit");
    w.watermark(Stream::Me, t("14:30:20")).expect("watermark");
    w.watermark(Stream::Them, t("14:30:20")).expect("watermark");
    assert_eq!(
        f.contents(),
        format!(
            "{HEADER}\n**[14:30:12] Them:** Them arrived first\n\n\
             **[14:30:12] Me:** Me arrived second\n"
        )
    );
}

#[cfg(unix)]
fn set_mode(path: &Path, mode: u32) {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(mode)).expect("chmod");
}

#[cfg(unix)]
fn mode(path: &Path) -> u32 {
    use std::os::unix::fs::PermissionsExt;
    fs::metadata(path).expect("metadata").permissions().mode() & 0o777
}

/// A failed finish (disk full, vault gone) keeps every pending line, so a
/// later finish writes them all.
#[cfg(unix)]
#[test]
fn a_failed_finish_can_be_retried_without_losing_lines() {
    let f = Fixture::new();
    let mut w = f.create(BOTH);
    w.submit(result(
        Stream::Them,
        "14:30:15",
        "Quick update from our side",
    ))
    .expect("submit");
    w.submit(result(Stream::Me, "14:30:12", "Hallo zusammen"))
        .expect("submit");
    assert_eq!(f.contents(), HEADER);

    set_mode(&f.path, 0o444);
    if OpenOptions::new().append(true).open(&f.path).is_ok() {
        set_mode(&f.path, 0o644);
        eprintln!("skipped: running as root, permissions are not enforced");
        return;
    }
    let err = w
        .finish(FinishStatus::Done, t("14:31:00"))
        .expect_err("the append must fail");
    assert!(matches!(err, WriterError::Io { .. }), "{err:?}");
    set_mode(&f.path, 0o644);
    assert_eq!(f.contents(), HEADER);

    w.finish(FinishStatus::Done, t("14:31:00"))
        .expect("retried finish");
    let expected = format!(
        "{DONE_1431}\n**[14:30:12] Me:** Hallo zusammen\n\n\
         **[14:30:15] Them:** Quick update from our side\n"
    );
    assert_eq!(f.contents(), expected);

    // Finishing again is a no-op; feeding a finished writer is an error.
    w.finish(FinishStatus::Recovered, t("15:00:00"))
        .expect("second finish is a no-op");
    assert!(matches!(
        w.submit(result(Stream::Me, "14:31:30", "zu spät")),
        Err(WriterError::Finished)
    ));
    assert!(matches!(
        w.watermark(Stream::Me, t("14:32:00")),
        Err(WriterError::Finished)
    ));
    assert!(matches!(
        w.remove_stream(Stream::Me),
        Err(WriterError::Finished)
    ));
    assert_eq!(f.contents(), expected);
}

#[cfg(unix)]
#[test]
fn finish_keeps_the_transcripts_permissions() {
    let f = Fixture::new();
    let mut w = f.create(&[Stream::Me]);
    set_mode(&f.path, 0o600);
    w.finish(FinishStatus::Done, t("14:31:00")).expect("finish");
    assert_eq!(mode(&f.path), 0o600);
    assert_eq!(f.contents(), DONE_1431);
}

#[test]
fn finish_recreates_a_deleted_empty_transcript() {
    let f = Fixture::new();
    let mut w = f.create(&[Stream::Me]);
    fs::remove_file(&f.path).expect("user deletes the transcript");
    w.finish(FinishStatus::Done, t("14:31:00")).expect("finish");
    assert_eq!(
        f.contents(),
        "---\n\
         type: \"Meeting Note\"\n\
         title: \"2026-12-12 1430 Weekly\"\n\
         source: \"../meetings/weekly.md\"\n\
         started: 2026-12-12T14:30:00+01:00\n\
         ended: 2026-12-12T14:31:00+01:00\n\
         model: \"cohere-transcribe-2.0\"\n\
         transcription: done\n\
         ---\n"
    );
}

#[test]
fn finish_leaves_no_temp_file_behind() {
    let f = Fixture::new();
    let mut w = f.create(&[Stream::Me]);
    w.finish(FinishStatus::Done, t("14:31:00")).expect("finish");
    let dir = f.path.parent().expect("parent");
    let names: Vec<_> = fs::read_dir(dir)
        .expect("read dir")
        .map(|e| e.expect("entry").file_name())
        .collect();
    assert_eq!(names, vec![f.path.file_name().expect("name").to_owned()]);
}

/// A failed finish leaves the writer live with its ordering intact: later
/// results still wait for the other stream's watermark.
#[cfg(unix)]
#[test]
fn a_failed_finish_keeps_ordering_for_later_results() {
    let f = Fixture::new();
    let mut w = f.create(BOTH);
    w.submit(result(Stream::Them, "14:30:15", "Them eins"))
        .expect("submit");

    set_mode(&f.path, 0o444);
    if OpenOptions::new().append(true).open(&f.path).is_ok() {
        set_mode(&f.path, 0o644);
        eprintln!("skipped: running as root, permissions are not enforced");
        return;
    }
    w.finish(FinishStatus::Done, t("14:31:00"))
        .expect_err("the append must fail");
    set_mode(&f.path, 0o644);

    // Me's watermark is still at the start: Them must keep waiting.
    w.submit(result(Stream::Them, "14:30:20", "Them zwei"))
        .expect("submit");
    assert_eq!(f.contents(), HEADER);
    w.submit(result(Stream::Me, "14:30:12", "Me zuerst"))
        .expect("submit");
    w.watermark(Stream::Them, t("14:30:25")).expect("watermark");
    assert_eq!(
        f.contents(),
        format!("{HEADER}\n**[14:30:12] Me:** Me zuerst\n"),
        "Me's watermark still holds Them back"
    );
    w.watermark(Stream::Me, t("14:30:25")).expect("watermark");
    let lines = "\n**[14:30:12] Me:** Me zuerst\n\
                 \n**[14:30:15] Them:** Them eins\n\
                 \n**[14:30:20] Them:** Them zwei\n";
    assert_eq!(f.contents(), format!("{HEADER}{lines}"));

    w.finish(FinishStatus::Done, t("14:31:00")).expect("finish");
    assert_eq!(f.contents(), format!("{DONE_1431}{lines}"));
}

#[test]
fn oldest_pending_reports_the_earliest_unwritten_line_per_stream() {
    let f = Fixture::new();
    let mut w = f.create(BOTH);
    assert_eq!(w.oldest_pending(Stream::Me), None);
    w.submit(result(Stream::Me, "14:30:20", "later"))
        .expect("submit");
    w.submit(result(Stream::Me, "14:30:12", "first"))
        .expect("submit");
    w.submit(result(Stream::Them, "14:30:15", "them"))
        .expect("submit");
    assert_eq!(w.oldest_pending(Stream::Me), Some(t("14:30:12")));
    assert_eq!(w.oldest_pending(Stream::Them), Some(t("14:30:15")));

    // Them passes 14:30:12 only: "first" is written, "later" still waits.
    w.watermark(Stream::Them, t("14:30:13")).expect("watermark");
    assert_eq!(w.oldest_pending(Stream::Me), Some(t("14:30:20")));

    // A whitespace-only result leaves the queue like a written one.
    w.submit(result(Stream::Them, "14:30:16", "  "))
        .expect("submit");
    w.watermark(Stream::Me, t("14:30:30")).expect("watermark");
    assert_eq!(w.oldest_pending(Stream::Them), None);
}

#[test]
fn normalize_text_matches_what_is_written() {
    assert_eq!(normalize_text("  a \n b\t c "), Some("a b c".to_owned()));
    assert_eq!(normalize_text(" \n "), None);
}

#[test]
fn open_existing_keeps_the_body_and_appends() {
    let f = Fixture::new();
    let mut w = f.create(BOTH);
    w.submit(result(Stream::Me, "14:30:12", "Hallo"))
        .expect("submit");
    w.remove_stream(Stream::Them).expect("remove");
    drop(w);
    let before = f.contents();

    let mut w = TranscriptWriter::open_existing(
        &f.path,
        frontmatter(Some("../meetings/weekly.md")),
        &[Stream::Me],
    )
    .expect("open existing");
    assert_eq!(f.contents(), before, "opening writes nothing");
    w.submit(result(Stream::Me, "14:30:20", "Weiter"))
        .expect("submit");
    w.finish(FinishStatus::Recovered, t("14:31:00"))
        .expect("finish");

    let contents = f.contents();
    assert!(contents.contains("transcription: recovered\n"));
    assert!(contents.ends_with("---\n\n**[14:30:12] Me:** Hallo\n\n**[14:30:20] Me:** Weiter\n"));
}

#[test]
fn open_existing_recreates_a_missing_transcript_with_the_frontmatter() {
    let f = Fixture::new();
    let mut w =
        TranscriptWriter::open_existing(&f.path, frontmatter(Some("../meetings/weekly.md")), BOTH)
            .expect("open existing");
    assert_eq!(f.contents(), HEADER);
    w.remove_stream(Stream::Them).expect("remove");
    w.submit(result(Stream::Me, "14:30:20", "Weiter"))
        .expect("submit");
    assert_eq!(
        f.contents(),
        format!("{HEADER}\n**[14:30:20] Me:** Weiter\n")
    );
}

#[test]
fn finished_status_reads_the_frontmatter() {
    let f = Fixture::new();
    assert_eq!(finished_status(&f.path).expect("missing"), None);
    let mut w = f.create(BOTH);
    assert_eq!(finished_status(&f.path).expect("read"), None);
    w.finish(FinishStatus::Done, t("14:31:00")).expect("finish");
    assert_eq!(
        finished_status(&f.path).expect("read"),
        Some(FinishStatus::Done)
    );
    fs::write(&f.path, "no frontmatter\ntranscription: done\n").expect("write");
    assert_eq!(finished_status(&f.path).expect("read"), None);
}

#[test]
fn finished_status_reads_the_key_older_transcripts_used() {
    let f = Fixture::new();
    fs::write(
        &f.path,
        "---\nstarted: 2026-12-12T14:30:00+01:00\nstatus: recovered\n---\n",
    )
    .expect("write");
    assert_eq!(
        finished_status(&f.path).expect("read"),
        Some(FinishStatus::Recovered)
    );
    fs::write(&f.path, "---\nstatus: transcribing\n---\n").expect("write");
    assert_eq!(finished_status(&f.path).expect("read"), None);
}
