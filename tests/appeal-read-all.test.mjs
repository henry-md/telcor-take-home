import assert from "node:assert/strict";
import { test } from "node:test";
import { generateText, isStepCount } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { buildSourceCatalog, createAppealTools } from "../src/lib/appeal-tools.ts";

const source = (id, content, format = "text", changes = {}) => ({
  id, caseId: "case", name: `${id}.${format}`, content, format, contentHash: id,
  provenance: "Synthetic source", active: true, replacesId: null, createdAt: "2026-12-02",
  ...changes,
});

const rawJson = '{\n  "biomarkers": {\n    "HER2": {"result": "Negative", "score": "1+"}\n  },\n  "empty": {},\n  "items": [null, {"value": "original"}]\n}\n';

function fixture() {
  const documents = [
    source("clinical", rawJson, "json"),
    source("note", "First paragraph.\n\nSecond paragraph.\n", "markdown"),
    source("saved-policy", "A shared prerequisite AND at least one indication.", "text", { active: false, caseId: "policy-origin-case", provenance: "Reused immutable Policy source" }),
    source("empty-structure", '{ "empty": {}, "nothing": null }', "json"),
  ];
  return { documents, passages: buildSourceCatalog(documents) };
}

test("readAllDocuments returns all original contents, raw JSON structure, metadata, and exact per-document anchors", async () => {
  const { documents, passages } = fixture();
  const tools = createAppealTools(documents, passages);
  assert.equal(tools.readAllDocuments.strict, true);
  assert(tools.readAllDocuments.inputSchema.safeParse({}).success);
  assert(!tools.readAllDocuments.inputSchema.safeParse({ documentId: "outside" }).success);
  const result = await tools.readAllDocuments.execute({}, {});
  assert.equal(result.documents.length, documents.length);
  for (const [index, document] of documents.entries()) {
    const received = result.documents[index];
    assert.deepEqual({
      id: received.id, name: received.name, format: received.format,
      content: received.content, provenance: received.provenance, active: received.active,
    }, {
      id: document.id, name: document.name, format: document.format,
      content: document.content, provenance: document.provenance, active: document.active,
    });
    assert.deepEqual(received.passages, passages.filter((passage) => passage.documentId === document.id));
  }
  assert.equal(result.documents[0].content, rawJson);
  assert.deepEqual(JSON.parse(result.documents[0].content), JSON.parse(rawJson));
  assert.equal(result.documents[2].active, false, "reused Policy sources remain available in the snapshot");
  assert.equal(result.documents[3].content, documents[3].content, "JSON without text-bearing leaves must still be returned intact");
  assert.deepEqual(result.documents[3].passages, []);
});

test("readAllDocuments is bound to its original source snapshot and cannot disclose an outside document", async () => {
  const { documents, passages } = fixture();
  const outside = source("outside", "UNRELATED_EXTERNAL_SOURCE");
  const outsidePassages = buildSourceCatalog([outside]);
  const tools = createAppealTools(documents, [...passages, ...outsidePassages]);
  documents[0].content = "Changed after tool creation.";
  const result = await tools.readAllDocuments.execute({}, {});
  assert.equal(result.documents[0].content, rawJson);
  assert(!result.documents.some((document) => document.id === outside.id));
  assert(result.documents.every((document) => document.passages.every((passage) => passage.documentId === document.id)));
  const found = await tools.searchCaseEvidence.execute({ query: "UNRELATED_EXTERNAL_SOURCE", documentIds: null, limit: 3 }, {});
  assert.deepEqual(found.matches, []);
  const read = await tools.readSourcePassage.execute({ sourceId: outsidePassages[0].sourceId }, {});
  assert(read.error);
});

test("readAllDocuments respects caller cancellation before returning source contents", async () => {
  const { documents, passages } = fixture();
  const controller = new AbortController();
  controller.abort();
  const progress = [];
  const tools = createAppealTools(documents, passages, { signal: controller.signal, onProgress: (message) => progress.push(message) });
  await assert.rejects(tools.readAllDocuments.execute({}, {}), { name: "AbortError" });
  assert.deepEqual(progress, []);
});

test("the AI SDK executes readAllDocuments and forwards complete original JSON to the next model step", async () => {
  const { documents, passages } = fixture();
  const usage = {
    inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 1, text: 1, reasoning: 0 },
  };
  const model = new MockLanguageModelV4({ doGenerate: [
    { content: [{ type: "tool-call", toolCallId: "read-all", toolName: "readAllDocuments", input: "{}" }], finishReason: { unified: "tool-calls", raw: "tool-calls" }, usage, warnings: [] },
    { content: [{ type: "text", text: "Documents read." }], finishReason: { unified: "stop", raw: "stop" }, usage, warnings: [] },
  ] });
  const result = await generateText({ model, prompt: "Read the full case packet.", tools: createAppealTools(documents, passages), stopWhen: isStepCount(2) });
  assert.equal(result.text, "Documents read.");
  assert.equal(model.doGenerateCalls.length, 2);
  const toolMessage = model.doGenerateCalls[1].prompt.find((message) => message.role === "tool");
  const toolResult = toolMessage.content.find((part) => part.type === "tool-result");
  assert.equal(toolResult.output.type, "json");
  assert.equal(toolResult.output.value.documents[0].content, rawJson);
  assert.equal(toolResult.output.value.documents.length, documents.length);
  assert.deepEqual(toolResult.output.value.documents[0].passages, passages.filter((passage) => passage.documentId === documents[0].id));
});
