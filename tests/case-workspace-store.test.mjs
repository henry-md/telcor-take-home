import assert from "node:assert/strict";
import { test } from "node:test";
import { AppealApiError } from "../src/lib/appeal-api.ts";
import { createCaseWorkspaceStore } from "../src/lib/case-workspace-store.ts";

function workspace(id = "case-a", revision = 1, body = `Saved ${id}`) {
  return {
    case: { id, title: `Case ${id}`, activeDocumentIds: [], currentPolicyId: null, latestRunId: null, createdAt: "2026-12-02", updatedAt: "2026-12-02" },
    documents: [], policy: null, run: null, policies: [], runs: [], versions: [],
    draft: { caseId: id, body, runId: null, revision, approvedVersionId: null, updatedAt: "2026-12-02" },
  };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("information requests remain read-only and never enter autosave", async () => {
  const { store, saves } = harness();
  const request = workspace("case-a", 2, "Please upload the final HER2 result.");
  request.draft.runId = "request-run";
  request.runs = [{ id: "request-run", outputType: "information_request" }];
  store.put(request);
  store.edit("case-a", "An attempted letter edit");
  store.saveDirty();
  await store.flush("case-a");
  assert.equal(store.get("case-a").body, request.draft.body);
  assert.equal(store.get("case-a").saveState, "Saved");
  assert.equal(saves.length, 0);
});

function harness() {
  const loads = [];
  const saves = [];
  const store = createCaseWorkspaceStore({
    load: (id) => new Promise((resolve, reject) => loads.push({ id, resolve, reject })),
    save: (id, body, revision) => new Promise((resolve, reject) => saves.push({ id, body, revision, resolve, reject })),
  });
  return { store, loads, saves };
}

test("cached workspaces remain available during one shared background refresh", async () => {
  const { store, loads } = harness();
  const original = workspace();
  store.put(original);
  const first = store.refresh("case-a");
  const second = store.refresh("case-a");
  assert.equal(first, second);
  assert.equal(store.get("case-a").workspace, original);
  assert.equal(store.get("case-a").body, "Saved case-a");
  const snapshot = store.getSnapshot();
  assert.equal(store.getSnapshot(), snapshot);
  await tick();
  assert.equal(loads.length, 1);
  const refreshed = workspace("case-a", 2, "Updated on server");
  loads[0].resolve(refreshed);
  await first;
  assert.equal(store.get("case-a").workspace, refreshed);
  assert.equal(store.get("case-a").body, "Updated on server");
});

test("prefetch limits concurrent requests, shares reads, and leaves failures retryable", async () => {
  const { store, loads } = harness();
  const warming = store.prefetch(["case-a", "case-b", "case-a", "case-c"]);
  await tick();
  assert.deepEqual(loads.map(({ id }) => id), ["case-a", "case-b"]);
  const selected = store.refresh("case-a");
  await tick();
  assert.equal(loads.length, 2);
  loads[0].resolve(workspace("case-a"));
  await selected;
  await tick();
  assert.deepEqual(loads.map(({ id }) => id), ["case-a", "case-b", "case-c"]);
  loads[1].reject(new Error("Temporary load failure"));
  loads[2].resolve(workspace("case-c"));
  await warming;
  assert.equal(store.get("case-a").workspace.case.id, "case-a");
  assert.equal(store.get("case-c").workspace.case.id, "case-c");
  assert.equal(store.get("case-b").workspace, null);
  const retry = store.refresh("case-b");
  await tick();
  assert.equal(loads.length, 4);
  loads[3].resolve(workspace("case-b"));
  await retry;
});

test("late reads cannot overwrite newer history metadata or completed inactive analysis", async () => {
  const { store, loads } = harness();
  store.put(workspace("case-a"));
  store.put(workspace("case-b"));
  const staleA = store.refresh("case-a");
  const staleB = store.refresh("case-b");
  await tick();
  const changed = workspace("case-a");
  changed.versions = [{ id: "version", caseId: "case-a", name: "Reviewed", body: "Archive", runId: null, kind: "manual", createdAt: "2026-12-02", approvedAt: null }];
  store.put(changed);
  const analyzed = workspace("case-b", 2, "Generated case-b");
  store.put(analyzed, true);
  loads[0].resolve(workspace("case-a"));
  loads[1].resolve(workspace("case-b"));
  await Promise.all([staleA, staleB]);
  assert.equal(store.get("case-a").workspace, changed);
  assert.equal(store.get("case-a").workspace.versions[0].name, "Reviewed");
  assert.equal(store.get("case-b").workspace, analyzed);
  assert.equal(store.get("case-b").body, "Generated case-b");
});

test("background saves keep each case's draft, revision, and acknowledgement separate", async () => {
  const { store, saves } = harness();
  store.put(workspace("case-a", 3));
  store.put(workspace("case-b", 8));
  store.edit("case-a", "Edited A");
  const savingA = store.save("case-a");
  assert.equal(store.save("case-a"), savingA);
  store.edit("case-b", "Edited B");
  const savingB = store.save("case-b");
  await tick();
  assert.deepEqual(saves.map(({ id, body, revision }) => ({ id, body, revision })), [
    { id: "case-a", body: "Edited A", revision: 3 },
    { id: "case-b", body: "Edited B", revision: 8 },
  ]);
  saves[1].resolve(workspace("case-b", 9, "Edited B"));
  await savingB;
  assert.equal(store.get("case-b").saveState, "Saved");
  assert.equal(store.get("case-a").saveState, "Saving…");
  saves[0].resolve(workspace("case-a", 4, "Edited A"));
  await savingA;
  assert.equal(store.get("case-a").body, "Edited A");
  assert.equal(store.get("case-a").saveState, "Saved");
  assert.equal(store.get("case-b").body, "Edited B");
});

test("a read started before saving cannot replace the acknowledged draft", async () => {
  const { store, loads, saves } = harness();
  store.put(workspace());
  const stale = store.refresh("case-a");
  await tick();
  store.edit("case-a", "New saved draft");
  const saving = store.save("case-a");
  await tick();
  saves[0].resolve(workspace("case-a", 2, "New saved draft"));
  await saving;
  loads[0].resolve(workspace());
  await stale;
  assert.equal(store.get("case-a").body, "New saved draft");
  assert.equal(store.get("case-a").workspace.draft.revision, 2);
  assert.equal(store.get("case-a").saveState, "Saved");
  assert.equal(store.get("case-a").conflict, false);
});

test("an obsolete read failure does not attach an error to a newer mutation result", async () => {
  const { store, loads } = harness();
  store.put(workspace());
  const stale = store.refresh("case-a");
  const rejected = assert.rejects(stale, /Old request failed/);
  await tick();
  store.put(workspace("case-a", 2, "New draft"), true);
  loads[0].reject(new Error("Old request failed"));
  await rejected;
  assert.equal(store.get("case-a").body, "New draft");
  assert.equal(store.get("case-a").error, "");
});

test("edits made during a save survive its acknowledgement and flush uses the next revision", async () => {
  const { store, saves } = harness();
  store.put(workspace());
  store.edit("case-a", "First edit");
  const first = store.save("case-a");
  await tick();
  store.edit("case-a", "Later edit");
  saves[0].resolve(workspace("case-a", 2, "First edit"));
  await first;
  assert.equal(store.get("case-a").body, "Later edit");
  assert.equal(store.get("case-a").workspace.draft.body, "First edit");
  assert.equal(store.get("case-a").saveState, "Unsaved");
  const flushing = store.flush("case-a");
  await tick();
  assert.equal(saves[1].body, "Later edit");
  assert.equal(saves[1].revision, 2);
  saves[1].resolve(workspace("case-a", 3, "Later edit"));
  await flushing;
  assert.equal(store.get("case-a").saveState, "Saved");
});

test("reverting an edit during a pending save is preserved as a new unsaved change", async () => {
  const { store, saves } = harness();
  store.put(workspace());
  store.edit("case-a", "Submitted edit");
  const saving = store.save("case-a");
  await tick();
  store.edit("case-a", "Saved case-a");
  saves[0].resolve(workspace("case-a", 2, "Submitted edit"));
  await saving;
  assert.equal(store.get("case-a").body, "Saved case-a");
  assert.equal(store.get("case-a").workspace.draft.body, "Submitted edit");
  assert.equal(store.get("case-a").saveState, "Unsaved");
});

test("save failures retain edits and errors on their original case", async () => {
  const { store, saves } = harness();
  store.put(workspace("case-a"));
  store.put(workspace("case-b"));
  store.edit("case-a", "Keep this edit");
  const saving = store.save("case-a");
  const rejected = assert.rejects(saving, /Connection lost/);
  await tick();
  saves[0].reject(new Error("Connection lost"));
  await rejected;
  assert.equal(store.get("case-a").body, "Keep this edit");
  assert.equal(store.get("case-a").saveState, "Save failed");
  assert.equal(store.get("case-a").error, "Connection lost");
  assert.equal(store.get("case-a").conflict, false);
  assert.equal(store.get("case-b").error, "");
  assert.equal(store.get("case-b").saveState, "Saved");
});

test("refreshing an unchanged baseline keeps a failed save visible", async () => {
  const { store, loads, saves } = harness();
  store.put(workspace());
  store.edit("case-a", "Keep this unsaved draft");
  const saving = store.save("case-a");
  const rejected = assert.rejects(saving, /Couldn't save changes/);
  await tick();
  saves[0].reject(new Error("Couldn't save changes"));
  await rejected;
  const refresh = store.refresh("case-a");
  await tick();
  loads[0].resolve(workspace());
  await refresh;
  assert.equal(store.get("case-a").body, "Keep this unsaved draft");
  assert.equal(store.get("case-a").workspace.draft.body, "Saved case-a");
  assert.equal(store.get("case-a").saveState, "Save failed");
  assert.equal(store.get("case-a").error, "Couldn't save changes");
  assert.equal(store.get("case-a").conflict, false);
});

test("editing after a save conflict retains the failure and blocks another save", async () => {
  const { store, saves } = harness();
  store.put(workspace());
  store.edit("case-a", "First local edit");
  const saving = store.save("case-a");
  const rejected = assert.rejects(saving, (error) => error.status === 409);
  await tick();
  saves[0].reject(new AppealApiError("The draft changed elsewhere.", 409));
  await rejected;
  store.edit("case-a", "Revised local edit");
  assert.equal(store.get("case-a").body, "Revised local edit");
  assert.equal(store.get("case-a").saveState, "Save failed");
  assert.equal(store.get("case-a").error, "The draft changed elsewhere.");
  assert.equal(store.get("case-a").conflict, true);
  store.saveDirty();
  await assert.rejects(store.save("case-a"), (error) => error.status === 409);
  await tick();
  assert.equal(saves.length, 1);
});

test("a conflict preserves local edits and blocks automatic retries until explicit reload", async () => {
  const { store, loads, saves } = harness();
  store.put(workspace());
  store.edit("case-a", "Local changes");
  const saving = store.save("case-a");
  const rejected = assert.rejects(saving, (error) => error instanceof AppealApiError && error.status === 409);
  await tick();
  saves[0].reject(new AppealApiError("The draft changed elsewhere.", 409));
  await rejected;
  assert.equal(store.get("case-a").body, "Local changes");
  assert.equal(store.get("case-a").conflict, true);
  store.saveDirty();
  await tick();
  assert.equal(saves.length, 1);
  const reload = store.refresh("case-a", true);
  await tick();
  loads[0].resolve(workspace("case-a", 2, "Remote changes"));
  await reload;
  assert.equal(store.get("case-a").body, "Remote changes");
  assert.equal(store.get("case-a").conflict, false);
  assert.equal(store.get("case-a").error, "");
});

test("background refresh retains local edits and reports a changed remote revision", async () => {
  const { store, loads } = harness();
  store.put(workspace());
  store.edit("case-a", "Local edit");
  const refresh = store.refresh("case-a");
  await tick();
  loads[0].resolve(workspace("case-a", 2, "Another editor's change"));
  await refresh;
  assert.equal(store.get("case-a").body, "Local edit");
  assert.equal(store.get("case-a").workspace.draft.revision, 2);
  assert.equal(store.get("case-a").conflict, true);
  assert.equal(store.get("case-a").saveState, "Save failed");
  await assert.rejects(store.save("case-a"), (error) => error.status === 409);
});

test("explicit reload resolves a conflict even when a background refresh is pending", async () => {
  const { store, loads } = harness();
  store.put(workspace());
  store.edit("case-a", "Local edit");
  store.setError("case-a", "Resolve this conflict", true);
  const background = store.refresh("case-a");
  await tick();
  const reloading = store.refresh("case-a", true);
  await tick();
  for (const load of loads) load.resolve(workspace("case-a", 2, "Remote draft"));
  await Promise.all([background, reloading]);
  assert.equal(store.get("case-a").body, "Remote draft");
  assert.equal(store.get("case-a").conflict, false);
  assert.equal(store.get("case-a").error, "");
});

test("a response for a different case never populates the requested case", async () => {
  const { store, loads } = harness();
  const loading = store.refresh("case-a");
  const rejected = assert.rejects(loading, /different case/);
  await tick();
  loads[0].resolve(workspace("case-b"));
  await rejected;
  assert.equal(store.get("case-a").workspace, null);
  assert.equal(store.get("case-b"), undefined);
});

test("reset discards edits and late reads cannot revive cleared cases or replace the new baseline", async () => {
  const { store, loads } = harness();
  store.put(workspace("case-a", 4));
  store.edit("case-a", "Discard this draft");
  const oldA = store.refresh("case-a");
  const oldB = store.refresh("case-b");
  await tick();
  store.reset();
  assert.equal(store.getSnapshot().size, 0);
  const clean = workspace("case-a", 5, "");
  store.put(clean, true);
  loads[0].resolve(workspace("case-a", 99, "Old analysis"));
  loads[1].resolve(workspace("case-b", 99, "Old draft"));
  await Promise.all([oldA, oldB]);
  assert.equal(store.get("case-a").workspace, clean);
  assert.equal(store.get("case-a").body, "");
  assert.equal(store.get("case-b"), undefined);
});

test("reset blocks late save acknowledgements and failures for reused case IDs", async () => {
  const { store, saves } = harness();
  for (const id of ["case-a", "case-b"]) {
    store.put(workspace(id));
    store.edit(id, `Old edit for ${id}`);
  }
  const oldA = store.save("case-a");
  const oldB = store.save("case-b");
  const failedB = assert.rejects(oldB, /Old failure/);
  await tick();
  store.reset();
  const clean = workspace("case-a", 2, "");
  store.put(clean, true);
  saves[0].resolve(workspace("case-a", 99, "Old saved edit"));
  saves[1].reject(new Error("Old failure"));
  assert.equal(await oldA, null);
  await failedB;
  assert.equal(store.get("case-a").workspace, clean);
  assert.equal(store.get("case-a").body, "");
  assert.equal(store.get("case-a").error, "");
  assert.equal(store.get("case-b"), undefined);
});

test("settling saves waits for pending requests without saving remaining dirty drafts", async () => {
  const { store, saves } = harness();
  for (const id of ["case-a", "case-b"]) {
    store.put(workspace(id));
    store.edit(id, `Unsaved ${id}`);
  }
  const saving = store.save("case-a");
  const rejected = assert.rejects(saving, /Save failed/);
  let settled = false;
  const settling = store.settleSaves().then(() => { settled = true; });
  await tick();
  assert.equal(settled, false);
  assert.deepEqual(saves.map(({ id }) => id), ["case-a"]);
  saves[0].reject(new Error("Save failed"));
  await Promise.all([settling, rejected]);
  assert.equal(settled, true);
  assert.equal(saves.length, 1);
  assert.equal(store.get("case-b").body, "Unsaved case-b");
});

test("reset stops a pending prefetch queue from loading more cleared cases", async () => {
  const { store, loads } = harness();
  const prefetch = store.prefetch(["case-a", "case-b", "case-c"]);
  await tick();
  store.reset();
  loads[0].resolve(workspace("case-a"));
  loads[1].resolve(workspace("case-b"));
  await prefetch;
  assert.equal(loads.length, 2);
  assert.equal(store.getSnapshot().size, 0);
});
