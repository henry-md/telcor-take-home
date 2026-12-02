import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

// Exercise the real store against an in-memory transaction double. No database
// module or connection is loaded by this test file.
let transaction;
globalThis.__appealStoreInformationDb = { $transaction: async (callback) => callback(transaction) };
const stub = (source) => `data:text/javascript,${encodeURIComponent(source)}`;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@/lib/db") return { url: stub("export const db = globalThis.__appealStoreInformationDb;"), shortCircuit: true };
    if (specifier === "@/generated/prisma/client") return { url: stub("export const Prisma = { PrismaClientKnownRequestError: class extends Error {} };"), shortCircuit: true };
    if (specifier === "./appeal-history" && context.parentURL?.endsWith("/appeal-store.ts")) return { url: stub("export async function collectUnusedHistory() {}"), shortCircuit: true };
    if (specifier.startsWith("./") && context.parentURL?.includes("/src/lib/")) {
      const candidate = new URL(`${specifier}.ts`, context.parentURL);
      if (existsSync(fileURLToPath(candidate))) return nextResolve(candidate.href, context);
    }
    return nextResolve(specifier, context);
  },
});
const store = await import("../src/lib/appeal-store.ts");

function fixture() {
  const now = new Date("2026-12-02T20:00:00Z");
  const document = { id: "source", caseId: "case", name: "source.txt", format: "text", content: "The final result is pending.", contentHash: "hash", provenance: "Synthetic fixture", active: true, replacesId: null, createdAt: now };
  const requestRun = { id: "request", caseId: "case", requestId: "original-request", policyId: null, previousRunId: null, inputVersionId: null, outputType: "information_request", policyPaths: [], citations: [], assessment: "unclear", summary: "Please provide the final result.", model: "mock", promptVersion: "mock", createdAt: now, documents: [document] };
  const state = {
    case: { id: "case", title: "Synthetic case", currentPolicyId: null, latestRunId: "request", createdAt: now, updatedAt: now },
    draft: { caseId: "case", body: requestRun.summary, runId: "request", revision: 2, approvedVersionId: null, updatedAt: now },
    runs: [requestRun],
    versions: [{ id: "request-version", caseId: "case", body: requestRun.summary, runId: "request", kind: "information_request", name: null, deletedAt: null, createdAt: now, approvedAt: null }],
    writes: [],
  };
  transaction = {
    $queryRaw: async () => [{ id: "case" }],
    case: {
      findUnique: async ({ include }) => include ? { ...state.case, documents: [document], draft: state.draft, runs: [...state.runs].reverse(), versions: [...state.versions].reverse() } : state.case,
      update: async ({ data }) => { Object.assign(state.case, data); state.writes.push("case"); return state.case; },
    },
    draft: {
      findUnique: async () => ({ ...state.draft }),
      update: async ({ data }) => { const revision = typeof data.revision === "object" ? state.draft.revision + data.revision.increment : data.revision; Object.assign(state.draft, data, revision === undefined ? {} : { revision }); state.writes.push("draft"); return state.draft; },
    },
    run: {
      findUnique: async ({ where }) => state.runs.find((run) => where.id ? run.id === where.id : run.requestId === where.requestId) ?? null,
      create: async ({ data }) => { const run = { ...data, id: `run-${state.runs.length}`, policyId: data.policyId ?? null, documents: [document], createdAt: now }; state.runs.push(run); state.writes.push("run"); return run; },
    },
    document: { findMany: async () => [document] },
    policy: { findUnique: async () => null },
    archivedVersion: {
      findFirst: async ({ where }) => state.versions.find((version) => Object.entries(where).every(([key, value]) => version[key] === value)) ?? null,
      create: async ({ data }) => { const version = { ...data, id: `version-${state.versions.length}`, name: null, deletedAt: null, createdAt: now, approvedAt: null }; state.versions.push(version); state.writes.push("version"); return version; },
    },
  };
  return state;
}
const conflict = (error) => error instanceof store.AppealStoreError && error.status === 409;
const override = { requestId: "next-request", createAppealAnywayFromRunId: "request" };

test("Create Appeal Anyway rejects stale, restored, cross-case, and non-request outputs", async () => {
  for (const mutate of [
    (state) => { state.case.latestRunId = "newer"; },
    (state) => { state.draft.runId = "older"; },
    (state) => { state.runs[0].caseId = "another-case"; },
    (state) => { state.runs[0].outputType = "appeal"; },
  ]) {
    const state = fixture(); mutate(state);
    await assert.rejects(store.prepareAnalysis("case", 2, override), conflict);
    assert.deepEqual(state.writes, []);
  }
  const state = fixture();
  await assert.rejects(store.prepareAnalysis("case", 2, { ...override, rebuildPolicy: true }), conflict);
  assert.deepEqual(state.writes, []);
});

test("information requests cannot be edited, archived, approved, or restored as letters", async () => {
  const state = fixture();
  await assert.rejects(store.saveDraft("case", "Changed request", 2), conflict);
  await assert.rejects(store.archiveDraft("case", 2), conflict);
  await assert.rejects(store.approveDraft("case", 2), conflict);
  await assert.rejects(store.restoreVersion("case", "request-version", 2), conflict);
  assert.deepEqual(state.writes, []);
});

test("reanalysis reuses the request snapshot and keeps it out of prior letter context", async () => {
  for (const options of [{ requestId: "normal" }, override]) {
    const state = fixture();
    const input = await store.prepareAnalysis("case", 2, options);
    assert.equal(input.previousLetter, "");
    assert.equal(input.informationRequest, "Please provide the final result.");
    assert.equal(input.inputVersionId, "request-version");
    assert.equal(input.createAppealAnywayFromRunId, options.createAppealAnywayFromRunId ?? null);
    assert.equal(state.versions.length, 1);
    assert.deepEqual(state.writes, []);
  }
});

test("a forced appeal creates a new history output while retaining the request unchanged", async () => {
  const state = fixture();
  const prior = structuredClone(state.versions[0]);
  const input = await store.prepareAnalysis("case", 2, override);
  const workspace = await store.commitAnalysis(input, {
    outputType: "appeal", policy: null, policyPaths: [], citations: [], assessment: "unclear",
    summary: "The final result remains unavailable.", letter: "Please allow the final result to supplement this appeal. The indication is not yet established.",
  }, { model: "mock", promptVersion: "test" });
  assert.equal(workspace.run.outputType, "appeal");
  assert.equal(workspace.run.assessment, "unclear");
  assert.equal(workspace.draft.runId, workspace.run.id);
  assert.equal(state.versions.length, 2);
  assert.deepEqual(state.versions[0], prior);
  assert.equal(state.versions[1].kind, "generated");
  assert.equal(state.versions[1].runId, workspace.run.id);
});

test("a new information request creates its own history output without creating a letter", async () => {
  const state = fixture();
  const input = await store.prepareAnalysis("case", 2, { requestId: "new-request" });
  const summary = "Please provide the signed final result so the indication can be established.";
  const workspace = await store.commitAnalysis(input, { outputType: "information_request", policy: null, policyPaths: [], citations: [], assessment: "unclear", summary, letter: null }, { model: "mock", promptVersion: "test" });
  assert.equal(workspace.run.outputType, "information_request");
  assert.equal(workspace.draft.body, summary);
  assert.equal(workspace.versions[0].kind, "information_request");
  assert.equal(workspace.versions[0].body, summary);
  assert.equal(state.versions.length, 2);
});

test("an override cannot commit after the current request changes", async () => {
  const state = fixture();
  const input = await store.prepareAnalysis("case", 2, override);
  state.case.latestRunId = "newer";
  await assert.rejects(store.commitAnalysis(input, {
    outputType: "appeal", policy: null, policyPaths: [], citations: [], assessment: "unclear", summary: "Unclear.", letter: "The evidence is still incomplete.",
  }, { model: "mock", promptVersion: "test" }), conflict);
  assert.deepEqual(state.writes, []);
});
