import assert from "node:assert/strict";
import { test } from "node:test";
import { buildSourceCatalog, createAppealTools } from "../src/lib/appeal-tools.ts";

const source = (id, content, format = "text") => ({
  id, caseId: "case", name: id, content, format, contentHash: id,
  provenance: "Test fixture", active: true, replacesId: null, createdAt: "2026-12-02",
});

test("source tools preserve surrounding fields and document boundaries without widening citations", async () => {
  const documents = [
    source("biomarkers", JSON.stringify({ marker: "HER2", result: "Negative", method: "IHC" }), "json"),
    source("policy", "An unrelated policy paragraph."),
  ];
  const passages = buildSourceCatalog(documents);
  const tools = createAppealTools(documents, passages);
  const found = await tools.searchCaseEvidence.execute({ query: "Negative", documentIds: null, limit: 1 }, {});
  const match = found.matches[0];
  assert.equal(match.exactExcerpt, "Negative");
  assert.equal(match.location, "json:/result@0:8");
  assert.deepEqual(match.context.before.map((item) => item.exactExcerpt), ["HER2"]);
  assert.deepEqual(match.context.after.map((item) => item.exactExcerpt), ["IHC"]);
  assert(match.context.before.every((item) => item.documentId === match.documentId));
  const read = await tools.readSourcePassage.execute({ sourceId: match.sourceId }, {});
  assert.deepEqual(read.passage, passages[1]);
  assert.deepEqual(read.context, match.context);
  assert.notEqual(read.context.before[0].evidenceCitationId, match.evidenceCitationId);
  const next = await tools.readSourcePassage.execute({ sourceId: read.context.after[0].sourceId }, {});
  assert.equal(next.passage.exactExcerpt, "IHC");
  assert.deepEqual(next.context.after, []);
});
