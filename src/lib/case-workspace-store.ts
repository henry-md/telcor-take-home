import { AppealApiError, loadWorkspace, saveDraft } from "./appeal-api.ts";
import type { CaseWorkspace } from "./appeal-types.ts";

export type CaseSession = Readonly<{
  workspace: CaseWorkspace | null;
  body: string;
  saveState: "Saved" | "Unsaved" | "Saving…" | "Save failed";
  error: string;
  conflict: boolean;
}>;

type Entry = {
  id: string;
  session: CaseSession;
  generation: number;
  loading: Promise<CaseWorkspace> | null;
  saving: Promise<CaseWorkspace | null> | null;
};
const emptySnapshot: ReadonlyMap<string, CaseSession> = new Map();
const errorMessage = (error: unknown) => error instanceof Error ? error.message : "The request failed. Please try again.";

/** Case data and unsaved edits live only in this mounted workspace's memory. */
export function createCaseWorkspaceStore(options: { load?: typeof loadWorkspace; save?: typeof saveDraft } = {}) {
  const load = options.load ?? loadWorkspace;
  const save = options.save ?? saveDraft;
  const entries = new Map<string, Entry>();
  const listeners = new Set<() => void>();
  let snapshot = emptySnapshot;
  let resetVersion = 0;

  function entryFor(id: string) {
    let entry = entries.get(id);
    if (!entry) {
      entry = { id, session: { workspace: null, body: "", saveState: "Saved", error: "", conflict: false }, generation: 0, loading: null, saving: null };
      entries.set(id, entry);
    }
    return entry;
  }

  function update(entry: Entry, changes: Partial<CaseSession>) {
    if (entries.get(entry.id) !== entry) return;
    entry.session = { ...entry.session, ...changes };
    snapshot = new Map([...entries].map(([id, item]) => [id, item.session]));
    for (const listener of listeners) listener();
  }

  function invalidate(id: string) {
    const entry = entryFor(id);
    entry.generation += 1;
    entry.loading = null;
  }

  function validate(id: string, workspace: CaseWorkspace) {
    if (workspace.case.id !== id || workspace.draft.caseId !== id) throw new Error("The server returned a different case.");
  }

  function put(workspace: CaseWorkspace, replaceBody = false) {
    const entry = entryFor(workspace.case.id);
    validate(workspace.case.id, workspace);
    const previous = entry.session;
    if (previous.workspace && previous.workspace.draft.revision > workspace.draft.revision) return;
    invalidate(workspace.case.id);
    const body = replaceBody || !previous.workspace ? workspace.draft.body : previous.body;
    update(entry, { workspace, body, saveState: body === workspace.draft.body ? "Saved" : "Unsaved", error: "", conflict: false });
  }

  function refresh(id: string, replaceBody = false): Promise<CaseWorkspace> {
    const entry = entryFor(id);
    if (replaceBody) invalidate(id);
    if (entry.loading) return entry.loading;
    // A save owns the baseline until its acknowledgement arrives.
    if (entry.saving) return entry.saving.then((workspace) => {
      if (entries.get(id) !== entry) return entries.get(id)?.session.workspace ?? entry.session.workspace!;
      return replaceBody || !workspace ? refresh(id, replaceBody) : workspace;
    });
    const generation = entry.generation;
    const operation = Promise.resolve().then(() => load(id)).then((workspace) => {
      validate(id, workspace);
      if (entries.get(id) !== entry || entry.generation !== generation) return entries.get(id)?.session.workspace ?? workspace;
      const previous = entry.session;
      if (previous.workspace && previous.workspace.draft.revision > workspace.draft.revision) return previous.workspace;
      const dirty = !!previous.workspace && previous.body !== previous.workspace.draft.body;
      const conflict = !replaceBody && (previous.conflict || (dirty && previous.workspace!.draft.revision !== workspace.draft.revision));
      const body = replaceBody || !dirty ? workspace.draft.body : previous.body;
      const saveFailed = !replaceBody && dirty && previous.saveState === "Save failed";
      update(entry, {
        workspace, body, conflict,
        saveState: conflict || saveFailed ? "Save failed" : body === workspace.draft.body ? "Saved" : "Unsaved",
        error: conflict ? "The draft changed in another session. Your edits are still here. Reload the saved draft to resolve the conflict." : saveFailed ? previous.error : "",
      });
      return workspace;
    }).catch((error: unknown) => {
      if (entry.generation === generation) update(entry, { error: errorMessage(error) });
      throw error;
    }).finally(() => { if (entry.loading === operation) entry.loading = null; });
    entry.loading = operation;
    return operation;
  }

  function saveCase(id: string): Promise<CaseWorkspace | null> {
    const entry = entryFor(id);
    if (entry.saving) return entry.saving;
    const { workspace, body, conflict } = entry.session;
    if (!workspace || body === workspace.draft.body) return Promise.resolve(workspace);
    if (conflict) return Promise.reject(new AppealApiError(entry.session.error, 409));
    invalidate(id);
    update(entry, { saveState: "Saving…" });
    const operation = Promise.resolve().then(() => save(id, body, workspace.draft.revision)).then((next) => {
      if (entries.get(id) !== entry) return null;
      validate(id, next);
      put(next);
      return entry.session.workspace;
    }).catch((error: unknown) => {
      update(entry, { saveState: "Save failed", error: errorMessage(error), conflict: error instanceof AppealApiError && error.status === 409 });
      throw error;
    }).finally(() => { if (entry.saving === operation) entry.saving = null; });
    entry.saving = operation;
    return operation;
  }

  async function flush(id: string) {
    const entry = entryFor(id);
    if (entry.saving) await entry.saving;
    while (entries.get(id) === entry && entry.session.workspace && entry.session.body !== entry.session.workspace.draft.body) await saveCase(id);
    return entries.get(id) === entry ? entry.session.workspace : null;
  }

  async function prefetch(ids: readonly string[]) {
    const version = resetVersion;
    const queue = [...new Set(ids)].filter((id) => !entryFor(id).session.workspace);
    // Keep background reads below the database pool size.
    await Promise.all(Array.from({ length: Math.min(2, queue.length) }, async () => {
      let id: string | undefined;
      while (version === resetVersion && (id = queue.shift()) !== undefined) {
        await refresh(id).catch(() => {});
      }
    }));
  }

  return {
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    getSnapshot: () => snapshot,
    getServerSnapshot: () => emptySnapshot,
    get: (id: string) => entries.get(id)?.session,
    put, refresh, invalidate, save: saveCase, flush, prefetch,
    async settleSaves() {
      await Promise.allSettled([...entries.values()].flatMap((entry) => entry.saving ? [entry.saving] : []));
    },
    reset() {
      resetVersion += 1;
      entries.clear();
      snapshot = emptySnapshot;
      for (const listener of listeners) listener();
    },
    edit(id: string, body: string) {
      const entry = entryFor(id);
      const workspace = entry.session.workspace;
      if (workspace?.runs.some((run) => run.id === workspace.draft.runId && run.outputType === "information_request")) return;
      update(entry, { body, saveState: entry.session.conflict ? "Save failed" : entry.saving ? "Saving…" : body === entry.session.workspace?.draft.body ? "Saved" : "Unsaved" });
    },
    setError(id: string, error: string, conflict = entryFor(id).session.conflict) { update(entryFor(id), { error, conflict }); },
    saveDirty() {
      for (const [id, entry] of entries) {
        if (!entry.session.conflict && entry.session.body !== entry.session.workspace?.draft.body) void saveCase(id).catch(() => {});
      }
    },
  };
}

export type CaseWorkspaceStore = ReturnType<typeof createCaseWorkspaceStore>;
