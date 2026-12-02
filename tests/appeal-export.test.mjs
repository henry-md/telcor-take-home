import assert from "node:assert/strict";
import { test } from "node:test";
import { exportLetter } from "../src/lib/appeal-export.ts";

test("exports only used citations and deduplicates repeated references", () => {
  const citations = [
    { id: "used", documentId: "original", location: "/result", exactExcerpt: "Negative" },
    { id: "unused", documentId: "original", location: "/other", exactExcerpt: "Unused passage" },
  ];
  const result = exportLetter("Evidence [1](#case:used). Again [1](#case:used).", citations, [], [{ id: "original", name: "pathology.json" }]);
  assert.equal((result.match(/\[\^1\]:/g) ?? []).length, 1);
  assert.match(result, /Evidence \[\^1\]\. Again \[\^1\]\./);
  assert.match(result, /pathology\.json \(\/result\)/);
  assert.doesNotMatch(result, /Unused passage|#case:/);
});

test("keeps case and policy citation namespaces separate and resolves original source IDs", () => {
  const result = exportLetter("Rule [P1](#policy:same). Evidence [1](#case:same).", [
    { id: "same", documentId: "old", location: "/marker", exactExcerpt: "Original evidence" },
  ], [
    { id: "same", documentId: "policy", location: "text@0:4", exactExcerpt: "Rule" },
  ], [{ id: "old", name: "original.json" }, { id: "new", name: "replacement.json" }, { id: "policy", name: "policy.md" }]);
  assert.match(result, /Rule \[\^1\]\. Evidence \[\^2\]\./);
  assert.match(result, /\[\^1\]: policy\.md/);
  assert.match(result, /\[\^2\]: original\.json/);
  assert.doesNotMatch(result, /replacement\.json/);
});

test("does not invent a citation for a manually edited unresolved marker", () => {
  const body = "Unknown [1](#case:missing).";
  assert.equal(exportLetter(body, [], [], []), body);
});
