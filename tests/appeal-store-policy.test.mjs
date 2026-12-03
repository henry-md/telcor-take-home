import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import { materializeAnalysis } from "../src/lib/appeal-run.ts";
import { buildSourceCatalog } from "../src/lib/appeal-tools.ts";

// Run the real store and history collector against transaction doubles. The
// database module is replaced before import, so these tests cannot connect to it.
let transaction;
globalThis.__appealStorePolicyDb = { $transaction: async (callback) => callback(transaction) };
const stub = (source) => `data:text/javascript,${encodeURIComponent(source)}`;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@/lib/db") return { url: stub("export const db = globalThis.__appealStorePolicyDb;"), shortCircuit: true };
    if (specifier === "@/generated/prisma/client") return { url: stub("export const Prisma = { PrismaClientKnownRequestError: class extends Error {} };"), shortCircuit: true };
    if (specifier.startsWith("./") && context.parentURL?.includes("/src/lib/")) {
      const candidate = new URL(`${specifier}.ts`, context.parentURL);
      if (existsSync(fileURLToPath(candidate))) return nextResolve(candidate.href, context);
    }
    return nextResolve(specifier, context);
  },
});
const store = await import("../src/lib/appeal-store.ts");

const metadata = { model: "fixture-model", promptVersion: "fixture-prompt" };
const now = new Date("2026-12-02T20:00:00Z");
const includes = (condition, value) => condition?.in.includes(value) ?? false;

function source(id, content) {
  return {
    id, caseId: "case", name: `${id}.txt`, format: "text", content,
    contentHash: `immutable-${id}`, provenance: "Synthetic fixture", active: true,
    replacesId: null, createdAt: now,
  };
}

function fixture() {
  const state = {
    case: { id: "case", title: "Synthetic case", currentPolicyId: null, latestRunId: null, createdAt: now, updatedAt: now },
    draft: { caseId: "case", body: "", runId: null, revision: 0, approvedVersionId: null, updatedAt: now },
    documents: [
      source("policy-rule", "A documented qualifying result is required."),
      source("summary-source", "The result must be documented in a signed report."),
      source("clinical", "The final result is still pending."),
    ],
    policies: [], runs: [], versions: [], policyCreates: 0,
  };
  const linked = ({ connect }) => connect.map(({ id }) => state.documents.find((document) => document.id === id));
  const caseMatches = (row, condition) => typeof condition === "string" ? row.caseId === condition : row.caseId !== condition.not;
  const documentReferenced = (document, rows) => rows.some((row) => row.documents.some(({ id }) => id === document.id));
  transaction = {
    $queryRaw: async () => [{ id: "case" }],
    case: {
      findUnique: async ({ include }) => include ? {
        ...state.case, documents: state.documents, draft: state.draft,
        runs: [...state.runs].reverse(), versions: [...state.versions].reverse().filter((version) => !version.deletedAt),
      } : state.case,
      findMany: async ({ where }) => includes(where.latestRunId, state.case.latestRunId) ? [state.case] : [],
      update: async ({ data }) => Object.assign(state.case, data),
    },
    draft: {
      findUnique: async () => ({ ...state.draft }),
      findMany: async ({ where }) => where.OR.some((condition) => Object.entries(condition).some(([key, value]) => includes(value, state.draft[key]))) ? [state.draft] : [],
      update: async ({ data }) => {
        const revision = typeof data.revision === "object" ? state.draft.revision + data.revision.increment : data.revision;
        return Object.assign(state.draft, data, revision === undefined ? {} : { revision });
      },
    },
    run: {
      findUnique: async ({ where }) => state.runs.find((run) => where.id ? run.id === where.id : run.requestId === where.requestId) ?? null,
      findMany: async ({ where }) => state.runs.filter((run) => caseMatches(run, where.caseId)),
      create: async ({ data }) => {
        const run = { ...data, id: `run-${state.runs.length + 1}`, policyId: data.policyId ?? null, documents: linked(data.documents), createdAt: now };
        state.runs.push(run);
        return run;
      },
    },
    document: {
      findMany: async ({ where }) => state.documents.filter((document) => document.active === where.active &&
        (!where.runs || !documentReferenced(document, state.runs)) &&
        (!where.policies || !documentReferenced(document, state.policies))),
    },
    policy: {
      findUnique: async ({ where }) => state.policies.find((policy) => policy.id === where.id) ?? null,
      findMany: async ({ where }) => state.policies.filter((policy) => !where.id || includes(where.id, policy.id)),
      create: async ({ data }) => {
        const policy = { ...data, documents: linked(data.documents), createdAt: now };
        state.policies.push(policy);
        state.policyCreates += 1;
        return policy;
      },
      deleteMany: async ({ where }) => {
        state.policies = state.policies.filter((policy) => !includes(where.id, policy.id) ||
          state.runs.some((run) => run.policyId === policy.id) || state.case.currentPolicyId === policy.id);
      },
    },
    archivedVersion: {
      findFirst: async ({ where }) => state.versions.find((version) => Object.entries(where).every(([key, value]) => version[key] === value)) ?? null,
      findMany: async () => state.versions,
      create: async ({ data }) => {
        const version = { ...data, id: `version-${state.versions.length + 1}`, name: null, deletedAt: null, createdAt: now, approvedAt: null };
        state.versions.push(version);
        return version;
      },
    },
  };
  return state;
}

function resultFor(input, { reuse = false, forcedAppeal = false, summarySource = "summary-source", wording = "A qualifying result must be documented in a signed report" } = {}) {
  const passages = buildSourceCatalog(input.documents);
  const rule = passages.find((passage) => passage.documentId === "policy-rule");
  const summary = passages.find((passage) => passage.documentId === summarySource);
  const clinical = passages.find((passage) => passage.documentId === "clinical");
  return materializeAnalysis({
    policy: reuse ? null : {
      scope: "Eligibility requiring a documented result",
      summary: `${wording} [P1](#policy:${summary.policyCitationId}).`,
      citationIds: [rule.policyCitationId],
      tree: { id: "qualifying-result", type: "condition", description: "A documented qualifying result", citationIds: [rule.policyCitationId] },
    },
    outcome: forcedAppeal ? {
      type: "appeal", policyPaths: [],
      letter: "Please permit submission of the final report later. The qualifying result has not yet been established.",
    } : {
      type: "information_request", message: `Please provide the signed final result [1](#case:${clinical.evidenceCitationId}).`,
    },
  }, input, passages);
}

async function firstRequest(state) {
  const input = await store.prepareAnalysis("case", state.draft.revision, { requestId: "request-1" });
  const result = resultFor(input);
  return store.commitAnalysis(input, result, metadata);
}

test("a cited Policy summary survives information-request persistence and reuse for a forced appeal", async () => {
  const state = fixture();
  const request = await firstRequest(state);
  const savedPolicy = structuredClone(request.policy);
  const savedVersion = structuredClone(request.versions[0]);
  const reloaded = await store.getWorkspace("case");
  assert.deepEqual(reloaded.policy, savedPolicy);
  assert.equal(reloaded.run.outputType, "information_request");
  assert.equal(reloaded.run.message, reloaded.draft.body);
  assert.equal(Object.hasOwn(reloaded.run, "summary"), false);
  const citation = savedPolicy.citations.find((item) => item.documentId === "summary-source");
  assert(citation, "a summary-only reference must enter the persisted Policy catalog");
  assert(savedPolicy.sourceDocumentIds.includes(citation.documentId));
  assert(!reloaded.run.citations.some((item) => item.documentId === citation.documentId));
  assert(state.policies[0].documents.some((item) => item.id === citation.documentId));

  state.documents.find((document) => document.id === "summary-source").active = false;
  const input = await store.prepareAnalysis("case", state.draft.revision, {
    requestId: "forced-appeal", createAppealAnywayFromRunId: request.run.id,
  });
  assert(input.documents.some((document) => document.id === citation.documentId && !document.active),
    "reusing the Policy must retain an inactive source used only by its summary");
  const appeal = await store.commitAnalysis(input, resultFor(input, { reuse: true, forcedAppeal: true }), metadata);
  assert.equal(appeal.run.outputType, "appeal");
  assert.equal(appeal.run.message, null);
  assert.deepEqual(appeal.policy, savedPolicy);
  assert.equal(state.policyCreates, 1);
  assert.deepEqual(appeal.versions.find((version) => version.id === savedVersion.id), savedVersion);
  assert(appeal.documents.some((document) => document.id === citation.documentId));
});

test("rebuilding a Policy preserves the archived summary, catalog, and original source documents", async () => {
  const state = fixture();
  const first = await firstRequest(state);
  const oldPolicy = structuredClone(first.policy);
  const oldVersion = first.versions[0];
  state.documents.find((document) => document.id === "summary-source").active = false;
  state.documents.push(source("revised-summary-source", "A qualifying result must be recorded in a final signed report."));
  const input = await store.prepareAnalysis("case", state.draft.revision, { requestId: "rebuild", rebuildPolicy: true });
  const next = await store.commitAnalysis(input, resultFor(input, {
    summarySource: "revised-summary-source", wording: "A final signed report must establish the qualifying result",
  }), metadata);
  assert.notEqual(next.policy.id, oldPolicy.id);
  assert.notEqual(next.policy.summary, oldPolicy.summary);
  assert.equal(state.policyCreates, 2);
  const historicalRun = next.runs.find((run) => run.id === oldVersion.runId);
  const historicalPolicy = next.policies.find((policy) => policy.id === historicalRun.policyId);
  assert.deepEqual(historicalPolicy, oldPolicy);
  assert(next.versions.some((version) => version.id === oldVersion.id));
  assert(next.documents.some((document) => document.id === "summary-source" && !document.active));
  assert(next.policy.citations.some((citation) => citation.documentId === "revised-summary-source"));
  assert(!next.policy.citations.some((citation) => citation.documentId === "summary-source"));
});

test("a legacy null summary reloads and reuses unchanged until an explicit rebuild creates a new Policy", async () => {
  const state = fixture();
  await firstRequest(state);
  state.policies[0].summary = null; // Represents a row predating the additive migration.
  const legacy = await store.getWorkspace("case");
  assert.equal(legacy.policy.summary, null);
  const input = await store.prepareAnalysis("case", state.draft.revision, { requestId: "reuse-legacy" });
  const reused = await store.commitAnalysis(input, resultFor(input, { reuse: true }), metadata);
  assert.equal(reused.policy.summary, null);
  assert.equal(state.policyCreates, 1);
  const rebuiltInput = await store.prepareAnalysis("case", state.draft.revision, { requestId: "rebuild-legacy", rebuildPolicy: true });
  const rebuilt = await store.commitAnalysis(rebuiltInput, resultFor(rebuiltInput), metadata);
  assert(rebuilt.policy.summary.includes("#policy:"));
  assert.notEqual(rebuilt.policy.id, legacy.policy.id);
  assert.equal(rebuilt.policies.find((policy) => policy.id === legacy.policy.id).summary, null);
  assert.equal(state.policyCreates, 2);
});
