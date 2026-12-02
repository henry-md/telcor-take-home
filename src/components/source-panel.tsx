"use client";

import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { CaseWorkspace, Citation, DocumentFormat, DocumentInput } from "@/lib/appeal-types";
import { sourceDisplay } from "@/lib/source-display";

const iconButton = "inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-md text-zinc-600 hover:bg-zinc-100 hover:text-zinc-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-zinc-500 disabled:cursor-not-allowed disabled:opacity-40";

export function SourcePanel({ workspace, sourceId, citation, busy, readOnly = false, onSelect, onImport, onRemove, onError }: {
  workspace: CaseWorkspace;
  sourceId: string | null;
  citation: Citation | null;
  busy: boolean;
  readOnly?: boolean;
  onSelect: (id: string | null) => void;
  onImport: (input: DocumentInput) => Promise<boolean>;
  onRemove: (id: string) => Promise<boolean>;
  onError: (message: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [highlighted, setHighlighted] = useState(0);
  const pickerId = useId();
  const picker = useRef<HTMLDivElement>(null);
  const search = useRef({ text: "", time: 0 });
  const input = useRef<HTMLInputElement>(null);
  const scrollArea = useRef<HTMLDivElement>(null);
  const selectedPassage = useRef<HTMLElement>(null);
  const documents = workspace.documents.filter((document) => workspace.case.activeDocumentIds.includes(document.id));
  const document = workspace.documents.find((item) => item.id === sourceId) ?? documents[0] ?? null;
  const historical = document && !workspace.case.activeDocumentIds.includes(document.id);
  const options = historical ? [...documents, document] : documents;
  const selectedIndex = Math.max(0, options.findIndex((item) => item.id === document?.id));
  const activeIndex = Math.min(highlighted, options.length - 1);
  const expanded = open && !busy && options.length > 0;
  const display = useMemo(() => document ? sourceDisplay(document.content, document.format, citation?.documentId === document.id ? citation : null) : null, [document, citation]);

  useLayoutEffect(() => {
    const area = scrollArea.current;
    if (!area) return;
    const target = citation?.documentId === document?.id ? selectedPassage.current : null;
    if (target) {
      // Keep desktop navigation inside the source pane, without scrolling the editor.
      const top = area.scrollTop + target.getBoundingClientRect().top - area.getBoundingClientRect().top - 80;
      area.scrollTo({ top: Math.max(0, top), behavior: "instant" });
      if (!window.matchMedia("(min-width: 1024px)").matches) {
        target.scrollIntoView({ block: "start", inline: "nearest", behavior: "instant" });
      }
    } else area.scrollTo({ top: 0, behavior: "instant" });
  }, [citation, document?.id]);

  useEffect(() => {
    if (!expanded) return;
    function dismiss(event: PointerEvent) {
      if (!picker.current?.contains(event.target as Node)) setOpen(false);
    }
    window.addEventListener("pointerdown", dismiss);
    return () => window.removeEventListener("pointerdown", dismiss);
  }, [expanded]);

  useEffect(() => {
    if (expanded) window.document.getElementById(`${pickerId}-option-${activeIndex}`)?.scrollIntoView({ block: "nearest" });
  }, [expanded, activeIndex, pickerId]);

  function choose(index: number) {
    if (options[index]) onSelect(options[index].id);
    setOpen(false);
  }

  function openPicker(index = selectedIndex) {
    setHighlighted(index);
    setOpen(true);
  }

  function navigate(event: KeyboardEvent<HTMLButtonElement>) {
    if (!options.length) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!expanded) openPicker();
      else setHighlighted(Math.max(0, Math.min(options.length - 1, activeIndex + (event.key === "ArrowDown" ? 1 : -1))));
    } else if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      openPicker(event.key === "Home" ? 0 : options.length - 1);
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      if (expanded) choose(activeIndex);
      else openPicker();
    } else if (event.key === "Escape" && expanded) {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
    } else if (event.key === "Tab" && expanded) {
      choose(activeIndex);
    } else if (event.key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey) {
      event.preventDefault();
      const time = performance.now();
      const query = `${time - search.current.time < 700 ? search.current.text : ""}${event.key}`.toLowerCase();
      search.current = { text: query, time };
      const start = expanded ? activeIndex : selectedIndex;
      const matches = (text: string) => options.findIndex((_, offset) => {
        const index = (start + offset + (text.length === 1 ? 1 : 0)) % options.length;
        return options[index].name.toLowerCase().startsWith(text);
      });
      let offset = matches(query);
      let prefix = query;
      if (offset === -1) { prefix = event.key.toLowerCase(); offset = matches(prefix); search.current.text = prefix; }
      if (offset !== -1) openPicker((start + offset + (prefix.length === 1 ? 1 : 0)) % options.length);
    }
  }

  async function upload(file: File) {
    if (file.size > 500_000) { onError("Upload a document smaller than 500 KB."); return; }
    const content = await file.text();
    const extension = file.name.split(".").at(-1)?.toLowerCase();
    const format: DocumentFormat = extension === "json" ? "json" : extension === "md" || extension === "markdown" ? "markdown" : "text";
    if (format === "json") {
      try { JSON.parse(content); } catch { onError("The file is not valid JSON."); return; }
    }
    await onImport({ name: file.name, content, format });
  }

  return <div className="flex min-h-0 flex-1 flex-col">
    <div className="flex shrink-0 items-center gap-2 p-5">
      <div ref={picker} className="relative min-w-0 flex-1">
        <button type="button" role="combobox" aria-label="Source document" aria-expanded={expanded} aria-haspopup="listbox" aria-controls={`${pickerId}-listbox`} aria-activedescendant={expanded ? `${pickerId}-option-${activeIndex}` : undefined}
          disabled={busy || !options.length} title={document?.name} onKeyDown={navigate} onBlur={() => setOpen(false)} onClick={() => { if (expanded) setOpen(false); else openPicker(); }}
          className="flex min-h-9 w-full min-w-0 items-center justify-between gap-3 rounded-md border border-zinc-300 bg-zinc-50 px-3 py-1.5 text-left text-sm hover:bg-zinc-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-zinc-500 disabled:cursor-not-allowed disabled:opacity-40">
          <span className="truncate">{document ? `${document.name}${historical ? " (previous source)" : ""}` : "No sources"}</span>
          <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" className="h-4 w-4 shrink-0"><path d="m5 7.5 5 5 5-5" /></svg>
        </button>
        {expanded ? <div id={`${pickerId}-listbox`} role="listbox" aria-label="Source documents" className="absolute inset-x-0 top-full z-20 mt-1 max-h-64 overflow-y-auto rounded-md border border-zinc-200 bg-white p-1 shadow-sm">
          {options.map((item, index) => <div key={item.id} id={`${pickerId}-option-${index}`} role="option" aria-selected={item.id === document?.id}
            onMouseDown={(event) => event.preventDefault()} onMouseMove={() => setHighlighted(index)} onClick={() => choose(index)}
            className={`flex cursor-pointer items-center justify-between gap-3 rounded-sm px-2 py-2 text-sm [overflow-wrap:anywhere] ${index === activeIndex ? "bg-zinc-100" : "hover:bg-zinc-50"}`}>
            <span>{item.name}{!workspace.case.activeDocumentIds.includes(item.id) ? " (previous source)" : ""}</span>
            {item.id === document?.id ? <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" className="h-4 w-4 shrink-0"><path d="m4 10 4 4 8-8" /></svg> : null}
          </div>)}
        </div> : null}
      </div>
      <button type="button" className={iconButton} aria-label="Upload source" title="Upload source" disabled={busy || readOnly} onClick={() => input.current?.click()}>
        <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className="h-5 w-5"><path d="M12 16V3m-4 4 4-4 4 4M4 15v5a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-5" /></svg>
      </button>
      <button type="button" className={iconButton} aria-label="Remove source" title="Remove source" disabled={busy || readOnly || !document || !!historical} onClick={() => { if (document) void onRemove(document.id).then((removed) => { if (removed) onSelect(null); }); }}>
        <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className="h-5 w-5"><path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7" /></svg>
      </button>
      <input ref={input} type="file" accept=".json,.md,.markdown,.txt,text/plain,application/json,text/markdown" className="hidden" aria-label="Upload source" onChange={(event) => {
        const file = event.target.files?.[0];
        event.target.value = "";
        if (file) void upload(file).catch((cause) => onError(cause instanceof Error ? cause.message : "Couldn't read the document."));
      }} />
    </div>
    <div ref={scrollArea} className="min-h-0 flex-1 overflow-y-auto px-5 pb-5" data-source-scroll>
    {document ? <section>
      {historical ? <p className="text-xs text-zinc-500">Previous source version</p> : null}
      {citation?.documentId === document.id && !display?.range ? <div className="mt-4 border-l-2 border-zinc-400 pl-3">
        <p className="break-all text-xs text-zinc-500">{citation.location}</p>
        <blockquote ref={(element) => { selectedPassage.current = element; }} className="mt-2 text-sm leading-6 whitespace-pre-wrap">{citation.exactExcerpt}</blockquote>
      </div> : null}
      <pre className={`${historical || citation?.documentId === document.id && !display?.range ? "mt-4 " : ""}whitespace-pre-wrap break-words font-mono text-xs leading-6`}>{display?.range ? <>
        {display.text.slice(0, display.range.start)}<mark ref={selectedPassage} data-cited-passage className="scroll-mt-20 bg-zinc-200 text-inherit">{display.text.slice(display.range.start, display.range.end)}</mark>{display.text.slice(display.range.end)}
      </> : display?.text ?? document.content}</pre>
    </section> : <p className="mt-5 text-sm text-zinc-500">No source documents.</p>}
    </div>
  </div>;
}
