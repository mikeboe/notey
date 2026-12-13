import { useEffect, useRef, useState } from "react";
import {
  Autocomplete,
  AutocompleteContent,
  AutocompleteEmpty,
  AutocompleteGroup,
  AutocompleteGroupLabel,
  AutocompleteInput,
  AutocompleteItem,
  AutocompleteList,
} from "@/components/ui/autocomplete";
import type { NoteSuggestion } from "@/lib/links";
import { useApp } from "@/lib/store";
import { noteSuggester } from "@/lib/vault";
import { looksLikeUrl } from "./okfFields";

interface Listed {
  /** The text the list was ranked for; `""` means related notes. */
  query: string;
  prefix: string;
  items: NoteSuggestion[];
}

/**
 * Sources resource field: free text saved on every change (URLs stay as typed), with ranked
 * notes of the open note's vault listed below it, or related notes while it is empty.
 * Picking a note hands it to `onPick` together with its vault's workspace prefix.
 */
export function SourceResourceInput({
  value,
  onChange,
  onPick,
}: {
  value: string;
  onChange(text: string): void;
  onPick(note: NoteSuggestion, prefix: string): void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState(value);
  // Bumped on focus so the list is re-ranked against the current buffers.
  const [focusCount, setFocusCount] = useState(0);
  const [listed, setListed] = useState<Listed | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const close = () => {
    setOpen(false);
    // Drop the old list so reopening never flashes stale results.
    setListed(null);
  };
  const url = looksLikeUrl(value);

  useEffect(() => {
    const t = setTimeout(() => setQuery(value), 50);
    return () => clearTimeout(t);
  }, [value]);

  useEffect(() => {
    if (!open) return;
    if (looksLikeUrl(query)) return setListed(null);
    let cancelled = false;
    const { root, tree, docs, openPath } = useApp.getState();
    if (!root || !openPath) return;
    const text = query.trim();
    void noteSuggester(root, tree, docs, openPath).then((s) => {
      // The field may have lost focus while the vault was read: never open on an unfocused field.
      if (cancelled || document.activeElement !== inputRef.current) return;
      setListed({ query: text, prefix: s?.prefix ?? "", items: s ? s.suggest(text ? [text] : []) : [] });
    });
    return () => {
      cancelled = true;
    };
  }, [open, query, focusCount]);

  const related = !listed?.query;
  const items = listed?.items ?? [];

  return (
    <Autocomplete
      mode="none"
      items={items}
      value={value}
      onValueChange={(text, details) => {
        // Only typing saves text; a pick writes through pickSource, Escape and the rest change nothing.
        if (details.reason === "input-change") onChange(text);
        else if (details.reason === "item-press") {
          const note = items.find((n) => n.path === text);
          if (note && listed) onPick(note, listed.prefix);
        }
      }}
      open={open && !url && listed !== null}
      onOpenChange={(next, details) => {
        // Clearing the text should switch to related notes, not close the list.
        if (next) setOpen(true);
        else if (details.reason !== "input-clear") close();
      }}
      itemToStringValue={(n: NoteSuggestion) => n.path}
    >
      <AutocompleteInput
        ref={inputRef}
        className="h-7"
        placeholder="resource (URL or /path.md)"
        onFocus={() => {
          setQuery(value);
          setFocusCount((n) => n + 1);
          setOpen(true);
        }}
        // Base UI reports blur only while its popup is open; the list may still be loading.
        onBlur={close}
      />
      <AutocompleteContent>
        <AutocompleteEmpty>{related ? "No related notes" : "No matching notes"}</AutocompleteEmpty>
        <AutocompleteList>
          {items.length > 0 && (
            <AutocompleteGroup>
              <AutocompleteGroupLabel>{related ? "Related" : "Matches"}</AutocompleteGroupLabel>
              {items.map((n, i) => (
                <AutocompleteItem key={n.path} value={n} index={i}>
                  <div className="flex min-w-0 items-baseline gap-2">
                    <span className="min-w-0 truncate">{n.title}</span>
                    <span className="ml-auto max-w-[55%] shrink-0 truncate text-[11px] text-muted-foreground in-data-highlighted:text-accent-foreground">
                      {n.path.slice(listed?.prefix.length ?? 0)}
                    </span>
                  </div>
                  {n.context && <div className="truncate text-[11px] text-muted-foreground in-data-highlighted:text-accent-foreground">{n.context}</div>}
                </AutocompleteItem>
              ))}
            </AutocompleteGroup>
          )}
        </AutocompleteList>
      </AutocompleteContent>
    </Autocomplete>
  );
}
