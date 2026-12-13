import { describe, expect, it } from "vitest";
import { looksLikeUrl, pickSource, type Source } from "./okfFields";

const kickoff = { path: "meetings/k.md", title: "Kickoff" };

describe("pickSource", () => {
  it("sets the vault-absolute resource and the title on an empty source", () => {
    expect(pickSource({}, kickoff, "")).toEqual({ resource: "/meetings/k.md", title: "Kickoff" });
  });

  it("treats an empty title as missing", () => {
    expect(pickSource({ id: "s1", resource: "", title: "" }, kickoff, "")).toEqual({
      id: "s1",
      resource: "/meetings/k.md",
      title: "Kickoff",
    });
  });

  it("keeps an existing title", () => {
    expect(pickSource({ title: "Mine" }, kickoff, "")).toEqual({ resource: "/meetings/k.md", title: "Mine" });
  });

  it("keeps id and unknown keys and overwrites a typed resource", () => {
    const src: Source = { id: "s2", resource: "/mee", note: "see p. 4" };
    expect(pickSource(src, kickoff, "")).toEqual({ id: "s2", resource: "/meetings/k.md", title: "Kickoff", note: "see p. 4" });
  });

  it("strips the workspace prefix of the note's vault", () => {
    expect(pickSource({}, { path: "work/meetings/k.md", title: "Kickoff" }, "work/").resource).toBe("/meetings/k.md");
  });

  it("leaves spaces unencoded", () => {
    const note = { path: "meetings/2026-11-04 Kickoff.md", title: "2026-11-04 Kickoff" };
    expect(pickSource({}, note, "").resource).toBe("/meetings/2026-11-04 Kickoff.md");
  });

  it("does not mutate the source", () => {
    const src: Source = { id: "s1" };
    pickSource(src, kickoff, "");
    expect(src).toEqual({ id: "s1" });
  });
});

describe("looksLikeUrl", () => {
  it.each(["https://example.com", "http://x", "  ftp://host/file", "file:///tmp/a.pdf", "mailto:a@b.c", "DOI:10.1000/182", "urn:isbn:0451450523"])(
    "treats %s as a URL",
    (text) => expect(looksLikeUrl(text)).toBe(true),
  );

  it.each(["", "meeting", "meeting:", "meeting: notes", "/meetings/k.md", "kickoff", "c:"])("treats %j as a note query", (text) =>
    expect(looksLikeUrl(text)).toBe(false),
  );
});
