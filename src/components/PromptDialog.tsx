import { useEffect, useState } from "react";
import { create } from "zustand";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";

interface Req {
  title: string;
  description?: string;
  initial?: string;
  confirmOnly?: boolean;
  destructive?: boolean;
  okLabel?: string;
  resolve(v: string | null): void;
}

const usePrompt = create<{ req: Req | null }>(() => ({ req: null }));

/** Promise-based replacement for window.prompt (not available in Tauri webviews). */
export function askText(opts: Omit<Req, "resolve" | "confirmOnly">): Promise<string | null> {
  return new Promise((resolve) => usePrompt.setState({ req: { ...opts, resolve } }));
}

export async function confirmAction(opts: Omit<Req, "resolve" | "confirmOnly" | "initial">): Promise<boolean> {
  const v = await new Promise<string | null>((resolve) =>
    usePrompt.setState({ req: { ...opts, confirmOnly: true, resolve } }),
  );
  return v !== null;
}

export function PromptDialog() {
  const req = usePrompt((s) => s.req);
  const [value, setValue] = useState("");
  useEffect(() => setValue(req?.initial ?? ""), [req]);

  const close = (v: string | null) => {
    req?.resolve(v);
    usePrompt.setState({ req: null });
  };

  return (
    <Dialog open={!!req} onOpenChange={(o) => !o && close(null)}>
      <DialogContent className="sm:max-w-md">
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (req?.confirmOnly) close("ok");
            else if (value.trim()) close(value.trim());
          }}
        >
          <DialogHeader>
            <DialogTitle>{req?.title}</DialogTitle>
            {req?.description && <DialogDescription>{req.description}</DialogDescription>}
          </DialogHeader>
          {!req?.confirmOnly && (
            <Input
              autoFocus
              value={value}
              onChange={(e) => setValue(e.target.value)}
              onFocus={(e) => {
                const dot = e.target.value.lastIndexOf(".");
                e.target.setSelectionRange(0, dot > 0 ? dot : e.target.value.length);
              }}
            />
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => close(null)}>
              Cancel
            </Button>
            <Button type="submit" variant={req?.destructive ? "destructive" : "default"}>
              {req?.okLabel ?? "OK"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
