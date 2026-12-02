import assert from "node:assert/strict";
import { test } from "node:test";
import { assistantText } from "../src/lib/openai-response.ts";

test("extracts normal assistant text", () => {
  assert.equal(assistantText({ output: [{ type: "message", content: [{ type: "output_text", text: " Hello. " }] }] }), "Hello.");
});

test("extracts a completed refusal instead of treating it as an empty response", () => {
  assert.equal(assistantText({ output: [{ type: "message", content: [{ type: "refusal", refusal: "I cannot help with that request." }] }] }), "I cannot help with that request.");
});

test("keeps displayed content in order and skips non-message output", () => {
  assert.equal(assistantText({ output: [
    { type: "reasoning", summary: [] },
    { type: "message", content: [{ type: "output_text", text: "First." }, { type: "refusal", refusal: "Second." }] },
    { type: "message", content: [{ type: "output_text", text: "Third." }] },
  ] }), "First.\nSecond.\nThird.");
  assert.equal(assistantText({ output: [] }), "");
});
