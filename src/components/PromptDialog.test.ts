/**
 * One prompt at a time: a displaced request is answered null (cancelled), so no caller waits
 * forever — in particular a displaced quit question answers Cancel to the backend.
 */
import { describe, expect, it, vi } from "vitest";
import { askChoice, askText, confirmAction } from "./PromptDialog";
import { confirmQuit } from "./confirmQuit";
import { quitRequestHandler, type QuitChoice } from "@/lib/transcription";

describe("PromptDialog requests", () => {
  it("a second prompt resolves the first as null", async () => {
    const first = askText({ title: "Rename" });
    const second = confirmAction({ title: "Delete?" });
    await expect(first).resolves.toBeNull();
    const third = askChoice({ title: "Open", choices: [{ value: "here", label: "Here" }] });
    await expect(second).resolves.toBe(false);
    const aborter = new AbortController();
    const fourth = confirmAction({ title: "Quit?" }, aborter.signal);
    await expect(third).resolves.toBeNull();
    aborter.abort();
    await expect(fourth).resolves.toBe(false);
  });

  it("an abort after the dialog was displaced leaves the newer one open", async () => {
    const aborter = new AbortController();
    const first = confirmAction({ title: "A" }, aborter.signal);
    let newerSettled = false;
    const newer = askText({ title: "B" }).then((v) => ((newerSettled = true), v));
    await expect(first).resolves.toBe(false);
    aborter.abort();
    await Promise.resolve();
    expect(newerSettled).toBe(false);
    // Clean up: displace it.
    void askText({ title: "C" });
    await expect(newer).resolves.toBeNull();
  });

  it("an already aborted signal cancels at once without displacing", async () => {
    const open = askText({ title: "Open" });
    const aborter = new AbortController();
    aborter.abort();
    await expect(confirmAction({ title: "X" }, aborter.signal)).resolves.toBe(false);
    void askText({ title: "cleanup" });
    await expect(open).resolves.toBeNull();
  });

  it("a displaced quit dialog sends cancel", async () => {
    const answer = vi.fn(async (_: QuitChoice) => {});
    const quit = quitRequestHandler(confirmQuit, answer);
    const asked = quit.request();
    const other = askText({ title: "New note" });
    await asked;
    expect(answer).toHaveBeenCalledExactlyOnceWith("cancel");
    void askText({ title: "cleanup" });
    await expect(other).resolves.toBeNull();
  });
});
