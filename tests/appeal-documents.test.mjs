import assert from "node:assert/strict";
import { test } from "node:test";
import { documentInputSchema } from "../src/lib/appeal-types.ts";
import { buildSourceCatalog, citationFor } from "../src/lib/appeal-tools.ts";
import { validateLetterCitations } from "../src/lib/appeal-validation.ts";
import { exportLetter } from "../src/lib/appeal-export.ts";

test("uploads accept source content and replacement IDs without caller-supplied provenance", () => {
  const input = { name: "supplement.md", content: "Amended pathology findings.", format: "markdown", replacesId: "original" };
  assert.deepEqual(documentInputSchema.parse(input), input);
  assert.equal(documentInputSchema.safeParse({ ...input, origin: "Reviewer note" }).success, false);
  assert.equal(documentInputSchema.safeParse({ ...input, provenance: "Signed pathology" }).success, false);
});

test("inactive sources retain citation identities and excerpts for saved letters", () => {
  const original = {
    id: "historical-source", caseId: "case", name: "original.txt", format: "text",
    content: "The original finding remains in this record.", contentHash: "unchanged",
    provenance: "Uploaded document", active: true, replacesId: null,
    createdAt: "2026-12-02T17:00:00Z",
  };
  const [passage] = buildSourceCatalog([original]);
  const citation = citationFor(passage, "case");
  const removed = { ...original, active: false };
  assert.deepEqual(buildSourceCatalog([removed]), [passage]);
  const letter = `Original finding [1](#case:${citation.id}).`;
  assert.doesNotThrow(() => validateLetterCitations(letter, [citation], []));
  const exported = exportLetter(letter, [citation], [], [removed]);
  assert.match(exported, /original\.txt/);
  assert.match(exported, /The original finding remains in this record\./);
});
