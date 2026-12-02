"use client";

import { useRef, useState } from "react";
import type { ArchivedVersion } from "@/lib/appeal-types";

const action = "inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-md text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-zinc-500 disabled:cursor-not-allowed disabled:opacity-40";

export const versionLabels: Record<ArchivedVersion["kind"], string> = {
  generated: "Generated", information_request: "Information requested", manual: "Archived", pre_reanalysis: "Before reanalysis", approved: "Approved",
};

export function versionDate(value: string) {
  return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(new Date(value));
}

export function ArchiveHistory({ versions, selectedId, busy, readOnly = false, onSelect, onRename, onDelete }: {
  versions: ArchivedVersion[];
  selectedId: string | null;
  busy: boolean;
  readOnly?: boolean;
  onSelect: (id: string) => void;
  onRename: (id: string, name: string | null) => Promise<boolean>;
  onDelete: (id: string) => Promise<boolean>;
}) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState("");
  const container = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);

  function endRename(id: string) {
    setEditingId(null);
    window.requestAnimationFrame(() => container.current?.querySelector<HTMLButtonElement>(`[data-rename-id="${CSS.escape(id)}"]`)?.focus());
  }

  async function rename(id: string) {
    if (await onRename(id, name.trim() || null)) endRename(id);
    else input.current?.focus();
  }

  async function remove(id: string, index: number) {
    const nextId = versions[index + 1]?.id ?? versions[index - 1]?.id;
    if (!await onDelete(id)) return;
    if (editingId === id) setEditingId(null);
    window.requestAnimationFrame(() => {
      const next = nextId ? container.current?.querySelector<HTMLButtonElement>(`[data-version-id="${CSS.escape(nextId)}"]`) : null;
      (next ?? container.current)?.focus();
    });
  }

  return <div ref={container} tabIndex={-1} role="region" aria-label="Archived versions" className="min-h-0 flex-1 overflow-y-auto px-5 outline-none">
    {versions.length ? <ul className="divide-y divide-zinc-200">
      {versions.map((version, index) => {
        const label = version.name ?? versionLabels[version.kind];
        const date = versionDate(version.createdAt);
        return <li key={version.id} className="flex items-start gap-2 py-4">
          {editingId === version.id ? <form className="min-w-0 flex-1" onSubmit={(event) => { event.preventDefault(); if (!busy && !readOnly) void rename(version.id); }} onKeyDown={(event) => {
            if (event.key === "Escape" && !busy) { event.preventDefault(); event.stopPropagation(); endRename(version.id); }
          }}>
            <label htmlFor={`archive-name-${version.id}`} className="sr-only">Version name</label>
            <input ref={input} id={`archive-name-${version.id}`} autoFocus maxLength={120} value={name} placeholder={versionLabels[version.kind]} disabled={busy || readOnly}
              className="min-h-9 w-full min-w-0 rounded-md border border-zinc-300 px-2 text-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-zinc-500 disabled:opacity-40"
              onFocus={(event) => event.currentTarget.select()} onChange={(event) => setName(event.target.value)} />
            <div className="mt-2 flex gap-3 text-sm">
              <button type="submit" className="min-h-8 underline underline-offset-4 disabled:opacity-40" disabled={busy || readOnly}>Save</button>
              <button type="button" className="min-h-8 underline underline-offset-4 disabled:opacity-40" disabled={busy} onClick={() => endRename(version.id)}>Cancel</button>
            </div>
          </form> : <button type="button" data-version-id={version.id} className="flex min-w-0 flex-1 flex-col items-start gap-1 text-left text-sm disabled:cursor-wait" disabled={busy} onClick={() => onSelect(version.id)} aria-pressed={selectedId === version.id}>
            <span className={`break-words [overflow-wrap:anywhere] ${selectedId === version.id ? "underline underline-offset-4" : ""}`}>{label}{version.approvedAt && version.kind !== "approved" ? " · Approved" : ""}</span>
            <time className="text-xs leading-5 text-zinc-500" dateTime={version.createdAt}>{date}</time>
          </button>}
          <div className="flex shrink-0 gap-1">
            <button type="button" data-rename-id={version.id} className={action} aria-label={`Rename ${label} from ${date}`} title="Rename version" disabled={busy || readOnly || editingId === version.id} onClick={() => { setEditingId(version.id); setName(version.name ?? ""); }}>
              <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4"><path d="m15 5 4 4M4 20l4.5-1L20 7.5a2.8 2.8 0 0 0-4-4L4.5 15 4 20Z" /></svg>
            </button>
            <button type="button" className={action} aria-label={`Delete ${label} from ${date}`} title="Delete version" disabled={busy || readOnly} onClick={() => void remove(version.id, index)}>
              <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4"><path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7" /></svg>
            </button>
          </div>
        </li>;
      })}
    </ul> : <p className="py-5 text-sm text-zinc-500">No archived versions.</p>}
  </div>;
}
