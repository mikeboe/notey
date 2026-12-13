import { describe, expect, it } from "vitest";
import { extensionThemes, fetchGalleryTheme, fileUrl, searchColorThemes, searchThemes, type GalleryExtension } from "./themeGallery";

const EXT: GalleryExtension = { namespace: "sdras", name: "night-owl", version: "2.1.1", displayName: "Night Owl", description: "", downloads: 1 };
const ROOT = "https://open-vsx.org/vscode/unpkg/sdras/night-owl/2.1.1/extension";

/** A fetch that serves `files` by URL and 404s everything else; records the URLs asked for. */
function fakeFetch(files: Record<string, unknown>) {
  const asked: string[] = [];
  const f = async (url: string) => {
    asked.push(url);
    const body = files[url];
    if (body === undefined) return new Response("not found", { status: 404 });
    return new Response(typeof body === "string" ? body : JSON.stringify(body));
  };
  return Object.assign(f, { asked });
}

describe("theme gallery (Open VSX)", () => {
  it("searches theme extensions and drops built-in, deprecated or incomplete ones", async () => {
    const f = fakeFetch({});
    const url = "https://open-vsx.org/api/-/search?category=Themes&size=30&query=night%20owl";
    const search = fakeFetch({
      [url]: {
        extensions: [
          { namespace: "sdras", name: "night-owl", version: "2.1.1", displayName: "Night Owl", downloadCount: 5, files: { icon: "https://i" } },
          { namespace: "old", name: "x", version: "1", deprecated: true },
          { namespace: "vscode", name: "theme-monokai", version: "1" },
          { name: "no-namespace", version: "1" },
        ],
      },
    });
    expect(await searchThemes(" night owl ", search)).toEqual([
      { namespace: "sdras", name: "night-owl", version: "2.1.1", displayName: "Night Owl", description: "", downloads: 5, icon: "https://i" },
    ]);
    await expect(searchThemes("x", f)).rejects.toThrow(/404/);
  });

  it("builds file URLs relative to the extension root", () => {
    expect(fileUrl(EXT, "./themes/Night Owl-color-theme.json")).toBe(`${ROOT}/themes/Night%20Owl-color-theme.json`);
    expect(fileUrl(EXT, "themes/sub/../base.json")).toBe(`${ROOT}/themes/base.json`);
  });

  it("lists the themes an extension contributes", async () => {
    const f = fakeFetch({
      [`${ROOT}/package.json`]: '{ "contributes": { "themes": [ { "label": "Night Owl", "uiTheme": "vs-dark", "path": "./themes/a.json" }, { "uiTheme": "vs", "path": "./themes/Light.json" }, { "label": "broken" } ] } }',
    });
    expect(await extensionThemes(EXT, f)).toEqual([
      { label: "Night Owl", uiTheme: "vs-dark", path: "./themes/a.json" },
      { label: "Light", uiTheme: "vs", path: "./themes/Light.json" },
    ]);
  });

  it("fetches a theme with its includes; the including file wins", async () => {
    const f = fakeFetch({
      [`${ROOT}/themes/light.json`]: `{
        // JSONC, like most theme files
        "include": "./base.json",
        "colors": { "editor.background": "#fbfbfb" },
        "tokenColors": [ { "scope": "string", "settings": { "foreground": "#c96765" } } ],
      }`,
      [`${ROOT}/themes/base.json`]: {
        type: "dark",
        colors: { "editor.background": "#000000", "editor.foreground": "#403f53" },
        tokenColors: [
          { scope: "string", settings: { foreground: "#111111" } },
          { scope: "comment", settings: { foreground: "#989fb1" } },
        ],
      },
    });
    const t = await fetchGalleryTheme(EXT, { label: "Light Owl", uiTheme: "vs", path: "./themes/light.json" }, f);
    expect(t).toMatchObject({ id: "vscode:sdras.night-owl:light-owl", name: "Light Owl", type: "light", imported: true });
    expect(t.colors).toMatchObject({ background: "#fbfbfb", foreground: "#403f53", "syntax-string": "#c96765", "syntax-comment": "#989fb1" });
  });

  it("ignores token colours given as a .tmTheme path", async () => {
    const f = fakeFetch({ [`${ROOT}/t.json`]: { colors: { "editor.background": "#1e1e1e" }, tokenColors: "./x.tmTheme" } });
    const t = await fetchGalleryTheme(EXT, { label: "T", uiTheme: "vs-dark", path: "t.json" }, f);
    expect(t.colors.background).toBe("#1e1e1e");
    expect(f.asked).toEqual([`${ROOT}/t.json`]);
  });

  it("keeps only extensions that contribute colour themes", async () => {
    const url = "https://open-vsx.org/api/-/search?category=Themes&size=30&query=x";
    const ext = (name: string) => ({ namespace: "n", name, version: "1", displayName: name });
    const pkg = (name: string) => `https://open-vsx.org/vscode/unpkg/n/${name}/1/extension/package.json`;
    const f = fakeFetch({
      [url]: { extensions: [ext("color"), ext("icons"), ext("unreadable")] },
      [pkg("color")]: { contributes: { themes: [{ label: "C", uiTheme: "vs-dark", path: "c.json" }] } },
      [pkg("icons")]: { contributes: { iconThemes: [{ id: "i", path: "i.json" }] } },
    });
    const r = await searchColorThemes("x", f);
    expect(r.map((x) => x.name)).toEqual(["color", "unreadable"]);
    expect(r[0].themes).toEqual([{ label: "C", uiTheme: "vs-dark", path: "c.json" }]);
    expect(r[1].themes).toBeUndefined();
  });
});
