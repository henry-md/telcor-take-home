"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import Fuse from "fuse.js";
import type { AppealCase, CaseWorkspace, Citation, DocumentInput } from "@/lib/appeal-types";
import {
  AppealApiError, addDocument, archiveDraft,
  deleteVersion, loadCases, removeDocument, renameVersion, reseedCases, restoreDraft,
} from "@/lib/appeal-api";
import { AppealMarkdown, type CitationNamespace } from "./appeal-markdown";
import { ArchiveHistory, versionDate, versionLabels } from "./archive-history";
import { PolicyReview } from "./policy-review";
import { clearConversationCache, SharedChat } from "./shared-chat";
import { SourcePanel } from "./source-panel";
import { exportLetter } from "@/lib/appeal-export";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "./ui/resizable";
import { analysisTasks, type AnalysisTask } from "@/lib/analysis-tasks";
import { AnalysisNotifications } from "./analysis-notifications";
import { MissingInformation } from "./missing-information";
import { createCaseWorkspaceStore } from "@/lib/case-workspace-store";

type Pane = "sources" | "arguments" | "history" | "chat";
const link = "text-sm underline decoration-zinc-300 underline-offset-4 hover:decoration-zinc-900 disabled:cursor-not-allowed disabled:opacity-40";
const message = (cause: unknown) => cause instanceof Error ? cause.message : "The request failed. Please try again.";

const desktopQuery = "(min-width: 1024px)";
function subscribeDesktop(listener: () => void) {
  const media = window.matchMedia(desktopQuery);
  media.addEventListener("change", listener);
  return () => media.removeEventListener("change", listener);
}
const desktopSnapshot = () => window.matchMedia(desktopQuery).matches;
const serverSnapshot = () => false;

function WorkspacePanels({ children }: { children: [ReactNode, ReactNode, ReactNode] }) {
  const desktop = useSyncExternalStore(subscribeDesktop, desktopSnapshot, serverSnapshot);
  const element = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const group = element.current;
    const toolbar = group?.querySelector<HTMLElement>("[data-letter-toolbar-content]");
    const panel = toolbar?.closest<HTMLElement>("[data-panel]");
    if (!desktop || !group || !toolbar || !panel) return;
    const alignToolbars = () => {
      const height = panel.getBoundingClientRect().width > 0 ? toolbar.getBoundingClientRect().height : 48;
      group.style.setProperty("--workspace-toolbar-height", `${Math.max(48, height) + 1}px`);
    };
    const observer = new ResizeObserver(alignToolbars);
    observer.observe(toolbar);
    observer.observe(panel);
    alignToolbars();
    return () => observer.disconnect();
  }, [desktop]);

  return <ResizablePanelGroup id="case-workspace-panels" elementRef={element} orientation="horizontal" disabled={!desktop} className="workspace-panels flex-1">
    <ResizablePanel id="cases-panel" defaultSize="220px" minSize={desktop ? "180px" : 0} collapsible={desktop} collapsedSize="0%" groupResizeBehavior="preserve-pixel-size" className="min-h-0 lg:h-full">
      {children[0]}
    </ResizablePanel>
    <ResizableHandle id="cases-resize-handle" aria-label="Resize Cases panel" disabled={!desktop} withHandle />
    <ResizablePanel id="letter-panel" minSize={desktop ? "320px" : 0} collapsible={desktop} collapsedSize="0%" className="min-h-0 lg:h-full">
      {children[1]}
    </ResizablePanel>
    <ResizableHandle id="review-resize-handle" aria-label="Resize review panel" disabled={!desktop} withHandle />
    <ResizablePanel id="review-panel" defaultSize="440px" minSize={desktop ? "320px" : 0} collapsible={desktop} collapsedSize="0%" groupResizeBehavior="preserve-pixel-size" className="min-h-0 lg:h-full">
      {children[2]}
    </ResizablePanel>
  </ResizablePanelGroup>;
}

function pendingWorkspace(record: AppealCase): CaseWorkspace {
  return {
    case: record, documents: [], policies: [], runs: [], versions: [], policy: null, run: null,
    draft: { caseId: record.id, body: "", revision: 0, runId: null, approvedVersionId: null, updatedAt: record.updatedAt },
  };
}

function CaseChat({ caseId, active, resetting, store }: { caseId: string; active: boolean; resetting: boolean; store: ReturnType<typeof createCaseWorkspaceStore> }) {
  const [opened, setOpened] = useState(active);
  if (active && !opened) setOpened(true);
  return <div className={active ? "min-h-0 flex-1" : "hidden"}>
    {resetting ? <p role="status" className="p-5 text-sm text-zinc-500">Resetting database…</p>
      : opened ? <SharedChat caseId={caseId} active={active}
        beforeSend={async () => {
          const snapshot = await store.flush(caseId);
          if (!snapshot) throw new Error("The case is no longer available. Reload before sending.");
          return snapshot.draft.revision;
        }}
        onDraftUpdated={async () => {
          store.invalidate(caseId);
          await store.refresh(caseId).catch(() => {});
        }} /> : null}
  </div>;
}

export function CaseWorkspaceView() {
  const [store] = useState(() => createCaseWorkspaceStore());
  const sessions = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getServerSnapshot);
  const [cases, setCases] = useState<AppealCase[]>([]);
  const [caseQuery, setCaseQuery] = useState("");
  const caseSearch = useMemo(() => new Fuse(cases, {
    keys: ["title"], threshold: 0.4, ignoreLocation: true, ignoreDiacritics: true,
  }), [cases]);
  const matchingCases = caseQuery.trim() ? caseSearch.search(caseQuery.trim()).map(({ item }) => item) : cases;
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = useRef<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [initialError, setInitialError] = useState("");
  const session = selectedId ? sessions.get(selectedId) : undefined;
  const record = cases.find((item) => item.id === selectedId);
  const workspace = session?.workspace ?? (record ? pendingWorkspace(record) : null);
  const caseLoading = !session?.workspace;
  const body = session?.body ?? "";
  const saveState = caseLoading ? "Loading…" : session!.saveState;
  const error = selectedId ? session?.error ?? "" : initialError;
  const conflict = session?.conflict ?? false;
  const [busy, setBusy] = useState<string | null>(null);
  const tasks = useSyncExternalStore(analysisTasks.subscribe, analysisTasks.getSnapshot, analysisTasks.getServerSnapshot);
  const [pane, setPane] = useState<Pane>("sources");
  const [preview, setPreview] = useState(true);
  const [sourceId, setSourceId] = useState<string | null>(null);
  const [citation, setCitation] = useState<Citation | null>(null);
  const [versionId, setVersionId] = useState<string | null>(null);
  const [analysisFocus, setAnalysisFocus] = useState(0);
  const analysisFocusTarget = useRef<"output" | "review">("review");
  const outputArea = useRef<HTMLElement>(null);
  const reviewArea = useRef<HTMLElement>(null);
  const action = useRef<string | null>(null);
  const analysisRequests = useRef(new Map<string, { signature: string; requestId: string }>());
  const receivedTasks = useRef(new Set<string>());
  const mounted = useRef(true);
  const setError = useCallback((value: string) => {
    if (selected.current) store.setError(selected.current, value);
    else setInitialError(value);
  }, [store]);

  useLayoutEffect(() => {
    if (analysisFocus && !window.matchMedia(desktopQuery).matches) {
      (analysisFocusTarget.current === "output" ? outputArea : reviewArea).current?.scrollIntoView({ block: "start", behavior: "instant" });
    }
  }, [analysisFocus]);

  useEffect(() => {
    mounted.current = true;
    const controller = new AbortController();
    void (async () => {
      try {
        const list = await loadCases(controller.signal);
        if (controller.signal.aborted) return;
        setCases(list);
        if (list.length) {
          selected.current = list[0].id;
          setSelectedId(list[0].id);
          const first = store.refresh(list[0].id);
          void store.prefetch(list.slice(1).map((item) => item.id));
          const next = await first;
          if (controller.signal.aborted) return;
          setSourceId(next.case.activeDocumentIds[0] ?? null);
        }
      } catch (cause) { if (!controller.signal.aborted) setInitialError(message(cause)); }
      finally { if (!controller.signal.aborted) setLoading(false); }
    })();
    return () => { mounted.current = false; controller.abort(); };
  }, [store]);

  useEffect(() => {
    for (const task of tasks) {
      if (!task.workspace || task.state !== "finished" || receivedTasks.current.has(task.id)) continue;
      if (busy && task.caseId === selected.current) continue;
      receivedTasks.current.add(task.id);
      analysisRequests.current.delete(task.caseId);
      const previous = store.get(task.caseId);
      if (previous?.workspace && previous.workspace.draft.revision >= task.workspace.draft.revision) continue;
      store.put(task.workspace, !previous?.workspace || previous.body === previous.workspace.draft.body);
    }
  }, [tasks, busy, store]);

  useEffect(() => {
    const interval = window.setInterval(() => { if (!action.current) store.saveDirty(); }, 1000);
    const refresh = () => {
      if (!document.hidden && !action.current && selected.current) void store.refresh(selected.current).catch(() => {});
    };
    const protectEdits = (event: BeforeUnloadEvent) => {
      if ([...store.getSnapshot().values()].some((item) => item.workspace && (item.body !== item.workspace.draft.body || item.saveState === "Saving…"))) event.preventDefault();
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("beforeunload", protectEdits);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("beforeunload", protectEdits);
    };
  }, [store]);

  function selectCase(id: string) {
    if (action.current || id === selected.current) return;
    const outgoing = selected.current;
    if (outgoing && !store.get(outgoing)?.conflict) void store.save(outgoing).catch(() => {});
    selected.current = id;
    setSelectedId(id);
    setInitialError("");
    setSourceId(null); setCitation(null); setVersionId(null);
    setPreview(true);
    void store.refresh(id).catch(() => {});
  }

  function finishEditing() {
    setPreview(true);
    if (selected.current && !store.get(selected.current)?.conflict) void store.flush(selected.current).catch(() => {});
  }

  async function perform(label: string, operation: (snapshot: CaseWorkspace) => Promise<CaseWorkspace>, preserveVersion = false): Promise<boolean> {
    const id = selected.current;
    if (action.current || !id || !store.get(id)?.workspace) return false;
    if (analysisTasks.getSnapshot().some((task) => task.caseId === id && task.state === "running")) {
      store.setError(id, "This case is being analyzed. Wait for it to finish before making changes.");
      return false;
    }
    action.current = label; setBusy(label); store.setError(id, "");
    try {
      const snapshot = await store.flush(id);
      if (!snapshot) return false;
      store.invalidate(id);
      const next = await operation(snapshot);
      if (next.case.id !== id) throw new Error("The server returned a different case.");
      store.put(next, true);
      analysisRequests.current.delete(id);
      if (mounted.current) {
        if (!preserveVersion || !next.versions.some((version) => version.id === versionId)) setVersionId(null);
      }
      return true;
    } catch (cause) {
      store.setError(id, message(cause), cause instanceof AppealApiError && cause.status === 409);
      return false;
    } finally { action.current = null; if (mounted.current) setBusy(null); }
  }

  async function analyze(rebuildPolicy = false, createAppealAnywayFromRunId?: string) {
    const id = selected.current;
    if (action.current || !id || analysisTasks.getSnapshot().some((task) => task.caseId === id && task.state === "running")) return;
    action.current = "prepare-analysis"; setBusy("prepare-analysis"); store.setError(id, "");
    try {
      const snapshot = await store.flush(id);
      if (!snapshot) return;
      if (createAppealAnywayFromRunId && (snapshot.case.latestRunId !== createAppealAnywayFromRunId ||
        snapshot.draft.runId !== createAppealAnywayFromRunId ||
        snapshot.run?.outputType !== "information_request")) {
        throw new Error("This request is no longer current. Open the current output to create an appeal.");
      }
      const signature = JSON.stringify([snapshot.draft.revision, rebuildPolicy, createAppealAnywayFromRunId, snapshot.case.currentPolicyId, [...snapshot.case.activeDocumentIds].sort()]);
      const previous = analysisRequests.current.get(id);
      const requestId = previous?.signature === signature ? previous.requestId : crypto.randomUUID();
      analysisRequests.current.set(id, { signature, requestId });
      analysisTasks.start(snapshot, { revision: snapshot.draft.revision, requestId, rebuildPolicy,
        ...(createAppealAnywayFromRunId ? { createAppealAnywayFromRunId } : {}),
      });
      if (createAppealAnywayFromRunId && mounted.current && selected.current === id) {
        setVersionId(null); setPreview(true);
      }
    } catch (cause) {
      store.setError(id, message(cause), cause instanceof AppealApiError && cause.status === 409);
    } finally {
      action.current = null;
      if (mounted.current) setBusy(null);
    }
  }

  async function reseed() {
    if (action.current || analysisTasks.getSnapshot().some((task) => task.state === "running")) return;
    action.current = "reseed"; setBusy("reseed"); setError("");
    try {
      await store.settleSaves();
      const list = await reseedCases();
      analysisTasks.reset();
      clearConversationCache();
      store.reset();
      analysisRequests.current.clear();
      receivedTasks.current.clear();
      const id = list.find((item) => item.id === selected.current)?.id ?? list[0]?.id ?? null;
      selected.current = id;
      if (!mounted.current) return;
      setCases(list); setSelectedId(id); setInitialError("");
      setSourceId(null); setCitation(null); setVersionId(null); setPreview(true);
      if (id) {
        const next = await store.refresh(id);
        if (!mounted.current) return;
        setSourceId(next.case.activeDocumentIds[0] ?? null);
        void store.prefetch(list.filter((item) => item.id !== id).map((item) => item.id));
      }
    } catch (cause) {
      if (mounted.current) setError(message(cause));
    } finally {
      action.current = null;
      if (mounted.current) setBusy(null);
    }
  }

  async function openAnalysis(task: AnalysisTask) {
    if (action.current) return;
    selectCase(task.caseId);
    const snapshot = store.get(task.caseId)?.workspace ?? await store.refresh(task.caseId).catch(() => null);
    if (!snapshot || !mounted.current || selected.current !== task.caseId) return;
    const runId = task.workspace?.run?.id;
    const version = runId && snapshot.draft.runId !== runId
      ? snapshot.versions.find((item) => item.runId === runId && (item.kind === "generated" || item.kind === "information_request")) : null;
    setVersionId(version?.id ?? null);
    analysisFocusTarget.current = snapshot.runs.find((run) => run.id === (runId ?? snapshot.draft.runId))?.outputType === "information_request" ? "output" : "review";
    setSourceId(null); setCitation(null); setPreview(true); setPane("arguments");
    setAnalysisFocus((value) => value + 1);
    if (task.state === "failed") setError(task.error || "Analysis could not finish. Please try again.");
  }

  async function importSource(caseId: string, input: DocumentInput) {
    if (selected.current !== caseId) {
      setError("The case changed before the file finished reading. Upload it again in its original case.");
      return false;
    }
    const ok = await perform("document", (snapshot) => addDocument(snapshot.case.id, input));
    if (ok) {
      const added = [...(store.get(caseId)?.workspace?.documents ?? [])].reverse().find((document) => document.active && document.name === input.name);
      if (added) { setSourceId(added.id); setCitation(null); }
    }
    return ok;
  }

  function openCitation(namespace: CitationNamespace, id: string) {
    const snapshot = selected.current ? store.get(selected.current)?.workspace : null;
    if (!snapshot) return;
    const archive = snapshot.versions.find((version) => version.id === versionId);
    const run = snapshot.runs.find((item) => item.id === (archive ? archive.runId : snapshot.draft.runId));
    const policy = snapshot.policies.find((item) => item.id === run?.policyId);
    const found = (namespace === "policy" ? policy?.citations : run?.citations)?.find((item) => item.id === id);
    if (!found || !snapshot.documents.some((document) => document.id === found.documentId)) { setError("This citation could not be resolved."); return; }
    setSourceId(found.documentId); setCitation({ ...found }); setPane("sources");
  }

  function reloadSaved() {
    const id = selected.current;
    if (action.current || !id) return;
    action.current = "reload"; setBusy("reload");
    void store.refresh(id, true).then(() => {
      if (mounted.current) { setVersionId(null); analysisRequests.current.delete(id); }
    }).catch(() => {}).finally(() => { action.current = null; if (mounted.current) setBusy(null); });
  }

  if (loading) return <main className="grid min-h-dvh place-items-center bg-white">
    <span role="status" aria-label="Loading case" className="size-7 rounded-full border-2 border-zinc-200 border-t-zinc-600 motion-safe:animate-spin" />
  </main>;
  if (!workspace) return <main className="p-6">
    <h1 className="text-lg font-medium">Telcor</h1>
    <p className="mt-6 text-sm" role="alert">{error || "No cases available."}</p>
    <button type="button" className={`${link} mt-4`} onClick={() => window.location.reload()}>Retry</button>
  </main>;

  const archive = workspace.versions.find((version) => version.id === versionId) ?? null;
  const displayedBody = archive?.body ?? body;
  const runId = archive ? archive.runId : workspace.draft.runId;
  const run = workspace.runs.find((item) => item.id === runId) ?? null;
  const informationRequest = run?.outputType === "information_request";
  const currentInformationRequest = informationRequest && run.id === workspace.case.latestRunId && run.id === workspace.draft.runId;
  const policy = workspace.policies.find((item) => item.id === run?.policyId) ?? null;
  const draftRun = workspace.runs.find((item) => item.id === workspace.draft.runId);
  const currentPolicy = workspace.policies.find((item) => item.id === workspace.case.currentPolicyId);
  const expectedSources = new Set([...workspace.case.activeDocumentIds, ...(currentPolicy?.sourceDocumentIds ?? [])]);
  const changedSources = !!draftRun && (
    draftRun.policyId !== workspace.case.currentPolicyId ||
    draftRun.sourceDocumentIds.length !== expectedSources.size ||
    draftRun.sourceDocumentIds.some((id) => !expectedSources.has(id))
  );
  const runningTask = tasks.find((task) => task.caseId === workspace.case.id && task.state === "running");
  const disabled = caseLoading || busy !== null || !!runningTask;
  const alreadyArchived = workspace.versions.some((version) => version.runId === workspace.draft.runId && version.body === body);

  return <main className="flex min-h-dvh flex-col bg-white lg:h-dvh lg:min-h-0">
    <header className="flex shrink-0 flex-wrap items-center justify-between gap-x-6 gap-y-3 border-b border-zinc-200 px-5 py-4 sm:px-7">
      <div className="flex min-w-0 items-baseline gap-4">
        <h1 className="text-base font-semibold tracking-tight">Telcor</h1>
        <p className="truncate text-sm text-zinc-500">{workspace.case.title}</p>
      </div>
      <div className="flex items-center gap-3">
        {changedSources ? <p className="text-xs text-zinc-600">Sources changed since analysis.</p> : null}
        <button type="button" aria-label="Reseed database" title="Restore sample files and clear all analyses and chats"
          className="flex size-9 shrink-0 items-center justify-center rounded-full text-zinc-600 hover:bg-zinc-100 hover:text-zinc-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-zinc-900 disabled:cursor-not-allowed disabled:opacity-40"
          disabled={busy !== null || tasks.some((task) => task.state === "running")} onClick={() => void reseed()}>
          <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className={`size-5 ${busy === "reseed" ? "motion-safe:animate-spin" : ""}`}>
            <path d="M3 12a9 9 0 0 1 15.36-6.36L21 8" />
            <path d="M21 3v5h-5" />
            <path d="M21 12a9 9 0 0 1-15.36 6.36L3 16" />
            <path d="M3 21v-5h5" />
          </svg>
        </button>
        <button type="button" className="min-h-9 rounded-md border border-zinc-900 bg-zinc-900 px-3.5 text-sm font-medium text-white shadow-xs hover:border-zinc-700 hover:bg-zinc-700 disabled:cursor-not-allowed disabled:opacity-40" disabled={disabled || conflict || !workspace.case.activeDocumentIds.length} onClick={() => void analyze()}>
          {runningTask ? "Analyzing…" : busy === "prepare-analysis" ? "Saving…" : workspace.run ? "Reanalyze" : "Analyze"}
        </button>
      </div>
    </header>

    {error ? <div role="alert" className="flex shrink-0 flex-wrap items-baseline gap-4 border-b border-zinc-200 px-5 py-3 text-sm text-red-700 sm:px-7">
      <p>{error}</p>
      {caseLoading ? <button type="button" className={link} disabled={busy !== null} onClick={() => void store.refresh(workspace.case.id).catch(() => {})}>Retry loading</button> : conflict ? <button type="button" className={link} disabled={disabled} onClick={reloadSaved}>Reload saved draft</button> : <button type="button" className={link} disabled={disabled} onClick={() => setError("")}>Dismiss</button>}
    </div> : null}
    <WorkspacePanels>
      <aside className="min-w-0 border-b border-zinc-200 bg-zinc-50/70 lg:h-full lg:overflow-y-auto lg:border-b-0" aria-label="Cases">
        <h2 className="px-5 pt-4 pb-2 text-sm font-medium">Cases</h2>
        <div className="relative mx-2 mb-2">
          <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-zinc-400">
            <circle cx="10.5" cy="10.5" r="6.5" /><path d="m16 16 4 4" />
          </svg>
          <input type="search" aria-label="Search cases" placeholder="Search cases…" value={caseQuery}
            onChange={(event) => setCaseQuery(event.target.value)}
            onKeyDown={(event) => { if (event.key === "Escape") setCaseQuery(""); }}
            className="min-h-10 w-full min-w-0 rounded-md border border-zinc-200 bg-white py-2 pr-3 pl-9 text-sm outline-none placeholder:text-zinc-400" />
        </div>
        <nav className="flex gap-1 overflow-x-auto px-2 pt-1 pb-3 lg:flex-col lg:overflow-x-visible" aria-label="Case navigation">
          {matchingCases.map((item) => <button key={item.id} type="button"
            className={`min-h-10 shrink-0 rounded-md px-3 py-2 text-left text-sm disabled:cursor-not-allowed disabled:opacity-40 lg:shrink ${item.id === workspace.case.id ? "bg-white font-medium text-zinc-900 shadow-xs ring-1 ring-zinc-200/80 ring-inset" : "text-zinc-600 hover:bg-zinc-100 hover:text-zinc-900"}`}
            aria-current={item.id === workspace.case.id ? "page" : undefined}
            disabled={busy !== null}
            onPointerEnter={() => void store.prefetch([item.id])}
            onFocus={() => void store.prefetch([item.id])}
            onClick={() => selectCase(item.id)}>
            {item.title}
          </button>)}
          {!matchingCases.length ? <p role="status" className="px-3 py-2 text-sm text-zinc-500">No matching cases.</p> : null}
        </nav>
      </aside>
      <section ref={outputArea} className="flex min-h-[65vh] min-w-0 flex-col lg:h-full lg:min-h-0" aria-label={informationRequest ? "Information request" : "Appeal letter"}>
        <div className="flex shrink-0 items-center border-b border-zinc-200 lg:min-h-[var(--workspace-toolbar-height,49px)]">
          <div data-letter-toolbar-content className="flex w-full flex-wrap items-center justify-between gap-x-5 gap-y-3 px-5 py-3 sm:px-7">
          <div className="flex items-center gap-4">
            {archive ? <>
              <p className="text-sm">{archive.name ?? versionLabels[archive.kind]} · {versionDate(archive.createdAt)}</p>
              <button type="button" className={link} onClick={() => setVersionId(null)}>Back to current</button>
            </> : informationRequest ? <p className="text-sm">Information requested</p> : <>
              <button type="button" className={link} disabled={caseLoading} onClick={preview ? () => setPreview(false) : finishEditing}>{preview ? "Edit" : "Done"}</button>
              <p className="text-xs text-zinc-500" role="status">{saveState}</p>
            </>}
          </div>
          {!informationRequest ? <div className="flex items-center gap-4">
            {archive ? <button type="button" className={link} disabled={disabled || conflict} onClick={() => void perform("restore", (snapshot) => restoreDraft(snapshot.case.id, archive.id, snapshot.draft.revision))}>Restore</button> :
              <button type="button" className={link} disabled={disabled || conflict || !body.trim() || alreadyArchived} onClick={() => void perform("archive", (snapshot) => archiveDraft(snapshot.case.id, snapshot.draft.revision))}>Archive version</button>}
            {displayedBody.trim() ? <a className="inline-flex size-9 shrink-0 items-center justify-center rounded-md text-zinc-600 hover:bg-zinc-100 hover:text-zinc-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-zinc-500"
              aria-label="Download letter" title="Download letter" href={`data:text/markdown;charset=utf-8,${encodeURIComponent(exportLetter(displayedBody, run?.citations ?? [], policy?.citations ?? [], workspace.documents))}`} download="appeal-letter.md">
              <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className="h-5 w-5"><path d="M12 3v12m-4-4 4 4 4-4M4 15v5a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-5" /></svg>
            </a> : null}
          </div> : null}
          </div>
        </div>
        {caseLoading ? <p role="status" className="px-5 py-6 text-sm text-zinc-500">Loading case…</p> : informationRequest ? <MissingInformation body={displayedBody} disabled={disabled || conflict || !currentInformationRequest}
          onCitation={openCitation} onCreateAppeal={() => void analyze(false, run.id)} /> : preview || archive ? <div className="min-h-0 flex-1 overflow-y-auto px-5 py-6 sm:px-9 lg:px-12">
          {displayedBody ? <AppealMarkdown body={displayedBody} onCitation={openCitation} /> : <p className="text-sm text-zinc-500">Analyze the case to draft a letter.</p>}
        </div> : <textarea
          aria-label="Appeal letter draft"
          className="min-h-[55vh] w-full min-w-0 flex-1 resize-none bg-transparent px-5 py-6 text-[15px] leading-7 outline-none placeholder:text-zinc-400 disabled:opacity-60 sm:px-9 lg:min-h-0 lg:px-12"
          value={body} placeholder="Analyze the case to draft a letter." disabled={disabled} spellCheck
          onChange={(event) => {
            if (action.current || runningTask) return;
            store.edit(workspace.case.id, event.target.value);
            analysisRequests.current.delete(workspace.case.id);
          }}
        />}
      </section>

      <aside ref={reviewArea} className="flex min-h-[60vh] min-w-0 flex-col border-t border-zinc-200 lg:h-full lg:min-h-0 lg:border-t-0" aria-label="Case review">
        <nav className="flex shrink-0 gap-5 overflow-x-auto border-b border-zinc-200 px-5 lg:min-h-[var(--workspace-toolbar-height,49px)]" aria-label="Case panels">
          {(["sources", "arguments", "history", "chat"] as const).map((item) => <button key={item} type="button" className={`min-h-12 shrink-0 border-b-2 text-sm capitalize ${pane === item ? "border-zinc-900 font-medium" : "border-transparent text-zinc-500 hover:border-zinc-200 hover:text-zinc-900"}`} aria-current={pane === item ? "page" : undefined} onClick={() => {
            if (item === "chat") setVersionId(null);
            setPane(item);
          }}>{item}</button>)}
        </nav>
        {!caseLoading ? <CaseChat key={`chat:${workspace.case.id}`} caseId={workspace.case.id} active={pane === "chat"} resetting={busy === "reseed"} store={store} /> : null}
        {pane === "sources" && !caseLoading ? <SourcePanel key={workspace.case.id} workspace={workspace} sourceId={sourceId} citation={citation} busy={busy !== null || conflict} readOnly={!!runningTask} onError={setError}
          onSelect={(id) => { setSourceId(id); setCitation(null); }} onImport={(input) => importSource(workspace.case.id, input)}
          onRemove={(id) => perform("remove", (snapshot) => removeDocument(snapshot.case.id, id))} /> : null}
        {pane === "arguments" ? <div className="min-h-0 flex-1 overflow-y-auto p-5">
          {runningTask ? <p role="status" className="mb-4 text-sm text-zinc-500">{runningTask.progress}</p> : null}
          <PolicyReview run={run} policy={policy} onCitation={openCitation} onRebuild={() => void analyze(true)} busy={disabled || !!archive || conflict} />
        </div> : null}
        {pane === "history" ? <ArchiveHistory key={workspace.case.id} versions={workspace.versions} selectedId={versionId} busy={busy !== null || conflict} readOnly={!!runningTask}
          onSelect={(id) => { setVersionId(id); setPreview(true); }}
          onRename={(id, name) => perform("rename-version", (snapshot) => renameVersion(snapshot.case.id, id, name), true)}
          onDelete={(id) => perform("delete-version", (snapshot) => deleteVersion(snapshot.case.id, id), true)} /> : null}
      </aside>
    </WorkspacePanels>
    <AnalysisNotifications tasks={tasks} onOpen={(task) => void openAnalysis(task)} onDismiss={analysisTasks.dismiss} />
  </main>;
}
