import assert from "node:assert/strict";
import { test } from "node:test";
import { chatVersion, clearChat, saveExchange } from "../src/lib/chat-store.ts";

function memoryStore() {
  const messages = [{ caseId: null }, { caseId: "a" }, { caseId: "b" }];
  let globalVersion = 0;
  const caseVersions = new Map([["a", 0], ["b", 0]]);
  const store = {
    async $queryRaw() {},
    async $transaction(action) { return action(store); },
    chatState: {
      async findUniqueOrThrow() { return { version: globalVersion }; },
      async update() { globalVersion += 1; },
    },
    case: {
      async findUniqueOrThrow({ where }) { return { chatVersion: caseVersions.get(where.id) }; },
      async update({ where }) { caseVersions.set(where.id, caseVersions.get(where.id) + 1); },
    },
    message: {
      async create({ data }) { messages.push(data); },
      async deleteMany({ where }) {
        for (let i = messages.length - 1; i >= 0; i -= 1) {
          if (messages[i].caseId === where.caseId) messages.splice(i, 1);
        }
      },
    },
  };
  return { store, messages };
}

const exchange = { content: "Question", answer: "Answer", requestId: "request", responseItems: [] };

test("clearing one case neither deletes another conversation nor cancels its reply", async () => {
  const { store, messages } = memoryStore();
  const a = await chatVersion(store, "a");
  const b = await chatVersion(store, "b");
  await clearChat(store, "a");
  assert.deepEqual(messages.map((message) => message.caseId), [null, "b"]);
  assert.equal(await saveExchange(store, a, { ...exchange, caseId: "a" }), false);
  assert.equal(await saveExchange(store, b, { ...exchange, caseId: "b" }), true);
  assert.deepEqual(messages.map((message) => message.caseId), [null, "b", "b", "b"]);
});

test("legacy chat deletion preserves case conversations", async () => {
  const { store, messages } = memoryStore();
  await clearChat(store);
  assert.deepEqual(messages.map((message) => message.caseId), ["a", "b"]);
  assert.equal(await chatVersion(store), 1);
  assert.equal(await chatVersion(store, "a"), 0);
});
