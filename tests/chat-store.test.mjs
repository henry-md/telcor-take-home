import assert from "node:assert/strict";
import { test } from "node:test";
import { chatVersion, clearChat, saveExchange } from "../src/lib/chat-store.ts";

function store({ failCreate = false, failDelete = false } = {}) {
  const state = { version: 0, messages: [{ role: "user", content: "Existing message" }] };
  const trace = [];
  const transaction = {
    $queryRaw: async (query) => { assert.match(query[0], /pg_advisory_xact_lock/); trace.push("lock"); },
    chatState: {
      findUniqueOrThrow: async () => { trace.push("version"); return { version: state.version }; },
      update: async () => { trace.push("increment"); state.version += 1; },
    },
    message: {
      create: async ({ data }) => {
        trace.push(`create:${data.role}`);
        if (failCreate && data.role === "assistant") throw new Error("Write failed");
        state.messages.push(data);
      },
      deleteMany: async () => {
        trace.push("delete");
        if (failDelete) throw new Error("Delete failed");
        state.messages = [];
      },
    },
  };
  const db = {
    chatState: transaction.chatState,
    $transaction: async (run) => {
      const before = structuredClone(state);
      try { return await run(transaction); }
      catch (error) { Object.assign(state, before); throw error; }
    },
  };
  return { db, state, trace };
}

const exchange = { content: "Hello", requestId: "test-request", answer: "Hi", responseItems: [] };

test("clearing the shared chat invalidates older generations under the write lock", async () => {
  const { db, state, trace } = store();
  const version = await chatVersion(db);
  trace.length = 0;
  await clearChat(db);
  assert.deepEqual(trace, ["lock", "increment", "delete"]);
  assert.equal(state.version, version + 1);
  assert.deepEqual(state.messages, []);
  assert.equal(await saveExchange(db, version, exchange), false);
  assert.deepEqual(state.messages, []);
});

test("new replies can be saved after a reset and user/assistant remain adjacent", async () => {
  const { db, state, trace } = store();
  await clearChat(db);
  trace.length = 0;
  assert.equal(await saveExchange(db, await chatVersion(db), exchange), true);
  assert.deepEqual(trace, ["version", "lock", "version", "create:user", "create:assistant"]);
  assert.deepEqual(state.messages.map((message) => message.role), ["user", "assistant"]);
});

test("a completed reply saved before deletion is removed with the full conversation", async () => {
  const { db, state } = store();
  assert.equal(await saveExchange(db, 0, exchange), true);
  await clearChat(db);
  assert.deepEqual(state.messages, []);
});

test("a failed deletion rolls back both the version change and message removal", async () => {
  const { db, state } = store({ failDelete: true });
  await assert.rejects(clearChat(db), /Delete failed/);
  assert.equal(state.version, 0);
  assert.deepEqual(state.messages, [{ role: "user", content: "Existing message" }]);
});

test("a failed assistant write cannot leave half an exchange", async () => {
  const { db, state } = store({ failCreate: true });
  await assert.rejects(saveExchange(db, 0, exchange), /Write failed/);
  assert.deepEqual(state.messages, [{ role: "user", content: "Existing message" }]);
});
