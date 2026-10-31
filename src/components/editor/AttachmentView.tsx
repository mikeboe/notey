import { useEffect, useState } from "react";
import { ExternalLink, FolderSearch } from "lucide-react";
import { Button } from "@/components/ui/button";
import { fs } from "@/lib/backend";
import { isImagePath } from "@/lib/attachments";
import { openWithDefaultApp, revealInFinder } from "@/lib/openTarget";
import { useApp } from "@/lib/store";

const MIME: Record<string, string> = { pdf: "application/pdf", svg: "image/svg+xml", jpg: "image/jpeg", jpeg: "image/jpeg" };

/** Shows images and PDFs from the vault; other files open in their default app. */
export function AttachmentView({ path }: { path: string }) {
  const root = useApp((s) => s.root)!;
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setUrl(null);
    setError(null);
    const ext = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
    void fs
      .readBinary(root, path)
      .then((b64) => setUrl(`data:${MIME[ext] ?? `image/${ext}`};base64,${b64}`))
      .catch((e) => setError(String(e)));
  }, [root, path]);

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-2 border-b px-3 py-1.5 text-xs">
        <span className="truncate font-medium">{path}</span>
        <div className="ml-auto flex gap-1">
          <Button size="xs" variant="outline" onClick={() => void revealInFinder(path)}>
            <FolderSearch /> Reveal
          </Button>
          <Button size="xs" variant="outline" onClick={() => void openWithDefaultApp(path)}>
            <ExternalLink /> Open with default app
          </Button>
        </div>
      </div>
      <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto bg-muted/30 p-4">
        {error && <div className="text-sm text-muted-foreground">{error}</div>}
        {url && isImagePath(path) && <img src={url} alt={path} className="max-h-full max-w-full rounded-lg shadow-sm" />}
        {url && /\.pdf$/i.test(path) && <iframe title={path} src={url} className="h-full w-full rounded-lg border bg-white" />}
      </div>
    </div>
  );
}
