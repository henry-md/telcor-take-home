import assert from "node:assert/strict";
import { after, afterEach, beforeEach, mock, test } from "node:test";
import { registerHooks } from "node:module";
import { ChatToolError } from "../src/lib/chat-tools.ts";

const stub = (source) => `data:text/javascript,${encodeURIComponent(source)}`;
const chatRunUrl = new URL("../src/lib/chat-run.ts", import.meta.url).href;
const harness = globalThis.__caseChatDraft = {};
registerHooks({
  resolve(specifier, context, nextResolve) {
    const modules = {
      "@/lib/db": "export const db = globalThis.__caseChatDraft.db;",
      "@/generated/prisma/client": "export const Prisma = { PrismaClientKnownRequestError: class extends Error {} };",
      "@/lib/appeal-store": "export class AppealStoreError extends Error { constructor(message, status) { super(message); this.status = status; } } export const saveDraft = (...args) => globalThis.__caseChatDraft.saveDraft(...args);",
      "@/lib/chat-run": `export { ChatRunError, replayChatItems, transcriptParts, transcriptText } from ${JSON.stringify(chatRunUrl)}; export const runChat = (...args) => globalThis.__caseChatDraft.runChat(...args);`,
      "@/lib/chat-tools": `export { ChatToolError } from ${JSON.stringify(new URL("../src/lib/chat-tools.ts", import.meta.url).href)};`,
      "@/lib/chat-store": "export const chatVersion = async () => 0; export const clearChat = async () => {}; export const saveExchange = (...args) => globalThis.__caseChatDraft.saveExchange(...args);",
    };
    if (modules[specifier]) return { url: stub(modules[specifier]), shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

let state;
harness.db = {
  case: { findUnique: async ({ where }) => where.id === state.record.id ? structuredClone(state.record) : null },
  message: {
    findUnique: async ({ where }) => state.messages.find((message) => message.requestId === where.requestId) ?? null,
    findMany: async ({ where, orderBy, take }) => {
      const rows = state.messages.filter((message) => message.caseId === where.caseId);
      return (orderBy.id === "desc" ? [...rows].reverse() : rows).slice(0, take);
    },
  },
};
const { AppealStoreError } = await import("@/lib/appeal-store");
const { ChatRunError } = await import("../src/lib/chat-run.ts");
const { POST } = await import("../src/app/api/messages/route.ts");

// The route sees a fixture value in this test process; no provider is called.
const originalApiKey = process.env.OPENAI_API_KEY;
process.env.OPENAI_API_KEY = "case-chat-draft-fixture";
after(() => {
  if (originalApiKey === undefined) delete process.env.OPENAI_API_KEY;
  else process.env.OPENAI_API_KEY = originalApiKey;
  delete globalThis.__caseChatDraft;
});
afterEach(() => mock.restoreAll());

beforeEach(() => {
  mock.method(console, "error", () => {});
  state = {
    record: {
      id: "selected-case", title: "Synthetic appeal", documents: [], currentPolicy: null,
      latestRun: { outputType: "appeal", assessment: "eligible", message: "", policyPaths: [], citations: [] },
      draft: { body: "Please reconsider the denial.", revision: 7, run: { outputType: "appeal" } },
    },
    messages: [], saves: [], exchanges: [], writes: 0,
  };
  harness.saveDraft = async (caseId, body, revision) => {
    state.saves.push({ caseId, body, revision });
    assert.equal(caseId, state.record.id);
    if (revision !== state.record.draft.revision) {
      throw new AppealStoreError("The letter changed in another request. Reload the saved version before continuing.", 409);
    }
    Object.assign(state.record.draft, { body, revision: revision + 1 });
    state.writes += 1;
    return { draft: structuredClone(state.record.draft) };
  };
  harness.saveExchange = async (_db, _version, exchange) => {
    state.exchanges.push(exchange);
    for (const message of [
      { role: "user", content: exchange.content, requestId: exchange.requestId },
      { role: "assistant", content: exchange.answer, responseItems: exchange.responseItems },
    ]) state.messages.push({ ...message, id: state.messages.length + 1, caseId: exchange.caseId, createdAt: new Date("2026-12-02T20:00:00Z") });
    return true;
  };
});

const result = (content = "Draft updated.") => ({ type: "result", items: [
  { type: "message", id: "answer", role: "assistant", status: "completed", content: [{ type: "output_text", text: content, annotations: [] }] },
] });
const requestBody = (overrides = {}) => ({
  content: "Append the requested sentence.", requestId: "eb692147-5f68-4ccc-9b3e-b5620ca87ad1", caseId: "selected-case", ...overrides,
});
const post = (body) => POST(new Request("http://localhost/api/messages", {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
}));
const events = async (response) => (await response.text()).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));

test("case chat receives the complete current draft and advances its saved revision across edits", async () => {
  const original = `${"The author's original sentence.\n".repeat(2500)}Final original sentence.`;
  state.record.draft.body = original;
  state.record.documents = [{ id: "source", name: "source.txt", content: "Evidence. ".repeat(5000) }];
  harness.runChat = async function* (input, options) {
    assert.equal(input.at(-1).content, requestBody().content);
    const context = JSON.parse(options.caseContext);
    assert.equal(context.workingDraft, original);
    assert.equal(context.draftRevision, 7);
    assert.equal(context.documents[0].truncated, true);
    const first = await options.editDraft(`${original}\nFirst requested sentence.`);
    assert.equal(first.revision, 8);
    const second = await options.editDraft(`${first.body}\nSecond requested sentence.`);
    assert.equal(second.revision, 9);
    yield result();
  };

  const output = await events(await post(requestBody()));
  assert.equal(output.at(-1).type, "done");
  assert.deepEqual(state.saves.map(({ caseId, revision }) => ({ caseId, revision })), [
    { caseId: "selected-case", revision: 7 }, { caseId: "selected-case", revision: 8 },
  ]);
  assert.equal(state.record.draft.body, `${original}\nFirst requested sentence.\nSecond requested sentence.`);
  assert.equal(state.exchanges.length, 1);
  assert.equal(state.exchanges[0].caseId, "selected-case");
});

test("an interrupted response cannot append the same change again when retried with its original revision", async () => {
  const original = state.record.draft.body;
  const sentence = " The requested sentence.";
  let attempts = 0;
  harness.runChat = async function* (_input, options) {
    attempts += 1;
    try {
      await options.editDraft(JSON.parse(options.caseContext).workingDraft + sentence);
    } catch (error) {
      assert.ok(error instanceof ChatToolError);
      throw new ChatRunError(error.message, error.code);
    }
    if (attempts === 1) throw new ChatRunError("The response was interrupted. Please try again.");
    yield result();
  };
  const body = requestBody({ draftRevision: 7 });
  const interrupted = await events(await post(body));
  assert.match(interrupted.at(-1).error, /interrupted/);
  assert.equal(state.record.draft.body, original + sentence);
  assert.equal(state.exchanges.length, 0);

  const retry = await events(await post(body));
  assert.match(retry.at(-1).error, /letter changed in another request/);
  assert.equal(retry.at(-1).code, "draft_conflict");
  assert.equal(attempts, 2);
  assert.equal(state.writes, 1);
  assert.equal(state.record.draft.body, original + sentence);
  assert.deepEqual(state.saves.map(({ revision }) => revision), [7, 7]);
  assert.equal(state.exchanges.length, 0);
});

test("an information request exposes its context without a draft-edit callback", async () => {
  state.record.draft.run.outputType = "information_request";
  Object.assign(state.record.latestRun, { outputType: "information_request", message: "Please provide the final report." });
  harness.runChat = async function* (_input, options) {
    assert.equal(options.editDraft, undefined);
    const context = JSON.parse(options.caseContext);
    assert.equal(context.workingDraft, state.record.draft.body);
    assert.equal(context.assessment.message, "Please provide the final report.");
    yield result("Use Create Appeal Anyway to generate a letter.");
  };
  const output = await events(await post(requestBody({ draftRevision: 7 })));
  assert.equal(output.at(-1).type, "done");
  assert.equal(state.saves.length, 0);
});

test("invalid draft revisions are rejected before running chat", async () => {
  harness.runChat = () => { assert.fail("Invalid input must not run chat."); };
  for (const draftRevision of [-1, 1.5, "7", null, Number.MAX_SAFE_INTEGER + 1]) {
    const response = await post(requestBody({ draftRevision }));
    assert.equal(response.status, 400);
  }
  assert.equal(state.saves.length, 0);
});
