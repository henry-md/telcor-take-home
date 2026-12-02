import assert from "node:assert/strict";
import { afterEach, mock, test } from "node:test";
import { deleteChat, requestMessages } from "../src/lib/chat-api.ts";

afterEach(() => mock.restoreAll());

test("case history and deletion stay scoped without changing legacy URLs", async () => {
  const fetch = mock.method(globalThis, "fetch", async () => Response.json({ messages: [] }));
  await requestMessages({}, "case-a");
  await deleteChat(undefined, "case-b");
  assert.equal(fetch.mock.calls[0].arguments[0], "/api/messages?caseId=case-a");
  assert.equal(fetch.mock.calls[1].arguments[0], "/api/messages?caseId=case-b");
});

test("accepts message history and forwards send options", async () => {
  const messages = [{ id: 1, role: "user", content: "Hello", createdAt: "2026-12-02T00:00:00Z" }];
  const fetch = mock.method(globalThis, "fetch", async () => Response.json({ messages }));
  const body = JSON.stringify({ content: "Hello", requestId: "test-request" });

  assert.deepEqual(await requestMessages({ method: "POST", body }), messages);
  assert.deepEqual(fetch.mock.calls[0].arguments, ["/api/messages", { cache: "no-store", method: "POST", body }]);
});

test("uses readable messages for HTML errors and malformed successful responses", async () => {
  for (const status of [200, 503]) {
    mock.method(globalThis, "fetch", async () => new Response("<html>Unavailable</html>", { status }));
    await assert.rejects(requestMessages(), { message: "Couldn't load messages. Please try again." });
    await assert.rejects(requestMessages({ method: "POST" }), { message: "Couldn't send your message. Please try again." });
    mock.restoreAll();
  }
});

test("handles network errors without exposing browser exception text", async () => {
  mock.method(globalThis, "fetch", async () => { throw new TypeError("Failed to fetch"); });
  await assert.rejects(requestMessages(), { message: "Couldn't load messages. Please try again." });
  await assert.rejects(requestMessages({ method: "POST" }), { message: "Couldn't send your message. Please try again." });
});

test("preserves useful API error messages", async () => {
  mock.method(globalThis, "fetch", async () => Response.json({ error: "Chat is busy. Please try again in a moment." }, { status: 503 }));
  await assert.rejects(requestMessages({ method: "POST" }), { message: "Chat is busy. Please try again in a moment." });
});

test("uses fallback text for invalid JSON shapes", async () => {
  for (const body of [null, {}, { messages: "invalid" }, { error: { message: "invalid" } }]) {
    mock.method(globalThis, "fetch", async () => Response.json(body));
    await assert.rejects(requestMessages(), { message: "Couldn't load messages. Please try again." });
    mock.restoreAll();
  }
});

test("preserves aborts so an unmounted request stays cancelled", async () => {
  const controller = new AbortController();
  const abort = new DOMException("Cancelled", "AbortError");
  controller.abort();
  mock.method(globalThis, "fetch", async () => { throw abort; });
  await assert.rejects(requestMessages({ signal: controller.signal }), (error) => error === abort);
});

test("deletes the chat and requires an empty saved history", async () => {
  const controller = new AbortController();
  const fetch = mock.method(globalThis, "fetch", async () => Response.json({ messages: [] }));
  assert.equal(await deleteChat(controller.signal), undefined);
  assert.deepEqual(fetch.mock.calls[0].arguments, ["/api/messages", {
    cache: "no-store", method: "DELETE", signal: controller.signal,
  }]);
});

test("does not report deletion success for HTTP errors or invalid data", async () => {
  for (const response of [
    new Response("<html>Unavailable</html>", { status: 503 }),
    Response.json({ messages: [] }, { status: 503 }),
    Response.json(null),
    Response.json({}),
    Response.json({ messages: "invalid" }),
    Response.json({ messages: [{ id: 1, role: "user", content: "Still here", createdAt: "2026-12-02T00:00:00Z" }] }),
  ]) {
    mock.method(globalThis, "fetch", async () => response);
    await assert.rejects(deleteChat(), { message: "Couldn't delete the chat. Please try again." });
    mock.restoreAll();
  }
});

test("preserves useful deletion errors and normalizes network failures", async () => {
  mock.method(globalThis, "fetch", async () => Response.json({ error: "Chat is busy. Please try again in a moment." }, { status: 503 }));
  await assert.rejects(deleteChat(), { message: "Chat is busy. Please try again in a moment." });
  mock.restoreAll();
  mock.method(globalThis, "fetch", async () => { throw new TypeError("Internal transport failure"); });
  await assert.rejects(deleteChat(), { message: "Couldn't delete the chat. Please try again." });
});

test("preserves deletion cancellation before and after reading the response", async () => {
  const controller = new AbortController();
  const abort = new DOMException("Cancelled", "AbortError");
  controller.abort(abort);
  mock.method(globalThis, "fetch", async () => { throw abort; });
  await assert.rejects(deleteChat(controller.signal), (error) => error === abort);
  mock.restoreAll();

  const duringRead = new AbortController();
  mock.method(globalThis, "fetch", async () => ({
    ok: true,
    async json() { duringRead.abort(abort); return { messages: [] }; },
  }));
  await assert.rejects(deleteChat(duringRead.signal), (error) => error === abort);
});
