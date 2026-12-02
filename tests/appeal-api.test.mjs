import assert from "node:assert/strict";
import { test } from "node:test";
import { analyzeCase, AppealApiError, deleteVersion, renameVersion, reseedCases } from "../src/lib/appeal-api.ts";

function workspace() {
  return {
    case: { id: "case", title: "María", activeDocumentIds: [], currentPolicyId: null, latestRunId: null, createdAt: "2026-12-02T17:00:00Z", updatedAt: "2026-12-02T17:00:00Z" },
    documents: [], policy: null, run: null, policies: [], runs: [], versions: [],
    draft: { caseId: "case", body: "Draft", runId: null, revision: 0, approvedVersionId: null, updatedAt: "2026-12-02T17:00:00Z" },
  };
}

const payload = { revision: 0, requestId: "b6d353ba-ef77-4d77-b950-5b5288dd197a", rebuildPolicy: false };

test("reseeding resets every case in one explicit POST and surfaces reset failures", async (t) => {
  const previous = globalThis.fetch;
  t.after(() => { globalThis.fetch = previous; });
  const cases = [workspace().case, { ...workspace().case, id: "second-case" }];
  globalThis.fetch = async (path, options) => {
    assert.equal(path, "/api/cases/reseed");
    assert.equal(options.method, "POST");
    assert.equal(options.cache, "no-store");
    return Response.json({ cases });
  };
  assert.deepEqual(await reseedCases(), cases);
  globalThis.fetch = async () => Response.json({ error: "Reset failed." }, { status: 503 });
  await assert.rejects(reseedCases(), (error) => error instanceof AppealApiError && error.status === 503 && error.message === "Reset failed.");
  globalThis.fetch = async () => Response.json({});
  await assert.rejects(reseedCases(), (error) => error instanceof AppealApiError && error.status === 502);
});

test("history metadata and deletion requests target only the selected case and version", async (t) => {
  const previous = globalThis.fetch;
  t.after(() => { globalThis.fetch = previous; });
  const calls = [];
  globalThis.fetch = async (path, options) => {
    calls.push({ path, method: options.method, body: options.body });
    return Response.json(workspace());
  };
  await renameVersion("case/name", "version/name", "Final review");
  await renameVersion("case/name", "version/name", null);
  await deleteVersion("case/name", "version/name");
  assert.deepEqual(calls, [
    { path: "/api/cases/case%2Fname/versions/version%2Fname", method: "PATCH", body: JSON.stringify({ name: "Final review" }) },
    { path: "/api/cases/case%2Fname/versions/version%2Fname", method: "PATCH", body: JSON.stringify({ name: null }) },
    { path: "/api/cases/case%2Fname/versions/version%2Fname", method: "DELETE", body: undefined },
  ]);
});

test("failed history changes preserve the server error for the editor", async (t) => {
  const previous = globalThis.fetch;
  t.after(() => { globalThis.fetch = previous; });
  globalThis.fetch = async () => Response.json({ error: "History entry not found." }, { status: 404 });
  await assert.rejects(deleteVersion("case", "gone"), (error) => error instanceof AppealApiError && error.status === 404);
});

test("reads heartbeat lines and split UTF-8 safely before accepting a completed analysis", async (t) => {
  const previous = globalThis.fetch;
  t.after(() => { globalThis.fetch = previous; });
  const expected = workspace();
  const bytes = new TextEncoder().encode(`${JSON.stringify({ type: "progress", message: "Checking evidence." })}\n\n${JSON.stringify({ type: "done", workspace: expected })}\n`);
  const split = bytes.indexOf(0xc3) + 1;
  globalThis.fetch = async (_url, options) => {
    assert.deepEqual(JSON.parse(options.body), payload);
    return new Response(new ReadableStream({
      start(controller) { controller.enqueue(bytes.slice(0, split)); controller.enqueue(bytes.slice(split)); controller.close(); },
    }), { headers: { "Content-Type": "application/x-ndjson" } });
  };
  const updates = [];
  const result = await analyzeCase("case", payload, (update) => updates.push(update), new AbortController().signal);
  assert.equal(result.case.title, "María");
  assert.deepEqual(updates, ["Checking evidence."]);
});

test("does not treat an interrupted progress stream as a saved result", async (t) => {
  const previous = globalThis.fetch;
  t.after(() => { globalThis.fetch = previous; });
  globalThis.fetch = async () => new Response(`${JSON.stringify({ type: "progress", message: "Reading sources." })}\n`, {
    headers: { "Content-Type": "application/x-ndjson" },
  });
  await assert.rejects(analyzeCase("case", payload, () => {}, new AbortController().signal), /connection ended before analysis was saved/);
});

test("explicit appeal creation sends the information-request Run without changing the completion protocol", async (t) => {
  const previous = globalThis.fetch;
  t.after(() => { globalThis.fetch = previous; });
  const input = { ...payload, createAppealAnywayFromRunId: "information-request-run" };
  const expected = workspace();
  globalThis.fetch = async (path, options) => {
    assert.equal(path, "/api/cases/case/analyze");
    assert.deepEqual(JSON.parse(options.body), input);
    return new Response(`${JSON.stringify({ type: "done", workspace: expected })}\n`, {
      headers: { "Content-Type": "application/x-ndjson" },
    });
  };
  const result = await analyzeCase("case", input, () => {}, new AbortController().signal);
  assert.deepEqual(result, expected);
});

test("preserves a conflict response for the editor to resolve without discarding local changes", async (t) => {
  const previous = globalThis.fetch;
  t.after(() => { globalThis.fetch = previous; });
  globalThis.fetch = async () => Response.json({ error: "The draft changed in another window." }, { status: 409 });
  await assert.rejects(analyzeCase("case", payload, () => {}, new AbortController().signal), (error) =>
    error instanceof AppealApiError && error.status === 409 && error.message === "The draft changed in another window.",
  );
});
