import assert from "node:assert/strict";
import { test } from "node:test";
import { replayChatItems, runChat, transcriptParts, transcriptText } from "../src/lib/chat-run.ts";
import { ChatToolError } from "../src/lib/chat-tools.ts";

const text = (id, value) => ({
  type: "message", id, role: "assistant", status: "completed",
  content: [{ type: "output_text", text: value, annotations: [] }],
});
const delta = (id, value, type = "response.output_text.delta") => ({ type, item_id: id, content_index: 0, delta: value });
const completed = (output) => ({ type: "response.completed", response: { id: "response", status: "completed", output } });
const editCall = (body, id = "call_edit") => ({
  type: "function_call", id: `function_${id}`, call_id: id, name: "edit_draft", arguments: JSON.stringify({ body }), status: "completed",
});
const editableDraft = {
  caseContext: '{"workingDraft":"Original letter","draftRevision":1}',
  async editDraft(body) { return { body, revision: 2 }; },
};

function fakeClient(rounds) {
  const calls = [];
  const streams = [];
  return {
    calls, streams,
    responses: {
      async create(params, options) {
        const index = calls.length;
        calls.push({ params: structuredClone(params), signal: options.signal });
        const events = rounds[index];
        assert(events, `Unexpected model round ${index}`);
        const stream = events();
        stream.controller = new AbortController();
        streams.push(stream);
        return stream;
      },
    },
  };
}

test("case chat receives source context without treating draft text as evidence", async () => {
  const workingDraft = `Dear reviewer,\n\n${"The author's original words. ".repeat(2_000)}\n[1](#case:e_original)`;
  const client = fakeClient([async function* () { yield completed([text("answer", "The report supports the criterion.")]); }]);
  for await (const event of runChat([{ role: "user", content: "What supports this criterion?" }], {
    client, caseContext: JSON.stringify({ documents: [{ name: "biopsy", content: "ER negative" }], workingDraft }),
  })) void event;
  assert.match(client.calls[0].params.input[0].content, /ER negative/);
  assert.equal(JSON.parse(client.calls[0].params.input[0].content.split("\n").slice(1).join("\n")).workingDraft, workingDraft);
  assert.match(client.calls[0].params.instructions, /draft letter is editing context, not evidence/i);
  assert.match(client.calls[0].params.instructions, /without claiming to change/i);
  assert.equal(client.calls[0].params.input[1].content, "What supports this criterion?");
});

test("edits the complete current draft and returns saved text to the model", async () => {
  const body = "Dear reviewer,\n\nPlease reconsider this service. [1](#case:e_original)\n\nSincerely,\nThe original author";
  const original = body.replace("this service", "the claim");
  const call = editCall(body);
  const saved = [];
  const client = fakeClient([
    async function* () { yield completed([call]); },
    async function* () { yield completed([text("answer", "I updated the requested sentence.")]); },
  ]);
  const events = [];
  for await (const event of runChat([{ role: "user", content: "Update the requested sentence." }], {
    client,
    caseContext: JSON.stringify({ workingDraft: original }),
    async editDraft(value) {
      saved.push(value);
      return { body: value, revision: 8 };
    },
  })) events.push(event);
  assert.deepEqual(saved, [body]);
  assert.match(client.calls[0].params.instructions, /preserv|keep.*author/i);
  const [editTool] = client.calls[0].params.tools;
  assert.deepEqual(client.calls[0].params.tools.map((tool) => tool.name), ["edit_draft"]);
  assert.equal(editTool.strict, true);
  assert.deepEqual(editTool.parameters.required, ["body"]);
  assert.equal(editTool.parameters.additionalProperties, false);
  const output = client.calls[1].params.input.find((item) => item.type === "function_call_output");
  assert.equal(output.call_id, call.call_id);
  assert.equal(JSON.parse(output.output).body, body);
  assert.equal(JSON.parse(output.output).revision, 8);
  // The follow-up sees the original wording and the saved edit in their original order.
  assert.deepEqual(client.calls[1].params.input.slice(0, 2), client.calls[0].params.input);
  const parts = transcriptParts(events.at(-1).items);
  assert.deepEqual(parts[0], { type: "tool", id: call.call_id, name: "Edit draft", status: "completed", result: "Draft updated." });
  assert.equal(parts.some((part) => part.result?.includes(body)), false);
});

test("successive edits keep the initial snapshot and provide each saved draft and revision", async () => {
  const original = "Please reconsider the denied claim. [1](#case:e_original)";
  const first = "Please reconsider the denied service. [1](#case:e_original)";
  const second = "Please reconsider the denied service promptly. [1](#case:e_original)";
  const client = fakeClient([
    async function* () { yield completed([editCall(first, "call_first")]); },
    async function* () { yield completed([editCall(second, "call_second")]); },
    async function* () { yield completed([text("answer", "I updated the sentence.")]); },
  ]);
  let revision = 6;
  const saves = [];
  const events = [];
  for await (const event of runChat([], {
    client, caseContext: JSON.stringify({ workingDraft: original, draftRevision: revision }),
    async editDraft(body) {
      saves.push({ body, revision });
      return { body, revision: ++revision };
    },
  })) events.push(event);
  assert.deepEqual(saves, [{ body: first, revision: 6 }, { body: second, revision: 7 }]);
  assert.ok(client.calls.every(({ params }) => params.input[0].content === client.calls[0].params.input[0].content));
  const outputs = client.calls[2].params.input.filter((item) => item.type === "function_call_output");
  assert.deepEqual(outputs.map((output) => {
    const { body, revision } = JSON.parse(output.output);
    return { body, revision };
  }), [{ body: first, revision: 7 }, { body: second, revision: 8 }]);
  assert.equal(transcriptParts(events.at(-1).items).filter((part) => part.type === "tool" && part.status === "completed").length, 2);
});

test("advertises and executes draft editing only for a case with a save callback", async () => {
  for (const options of [
    {},
    { caseContext: '{"workingDraft":"Original letter"}' },
    { editDraft: async () => { assert.fail("A case is required to edit a draft"); } },
  ]) {
    const client = fakeClient([async function* () { yield completed([editCall("Replacement")]); }]);
    const events = [];
    await assert.rejects(async () => {
      for await (const event of runChat([], { ...options, client })) events.push(event);
    }, /tool couldn't complete|unavailable|case/i);
    assert.deepEqual(client.calls[0].params.tools, []);
    assert.equal(events.some((event) => event.type === "tool" && event.part.status === "completed"), false);
  }
});

test("omits retired tool reports from model replay while preserving visible historical chat text", () => {
  const retired = { ...editCall("unused", "call_retired"), name: "retired_tool", arguments: "{}" };
  const current = editCall("Current letter");
  const answer = text("earlier", "Previous reply.");
  const reply = [
    retired,
    { type: "function_call_output", call_id: retired.call_id, output: "Retired tool result" },
    current,
    { type: "function_call_output", call_id: current.call_id, output: '{"message":"Draft updated."}' },
    answer,
  ];
  assert.deepEqual(replayChatItems(reply), reply.slice(2, 4));
  const ordinaryReply = reply.slice(2);
  assert.deepEqual(replayChatItems(ordinaryReply), ordinaryReply);
  assert.deepEqual(transcriptParts(reply).map((part) => part.id), [current.call_id, "earlier:0"]);
});

test("rejects malformed or oversized draft edits before saving", async () => {
  for (const args of [
    { body: "a".repeat(150_001) },
    { body: 12 },
    { body: "Replacement", caseId: "another-case" },
    {},
  ]) {
    const call = { ...editCall("unused"), arguments: JSON.stringify(args) };
    const client = fakeClient([async function* () { yield completed([call]); }]);
    await assert.rejects(async () => {
      for await (const event of runChat([], {
        client, caseContext: '{"workingDraft":"Original letter"}',
        async editDraft() { assert.fail("Invalid arguments must not reach the save callback"); },
      })) void event;
    }, /tool couldn't complete|draft/i);
  }
});

test("clears a draft when the reviewer requests an empty letter", async () => {
  const client = fakeClient([
    async function* () { yield completed([editCall("")]); },
    async function* () { yield completed([text("answer", "I cleared the draft.")]); },
  ]);
  const saved = [];
  const events = [];
  for await (const event of runChat([{ role: "user", content: "Clear the draft." }], {
    ...editableDraft, client,
    async editDraft(body) { saved.push(body); return { body, revision: 2 }; },
  })) events.push(event);
  assert.deepEqual(saved, [""]);
  assert.equal(events.find((event) => event.part?.status === "completed")?.part.result, "Draft updated.");
});

test("a draft save conflict reports failure without claiming the edit completed", async () => {
  const client = fakeClient([async function* () { yield completed([editCall("Replacement")]); }]);
  const events = [];
  await assert.rejects(async () => {
    for await (const event of runChat([], {
      client, caseContext: '{"workingDraft":"Original letter"}',
      async editDraft() { throw new ChatToolError("The letter changed in another request. Reload the saved version before continuing.", "draft_conflict"); },
    })) events.push(event);
  }, { message: /The letter changed in another request/, code: "draft_conflict" });
  assert.deepEqual(events.map((event) => event.part.status), ["running", "error"]);
  assert.equal(client.calls.length, 1);
});

test("yields provider deltas before the model can complete", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const client = fakeClient([async function* () {
    yield delta("answer", "Early ");
    await gate;
    yield delta("answer", "later");
    yield completed([text("answer", "Early later")]);
  }]);
  const run = runChat([{ role: "user", content: "Hello" }], { client });
  assert.deepEqual((await run.next()).value, { type: "text_delta", id: "answer:0", delta: "Early " });
  let secondReceived = false;
  const second = run.next().then((value) => { secondReceived = true; return value; });
  await Promise.resolve();
  assert.equal(secondReceived, false);
  release();
  assert.equal((await second).value.delta, "later");
  assert.equal((await run.next()).value.type, "result");
  assert.equal((await run.next()).done, true);
  assert.equal(client.calls[0].params.stream, true);
});

test("streams before and after a real tool execution in one iterable", async () => {
  const reasoning = { type: "reasoning", id: "reasoning", summary: [], encrypted_content: "opaque-test-value" };
  const call = editCall("Revised letter");
  const first = text("intro", "Updating the draft.");
  first.created_by = "server-only-provenance";
  const client = fakeClient([
    async function* () {
      yield delta("intro", "Updating the draft.");
      yield { type: "response.function_call_arguments.delta", delta: "{", item_id: call.id };
      yield completed([reasoning, first, call]);
    },
    async function* () {
      yield delta("answer", "It ");
      yield delta("answer", "worked.");
      yield completed([text("answer", "It worked.")]);
    },
  ]);
  const events = [];
  for await (const event of runChat([{ role: "user", content: "Update the draft" }], { ...editableDraft, client })) events.push(event);
  assert.deepEqual(events.map((event) => event.type), ["text_delta", "tool", "tool", "text_delta", "text_delta", "result"]);
  assert.equal(events[1].part.status, "running");
  assert.equal(events[2].part.status, "completed");
  assert.equal(events[2].part.id, call.call_id);
  assert.equal(events[2].part.result, "Draft updated.");
  const nextInput = client.calls[1].params.input;
  assert.equal(nextInput[2].type, "reasoning");
  assert.equal(nextInput[2].encrypted_content, reasoning.encrypted_content);
  assert.equal("created_by" in nextInput[3], false);
  assert.equal(nextInput[4].call_id, call.call_id);
  assert.equal(nextInput[5].type, "function_call_output");
  assert.equal(nextInput[5].call_id, call.call_id);
  assert.equal(client.calls[0].params.input.length, 2);
  const items = events.at(-1).items;
  const parts = transcriptParts(items);
  assert.deepEqual(parts.map((part) => part.type), ["text", "tool", "text"]);
  assert.equal(parts[0].id, "intro:0");
  assert.equal(parts[1].status, "completed");
  assert.equal(parts[2].id, "answer:0");
  assert.equal(transcriptText(items), "Updating the draft.\n\nIt worked.");
  assert.equal(JSON.stringify(parts).includes(reasoning.encrypted_content), false);
  assert.deepEqual(client.calls[0].params.include, ["reasoning.encrypted_content"]);
});

test("streams refusals and keeps them in the public transcript", async () => {
  const refusal = { type: "message", id: "refusal", role: "assistant", status: "completed", content: [{ type: "refusal", refusal: "I cannot help." }] };
  const client = fakeClient([async function* () {
    yield delta("refusal", "I cannot ", "response.refusal.delta");
    yield delta("refusal", "help.", "response.refusal.delta");
    yield completed([refusal]);
  }]);
  const events = [];
  for await (const event of runChat([], { client })) events.push(event);
  assert.deepEqual(events.slice(0, 2).map((event) => event.delta), ["I cannot ", "help."]);
  assert.equal(transcriptText(events.at(-1).items), "I cannot help.");
});

test("a tool announced before text keeps its place through completion and reload", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const call = editCall("Revised letter");
  const client = fakeClient([
    async function* () {
      yield { type: "response.output_item.added", output_index: 0, item: { ...call, arguments: "", status: "in_progress" } };
      yield delta("intro", "I am preparing the tool.");
      await gate;
      yield completed([call, text("intro", "I am preparing the tool.")]);
    },
    async function* () {
      yield delta("answer", "The tool finished.");
      yield completed([text("answer", "The tool finished.")]);
    },
  ]);
  const run = runChat([], { ...editableDraft, client });
  const events = [(await run.next()).value, (await run.next()).value];
  assert.equal(events[0].type, "tool");
  assert.equal(events[0].part.status, "preparing");
  assert.equal(events[0].part.id, call.call_id);
  assert.equal(events[1].type, "text_delta");
  assert.equal(client.calls.length, 1);
  let resumed = false;
  const waiting = run.next().then((event) => { resumed = true; return event; });
  await Promise.resolve();
  assert.equal(resumed, false);
  release();
  events.push((await waiting).value);
  for await (const event of run) events.push(event);
  const firstSeenIds = [...new Set(events.flatMap((event) => event.type === "tool" ? [event.part.id] : event.type === "text_delta" ? [event.id] : []))];
  const savedIds = transcriptParts(events.at(-1).items).map((part) => part.id);
  assert.deepEqual(firstSeenIds, [call.call_id, "intro:0", "answer:0"]);
  assert.deepEqual(savedIds, firstSeenIds);
  assert.deepEqual(events.filter((event) => event.type === "tool").map((event) => event.part.status), ["preparing", "running", "completed"]);
});

test("never replays completed output as synthetic text deltas", async () => {
  const client = fakeClient([async function* () { yield completed([text("answer", "Already complete")]); }]);
  const events = [];
  for await (const event of runChat([], { client })) events.push(event);
  assert.deepEqual(events.map((event) => event.type), ["result"]);
});

test("an abrupt upstream EOF cannot become a completed answer", async () => {
  const client = fakeClient([async function* () { yield delta("answer", "Partial"); }]);
  const run = runChat([], { client });
  assert.equal((await run.next()).value.delta, "Partial");
  await assert.rejects(run.next(), /response was interrupted/);
  assert.equal(client.streams[0].controller.signal.aborted, true);
});

test("incomplete and failed provider responses cannot become completed answers", async () => {
  for (const type of ["response.incomplete", "response.failed", "error"]) {
    const client = fakeClient([async function* () { yield { type }; }]);
    await assert.rejects(runChat([], { client }).next(), /interrupted|couldn't finish/);
    assert.equal(client.streams[0].controller.signal.aborted, true);
  }
});

test("forwards caller aborts and cancels a partially consumed upstream stream", async () => {
  const controller = new AbortController();
  const client = fakeClient([async function* () {
    yield delta("answer", "First");
    yield delta("answer", "Second");
  }]);
  const run = runChat([], { client, signal: controller.signal });
  await run.next();
  assert.equal(client.calls[0].signal, controller.signal);
  controller.abort();
  await assert.rejects(run.next(), { name: "AbortError" });
  assert.equal(client.streams[0].controller.signal.aborted, true);

  const secondClient = fakeClient([async function* () { yield delta("answer", "First"); }]);
  const second = runChat([], { client: secondClient });
  await second.next();
  await second.return();
  assert.equal(secondClient.streams[0].controller.signal.aborted, true);
});

test("invalid tool calls produce a failed card and stop the run", async () => {
  const call = { ...editCall("Revised letter"), arguments: "{" };
  const client = fakeClient([async function* () { yield completed([call]); }]);
  const run = runChat([], { ...editableDraft, client });
  assert.equal((await run.next()).value.part.status, "running");
  assert.equal((await run.next()).value.part.status, "error");
  await assert.rejects(run.next(), /tool couldn't complete/);
});

test("bounds the number of streamed tool rounds", async () => {
  const client = fakeClient(Array.from({ length: 8 }, (_, i) => async function* () { yield completed([editCall("Revised letter", `call_${i}`)]); }));
  const events = [];
  await assert.rejects(async () => { for await (const event of runChat([], { ...editableDraft, client })) events.push(event); }, /tool-call limit/);
  assert.equal(client.calls.length, 8);
  assert.equal(events.filter((event) => event.type === "tool" && event.part.status === "completed").length, 7);
});
