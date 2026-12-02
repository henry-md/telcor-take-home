import assert from "node:assert/strict";
import { test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { collectLetterCitations } from "../src/lib/appeal-citations.ts";
import { parseCitationTarget } from "../src/lib/appeal-citation-target.ts";
import { validateLetterCitations } from "../src/lib/appeal-validation.ts";
import { exportLetter } from "../src/lib/appeal-export.ts";
import { materializeAnalysis } from "../src/lib/appeal-run.ts";
import { buildSourceCatalog } from "../src/lib/appeal-tools.ts";

const evidence = { id: "e_known", documentId: "clinical", location: "text@0:8", exactExcerpt: "Evidence" };
const policy = { id: "p_known", documentId: "policy", location: "text@0:4", exactExcerpt: "Rule" };

const validForms = [
  "[1](#case:e_known)",
  "[1](<#case:e_known>)",
  '[1](#case:e_known "Source title")',
  '[1][Evidence]\n\n[eViDeNcE]: <#case:e_known> "Source title"',
  "[evidence][]\n\n[evidence]: #case:e_known",
  "[evidence]\n\n[evidence]: #case:e_known",
  "[1](#%63ase%3Ae%5Fknown)",
  "[1](&#35;case:e_known)",
  "[1](#case:e\\_known)",
];

test("valid CommonMark citation forms resolve identically in validation and the preview", () => {
  for (const body of validForms) {
    assert.doesNotThrow(() => validateLetterCitations(body, [evidence], []), body);
    const targets = collectLetterCitations(body).map(({ namespace, id }) => ({ namespace, id }));
    const rendered = [];
    renderToStaticMarkup(React.createElement(ReactMarkdown, {
      remarkPlugins: [remarkGfm], components: { a: ({ href, children }) => {
        const target = parseCitationTarget(href ?? "");
        if (target) rendered.push(target);
        return React.createElement("a", { href }, children);
      } },
    }, body));
    assert.deepEqual(targets, [{ namespace: "case", id: evidence.id }], body);
    assert.deepEqual(rendered, targets, body);
  }
});

test("angle, reference, entity, and percent-encoded unknown IDs cannot bypass approval", () => {
  const unknownForms = [
    "[Broken](<#case:e_unknown>)",
    "[Broken][ref]\n\n[ref]: #case:e_unknown",
    "[Broken](#%63ase%3Ae%5Funknown)",
    "[Broken](&#35;case:e_unknown)",
    "[Broken](<#policy:p_known>)",
    "[Broken][ref]\n\n[ref]: #policy:e_known",
  ];
  for (const body of unknownForms) {
    assert.throws(() => validateLetterCitations(body, [evidence], []), /outside its saved catalog/u, body);
  }
});

test("malformed citation attempts fail while drafts can still be exported without crashing", () => {
  for (const body of [
    "[Broken](#case:e_known", "[Broken](<#policy:p_known", "[Broken](#case:)",
    "[Broken](#case)", "[Broken](#case:e%ZZ)", "[Broken](#case:e_known%2520)",
  ]) {
    assert.throws(() => validateLetterCitations(body, [evidence], [policy]), /malformed citation/u, body);
    assert.equal(exportLetter(body, [evidence], [policy], []), body);
  }
});

test("normal links, unused definitions, code, and escaped literal examples remain valid Markdown", () => {
  const body = [
    "[Web](https://example.com/#case:e_unknown) [Heading](#case-study) [Notes](#policy-notes)",
    "[Heading](#section%ZZ)",
    "`[example](#case:e_unknown)`",
    "```markdown\n[example](#case:e_unknown)\n```",
    "\\[example](#case:e_unknown)",
    "[unused]: #case:e_unknown",
  ].join("\n\n");
  assert.doesNotThrow(() => validateLetterCitations(body, [], []));
  assert.deepEqual(collectLetterCitations(body), []);
  assert.equal(exportLetter(body, [], [], []), body);
});

test("portable export resolves noncanonical links and removes consumed reference definitions", () => {
  const body = '[Evidence](<#case:e_known>) and [again][ref]. [Policy](#%70olicy%3Ap_known).\n\n[ref]: #case:e_known "Clinical source"\n\n[web]: https://example.com';
  const result = exportLetter(body, [evidence], [policy], [
    { id: "clinical", name: "Clinical note.txt" }, { id: "policy", name: "Policy.md" },
  ]);
  assert.match(result, /\[\^1\] and \[\^1\]\. \[\^2\]\./u);
  assert.match(result, /\[\^1\]: Clinical note\.txt \(text@0:8\)\n    Evidence/u);
  assert.match(result, /\[\^2\]: Policy\.md \(text@0:4\)\n    Rule/u);
  assert.doesNotMatch(result, /#(?:case|policy):|\[ref\]:/u);
  assert.match(result, /\[web\]: https:\/\/example\.com/u);
});

test("GFM footnote citations are checked and export cannot reuse an existing footnote label", () => {
  const known = "Text[^1]. [Evidence](<#case:e_known>)\n\n[^1]: Author note with [Policy](#policy:p_known).";
  assert.doesNotThrow(() => validateLetterCitations(known, [evidence], [policy]));
  assert.deepEqual(collectLetterCitations(known).map((citation) => citation.id), [evidence.id, policy.id]);
  assert.throws(() => validateLetterCitations(known.replace("p_known", "p_unknown"), [evidence], [policy]), /outside its saved catalog/u);
  const result = exportLetter(known, [evidence], [policy], []);
  assert.match(result, /Text\[\^1\]\. \[\^2\]/u);
  assert.match(result, /\[\^1\]: Author note with \[\^3\]/u);
  assert.equal([...result.matchAll(/^\[\^1\]:/gmu)].length, 1);
  assert.equal([...result.matchAll(/^\[\^2\]:/gmu)].length, 1);
  assert.equal([...result.matchAll(/^\[\^3\]:/gmu)].length, 1);
  assert.doesNotMatch(result, /#(?:case|policy):/u);
});

test("model materialization saves citations referenced only by alternate Markdown links", () => {
  const document = {
    id: "source", caseId: "case", name: "source.txt", content: "Case evidence.", format: "text",
    contentHash: "immutable", provenance: "Synthetic fixture", active: true, replacesId: null, createdAt: "2026-12-02T00:00:00Z",
  };
  const input = {
    caseId: "case", caseTitle: "Case", requestId: "request", draftRevision: 0,
    activeDocumentIds: [document.id], documents: [document], policy: null, policyId: "policy",
    rebuildPolicy: false, previousRunId: null, inputVersionId: null, previousLetter: "",
    createAppealAnywayFromRunId: null, informationRequest: null,
  };
  const passage = buildSourceCatalog(input.documents)[0];
  const result = materializeAnalysis({
    policy: null,
    outcome: { type: "information_request", message: `Please provide the applicable policy [Evidence][ref]\n\n[ref]: <#case:${passage.evidenceCitationId}>` },
  }, input, [passage]);
  assert.deepEqual(result.citations.map((citation) => citation.id), [passage.evidenceCitationId]);
});

test("Policy summaries retain reference-style citations and reject encoded case links", () => {
  const document = {
    id: "rules", caseId: "case", name: "rules.txt", content: "A primary tumor is required.\n\nAt least one qualifying indication is also required.", format: "text",
    contentHash: "immutable", provenance: "Synthetic fixture", active: true, replacesId: null, createdAt: "2026-12-02T00:00:00Z",
  };
  const input = {
    caseId: "case", caseTitle: "Case", requestId: "request", draftRevision: 0,
    activeDocumentIds: [document.id], documents: [document], policy: null, policyId: "policy",
    rebuildPolicy: false, previousRunId: null, inputVersionId: null, previousLetter: "",
    createAppealAnywayFromRunId: null, informationRequest: null,
  };
  const passages = buildSourceCatalog(input.documents);
  const output = {
    policy: {
      scope: "Panel eligibility",
      summary: `A primary tumor and a qualifying indication are required [guidelines][rule].\n\n[rule]: <#policy:${passages[1].policyCitationId}>`,
      citationIds: [passages[0].policyCitationId],
      tree: { id: "eligible", type: "condition", description: "Applicable eligibility requirements", citationIds: [passages[0].policyCitationId] },
    },
    outcome: { type: "information_request", message: "Please provide the clinical records to establish eligibility." },
  };
  const result = materializeAnalysis(output, input, passages);
  assert(result.policy.citations.some((citation) => citation.id === passages[1].policyCitationId));
  assert.deepEqual(result.citations, []);
  for (const link of [
    `[1](#%63ase%3A${passages[1].evidenceCitationId})`,
    `[1](&#35;case:${passages[1].evidenceCitationId})`,
    `[1][evidence]\n\n[evidence]: <#case:${passages[1].evidenceCitationId}>`,
  ]) {
    assert.throws(() => materializeAnalysis({ ...output, policy: { ...output.policy, summary: link } }, input, passages), /can only reference Policy citations/u);
  }
});
