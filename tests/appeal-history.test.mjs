import assert from "node:assert/strict";
import { test } from "node:test";
import { collectUnusedHistory, historyCasePointers, planHistoryCleanup } from "../src/lib/appeal-history.ts";
import { versionNameInputSchema } from "../src/lib/appeal-types.ts";

const run = (id, policyId = `policy-${id}`, previousRunId = null, inputVersionId = null, sourceDocumentIds = []) =>
  ({ id, policyId, previousRunId, inputVersionId, sourceDocumentIds });
const version = (id, runId, deleted = false) => ({ id, runId, deleted });

test("history names are metadata, trim whitespace, and allow restoring the default label", () => {
  assert.deepEqual(versionNameInputSchema.parse({ name: "  Final review  " }), { name: "Final review" });
  assert.deepEqual(versionNameInputSchema.parse({ name: "  " }), { name: null });
  assert.deepEqual(versionNameInputSchema.parse({ name: null }), { name: null });
  assert.equal(versionNameInputSchema.safeParse({ name: "x".repeat(121) }).success, false);
  assert.equal(versionNameInputSchema.safeParse({ name: "Review", body: "Changed letter" }).success, false);
});

test("deleting old history releases its analyses despite later editing lineage", () => {
  const plan = planHistoryCleanup({
    runs: [run("old"), run("middle", "policy-middle", "old", "old-letter"), run("current", "policy-current", "middle", "middle-letter")],
    versions: [version("old-letter", "old", true), version("middle-letter", "middle", true), version("current-letter", "current")],
    policies: [], rootRunIds: ["current"], rootVersionIds: [],
  });
  assert.deepEqual(plan.runIds, ["old", "middle"]);
  assert.deepEqual(plan.versionIds, ["old-letter", "middle-letter"]);
});

test("remaining history, working drafts, active cases, and exact approvals protect their analyses", () => {
  const plan = planHistoryCleanup({
    runs: [run("shared"), run("draft"), run("latest"), run("approved"), run("external")],
    versions: [version("deleted-shared", "shared", true), version("other-shared", "shared"), version("approved-letter", "approved", true)],
    policies: [], rootRunIds: ["draft", "latest", "external"], rootVersionIds: ["approved-letter"],
  });
  assert.deepEqual(plan.runIds, []);
  assert.deepEqual(plan.versionIds, ["deleted-shared"]);
});

test("unclear-run approval retains only the immediate prior Policy context it actually used", () => {
  const plan = planHistoryCleanup({
    runs: [run("older"), run("prior", "prior-policy", "older"), run("unclear", null, "prior", null, ["old-policy-source"])],
    versions: [], policies: [{ id: "prior-policy", sourceDocumentIds: ["old-policy-source"] }],
    rootRunIds: ["unclear"], rootVersionIds: [],
  });
  assert.deepEqual(plan.runIds, ["older"]);
  const unused = planHistoryCleanup({
    runs: [run("prior", "prior-policy"), run("unclear", null, "prior", null, ["different-source"])],
    versions: [], policies: [{ id: "prior-policy", sourceDocumentIds: ["old-policy-source"] }],
    rootRunIds: ["unclear"], rootVersionIds: [],
  });
  assert.deepEqual(unused.runIds, ["prior"]);
});

test("restoring an older draft releases later case cache pointers only after its last history entry is removed", () => {
  const record = { latestRunId: "later", currentPolicyId: "later-policy" };
  const runs = [run("older", "older-policy"), run("later", "later-policy")];
  assert.equal(historyCasePointers(record, "older", runs, [version("later-history", "later")]), null);
  assert.equal(historyCasePointers(record, "later", runs, [version("later-history", "later", true)]), null);
  assert.deepEqual(historyCasePointers(record, "older", runs, [version("later-history", "later", true)]), {
    latestRunId: "older", currentPolicyId: "older-policy",
  });
});

function memoryStore(seed) {
  const state = structuredClone({ runs: [], versions: [], policies: [], documents: [], cases: [], drafts: [], ...seed });
  const sourceIds = (record) => record.sourceDocumentIds ?? [];
  const matchesCase = (item, condition) => typeof condition === "string" ? item.caseId === condition : item.caseId !== condition.not;
  const idsMatch = (id, condition) => !condition || condition.in.includes(id);
  const updateMany = (items, predicate, data) => {
    const selected = items.filter(predicate);
    selected.forEach((item) => Object.assign(item, data));
    return { count: selected.length };
  };
  const deleteMany = (key, predicate) => {
    const before = state[key].length;
    state[key] = state[key].filter((item) => !predicate(item));
    return { count: before - state[key].length };
  };
  const referencedSource = (id) => state.runs.some((run) => sourceIds(run).includes(id)) || state.policies.some((policy) => sourceIds(policy).includes(id));
  const transaction = {
    case: {
      findUnique: async ({ where }) => state.cases.find((item) => item.id === where.id) ?? null,
      findMany: async ({ where }) => state.cases.filter((item) => idsMatch(item.latestRunId, where.latestRunId)),
      update: async ({ where, data }) => Object.assign(state.cases.find((item) => item.id === where.id), data),
    },
    draft: {
      findUnique: async ({ where }) => state.drafts.find((item) => item.caseId === where.caseId) ?? null,
      findMany: async () => state.drafts,
    },
    run: {
      findMany: async ({ where }) => state.runs.filter((item) => matchesCase(item, where.caseId)).map((item) => ({ ...item, documents: sourceIds(item).map((id) => ({ id })) })),
      updateMany: async ({ where, data }) => updateMany(state.runs, (item) => matchesCase(item, where.caseId) &&
        idsMatch(item.inputVersionId, where.inputVersionId) && idsMatch(item.previousRunId, where.previousRunId), data),
      deleteMany: async ({ where }) => deleteMany("runs", (item) => matchesCase(item, where.caseId) && idsMatch(item.id, where.id) &&
        !state.versions.some((version) => version.runId === item.id) && !state.drafts.some((draft) => draft.runId === item.id) &&
        !state.cases.some((record) => record.latestRunId === item.id) && !state.runs.some((run) => run.previousRunId === item.id)),
    },
    archivedVersion: {
      findMany: async ({ where }) => state.versions.filter((item) => item.caseId === where.caseId),
      deleteMany: async ({ where }) => deleteMany("versions", (item) => item.caseId === where.caseId && idsMatch(item.id, where.id) && item.deletedAt &&
        !state.runs.some((run) => run.inputVersionId === item.id) && !state.drafts.some((draft) => draft.approvedVersionId === item.id)),
    },
    policy: {
      findMany: async () => state.policies.map((item) => ({ ...item, documents: sourceIds(item).map((id) => ({ id })) })),
      deleteMany: async ({ where }) => deleteMany("policies", (item) => idsMatch(item.id, where.id) &&
        !state.runs.some((run) => run.policyId === item.id) && !state.cases.some((record) => record.currentPolicyId === item.id)),
    },
    document: {
      findMany: async ({ where }) => state.documents.filter((item) => item.caseId === where.caseId && !item.active && !referencedSource(item.id)),
      updateMany: async ({ where, data }) => updateMany(state.documents, (item) => item.caseId === where.caseId && idsMatch(item.replacesId, where.replacesId), data),
      deleteMany: async ({ where }) => deleteMany("documents", (item) => item.caseId === where.caseId && idsMatch(item.id, where.id) && !item.active &&
        !referencedSource(item.id) && !state.documents.some((document) => document.replacesId === item.id)),
    },
  };
  return { state, transaction };
}

test("collection removes the last unused tree, detaches optional lineage, and preserves active or cited sources", async () => {
  const { state, transaction } = memoryStore({
    runs: [
      { ...run("old", "old-policy", null, null, ["old-source"]), caseId: "case" },
      { ...run("current", "current-policy", "old", "old-letter", ["current-source", "cited-original"]), caseId: "case" },
      { ...run("other", "shared-policy", null, null, ["external-source"]), caseId: "other-case" },
    ],
    versions: [{ ...version("old-letter", "old"), caseId: "case", deletedAt: new Date() }],
    cases: [{ id: "case", latestRunId: "current", currentPolicyId: "current-policy" }, { id: "other-case", latestRunId: "other", currentPolicyId: "shared-policy" }],
    drafts: [{ caseId: "case", runId: "current", approvedVersionId: null }],
    policies: [{ id: "old-policy", sourceDocumentIds: ["old-source"] }, { id: "current-policy", sourceDocumentIds: ["current-source"] }, { id: "shared-policy", sourceDocumentIds: ["shared-source"] }],
    documents: [
      { id: "old-source", caseId: "case", active: false, replacesId: null },
      { id: "cited-original", caseId: "case", active: false, replacesId: null },
      { id: "current-source", caseId: "case", active: true, replacesId: null },
      { id: "shared-source", caseId: "case", active: false, replacesId: null },
      { id: "D1", caseId: "case", active: false, replacesId: null },
      { id: "D2", caseId: "case", active: false, replacesId: "D1" },
      { id: "D3", caseId: "case", active: true, replacesId: "D2" },
      { id: "external-source", caseId: "other-case", active: false, replacesId: null },
    ],
  });
  await collectUnusedHistory(transaction, "case");
  assert.deepEqual(state.runs.map((item) => item.id), ["current", "other"]);
  assert.equal(state.runs[0].previousRunId, null);
  assert.equal(state.runs[0].inputVersionId, null);
  assert.deepEqual(state.versions, []);
  assert.deepEqual(state.policies.map((item) => item.id), ["current-policy", "shared-policy"]);
  assert.deepEqual(state.documents.map((item) => item.id), ["cited-original", "current-source", "shared-source", "D3", "external-source"]);
  assert.equal(state.documents.find((item) => item.id === "D3").replacesId, null);
});

test("collection retains a deleted version still serving as the working draft's exact approval", async () => {
  const { state, transaction } = memoryStore({
    runs: [{ ...run("approved"), caseId: "case" }],
    versions: [{ id: "approval", caseId: "case", runId: "approved", body: "Exact approved text", deletedAt: new Date() }],
    drafts: [{ caseId: "case", runId: "approved", approvedVersionId: "approval" }],
    policies: [{ id: "policy-approved", sourceDocumentIds: [] }],
  });
  await collectUnusedHistory(transaction, "case");
  assert.equal(state.versions[0].body, "Exact approved text");
  assert.equal(state.drafts[0].approvedVersionId, "approval");
  assert.equal(state.runs.length, 1);
});

test("deleting the last later history entry after restoring an older draft reclaims the later model", async () => {
  const { state, transaction } = memoryStore({
    cases: [{ id: "case", latestRunId: "later", currentPolicyId: "later-policy" }],
    drafts: [{ caseId: "case", runId: "older", approvedVersionId: null, body: "Restored older letter" }],
    runs: [{ ...run("older", "older-policy"), caseId: "case" }, { ...run("later", "later-policy", "older"), caseId: "case" }],
    policies: [{ id: "older-policy", sourceDocumentIds: [] }, { id: "later-policy", sourceDocumentIds: [] }],
    versions: [{ id: "later-history", caseId: "case", runId: "later", deletedAt: new Date() }],
  });
  await collectUnusedHistory(transaction, "case");
  assert.equal(state.cases[0].latestRunId, "older");
  assert.equal(state.cases[0].currentPolicyId, "older-policy");
  assert.deepEqual(state.runs.map((item) => item.id), ["older"]);
  assert.deepEqual(state.policies.map((item) => item.id), ["older-policy"]);
  assert.equal(state.drafts[0].body, "Restored older letter");
});
