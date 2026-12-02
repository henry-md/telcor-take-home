import assert from "node:assert/strict";
import { test } from "node:test";
import { createAnalysisTaskStore, formatAnalysisDuration } from "../src/lib/analysis-tasks.ts";
import { AppealApiError } from "../src/lib/appeal-api.ts";

function workspace(id = "case-a", revision = 1) {
  return {
    case: { id, title: `Case ${id}`, activeDocumentIds: [], currentPolicyId: null, latestRunId: null, createdAt: "2026-12-02", updatedAt: "2026-12-02" },
    documents: [], policy: null, run: null, policies: [], runs: [], versions: [],
    draft: { caseId: id, body: "Saved draft", runId: null, revision, approvedVersionId: null, updatedAt: "2026-12-02" },
  };
}
const request = (requestId = "request-a", revision = 1) => ({ requestId, revision, rebuildPolicy: false });
const tick = () => new Promise((resolve) => setImmediate(resolve));

function harness() {
  let time = 1000;
  const calls = [];
  const store = createAnalysisTaskStore({
    now: () => time,
    analyze: (caseId, input, onProgress, signal) => new Promise((resolve, reject) => {
      calls.push({ caseId, input, onProgress, signal, resolve, reject });
    }),
  });
  return { store, calls, setTime: (next) => { time = next; } };
}

test("analysis survives workspace unsubscribe and completes with a stable elapsed duration", async () => {
  const { store, calls, setTime } = harness();
  let updates = 0;
  const unsubscribe = store.subscribe(() => { updates += 1; });
  const running = store.start(workspace(), request());
  assert.equal(running.state, "running");
  assert.equal(running.noticeVisible, true);
  assert.equal(updates, 1);
  const sameSnapshot = store.getSnapshot();
  assert.equal(store.getSnapshot(), sameSnapshot);
  unsubscribe();
  await tick();
  assert.equal(calls[0].signal.aborted, false, "leaving the selected workspace must not abort its task");
  calls[0].onProgress("Checking policy and evidence.");
  assert.equal(store.getSnapshot()[0].progress, "Checking policy and evidence.");
  setTime(66_789);
  const result = workspace();
  calls[0].resolve(result);
  await tick();
  const task = store.getSnapshot()[0];
  assert.equal(task.state, "finished");
  assert.equal(task.workspace, result);
  assert.equal(task.finishedAt, 66_789);
  assert.equal(task.durationMs, 65_789);
  assert.equal(updates, 1, "unmounted workspace listeners receive no later updates");
  assert.deepEqual(store.getServerSnapshot(), []);
});

test("different cases run independently while duplicate same-case starts share the running task", async () => {
  const { store, calls } = harness();
  const first = store.start(workspace("case-a"), request());
  const duplicate = store.start(workspace("case-a", 4), request("different-request", 4));
  const second = store.start(workspace("case-b"), request("request-b"));
  assert.equal(first, duplicate);
  assert.equal(second.caseId, "case-b");
  await tick();
  assert.equal(calls.length, 2);
  calls[1].resolve(workspace("case-b"));
  await tick();
  assert.equal(store.getSnapshot().find((task) => task.caseId === "case-a").state, "running");
  assert.equal(store.getSnapshot().find((task) => task.caseId === "case-b").state, "finished");
  calls[0].resolve(workspace("case-a"));
  await tick();
});

test("dismissal only hides a notice and completion resurfaces the terminal notice", async () => {
  const { store, calls } = harness();
  const running = store.start(workspace(), request());
  store.dismiss(running.id);
  await tick();
  assert.equal(store.getSnapshot()[0].noticeVisible, false);
  assert.equal(calls[0].signal.aborted, false);
  calls[0].onProgress("Reading a source.");
  assert.equal(store.getSnapshot()[0].noticeVisible, false);
  calls[0].resolve(workspace());
  await tick();
  const finished = store.getSnapshot()[0];
  assert.equal(finished.state, "finished");
  assert.equal(finished.noticeVisible, true);
  store.dismiss(finished.id);
  assert.equal(store.getSnapshot()[0].noticeVisible, false);
  assert.equal(store.getSnapshot()[0].workspace.case.id, "case-a");
});

test("a failed task preserves a useful conflict error and has no completed workspace", async () => {
  const { store, calls, setTime } = harness();
  const running = store.start(workspace(), request());
  store.dismiss(running.id);
  await tick();
  setTime(4_500);
  calls[0].reject(new AppealApiError("The letter changed in another request.", 409));
  await tick();
  assert.deepEqual({
    state: store.getSnapshot()[0].state,
    error: store.getSnapshot()[0].error,
    status: store.getSnapshot()[0].errorStatus,
    duration: store.getSnapshot()[0].durationMs,
    workspace: store.getSnapshot()[0].workspace,
    noticeVisible: store.getSnapshot()[0].noticeVisible,
  }, {
    state: "failed", error: "The letter changed in another request.", status: 409,
    duration: 3500, workspace: null, noticeVisible: true,
  });
});

test("explicit cancellation is immediate and late events cannot finish or overwrite a retry", async () => {
  const { store, calls, setTime } = harness();
  const first = store.start(workspace(), request());
  await tick();
  setTime(7_000);
  store.cancel(first.id);
  assert.equal(calls[0].signal.aborted, true);
  assert.equal(store.getSnapshot()[0].state, "cancelled");
  assert.equal(store.getSnapshot()[0].durationMs, 6000);
  assert.equal(store.getSnapshot()[0].noticeVisible, true);
  const second = store.start(workspace(), request("request-b"));
  await tick();
  calls[0].onProgress("Late progress from the cancelled task.");
  calls[0].resolve(workspace("case-a", 9));
  await tick();
  assert.equal(store.getSnapshot()[0].id, second.id);
  assert.equal(store.getSnapshot()[0].state, "running");
  assert.equal(store.getSnapshot()[0].progress, "Reading case sources.");
  calls[1].resolve(workspace("case-a", 2));
  await tick();
  assert.equal(store.getSnapshot()[0].state, "finished");
  assert.equal(store.getSnapshot()[0].workspace.draft.revision, 2);
});

test("cancelling from the initial subscriber prevents the request from starting", async () => {
  const { store, calls } = harness();
  const unsubscribe = store.subscribe(() => {
    const task = store.getSnapshot()[0];
    if (task?.state === "running") store.cancel(task.id);
  });
  store.start(workspace(), request());
  await tick();
  assert.equal(calls.length, 0);
  assert.equal(store.getSnapshot()[0].state, "cancelled");
  unsubscribe();
});

test("request inputs are captured before caller changes and a foreign workspace cannot complete the task", async () => {
  const { store, calls } = harness();
  const input = request();
  const source = workspace();
  store.start(source, input);
  input.revision = 9;
  source.case.id = "another-case";
  await tick();
  assert.equal(calls[0].caseId, "case-a");
  assert.equal(calls[0].input.revision, 1);
  calls[0].resolve(workspace("foreign-case"));
  await tick();
  assert.equal(store.getSnapshot()[0].state, "failed");
  assert.equal(store.getSnapshot()[0].workspace, null);
  assert.match(store.getSnapshot()[0].error, /different case/);
});

test("creating an appeal anyway carries the exact information-request Run through the background task", async () => {
  const { store, calls } = harness();
  const input = { ...request(), createAppealAnywayFromRunId: "request-run" };
  store.start(workspace(), input);
  input.createAppealAnywayFromRunId = "changed-run";
  await tick();
  assert.equal(calls[0].input.createAppealAnywayFromRunId, "request-run");
  assert.equal(store.getSnapshot()[0].createAppealAnywayFromRunId, "request-run");
  calls[0].resolve(workspace("case-a", 2));
  await tick();
  assert.equal(store.getSnapshot()[0].state, "finished");
});

test("duration formatting uses m:ss and clamps a backwards clock", async () => {
  assert.equal(formatAnalysisDuration(0), "0:00");
  assert.equal(formatAnalysisDuration(9_999), "0:09");
  assert.equal(formatAnalysisDuration(65_789), "1:05");
  assert.equal(formatAnalysisDuration(3_665_000), "61:05");
  assert.equal(formatAnalysisDuration(-100), "0:00");
  assert.equal(formatAnalysisDuration(Infinity), "0:00");
  const { store, calls, setTime } = harness();
  store.start(workspace(), request());
  await tick();
  setTime(500);
  calls[0].resolve(workspace());
  await tick();
  assert.equal(store.getSnapshot()[0].durationMs, 0);
});

test("reset aborts running analyses and removes completed notifications without accepting late results", async () => {
  const { store, calls } = harness();
  store.start(workspace("case-a"), request("old-a"));
  store.start(workspace("case-b"), request("old-b"));
  await tick();
  calls[1].resolve(workspace("case-b", 2));
  await tick();
  assert.equal(store.getSnapshot().find((task) => task.caseId === "case-b").state, "finished");
  store.reset();
  assert.deepEqual(store.getSnapshot(), []);
  assert.equal(calls[0].signal.aborted, true);
  calls[0].onProgress("Obsolete progress");
  calls[0].resolve(workspace("case-a", 99));
  await tick();
  assert.deepEqual(store.getSnapshot(), []);
  store.start(workspace("case-a", 3), request("new-a", 3));
  await tick();
  calls[2].resolve(workspace("case-a", 4));
  await tick();
  assert.equal(store.getSnapshot().length, 1);
  assert.equal(store.getSnapshot()[0].id, "new-a");
  assert.equal(store.getSnapshot()[0].workspace.draft.revision, 4);
});
