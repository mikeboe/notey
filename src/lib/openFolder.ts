/** Opening vault folders: into this window's workspace, a new window, or instead of what it shows. */
import { toast } from "sonner";
import { askChoice } from "@/components/PromptDialog";
import { openWindow, pickFolder } from "./backend";
import { useApp } from "./store";
import { rootsOf } from "./workspace";

export type OpenWhere = "add" | "window" | "replace";

/** Opens `path`; when this window already shows a vault, asks where (VS Code style). */
export async function openFolder(path: string, where?: OpenWhere) {
  const st = useApp.getState();
  try {
    if (!st.root) return await st.openVault(path);
    if (rootsOf(st.root).includes(path)) return void toast.info("This folder is already open in this window");
    const name = path.replace(/[\\/]+$/, "").split(/[\\/]/).pop();
    where ??=
      (await askChoice<OpenWhere>({
        title: `Open "${name}"`,
        description: "This window already shows a vault. Add the folder to this window's workspace, next to the open vaults, or open it on its own?",
        choices: [
          { value: "add", label: "Add to workspace" },
          { value: "window", label: "New window" },
          { value: "replace", label: "This window" },
        ],
      })) ?? undefined;
    if (where === "add") await st.addVault(path);
    else if (where === "window") await openWindow([path]);
    else if (where === "replace") await st.openVault(path);
  } catch (e) {
    toast.error(String(e instanceof Error ? e.message : e));
  }
}

/** Picks a folder and opens it (see `openFolder`). */
export async function pickAndOpenFolder(where?: OpenWhere) {
  const title = where === "add" ? "Add folder to workspace" : where === "window" ? "Open folder in new window" : undefined;
  const p = await pickFolder(title);
  if (p) await openFolder(p, where);
}
