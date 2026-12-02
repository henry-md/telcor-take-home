import assert from "node:assert/strict";
import { test } from "node:test";
import { reseedCases } from "../src/lib/appeal-reset.ts";
import { chatVersion, saveExchange } from "../src/lib/chat-store.ts";

function memoryStore({ failDelete = false } = {}) {
  const state = {
    cases: [
      { id: "a", title: "Maria", currentPolicyId: "policy", latestRunId: "new", chatVersion: 3 },
      { id: "b", title: "Test Case", currentPolicyId: "policy", latestRunId: "old", chatVersion: 7 },
    ],
    drafts: [
      { caseId: "a", body: "Edited appeal", runId: "new", approvedVersionId: "approved", revision: 12 },
      { caseId: "b", body: "Prior appeal", runId: "old", approvedVersionId: null, revision: 4 },
    ],
    documents: [{ id: "source-a", caseId: "a", active: true }, { id: "source-b", caseId: "b", active: true }],
    runs: [
      { id: "old", previousRunId: null, inputVersionId: null, policyId: "policy" },
      { id: "new", previousRunId: "old", inputVersionId: "approved", policyId: "policy" },
    ],
    versions: [{ id: "approved", runId: "old" }], policies: [{ id: "policy" }],
    messages: [{ caseId: null }, { caseId: "a" }, { caseId: "b" }], globalVersion: 2,
  };
  const trace = [];
  const update = (rows, data) => rows.forEach((row) => {
    for (const [key, value] of Object.entries(data)) {
      row[key] = value && typeof value === "object" && "increment" in value ? row[key] + value.increment : value;
    }
  });
  const transaction = {
    async $queryRaw(query, ...values) {
      if (query[0].includes("hashtextextended")) trace.push(`chat-lock:${values[0]}`);
      else if (query[0].includes("advisory")) trace.push("global-lock");
      else { assert.match(query[0], /FOR UPDATE/); trace.push("case-locks"); }
    },
    case: {
      async findMany() { return state.cases.map(({ id }) => ({ id })); },
      async findUniqueOrThrow({ where }) { return state.cases.find((item) => item.id === where.id); },
      async updateMany({ data }) { trace.push("mutate"); update(state.cases, data); },
    },
    draft: {
      async updateMany({ data }) { update(state.drafts, data); },
      async createMany({ data }) {
        for (const item of data) {
          if (!state.drafts.some((draft) => draft.caseId === item.caseId)) {
            state.drafts.push({ ...item, body: "", runId: null, approvedVersionId: null, revision: 0 });
          }
        }
      },
    },
    chatState: {
      async findUniqueOrThrow() { return { version: state.globalVersion }; },
      async upsert() { state.globalVersion += 1; },
    },
    message: {
      async deleteMany() { state.messages = []; },
      async create({ data }) { state.messages.push(data); },
    },
    run: {
      async updateMany({ data }) { update(state.runs, data); },
      async deleteMany() {
        assert.ok(state.cases.every((item) => item.latestRunId === null));
        assert.ok(state.drafts.every((item) => item.runId === null));
        assert.ok(state.runs.every((item) => item.previousRunId === null));
        assert.deepEqual(state.versions, []);
        state.runs = [];
      },
    },
    archivedVersion: {
      async deleteMany() {
        assert.ok(state.drafts.every((item) => item.approvedVersionId === null));
        assert.ok(state.runs.every((item) => item.inputVersionId === null));
        state.versions = [];
      },
    },
    policy: {
      async deleteMany() {
        if (failDelete) throw new Error("Delete failed");
        assert.deepEqual(state.runs, []);
        assert.ok(state.cases.every((item) => item.currentPolicyId === null));
        state.policies = [];
      },
    },
  };
  const db = {
    ...transaction,
    async $transaction(action) {
      const before = structuredClone(state);
      try { return await action(transaction); }
      catch (error) { Object.assign(state, before); throw error; }
    },
  };
  return { db, state, trace };
}

const exchange = { content: "Question", answer: "Answer", requestId: "request", responseItems: [] };

test("reseeding clears both analyses and all chats while preserving case source packets", async () => {
  const { db, state, trace } = memoryStore();
  const before = structuredClone(state);
  const versions = await Promise.all([chatVersion(db), chatVersion(db, "a"), chatVersion(db, "b")]);
  await reseedCases(db);
  assert.deepEqual(trace, ["global-lock", "chat-lock:a", "chat-lock:b", "case-locks", "mutate"]);
  assert.deepEqual(state.documents, before.documents);
  assert.deepEqual(state.cases.map(({ id, title }) => ({ id, title })), before.cases.map(({ id, title }) => ({ id, title })));
  assert.ok(state.cases.every((item) => item.latestRunId === null && item.currentPolicyId === null));
  assert.deepEqual(state.drafts.map(({ caseId, body, runId, approvedVersionId, revision }) => ({ caseId, body, runId, approvedVersionId, revision })), [
    { caseId: "a", body: "", runId: null, approvedVersionId: null, revision: 13 },
    { caseId: "b", body: "", runId: null, approvedVersionId: null, revision: 5 },
  ]);
  for (const key of ["runs", "versions", "policies", "messages"]) assert.deepEqual(state[key], []);
  assert.equal(await saveExchange(db, versions[0], exchange), false);
  assert.equal(await saveExchange(db, versions[1], { ...exchange, caseId: "a" }), false);
  assert.equal(await saveExchange(db, versions[2], { ...exchange, caseId: "b" }), false);
  assert.deepEqual(state.messages, []);
  assert.equal(await saveExchange(db, await chatVersion(db, "a"), { ...exchange, caseId: "a" }), true);
  assert.deepEqual(state.messages.map((item) => item.role), ["user", "assistant"]);
});

test("repeated resets leave empty cases and invalidate each intervening generation", async () => {
  const { db, state } = memoryStore();
  await reseedCases(db);
  const version = await chatVersion(db, "b");
  await reseedCases(db);
  assert.equal(state.drafts.find((item) => item.caseId === "b").revision, 6);
  assert.ok(state.drafts.every((item) => item.body === "" && item.runId === null));
  assert.equal(await saveExchange(db, version, { ...exchange, caseId: "b" }), false);
});

test("a failed reset rolls back letters, history, analyses, and chat generations together", async () => {
  const { db, state } = memoryStore({ failDelete: true });
  const before = structuredClone(state);
  await assert.rejects(reseedCases(db), /Delete failed/);
  assert.deepEqual(state, before);
});
