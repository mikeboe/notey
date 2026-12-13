import { describe, expect, it } from "vitest";
import { BUILTIN_THEMES, TOKENS, parseJsonc, vscodeToTheme } from "./themes";

describe("themes", () => {
  it("built-in themes only set known tokens", () => {
    for (const t of BUILTIN_THEMES) for (const k of Object.keys(t.colors)) expect(TOKENS).toContain(k);
  });

  it("parses JSONC (comments, trailing commas, // inside strings)", () => {
    expect(parseJsonc('{\n // c\n "a": "http://x", /* b */ "b": [1, 2,],\n}')).toEqual({ a: "http://x", b: [1, 2] });
  });

  it("maps a VS Code theme", () => {
    const t = vscodeToTheme({
      name: "My Owl",
      type: "dark",
      colors: { "editor.background": "#011627", "editor.foreground": "#d6deeb", "sideBar.background": "#01111d", "terminal.ansiBrightRed": "#ff0000" },
      tokenColors: [
        { scope: "string", settings: { foreground: "#ecc48d" } },
        { scope: ["keyword", "storage.type"], settings: { foreground: "#c792ea" } },
        { scope: "keyword.control", settings: { foreground: "#ffffff" } },
        { scope: "markup.heading, entity.name.section", settings: { foreground: "#82aaff" } },
        { scope: "meta.thing string", settings: { foreground: "#000000" } },
        { scope: "comment", settings: { fontStyle: "italic" } },
      ],
    });
    expect(t).toMatchObject({ id: "vscode:my-owl", name: "My Owl", type: "dark", imported: true });
    expect(t.colors).toMatchObject({
      background: "#011627",
      foreground: "#d6deeb",
      sidebar: "#01111d",
      "ansi-bright-red": "#ff0000",
      "syntax-string": "#ecc48d",
      "syntax-keyword": "#c792ea",
      "syntax-heading": "#82aaff",
    });
    expect(t.colors["syntax-comment"]).toBeUndefined();
  });

  it("guesses the type from the background when missing", () => {
    expect(vscodeToTheme({ colors: { "editor.background": "#fbfbfb" } }, "x").type).toBe("light");
    expect(vscodeToTheme({ colors: { "editor.background": "#1e1e1e" } }, "x").type).toBe("dark");
  });

  it("rejects files that are not themes", () => {
    expect(() => vscodeToTheme({ foo: 1 })).toThrow(/Not a VS Code theme/);
  });
});
