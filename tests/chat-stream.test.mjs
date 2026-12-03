import assert from "node:assert/strict";
import { afterEach, mock, test } from "node:test";
import { ChatDraftConflictError, ChatResetError, streamMessage } from "../src/lib/chat-api.ts";

const encoder = new TextEncoder();
const payload = { content: "Hello", requestId: "stream-test" };
const messages = [{ id: 1, role: "assistant", content: "Hello!", createdAt: "2026-12-02T00:00:00Z" }];
const record = (event) => encoder.encode(JSON.stringify(event) + "\n");
const tick = () => new Promise((resolve) => setImmediate(resolve));
const fallback = "Couldn't send your message. Please try again.";

afterEach(() => mock.restoreAll());

function response(body) {
  return new Response(body, { headers: { "Content-Type": "application/x-ndjson; charset=utf-8" } });
}

test("delivers text and tool updates before the final record or stream close", async () => {
  let controller;
  let cancelled = false;
  mock.method(globalThis, "fetch", async () => response(new ReadableStream({
    start(value) { controller = value; },
    cancel() { cancelled = true; },
  })));
  const updates = [];
  let completed = false;
  const result = streamMessage(payload, (event) => updates.push(event)).then((value) => {
    completed = true;
    return value;
  });
  await tick();

  controller.enqueue(record({ type: "text_delta", id: "before:0", delta: "Checking " }));
  await tick();
  assert.deepEqual(updates, [{ type: "text_delta", id: "before:0", delta: "Checking " }]);
  assert.equal(completed, false);

  const tool = { type: "tool", id: "call_1", name: "Edit draft", status: "running" };
  controller.enqueue(record({ type: "tool", part: tool }));
  controller.enqueue(record({ type: "tool", part: { ...tool, status: "completed", result: "Done." } }));
  controller.enqueue(record({ type: "text_delta", id: "after:0", delta: "Finished." }));
  await tick();
  assert.equal(updates.length, 4);
  assert.equal(updates[1].part.status, "running");
  assert.equal(updates[2].part.result, "Done.");
  assert.equal(updates[3].delta, "Finished.");
  assert.equal(completed, false);

  controller.enqueue(record({ type: "done", messages }));
  assert.deepEqual(await result, messages);
  assert.equal(cancelled, true);
});

test("decodes fragmented UTF-8, CRLF records, multiple records, and blank heartbeats", async () => {
  const text = [
    "",
    JSON.stringify({ type: "text_delta", id: "text:0", delta: "Hello 🙂\n世界" }),
    JSON.stringify({ type: "status", message: "Working…" }),
    "",
    JSON.stringify({ type: "done", messages }),
  ].join("\r\n");
  const bytes = encoder.encode(text);
  mock.method(globalThis, "fetch", async () => response(new ReadableStream({
    start(controller) {
      for (let index = 0; index < bytes.length; index += 1) controller.enqueue(bytes.slice(index, index + 1));
      controller.close();
    },
  })));
  const updates = [];
  assert.deepEqual(await streamMessage(payload, (event) => updates.push(event)), messages);
  assert.equal(updates[0].delta, "Hello 🙂\n世界");
  assert.equal(updates[1].message, "Working…");
});

test("accepts tool preparation before text and preserves update order", async () => {
  const tool = { type: "tool", id: "call_first", name: "Edit draft", status: "preparing" };
  const events = [
    { type: "tool", part: tool },
    { type: "text_delta", id: "intro:0", delta: "I am checking the tool." },
    { type: "tool", part: { ...tool, status: "running" } },
    { type: "tool", part: { ...tool, status: "completed", result: "Done." } },
    { type: "done", messages },
  ];
  mock.method(globalThis, "fetch", async () => response(new ReadableStream({
    start(controller) { events.forEach((event) => controller.enqueue(record(event))); controller.close(); },
  })));
  const updates = [];
  assert.deepEqual(await streamMessage(payload, (event) => updates.push(event)), messages);
  assert.deepEqual(updates, events.slice(0, -1));
});

test("completed-request replay returns saved history without synthesizing deltas", async () => {
  mock.method(globalThis, "fetch", async () => response(new ReadableStream({
    start(controller) { controller.enqueue(record({ type: "done", messages })); controller.close(); },
  })));
  const updates = [];
  assert.deepEqual(await streamMessage(payload, (event) => updates.push(event)), messages);
  assert.deepEqual(updates, []);
});

test("reports a deleted chat separately after partial updates and cancels the reader", async () => {
  let cancelled = false;
  mock.method(globalThis, "fetch", async () => response(new ReadableStream({
    start(controller) {
      controller.enqueue(record({ type: "text_delta", id: "partial:0", delta: "Partial answer" }));
      controller.enqueue(record({ type: "reset" }));
    },
    cancel() { cancelled = true; },
  })));
  const updates = [];
  await assert.rejects(streamMessage(payload, (event) => updates.push(event)), (error) => error instanceof ChatResetError);
  assert.deepEqual(updates, [{ type: "text_delta", id: "partial:0", delta: "Partial answer" }]);
  assert.equal(cancelled, true);
});

test("rejects a truncated response after delivering its real partial text", async () => {
  mock.method(globalThis, "fetch", async () => response(new ReadableStream({
    start(controller) {
      controller.enqueue(record({ type: "text_delta", id: "partial:0", delta: "Partial answer" }));
      controller.close();
    },
  })));
  const updates = [];
  await assert.rejects(streamMessage(payload, (event) => updates.push(event)), { message: fallback });
  assert.equal(updates[0].delta, "Partial answer");
});

test("preserves readable stream errors and hides malformed records", async () => {
  for (const [body, expected] of [
    [JSON.stringify({ type: "error", error: "The response was interrupted. Please try again." }), "The response was interrupted. Please try again."],
    ["<html>Unavailable</html>", fallback],
    [JSON.stringify({ type: "tool", part: { type: "tool", id: "call_1", status: "invalid" } }), fallback],
    [JSON.stringify({ type: "done", messages: [null] }), fallback],
  ]) {
    mock.method(globalThis, "fetch", async () => response(encoder.encode(body + "\n")));
    await assert.rejects(streamMessage(payload, () => {}), { message: expected });
    mock.restoreAll();
  }
});

test("distinguishes a confirmed draft conflict from a stream interruption", async () => {
  const event = { type: "error", code: "draft_conflict", error: "The letter changed in another request." };
  mock.method(globalThis, "fetch", async () => response(record(event)));
  await assert.rejects(streamMessage(payload, () => {}), ChatDraftConflictError);
});

test("preserves HTTP errors and rejects non-streaming successful responses", async () => {
  for (const [value, expected] of [
    [Response.json({ error: "Chat is busy. Please try again in a moment." }, { status: 503 }), "Chat is busy. Please try again in a moment."],
    [new Response("<html>Unavailable</html>", { status: 503 }), fallback],
    [Response.json({ messages }), fallback],
  ]) {
    mock.method(globalThis, "fetch", async () => value);
    await assert.rejects(streamMessage(payload, () => {}), { message: expected });
    mock.restoreAll();
  }
});

test("forwards the request body and abort signal and preserves cancellation", async () => {
  const controller = new AbortController();
  const abort = new DOMException("Cancelled", "AbortError");
  controller.abort(abort);
  const fetch = mock.method(globalThis, "fetch", async () => { throw abort; });
  await assert.rejects(streamMessage(payload, () => {}, controller.signal), (error) => error === abort);
  const [url, options] = fetch.mock.calls[0].arguments;
  assert.equal(url, "/api/messages");
  assert.equal(options.signal, controller.signal);
  assert.deepEqual(JSON.parse(options.body), payload);
});

test("normalizes in-flight reader failures without exposing transport error details", async () => {
  let controller;
  mock.method(globalThis, "fetch", async () => response(new ReadableStream({ start(value) { controller = value; } })));
  const result = streamMessage(payload, () => {});
  const rejection = assert.rejects(result, { message: fallback });
  await tick();
  controller.error(new TypeError("Internal transport reset details"));
  await rejection;
});

test("preserves cancellation after a partial update", async () => {
  const abort = new AbortController();
  const reason = new DOMException("Cancelled", "AbortError");
  let controller;
  const updates = [];
  mock.method(globalThis, "fetch", async () => response(new ReadableStream({
    start(value) {
      controller = value;
      abort.signal.addEventListener("abort", () => value.error(abort.signal.reason));
    },
  })));
  const result = streamMessage(payload, (event) => updates.push(event), abort.signal);
  const rejection = assert.rejects(result, (error) => error === reason);
  await tick();
  controller.enqueue(record({ type: "text_delta", id: "partial:0", delta: "Partial" }));
  await tick();
  assert.equal(updates[0].delta, "Partial");
  abort.abort(reason);
  await rejection;
});
