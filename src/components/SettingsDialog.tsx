import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { AppWindow, AudioLines, BookMarked, FolderGit2, FolderInput, FolderTree, GitBranch, Keyboard, Palette, Pencil, Plus, Settings2, Trash2, X } from "lucide-react";
import { toast } from "sonner";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectSeparator, SelectTrigger, SelectValue } from "@/components/ui/select";
import { currentVault, useApp, type Settings, type SettingsTab, type Vault } from "@/lib/store";
import { fs, gitApi, openWindow } from "@/lib/backend";
import type { ConfigScope, ConfigValue } from "@/lib/gitparse";
import { pickAndOpenFolder } from "@/lib/openFolder";
import { Textarea } from "@/components/ui/textarea";
import { isTranscriptionModel, modelChoices, transcriptionOptions, type ModelChoice } from "@/lib/transcription";
import { TRANSCRIPTION_TEXT } from "@/lib/transcriptionStrings";
import { COMMANDS } from "./CommandPalette";
import { TranscriptionModels } from "./TranscriptionModels";
import { ThemeGallery } from "./ThemeGallery";
import {
  addImportedTheme,
  allThemes,
  loadPrefs,
  parseJsonc,
  removeImportedTheme,
  savePrefs,
  subscribeThemes,
  themesVersion,
  vscodeToTheme,
  type ThemeDef,
} from "@/lib/themes";

/** Settings → Transcription wording (checked by the wording test with the rest of the feature). */
const TT = TRANSCRIPTION_TEXT.settings;

const SECTIONS: { id: SettingsTab; label: string; icon: typeof Settings2 }[] = [
  { id: "general", label: "General", icon: Settings2 },
  { id: "appearance", label: "Appearance", icon: Palette },
  { id: "editor", label: "Editor", icon: Pencil },
  { id: "files", label: "Files", icon: FolderTree },
  { id: "bundle", label: "OKF bundle", icon: BookMarked },
  { id: "git", label: "Git", icon: GitBranch },
  { id: "transcription", label: TT.section, icon: AudioLines },
  { id: "shortcuts", label: "Shortcuts", icon: Keyboard },
];

function Section({ title, description, children }: { title: string; description?: string; children: React.ReactNode }) {
  return (
    <section className="space-y-3">
      <div>
        <h3 className="text-sm font-semibold">{title}</h3>
        {description && <p className="text-xs text-muted-foreground">{description}</p>}
      </div>
      {children}
    </section>
  );
}

/** A switch as a row: label and hint on the left, switch on the right. */
function SwitchRow({ id, label, hint, checked, onCheckedChange }: { id: string; label: string; hint?: string; checked: boolean; onCheckedChange(v: boolean): void }) {
  return (
    <div className="flex items-start justify-between gap-4 rounded-lg border bg-card px-3 py-2.5">
      <Label htmlFor={id} className="block font-normal leading-snug">
        {label}
        {hint && <span className="mt-0.5 block text-xs text-muted-foreground">{hint}</span>}
      </Label>
      <Switch id={id} checked={checked} onCheckedChange={onCheckedChange} />
    </div>
  );
}

/** A boolean setting as a row. */
function Toggle({ k, label, hint }: { k: keyof Settings; label: string; hint?: string }) {
  const checked = useApp((s) => s.settings[k]) as boolean;
  const update = useApp((s) => s.updateSettings);
  return <SwitchRow id={`setting-${k}`} label={label} {...(hint ? { hint } : {})} checked={checked} onCheckedChange={(v) => update({ [k]: v } as Partial<Settings>)} />;
}

const themeLabel = (t: ThemeDef) => (t.imported ? `${t.name} (VS Code)` : t.name);

function ThemeSelect({ value, onChange, themes, system }: { value: string; onChange(id: string): void; themes: ThemeDef[]; system?: boolean }) {
  const group = (type: ThemeDef["type"], label: string) => {
    const list = themes.filter((t) => t.type === type);
    return (
      list.length > 0 && (
        <SelectGroup>
          <SelectLabel>{label}</SelectLabel>
          {list.map((t) => (
            <SelectItem key={t.id} value={t.id}>
              {themeLabel(t)}
            </SelectItem>
          ))}
        </SelectGroup>
      )
    );
  };
  return (
    <Select value={value} onValueChange={(v) => v && onChange(v as string)}>
      <SelectTrigger className="w-44">
        <SelectValue>{(v: string) => (v === "system" ? "System" : (themes.find((t) => t.id === v) ? themeLabel(themes.find((t) => t.id === v)!) : v))}</SelectValue>
      </SelectTrigger>
      <SelectContent>
        {system && (
          <>
            <SelectItem value="system">System</SelectItem>
            <SelectSeparator />
          </>
        )}
        {group("light", "Light")}
        {group("dark", "Dark")}
      </SelectContent>
    </Select>
  );
}

function AppearanceSection() {
  useSyncExternalStore(subscribeThemes, themesVersion);
  const prefs = loadPrefs();
  const themes = allThemes();
  const imported = themes.filter((t) => t.imported);
  const file = useRef<HTMLInputElement>(null);

  const importFile = async (f: File) => {
    try {
      const t = vscodeToTheme(parseJsonc(await f.text()), f.name.replace(/\.json$/i, ""));
      addImportedTheme(t);
      toast.success(`Imported “${t.name}”`);
    } catch (e) {
      toast.error(`${f.name}: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  return (
    <Section title="Appearance" description="Colours apply to the whole app: UI, editor, preview, diffs and terminal.">
      <div className="space-y-2">
        <div className="flex items-center justify-between rounded-lg border bg-card px-3 py-2">
          <Label className="flex items-center gap-2">
            <Palette className="size-4 text-muted-foreground" /> Theme
          </Label>
          <ThemeSelect system value={prefs.theme} themes={themes} onChange={(theme) => savePrefs({ theme })} />
        </div>
        {prefs.theme === "system" && (
          <>
            <div className="flex items-center justify-between rounded-lg border bg-card px-3 py-2">
              <Label className="block font-normal">
                Light appearance
                <span className="mt-0.5 block text-xs text-muted-foreground">Used while macOS is in light mode.</span>
              </Label>
              <ThemeSelect value={prefs.light} themes={themes.filter((t) => t.type === "light")} onChange={(light) => savePrefs({ light })} />
            </div>
            <div className="flex items-center justify-between rounded-lg border bg-card px-3 py-2">
              <Label className="block font-normal">
                Dark appearance
                <span className="mt-0.5 block text-xs text-muted-foreground">Used while macOS is in dark mode.</span>
              </Label>
              <ThemeSelect value={prefs.dark} themes={themes.filter((t) => t.type === "dark")} onChange={(dark) => savePrefs({ dark })} />
            </div>
          </>
        )}
        <div className="space-y-2 rounded-lg border bg-card px-3 py-2.5">
          <div className="flex items-start justify-between gap-4">
            <Label className="block font-normal leading-snug">
              VS Code themes
              <span className="mt-0.5 block text-xs text-muted-foreground">
                Install one from Open VSX below, or import a colour theme <code>.json</code>, e.g. from{" "}
                <code>~/.vscode/extensions/&lt;theme&gt;/themes/</code>.
              </span>
            </Label>
            <Button size="sm" variant="outline" onClick={() => file.current?.click()}>
              <Plus /> Import…
            </Button>
            <input
              ref={file}
              type="file"
              accept=".json,application/json"
              multiple
              hidden
              onChange={(e) => {
                for (const f of e.target.files ?? []) void importFile(f);
                e.target.value = "";
              }}
            />
          </div>
          <ThemeGallery />
          {imported.length > 0 && <p className="pt-1 text-xs font-medium text-muted-foreground">Installed</p>}
          {imported.map((t) => (
            <div key={t.id} className="flex items-center gap-2 text-sm">
              <span className="flex-1 truncate">{t.name}</span>
              <span className="text-xs text-muted-foreground">{t.type}</span>
              <Button size="icon-xs" variant="ghost" title={`Remove ${t.name}`} onClick={() => removeImportedTheme(t.id)}>
                <Trash2 />
              </Button>
            </div>
          ))}
        </div>
      </div>
    </Section>
  );
}

function GeneralSection() {
  const vaults = useApp((s) => s.vaults);
  const set = useApp((s) => s.set);
  return (
    <div className="space-y-6">
      <Section
        title={vaults.length > 1 ? "Workspace" : "Vault"}
        description={
          vaults.length > 1
            ? "The vault folders this window shows side by side. Each one keeps its own git repository and OKF bundle."
            : "The folder this window edits. Add more folders to work on several vaults and repositories in one window."
        }
      >
        <div className="divide-y rounded-lg border bg-card">
          {vaults.map((v) => (
            <div key={v.root} className="flex items-center gap-2 px-3 py-2">
              <FolderGit2 className="size-4 shrink-0 text-muted-foreground" />
              {vaults.length > 1 && <span className="shrink-0 text-xs font-medium">{v.name}</span>}
              <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground" title={v.root}>
                {v.root}
              </span>
              {vaults.length > 1 && (
                <>
                  <Button size="icon-sm" variant="ghost" aria-label={`Open ${v.name} in a new window`} title="Open in new window" onClick={() => void openWindow([v.root])}>
                    <AppWindow />
                  </Button>
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    aria-label={`Remove ${v.name} from the workspace`}
                    title="Remove from workspace (the folder stays on disk)"
                    onClick={() => void useApp.getState().removeVault(v.root).catch((e) => toast.error(String(e)))}
                  >
                    <X />
                  </Button>
                </>
              )}
            </div>
          ))}
        </div>
        <div className="flex gap-2">
          <Button size="sm" variant="outline" onClick={() => void pickAndOpenFolder("add")}>
            <FolderInput /> Add folder to workspace…
          </Button>
          <Button size="sm" variant="outline" onClick={() => void pickAndOpenFolder("window")}>
            <AppWindow /> Open folder in new window…
          </Button>
          <Button size="sm" variant="ghost" className="ml-auto" onClick={() => (set({ settingsOpen: false }), useApp.getState().closeVault())}>
            Close {vaults.length > 1 ? "workspace" : "vault"}
          </Button>
        </div>
      </Section>
    </div>
  );
}

function RemoteRow({ root, name, url, onChanged }: { root: string; name: string; url: string; onChanged(): void }) {
  const [draft, setDraft] = useState(url);
  useEffect(() => setDraft(url), [url]);
  const run = (fn: () => Promise<unknown>, msg: string) => async () => {
    try {
      await fn();
      toast.success(msg);
      onChanged();
    } catch (e) {
      toast.error(String(e instanceof Error ? e.message : e));
    }
  };
  return (
    <div className="flex items-center gap-2">
      <span className="w-16 shrink-0 truncate font-mono text-xs font-medium">{name}</span>
      <Input
        className="h-8 flex-1 font-mono text-xs md:text-xs"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => e.key === "Enter" && draft.trim() !== url && void run(() => gitApi.setRemoteUrl(root, name, draft.trim()), `Updated ${name}`)()}
      />
      <Button size="sm" variant="outline" disabled={!draft.trim() || draft.trim() === url} onClick={run(() => gitApi.setRemoteUrl(root, name, draft.trim()), `Updated ${name}`)}>
        Save
      </Button>
      <Button size="icon-sm" variant="ghost" aria-label={`Remove remote ${name}`} title="Remove" onClick={run(() => gitApi.removeRemote(root, name), `Removed ${name}`)}>
        <Trash2 />
      </Button>
    </div>
  );
}

/** Repository picker when the window shows several vaults (each has its own git settings). */
function VaultPicker({ vaults, value, onChange, what }: { vaults: Vault[]; value: string; onChange(root: string): void; what: string }) {
  if (vaults.length < 2) return null;
  return (
    <div className="flex items-center justify-between gap-3 rounded-lg border bg-card px-3 py-2">
      <Label className="font-normal">
        {what}
        <span className="mt-0.5 block text-xs text-muted-foreground">This window shows {vaults.length} vaults; the settings below are per vault.</span>
      </Label>
      <Select value={value} onValueChange={(v) => v && onChange(v as string)}>
        <SelectTrigger className="w-56">
          <SelectValue>{(v: string) => vaults.find((x) => x.root === v)?.name ?? v}</SelectValue>
        </SelectTrigger>
        <SelectContent>
          {vaults.map((v) => (
            <SelectItem key={v.root} value={v.root}>
              {v.name}
              {!v.isRepo && <span className="text-muted-foreground"> (no git)</span>}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

/** The vault a per-vault settings section works on: the current note's at first. */
function useSelectedVault() {
  const vaults = useApp((s) => s.vaults);
  const [sel, setSel] = useState(() => currentVault(useApp.getState())?.root ?? "");
  const vault = vaults.find((v) => v.root === sel) ?? vaults[0];
  return { vaults, vault, select: setSel };
}

function GitSection() {
  const { vaults, vault, select } = useSelectedVault();
  if (!vault) return null;
  return (
    <div className="space-y-6">
      <VaultPicker vaults={vaults} value={vault.root} onChange={select} what="Repository" />
      <RepoSettings key={vault.root} vault={vault} />
    </div>
  );
}

const SCOPE_LABEL: Record<ConfigScope, string> = {
  local: "this repository",
  worktree: "this worktree",
  global: "global ~/.gitconfig",
  system: "system config",
  command: "command line",
  unknown: "git config",
};

/** The name and email git records on commits made here, and which config sets them. */
function GitIdentity({ root }: { root: string }) {
  const [id, setId] = useState<Awaited<ReturnType<typeof gitApi.identity>> | null | "error">(null);
  useEffect(() => {
    let live = true;
    gitApi.identity(root).then(
      (v) => live && setId(v),
      () => live && setId("error"),
    );
    return () => {
      live = false;
    };
  }, [root]);

  const row = (label: string, key: "user.name" | "user.email", v: ConfigValue | null) => (
    <div className="flex items-center gap-3 px-3 py-2 text-sm">
      <span className="w-14 shrink-0 text-muted-foreground">{label}</span>
      {v ? (
        <>
          <span className="min-w-0 flex-1 truncate">{v.value}</span>
          <span className="shrink-0 text-xs text-muted-foreground">{SCOPE_LABEL[v.scope]}</span>
        </>
      ) : (
        <span className="min-w-0 flex-1 truncate text-destructive">
          Not set — <code className="text-xs">git config --global {key} …</code>
        </span>
      )}
    </div>
  );

  return (
    <Section title="Commit identity" description="The author git records on commits from this vault. Set with git config; a repository's own setting wins over the global one.">
      <div className="divide-y rounded-lg border bg-card">
        {id === null ? (
          <p className="px-3 py-2 text-xs text-muted-foreground">Loading…</p>
        ) : id === "error" ? (
          <p className="px-3 py-2 text-xs text-destructive">Could not read the git configuration.</p>
        ) : (
          <>
            {row("Name", "user.name", id.name)}
            {row("Email", "user.email", id.email)}
          </>
        )}
      </div>
    </Section>
  );
}

function RepoSettings({ vault }: { vault: Vault }) {
  const { root, isRepo } = vault;
  const branch = vault.status?.branch;
  const [remotes, setRemotes] = useState<{ name: string; url: string }[] | null>(null);
  const [name, setName] = useState("origin");
  const [url, setUrl] = useState("");
  const load = () => root && isRepo && void gitApi.remoteList(root).then(setRemotes);
  useEffect(() => {
    load();
  }, [root, isRepo]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (remotes) setName(remotes.some((r) => r.name === "origin") ? "" : "origin");
  }, [remotes]);

  if (!isRepo)
    return (
      <Section title="Repository" description={`${vault.name ? `${vault.name} is` : "This vault is"} not a git repository yet.`}>
        <Button
          size="sm"
          onClick={async () => {
            try {
              await gitApi.init(root);
              await useApp.getState().refreshGit();
              toast.success("Initialized git repository");
            } catch (e) {
              toast.error(String(e));
            }
          }}
        >
          <GitBranch /> Initialize git repository
        </Button>
      </Section>
    );

  const add = async () => {
    try {
      await gitApi.addRemote(root, name.trim(), url.trim());
      toast.success(`Added remote ${name.trim()}`);
      setUrl("");
      load();
      void useApp.getState().refreshGit();
    } catch (e) {
      toast.error(String(e instanceof Error ? e.message : e));
    }
  };

  return (
    <div className="space-y-6">
      <GitIdentity root={root} />
      <Section
        title="Remotes"
        description="Where fetch, pull and push go. Uses your git credentials (SSH agent, credential helper)."
      >
        <div className="space-y-2 rounded-lg border bg-card p-3">
          {remotes === null ? (
            <p className="text-xs text-muted-foreground">Loading…</p>
          ) : remotes.length === 0 ? (
            <p className="text-xs text-muted-foreground">No remote yet. Add one to push your notes, e.g. a GitHub or GitLab repository.</p>
          ) : (
            remotes.map((r) => <RemoteRow key={r.name} root={root} {...r} onChanged={load} />)
          )}
        </div>
        <form
          className="flex items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void add();
          }}
        >
          <Input className="h-8 w-24 font-mono text-xs md:text-xs" placeholder="name" value={name} onChange={(e) => setName(e.target.value)} aria-label="Remote name" />
          <Input
            className="h-8 flex-1 font-mono text-xs md:text-xs"
            placeholder="git@github.com:you/notes.git"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            aria-label="Remote URL"
          />
          <Button size="sm" type="submit" disabled={!name.trim() || !url.trim()}>
            <Plus /> Add
          </Button>
        </form>
      </Section>
      <GitignoreEditor root={root} />
      {branch && (
        <Section title="Current branch">
          <div className="rounded-lg border bg-card px-3 py-2 font-mono text-xs md:text-xs">
            {branch.branch ?? "detached"}
            {branch.upstream ? <span className="text-muted-foreground"> → {branch.upstream}</span> : <span className="text-muted-foreground"> (no upstream; the first push sets it)</span>}
          </div>
        </Section>
      )}
    </div>
  );
}

/** Top-level folders and whether they belong to the bundle. */
function ExcludedFolders() {
  const { vaults, vault, select } = useSelectedVault();
  const tree = useApp((s) => s.tree);
  const level = vault?.prefix ? (tree.find((n) => n.path === vault.name)?.children ?? []) : tree;
  const excluded = vault?.excluded ?? [];
  const folders = [...new Set([...level.filter((n) => n.is_dir).map((n) => n.name), ...excluded])].sort((a, b) => a.localeCompare(b));
  const toggle = (f: string, inBundle: boolean) =>
    void useApp
      .getState()
      .setExcluded((vault?.prefix ?? "") + f, !inBundle)
      .catch((e) => toast.error(String(e)));
  return (
    <div className="space-y-2 pt-3">
      <div>
        <h3 className="text-sm font-semibold">Folders in the bundle</h3>
        <p className="text-xs text-muted-foreground">
          Top-level folders that are switched off stay outside the bundle: no index.md, no log entries, not validated. Good for drafts, inboxes or
          personal notes. Stored in <code className="font-mono">.notey.json</code>, so it travels with the repository.
        </p>
      </div>
      {vault && <VaultPicker vaults={vaults} value={vault.root} onChange={select} what="Vault" />}
      <div className="divide-y rounded-lg border bg-card">
        {folders.length === 0 && <p className="px-3 py-2 text-xs text-muted-foreground">No top-level folders.</p>}
        {folders.map((f) => {
          const inBundle = !excluded.includes(f);
          return (
            <div key={f} className="flex items-center gap-2 px-3 py-1.5">
              <FolderTree className={cn("size-4", inBundle ? "text-muted-foreground" : "opacity-40")} />
              <span className={cn("flex-1 truncate font-mono text-xs", !inBundle && "text-muted-foreground")}>/{f}</span>
              <span className="text-[11px] text-muted-foreground">{inBundle ? "in bundle" : "outside"}</span>
              <Switch aria-label={`/${f} in bundle`} checked={inBundle} onCheckedChange={(v) => toggle(f, v)} />
            </div>
          );
        })}
      </div>
    </div>
  );
}

const GITIGNORE_HELP: [string, string][] = [
  ["drafts/", "a folder (anywhere)"],
  ["/drafts/", "only the top-level folder"],
  ["*.pdf", "files by extension"],
  ["notes/**/tmp", "any depth below notes/"],
  ["!keep.pdf", "re-include an earlier match"],
  ["# comment", "ignored line"],
];

/** Editor for the vault's root .gitignore. Ignored paths are also kept out of the OKF bundle. */
function GitignoreEditor({ root }: { root: string }) {
  const [text, setText] = useState<string | null>(null);
  const [saved, setSaved] = useState("");
  useEffect(() => {
    void fs.readOrNull(root, ".gitignore").then((t) => {
      setText(t ?? "");
      setSaved(t ?? "");
    });
  }, [root]);
  const save = async () => {
    try {
      const next = text!.endsWith("\n") || !text ? text! : `${text}\n`;
      await fs.write(root, ".gitignore", next);
      setSaved(next);
      setText(next);
      await useApp.getState().refreshGit();
      toast.success("Saved .gitignore");
    } catch (e) {
      toast.error(String(e));
    }
  };
  return (
    <Section
      title=".gitignore"
      description="Files git should not track. Ignored files are also outside the OKF bundle: no index.md entries, log entries or validation. Right-click a file or folder in the tree to add it here."
    >
      <div className="grid gap-3 sm:grid-cols-[1fr_200px]">
        <Textarea
          className="min-h-40 font-mono text-xs md:text-xs"
          spellCheck={false}
          placeholder={"# one pattern per line\n*.pdf\ndrafts/"}
          value={text ?? ""}
          disabled={text === null}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === "s") {
              e.preventDefault();
              void save();
            }
          }}
        />
        <div className="space-y-1 rounded-lg border bg-card p-2.5 text-[11px]">
          <div className="font-medium text-muted-foreground">Syntax</div>
          {GITIGNORE_HELP.map(([p, d]) => (
            <div key={p}>
              <code className="font-mono text-foreground">{p}</code>
              <div className="text-muted-foreground">{d}</div>
            </div>
          ))}
        </div>
      </div>
      <div className="flex items-center gap-2">
        <Button size="sm" disabled={text === null || text === saved} onClick={() => void save()}>
          Save .gitignore
        </Button>
        {text !== saved && <span className="text-xs text-muted-foreground">Unsaved changes (⌘S)</span>}
      </div>
    </Section>
  );
}

/** What is known about a model's download, for the model choice. */
function modelState(c: ModelChoice): string {
  if (c.downloaded === null) return TT.stateUnknown;
  if (c.downloaded) return c.size ? `${c.size} · ${TT.downloadedSuffix}` : TT.downloaded;
  return c.size ? `${c.size} · ${TT.downloadsLaterSuffix}` : TT.downloadsLater;
}

/**
 * Model and echo cancellation for the next transcription (the running one keeps its own), and the
 * models' downloads. Values shown are the effective ones (`transcriptionOptions`), so an invalid
 * stored value shows its default.
 */
function TranscriptionSection() {
  const settings = useApp((s) => s.settings);
  const update = useApp((s) => s.updateSettings);
  const { model, echoCancellation } = transcriptionOptions(settings);
  // undefined while loading, null when the listing failed (MODELS_FAILED): the choice still works.
  // Listed (and kept live) by `TranscriptionModels` below.
  const listing = useApp((s) => s.transcription.models);
  const choices = modelChoices(listing ?? null);
  const selected = choices.find((c) => c.id === model);
  return (
    <div className="space-y-6">
      <Section title={TT.modelTitle} description={TT.modelDescription}>
        <div className="flex items-start justify-between gap-4 rounded-lg border bg-card px-3 py-2.5">
          <Label htmlFor="setting-transcriptionModel" className="block font-normal leading-snug">
            {TT.modelLabel}
            <span className="mt-0.5 block text-xs text-muted-foreground">
              {listing === undefined ? TT.checkingDownloads : selected ? modelState(selected) : null}
            </span>
          </Label>
          <Select value={model} onValueChange={(v) => isTranscriptionModel(v) && update({ transcriptionModel: v })}>
            <SelectTrigger id="setting-transcriptionModel" className="w-56">
              <SelectValue>{(v: string) => choices.find((c) => c.id === v)?.name ?? v}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              {choices.map((c) => (
                <SelectItem key={c.id} value={c.id}>
                  <span className="flex flex-col">
                    {c.name}
                    {listing !== undefined && <span className="text-xs text-muted-foreground">{modelState(c)}</span>}
                  </span>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <p className="text-xs text-muted-foreground">{TT.modelHint}</p>
      </Section>
      <Section title={TT.modelsTitle} description={TT.modelsDescription}>
        <TranscriptionModels />
      </Section>
      <Section title={TT.audioTitle}>
        <SwitchRow
          id="setting-transcriptionEchoCancellation"
          label={TT.echoCancellation}
          hint={TT.echoCancellationHint}
          checked={echoCancellation}
          onCheckedChange={(v) => update({ transcriptionEchoCancellation: v })}
        />
      </Section>
    </div>
  );
}

function ShortcutsSection() {
  return (
    <div className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 text-xs">
      {COMMANDS.filter((c) => c.keys).map((c) => (
        <div key={c.id} className="contents">
          <span className="text-muted-foreground">{c.label}</span>
          <kbd className="font-sans">{c.keys}</kbd>
        </div>
      ))}
    </div>
  );
}

export function SettingsDialog() {
  const open = useApp((s) => s.settingsOpen);
  const tab = useApp((s) => s.settingsTab);
  const set = useApp((s) => s.set);
  const transcriptionAvailable = useApp((s) => s.transcription.available);
  const sections = SECTIONS.filter((s) => s.id !== "transcription" || transcriptionAvailable);
  // A stored tab whose section is hidden (transcription unavailable) shows General, never a blank pane.
  const active: SettingsTab = sections.some((s) => s.id === tab) ? tab : "general";

  return (
    <Dialog open={open} onOpenChange={(o) => set({ settingsOpen: o })}>
      <DialogContent className="flex h-[min(600px,85vh)] gap-0 overflow-hidden p-0 sm:max-w-3xl">
        <nav className="flex w-48 shrink-0 flex-col gap-0.5 border-r bg-sidebar p-2" aria-label="Settings sections">
          <DialogHeader className="px-2 pt-1 pb-3">
            <DialogTitle>Settings</DialogTitle>
          </DialogHeader>
          {sections.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              className={cn(
                "flex items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-foreground [&_svg]:size-4",
                active === id && "bg-sidebar-accent font-medium text-foreground",
              )}
              onClick={() => set({ settingsTab: id })}
            >
              <Icon />
              {label}
            </button>
          ))}
        </nav>
        <div className="min-w-0 flex-1 overflow-auto p-6">
          {active === "general" && <GeneralSection />}
          {active === "appearance" && <AppearanceSection />}
          {active === "editor" && (
            <Section title="Editor">
              <Toggle k="livePreview" label="Live preview" hint="Render Markdown while typing; the cursor line shows the raw syntax (⌘⇧M)." />
              <Toggle k="autoSave" label="Auto-save" hint="Save notes shortly after you stop typing." />
            </Section>
          )}
          {active === "files" && (
            <Section title="Files">
              <Toggle
                k="showBundleFiles"
                label="Show index.md and log.md in the file tree"
                hint="They are shown dimmed. Hidden, a folder's index stays reachable from its context menu."
              />
              <Toggle k="updateLinks" label="Update links on rename" hint="Renaming or moving a note or folder rewrites the links that point to it." />
            </Section>
          )}
          {active === "bundle" && (
            <Section title="OKF bundle automation" description="Maintenance that runs when notes are created, renamed, deleted or saved.">
              <Toggle k="autoLog" label="Keep log.md up to date" hint="Creation, rename, deletion and one update per note per day." />
              <Toggle k="autoIndex" label="Keep index.md files up to date" hint="Folders that have an index.md are refreshed when notes change." />
              <ExcludedFolders />
            </Section>
          )}
          {active === "git" && <GitSection />}
          {active === "transcription" && <TranscriptionSection />}
          {active === "shortcuts" && (
            <Section title="Keyboard shortcuts">
              <ShortcutsSection />
            </Section>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
