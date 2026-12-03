import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { reseedCases } from "../src/lib/appeal-reset.ts";
import { loadSyntheticDocuments, sampleCaseId, sampleCaseTitle } from "../src/lib/appeal-seed.ts";
import { chatVersion, saveExchange } from "../src/lib/chat-store.ts";

function memoryStore({ failDelete = false, failRestore = false } = {}) {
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
    document: {
      async createMany({ data, skipDuplicates }) {
        for (const document of data) {
          if (state.documents.some(({ id }) => id === document.id)) {
            assert.equal(skipDuplicates, true);
            continue;
          }
          state.documents.push({ active: true, ...document });
        }
      },
      async updateMany({ where, data }) {
        update(state.documents.filter(({ id, caseId, active }) =>
          caseId === where.caseId && active === where.active && where.id.in.includes(id)
        ), data);
        if (failRestore) throw new Error("Restore failed");
      },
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

async function samplePacketStore(options) {
  const store = memoryStore(options);
  const packet = (await loadSyntheticDocuments()).map((document) => ({
    ...document, active: true, caseId: sampleCaseId,
    contentHash: createHash("sha256").update(document.content).digest("hex"),
  }));
  store.state.cases.push({ id: sampleCaseId, title: sampleCaseTitle, currentPolicyId: null, latestRunId: null, chatVersion: 0 });
  store.state.documents.push(
    ...packet.filter(({ name }) => name !== "policy.md").map((document) => ({
      ...document, active: document.name !== "denial.json", createdAt: "original",
    })),
    { id: "replacement", caseId: sampleCaseId, name: "denial.json", active: true, replacesId: "synthetic-denial-json" },
    { id: "removed-upload", caseId: sampleCaseId, name: "policy.md", active: false },
  );
  return { ...store, packet };
}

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

test("reseeding restores the tracked sample files and preserves uploads on repeated resets", async () => {
  const { db, state, packet } = await samplePacketStore();
  assert.equal(packet.length, 6);
  const fixtureIds = new Set(packet.map(({ id }) => id));
  const otherDocuments = structuredClone(state.documents.filter(({ id }) => !fixtureIds.has(id)));
  const expected = [...otherDocuments, ...packet.map((document) =>
    document.name === "policy.md" ? document : { ...document, createdAt: "original" }
  )];
  const byId = (left, right) => left.id.localeCompare(right.id);

  await reseedCases(db);
  assert.deepEqual([...state.documents].sort(byId), expected.sort(byId));
  await reseedCases(db);
  assert.deepEqual([...state.documents].sort(byId), expected);
});

test("a failed source restoration rolls back the reseed", async () => {
  const { db, state } = await samplePacketStore({ failRestore: true });
  const before = structuredClone(state);
  await assert.rejects(reseedCases(db), /Restore failed/);
  assert.deepEqual(state, before);
});

test("a failed reset rolls back letters, history, analyses, and chat generations together", async () => {
  const { db, state } = memoryStore({ failDelete: true });
  const before = structuredClone(state);
  await assert.rejects(reseedCases(db), /Delete failed/);
  assert.deepEqual(state, before);
});
