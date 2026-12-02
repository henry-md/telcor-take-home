import { analyzeCase, AppealApiError } from "./appeal-api.ts";
import type { CaseWorkspace } from "./appeal-types.ts";

export type AnalysisRequest = {
  revision: number; requestId: string; rebuildPolicy: boolean;
  createAppealAnywayFromRunId?: string;
};
export type AnalysisTask = Readonly<{
  id: string;
  requestId: string;
  caseId: string;
  caseTitle: string;
  revision: number;
  rebuildPolicy: boolean;
  createAppealAnywayFromRunId?: string;
  startedAt: number;
  finishedAt: number | null;
  durationMs: number | null;
  state: "running" | "finished" | "failed" | "cancelled";
  progress: string;
  workspace: CaseWorkspace | null;
  error: string | null;
  errorStatus: number | null;
  noticeVisible: boolean;
}>;

type Analyze = typeof analyzeCase;
type Entry = { task: AnalysisTask; controller: AbortController };
const emptySnapshot: readonly AnalysisTask[] = [];

export function formatAnalysisDuration(milliseconds: number) {
  const seconds = Number.isFinite(milliseconds) ? Math.max(0, Math.floor(milliseconds / 1000)) : 0;
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/** Tasks outlive workspace subscriptions; only an explicit cancel aborts a request. */
export function createAnalysisTaskStore(options: { analyze?: Analyze; now?: () => number } = {}) {
  const analyze = options.analyze ?? analyzeCase;
  const now = options.now ?? Date.now;
  const entries = new Map<string, Entry>();
  const listeners = new Set<() => void>();
  let snapshot = emptySnapshot;

  function publish() {
    snapshot = [...entries.values()].map((entry) => entry.task);
    for (const listener of listeners) listener();
  }

  function update(entry: Entry, changes: Partial<AnalysisTask>) {
    if (entries.get(entry.task.caseId) !== entry) return false;
    entry.task = { ...entry.task, ...changes };
    publish();
    return true;
  }

  function finish(entry: Entry, changes: Pick<AnalysisTask, "state" | "workspace" | "error" | "errorStatus">) {
    if (entry.task.state !== "running") return;
    const finishedAt = now();
    update(entry, {
      ...changes, finishedAt,
      durationMs: Math.max(0, finishedAt - entry.task.startedAt),
      noticeVisible: true,
    });
  }

  function start(workspace: CaseWorkspace, request: AnalysisRequest): AnalysisTask {
    const caseId = workspace.case.id;
    const input = { ...request };
    const existing = entries.get(caseId);
    if (existing?.task.state === "running") return existing.task;
    const entry: Entry = {
      controller: new AbortController(),
      task: {
        ...input, id: input.requestId,
        caseId, caseTitle: workspace.case.title,
        startedAt: now(), finishedAt: null, durationMs: null,
        state: "running", progress: "Reading case sources.",
        workspace: null, error: null, errorStatus: null, noticeVisible: true,
      },
    };
    entries.set(caseId, entry);
    publish();
    // A subscriber may synchronously cancel the task after its first notification.
    void Promise.resolve().then(async () => {
      entry.controller.signal.throwIfAborted();
      return analyze(caseId, input, (progress) => {
        if (entry.task.state === "running" && !entry.controller.signal.aborted) update(entry, { progress });
      }, entry.controller.signal);
    }).then((result) => {
      if (result.case.id !== caseId) throw new Error("The server returned analysis for a different case.");
      finish(entry, { state: "finished", workspace: result, error: null, errorStatus: null });
    }).catch((error: unknown) => {
      if (entry.controller.signal.aborted) {
        finish(entry, { state: "cancelled", workspace: null, error: null, errorStatus: null });
      } else {
        finish(entry, {
          state: "failed", workspace: null,
          error: error instanceof Error ? error.message : "Analysis could not finish. Please try again.",
          errorStatus: error instanceof AppealApiError ? error.status : null,
        });
      }
    });
    return entry.task;
  }

  function findRunning(id: string) {
    return [...entries.values()].find((entry) => entry.task.id === id && entry.task.state === "running");
  }

  return {
    getSnapshot: () => snapshot,
    getServerSnapshot: () => emptySnapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    start,
    reset() {
      const previous = [...entries.values()];
      entries.clear();
      for (const entry of previous) entry.controller.abort();
      publish();
    },
    dismiss(id: string) {
      const entry = [...entries.values()].find((entry) => entry.task.id === id);
      if (entry && entry.task.noticeVisible) update(entry, { noticeVisible: false });
    },
    cancel(id: string) {
      const entry = findRunning(id);
      if (!entry) return;
      entry.controller.abort();
      finish(entry, { state: "cancelled", workspace: null, error: null, errorStatus: null });
    },
  };
}

export type AnalysisTaskStore = ReturnType<typeof createAnalysisTaskStore>;
const globalForTasks = globalThis as typeof globalThis & { telcorAnalysisTasks?: AnalysisTaskStore };
export const analysisTasks = globalForTasks.telcorAnalysisTasks ??= createAnalysisTaskStore();
