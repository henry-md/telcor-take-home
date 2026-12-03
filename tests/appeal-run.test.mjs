import assert from "node:assert/strict";
import { test } from "node:test";
import { MockLanguageModelV4 } from "ai/test";
import { zodSchema } from "ai";
import { analyzeAppeal, analysisPrompt, materializeAnalysis, modelAnalysisSchema, providerFailureDiagnostic, scopedModelAnalysisSchema } from "../src/lib/appeal-run.ts";
import { buildSourceCatalog, citationFor, createAppealTools, searchPassages } from "../src/lib/appeal-tools.ts";
import { validateAnalysisResult, validateLetterCitations } from "../src/lib/appeal-validation.ts";
import { loadSyntheticDocuments } from "../src/lib/appeal-seed.ts";

function document(id, content, format = "text") {
  return {
    id, caseId: "case-1", name: `${id}.txt`, content, format,
    contentHash: `hash-${id}`, provenance: "Synthetic test fixture",
    active: true, replacesId: null, createdAt: "2026-12-02T00:00:00.000Z",
  };
}

function fixture() {
  const documents = [
    document("policy", "Panel testing requires a primary tumor and at least one of triple-negative disease or age below 45. Counseling is strongly recommended."),
    document("clinical", JSON.stringify({ tumor: "A primary breast tumor is documented.", subtype: "Triple-negative breast cancer." }), "json"),
  ];
  const input = {
    caseId: "case-1", caseTitle: "Synthetic panel appeal", requestId: "00000000-0000-4000-8000-000000000001",
    draftRevision: 0, activeDocumentIds: documents.map((document) => document.id), documents,
    policy: null, policyId: "policy-1", rebuildPolicy: false,
    previousRunId: null, inputVersionId: null, previousLetter: "",
    createAppealAnywayFromRunId: null, informationRequest: null,
  };
  const catalog = buildSourceCatalog(documents);
  const [policyPassage, tumor, subtype] = catalog;
  const condition = (id, description) => ({ id, type: "condition", description, citationIds: [policyPassage.policyCitationId] });
  const output = {
    policy: {
      scope: "Medical necessity for panel testing",
      summary: `Panel testing requires a primary tumor and at least one qualifying characteristic: triple-negative disease or age below 45. Counseling is strongly recommended [P1](#policy:${policyPassage.policyCitationId}).`,
      citationIds: [policyPassage.policyCitationId],
      tree: {
        id: "eligible", type: "all", description: "Primary tumor and a qualifying subtype or age",
        citationIds: [policyPassage.policyCitationId],
        children: [condition("primary-tumor", "Primary tumor"), {
          id: "alternative", type: "any", description: "At least one qualifying characteristic",
          citationIds: [policyPassage.policyCitationId],
          children: [condition("tnbc", "Triple-negative disease"), condition("young", "Age below 45")],
        }],
      },
    },
    outcome: {
      type: "appeal",
      policyPaths: [{
        id: "primary-tnbc", summary: "The primary tumor and triple-negative subtype establish the panel route.",
        blocks: [
          { conditionId: "primary-tumor", statement: "The source documents a primary tumor.", evidenceCitationIds: [tumor.evidenceCitationId] },
          { conditionId: "tnbc", statement: "The subtype is triple negative.", evidenceCitationIds: [subtype.evidenceCitationId] },
        ],
      }],
      letter: `Please reconsider the panel denial. A primary tumor is documented [1](#case:${tumor.evidenceCitationId}) and the subtype is triple negative [2](#case:${subtype.evidenceCitationId}). The panel policy supports this route [P1](#policy:${policyPassage.policyCitationId}).`,
    },
  };
  return { input, catalog, output };
}

function withOutcome(output, changes) {
  return { ...output, outcome: { ...output.outcome, ...changes } };
}

function response(content, finish = "stop") {
  return {
    content,
    finishReason: { unified: finish, raw: finish },
    usage: {
      inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 1, text: 1, reasoning: 0 },
    },
    warnings: [],
  };
}

test("OpenAI receives two exclusive output shapes and leaves the information request in prose", async () => {
  const { input, catalog, output } = fixture();
  const providerSchema = scopedModelAnalysisSchema(input, catalog);
  const schema = await zodSchema(providerSchema).jsonSchema;
  assert.equal(schema.type, "object");
  assert.equal(schema.anyOf, undefined, "OpenAI requires an object at the schema root");
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(Object.keys(schema.properties).sort(), ["outcome", "policy"]);
  const branches = schema.properties.outcome.anyOf;
  assert.equal(branches.length, 2);
  const appeal = branches.find((branch) => branch.properties.type.const === "appeal");
  const request = branches.find((branch) => branch.properties.type.const === "information_request");
  assert.deepEqual(Object.keys(appeal.properties).sort(), ["letter", "policyPaths", "type"]);
  assert.deepEqual(Object.keys(request.properties).sort(), ["message", "type"]);
  assert.deepEqual([...request.required].sort(), ["message", "type"]);
  assert.equal(request.additionalProperties, false);
  assert.equal(appeal.additionalProperties, false);
  assert.equal(appeal.properties.letter.type, "string");
  assert.equal(appeal.properties.policyPaths.minItems, 1);
  assert(providerSchema.safeParse(output).success);
  for (const message of [
    "Please upload the final HER2 report; the current result is pending.",
    "The pathology and consultation disagree about ER. Please provide a corrected report reconciling them.",
  ]) {
    const value = { policy: output.policy, outcome: { type: "information_request", message } };
    assert(providerSchema.safeParse(value).success);
    const result = materializeAnalysis(value, input, catalog);
    assert.equal(result.message, message);
    assert.equal(Object.hasOwn(result, "summary"), false);
    for (const extra of [{ reason: "conflicting_information" }, { letter: "A provisional letter" }, { policyPaths: [] }, { assessment: "unclear" }, { summary: "An obsolete Run summary." }]) {
      assert.equal(providerSchema.safeParse(withOutcome(value, extra)).success, false);
    }
  }
  assert.equal(providerSchema.safeParse(withOutcome(output, { policyPaths: [] })).success, false);
  assert.equal(providerSchema.safeParse(withOutcome(output, { summary: "An obsolete appeal summary." })).success, false);
  const result = materializeAnalysis(output, input, catalog);
  assert.equal(result.message, null);
  assert.equal(Object.hasOwn(result, "summary"), false);
  assert.throws(() => validateAnalysisResult({ ...result, summary: "An obsolete Run summary." }, input), /required result format/u);
  assert.throws(() => validateAnalysisResult({ ...result, message: "An appeal cannot contain an information request." }, input), /required result format/u);
});

test("source anchors retain exact decoded JSON text, escaped field paths, and immutable identity", () => {
  const doc = document("one", JSON.stringify({ "a/b~": "  First paragraph.\n\nSecond paragraph.  " }), "json");
  const passages = buildSourceCatalog([doc]);
  assert.deepEqual(passages.map((passage) => passage.exactExcerpt), ["First paragraph.", "Second paragraph."]);
  assert.equal(passages[0].location, "json:/a~1b~0@2:18");
  const renamed = buildSourceCatalog([{ ...doc, name: "renamed.json" }]);
  assert.deepEqual(renamed.map((passage) => passage.sourceId), passages.map((passage) => passage.sourceId));
  const replacement = buildSourceCatalog([{ ...doc, id: "replacement" }]);
  assert.notEqual(replacement[0].sourceId, passages[0].sourceId);
});

test("lexical evidence search returns original passages with deterministic ranking and document filtering", () => {
  const { catalog } = fixture();
  const matches = searchPassages(catalog, "primary tumor", ["clinical"], 3);
  assert.equal(matches.length, 1);
  assert.equal(matches[0].exactExcerpt, "A primary breast tumor is documented.");
  assert.deepEqual(matches[0].matchedTerms, ["primary", "tumor"]);
  assert.deepEqual(searchPassages(catalog, "nonexistent", null, 3), []);
  const structured = buildSourceCatalog([document("receptor", JSON.stringify({ estrogenReceptor: "Negative" }), "json")]);
  assert.equal(searchPassages(structured, "estrogen receptor", null, 3)[0].exactExcerpt, "Negative");
});

test("SDK runner executes both evidence tools and validates/materializes a recursive Policy result", async () => {
  const { input, catalog, output } = fixture();
  const model = new MockLanguageModelV4({ doGenerate: [
    response([{ type: "tool-call", toolCallId: "search-1", toolName: "searchCaseEvidence", input: JSON.stringify({ query: "primary tumor", documentIds: ["clinical"], limit: 3 }) }], "tool-calls"),
    response([{ type: "tool-call", toolCallId: "read-1", toolName: "readSourcePassage", input: JSON.stringify({ sourceId: catalog[1].sourceId }) }], "tool-calls"),
    response([{ type: "text", text: JSON.stringify(output) }]),
  ] });
  const progress = [];
  const { result, metadata } = await analyzeAppeal(input, { model, onProgress: (message) => progress.push(message) });
  assert.equal(model.doGenerateCalls.length, 3);
  assert.equal(result.policy.id, input.policyId);
  assert.equal(result.policy.summary, output.policy.summary);
  assert.equal(result.policy.tree.children[1].type, "any");
  assert.equal(result.policyPaths[0].policyId, input.policyId);
  assert.equal(result.policy.citations[0].exactExcerpt, catalog[0].exactExcerpt);
  assert.equal(result.citations.length, 2);
  assert.equal(result.citations[0].documentId, "clinical");
  assert.equal(metadata.model, model.modelId);
  assert(progress.includes("Searching sources."));
  assert(progress.includes("Reading source passage."));
  const thirdPrompt = JSON.stringify(model.doGenerateCalls[2].prompt);
  assert(thirdPrompt.includes("A primary breast tumor is documented."));
  const sentSchema = model.doGenerateCalls[2].responseFormat.schema;
  assert.deepEqual(sentSchema.properties.outcome.anyOf.map((branch) => branch.properties.type.const), ["appeal", "information_request"]);
  const schema = await zodSchema(modelAnalysisSchema).jsonSchema;
  assert(schema.definitions, "recursive policy schema should have a valid reference target");
});

test("validation rejects a partial positive path, unknown condition, and repeated argument", () => {
  const { input, catalog, output } = fixture();
  const incomplete = structuredClone(output);
  incomplete.outcome.policyPaths[0].blocks.pop();
  assert.throws(() => materializeAnalysis(incomplete, input, catalog), /required all\/any branches/);
  const unknown = structuredClone(output);
  unknown.outcome.policyPaths[0].blocks[0].conditionId = "made-up";
  assert.throws(() => materializeAnalysis(unknown, input, catalog), /unknown Policy condition/);
  const duplicate = structuredClone(output);
  duplicate.outcome.policyPaths.push({ ...structuredClone(duplicate.outcome.policyPaths[0]), id: "same-argument" });
  assert.throws(() => materializeAnalysis(duplicate, input, catalog), /repeats an affirmative path/);
});

test("saved policy reuse preserves its IDs and definition while retaining prior author wording as editing context", async () => {
  const { input, catalog, output } = fixture();
  const previous = materializeAnalysis(output, input, catalog);
  input.policy = { ...previous.policy, model: "previous", promptVersion: "previous", createdAt: "2026-12-02T00:00:00.000Z" };
  input.previousLetter = "Please preserve this author's wording where it is supported.";
  input.inputVersionId = "archive-1";
  const reused = { ...output, policy: null };
  const model = new MockLanguageModelV4({ doGenerate: response([{ type: "text", text: JSON.stringify(reused) }]) });
  const { result } = await analyzeAppeal(input, { model });
  assert.deepEqual(result.policy, previous.policy);
  assert.equal(model.doGenerateCalls.length, 1, "a saved summary needs no additional model call");
  assert(analysisPrompt(input, catalog).includes(input.previousLetter));
  assert.throws(() => materializeAnalysis(output, input, catalog), /without a rebuild/);
  assert.throws(() => validateAnalysisResult({ ...result, policy: { ...result.policy, summary: `${result.policy.summary} Changed.` } }, input), /changed the saved Policy/);
});

test("legacy saved policies keep a null summary until an explicit rebuild", () => {
  const { input, catalog, output } = fixture();
  const previous = materializeAnalysis(output, input, catalog);
  input.policy = { ...previous.policy, summary: null, model: "legacy", promptVersion: "legacy", createdAt: "2026-12-02T00:00:00.000Z" };
  const result = materializeAnalysis({ ...output, policy: null }, input, catalog);
  assert.equal(result.policy.summary, null);
  assert(analysisPrompt(input, catalog).includes("legacy summary:null stays null"));
  assert.throws(() => validateAnalysisResult({ ...result, policy: { ...result.policy, summary: output.policy.summary } }, input), /changed the saved Policy/);
  input.rebuildPolicy = true;
  assert.equal(materializeAnalysis(output, input, catalog).policy.summary, output.policy.summary);
});

test("new and rebuilt model policies require a nonempty summary", () => {
  const { input, catalog, output } = fixture();
  for (const summary of [null, "", undefined]) {
    const invalid = { ...output, policy: { ...output.policy, summary } };
    assert.equal(modelAnalysisSchema.safeParse(invalid).success, false);
    assert.equal(scopedModelAnalysisSchema(input, catalog).safeParse(invalid).success, false);
  }
  const result = materializeAnalysis(output, input, catalog);
  assert.throws(() => validateAnalysisResult({ ...result, policy: { ...result.policy, summary: null } }, input), /requires a cited summary/);
  assert.throws(() => validateAnalysisResult({ ...result, policy: { ...result.policy, summary: "   " } }, input), /must contain a rule explanation/);
  assert.throws(() => materializeAnalysis({ ...output, policy: { ...output.policy, summary: "Panel eligibility guidelines." } }, input, catalog), /at least one Policy citation/);
});

test("Policy summaries retain their own cited source passages without adding case evidence", () => {
  const { input, output } = fixture();
  input.documents.push(document("policy-summary-only", "The age threshold is an alternative indication for this panel."));
  input.activeDocumentIds = input.documents.map((document) => document.id);
  const passages = buildSourceCatalog(input.documents);
  const passage = passages.find((item) => item.documentId === "policy-summary-only");
  const summary = `${output.policy.summary} Age is another qualifying indication [P2](#policy:${passage.evidenceCitationId}).`;
  const result = materializeAnalysis({ ...output, policy: { ...output.policy, summary } }, input, passages);
  assert(result.policy.summary.includes(`#policy:${passage.policyCitationId}`));
  assert.deepEqual(result.policy.citations.find((citation) => citation.id === passage.policyCitationId), citationFor(passage, "policy"));
  assert(result.policy.sourceDocumentIds.includes(passage.documentId));
  assert(!result.citations.some((citation) => citation.documentId === passage.documentId));
});

test("Policy summaries reject case citations, unknown targets, malformed links, and missing owned references", () => {
  const { input, catalog, output } = fixture();
  const withSummary = (summary) => ({ ...output, policy: { ...output.policy, summary } });
  for (const id of [catalog[1].evidenceCitationId, catalog[0].policyCitationId]) {
    assert.throws(() => materializeAnalysis(withSummary(`${output.policy.summary} Evidence [1](#case:${id}).`), input, catalog), /can only reference Policy citations/);
  }
  assert.throws(() => materializeAnalysis(withSummary("Rule [P1](#policy:not-issued)."), input, catalog), /unknown source passage/);
  assert.throws(() => materializeAnalysis(withSummary("Rule [P1](#policy:)."), input, catalog), /malformed citation/);
  const result = materializeAnalysis(output, input, catalog);
  assert.throws(() => validateAnalysisResult({ ...result, policy: { ...result.policy, summary: "Rule [P1](#policy:not-in-catalog)." } }, input), /Policy summary contains a citation outside/);
  assert.throws(() => validateAnalysisResult({ ...result, policy: { ...result.policy, summary: "Rule [P1](#policy:)." } }, input), /Policy summary contains a malformed/);
});

test("empty paths are honest results when evidence or applicable policy is missing", () => {
  const { input, catalog, output } = fixture();
  const unclear = { policy: output.policy, outcome: { type: "information_request", message: "Please provide the final tumor subtype to establish the qualifying indication." } };
  assert.equal(materializeAnalysis(unclear, input, catalog).policyPaths.length, 0);
  assert.equal(materializeAnalysis({ ...unclear, policy: null }, input, catalog).policy, null);
  assert.equal(materializeAnalysis(unclear, input, catalog).assessment, "unclear");
  assert.throws(() => materializeAnalysis({ ...unclear, assessment: "supported" }, input, catalog), /required result format/);
  assert.throws(() => materializeAnalysis({ ...unclear, policy: null, assessment: "not_supported" }, input, catalog), /required result format/);
});

test("unknown IDs, altered excerpts, and stale source targets cannot become saved citations", () => {
  const { input, catalog, output } = fixture();
  const unknown = withOutcome(output, { letter: `${output.outcome.letter} [3](#case:not-real)` });
  assert.throws(() => materializeAnalysis(unknown, input, catalog), /unknown source passage/);
  const result = materializeAnalysis(output, input, catalog);
  result.citations[0].exactExcerpt = "A fabricated fact.";
  assert.throws(() => validateAnalysisResult(result, input), /changed source passage/);
  assert.equal(citationFor(catalog[1], "case").exactExcerpt, "A primary breast tumor is documented.");
});

test("request-message-only case and Policy citations are normalized and retained in their own saved catalogs", () => {
  const { input, output } = fixture();
  input.documents.push(document("message-evidence", "The denied claim line has a recorded adjustment."));
  input.documents.push(document("message-policy", "This panel clause applies to the service under review."));
  input.activeDocumentIds = input.documents.map((document) => document.id);
  const passages = buildSourceCatalog(input.documents);
  const evidence = passages.find((passage) => passage.documentId === "message-evidence");
  const policy = passages.find((passage) => passage.documentId === "message-policy");
  const result = materializeAnalysis({ policy: output.policy, outcome: {
    type: "information_request",
    message: `Please clarify the recorded evidence [1](#case:${evidence.policyCitationId}) under the applicable clause [P1](#policy:${policy.evidenceCitationId}).`,
  } }, input, passages);
  assert(result.message.includes(`#case:${evidence.evidenceCitationId}`));
  assert(result.message.includes(`#policy:${policy.policyCitationId}`));
  assert.deepEqual(result.citations.find((citation) => citation.id === evidence.evidenceCitationId), citationFor(evidence, "case"));
  assert.deepEqual(result.policy.citations.find((citation) => citation.id === policy.policyCitationId), citationFor(policy, "policy"));
  assert(result.policy.sourceDocumentIds.includes("message-policy"));
});

test("information-request messages use the shared Markdown parser and invalid targets cannot be committed", () => {
  const { input, output } = fixture();
  input.documents.push(document("message-only", "An additional source used only in the information request."));
  const passages = buildSourceCatalog(input.documents);
  const passage = passages.find((item) => item.documentId === "message-only");
  const request = (message) => ({ policy: output.policy, outcome: { type: "information_request", message } });
  const result = materializeAnalysis(request(`Please clarify this [evidence][source].\n\n[source]: <#case:${passage.evidenceCitationId}>`), input, passages);
  assert(result.citations.some((citation) => citation.id === passage.evidenceCitationId));
  assert.throws(() => materializeAnalysis(request("Unknown [source](#case:not-issued)."), input, passages), /unknown source passage/);
  assert.throws(() => validateAnalysisResult({ ...result, message: "Unknown [source](#policy:not-issued)." }, input), /message contains a citation outside/);
  assert.throws(() => validateAnalysisResult({ ...result, message: "Broken [source](#case:)." }, input), /message contains a malformed/);
  assert.throws(() => validateAnalysisResult({ ...result, message: null }, input), /required result format/u);
});

test("argument summaries and statements retain and normalize their own inline source references", () => {
  const { input, output } = fixture();
  for (const field of ["summary", "statement"]) {
    input.documents.push(document(`argument-${field}-evidence`, `Additional evidence for the argument ${field}.`));
    input.documents.push(document(`argument-${field}-policy`, `An applicable rule explaining the argument ${field}.`));
  }
  input.activeDocumentIds = input.documents.map((source) => source.id);
  const passages = buildSourceCatalog(input.documents);
  const expected = [];
  for (const field of ["summary", "statement"]) {
    const evidence = passages.find((passage) => passage.documentId === `argument-${field}-evidence`);
    const policy = passages.find((passage) => passage.documentId === `argument-${field}-policy`);
    const body = `An explanation cites evidence [1](#case:${evidence.policyCitationId}) and its rule [P1](#policy:${policy.evidenceCitationId}).`;
    if (field === "summary") output.outcome.policyPaths[0].summary = body;
    else output.outcome.policyPaths[0].blocks[0].statement = body;
    expected.push({ field, evidence, policy });
  }
  const result = materializeAnalysis(output, input, passages);
  for (const { field, evidence, policy } of expected) {
    const body = field === "summary" ? result.policyPaths[0].summary : result.policyPaths[0].blocks[0].statement;
    assert(body.includes(`#case:${evidence.evidenceCitationId}`));
    assert(body.includes(`#policy:${policy.policyCitationId}`));
    assert.deepEqual(result.citations.find((citation) => citation.id === evidence.evidenceCitationId), citationFor(evidence, "case"));
    assert.deepEqual(result.policy.citations.find((citation) => citation.id === policy.policyCitationId), citationFor(policy, "policy"));
    assert(result.policy.sourceDocumentIds.includes(policy.documentId));
  }
});

test("unknown, malformed, and cross-namespace references cannot be saved in argument prose", () => {
  const { input, catalog, output } = fixture();
  for (const field of ["summary", "statement"]) {
    const set = (value, body) => {
      const path = value.policyPaths ? value.policyPaths[0] : value.outcome.policyPaths[0];
      if (field === "summary") path.summary = body;
      else path.blocks[0].statement = body;
      return value;
    };
    for (const body of ["Unknown [P1](#policy:not-issued).", "Unknown [1][ref].\n\n[ref]: <#case:not-issued>"]) {
      assert.throws(() => materializeAnalysis(set(structuredClone(output), body), input, catalog), /unknown source passage/u);
    }
    assert.throws(() => materializeAnalysis(set(structuredClone(output), "Broken [P1](#policy:)."), input, catalog), /malformed citation/u);
    const result = materializeAnalysis(output, input, catalog);
    assert.throws(() => validateAnalysisResult(set(structuredClone(result), "Unknown [P1](#policy:not-owned)."), input), /argument (?:summary|statement) contains a citation outside/u);
    assert.throws(() => validateAnalysisResult(set(structuredClone(result), `Wrong role [1](#case:${catalog[0].policyCitationId}).`), input), /argument (?:summary|statement) contains a citation outside/u);
    assert.throws(() => validateAnalysisResult(set(structuredClone(result), "Broken [1](#case:)."), input), /argument (?:summary|statement) contains a malformed/u);
  }
});

test("inline argument citations cannot expand an immutable reused Policy", () => {
  const { input, catalog, output } = fixture();
  const previous = materializeAnalysis(output, input, catalog);
  input.policy = { ...previous.policy, model: "saved", promptVersion: "saved", createdAt: "2026-12-02T00:00:00Z" };
  input.documents.push(document("new-policy-passage", "An additional clause outside the saved Policy catalog."));
  const passages = buildSourceCatalog(input.documents);
  const newPassage = passages.find((passage) => passage.documentId === "new-policy-passage");
  for (const field of ["summary", "statement"]) {
    const reused = { ...structuredClone(output), policy: null };
    const body = `Additional rule [P1](#policy:${newPassage.policyCitationId}).`;
    if (field === "summary") reused.outcome.policyPaths[0].summary = body;
    else reused.outcome.policyPaths[0].blocks[0].statement = body;
    assert.throws(() => materializeAnalysis(reused, input, passages), /argument (?:summary|statement) contains a citation outside/u);
  }
  const valid = structuredClone(output);
  valid.policy = null;
  valid.outcome.policyPaths[0].blocks[0].statement += ` Rule [P1](#policy:${catalog[0].policyCitationId}).`;
  assert.deepEqual(materializeAnalysis(valid, input, passages).policy, previous.policy);
});

test("supported letters require both clinical and policy citation links", () => {
  const { input, catalog, output } = fixture();
  assert.throws(() => materializeAnalysis(withOutcome(output, { letter: "Please reconsider this denial." }), input, catalog), /both case-evidence and Policy/);
  assert.throws(() => materializeAnalysis(withOutcome(output, { letter: `A primary tumor is documented [1](#case:${catalog[1].evidenceCitationId}).` }), input, catalog), /both case-evidence and Policy/);
});

test("approval citation validation rejects unknown and cross-namespace IDs while allowing a cited exact saved letter", () => {
  const { input, catalog, output } = fixture();
  const result = materializeAnalysis(output, input, catalog);
  assert.doesNotThrow(() => validateLetterCitations(result.letter, result.citations, result.policy.citations));
  assert.throws(() => validateLetterCitations("Claim [1](#case:unknown)", result.citations, result.policy.citations), /outside its saved catalog/);
  assert.throws(() => validateLetterCitations(`Claim [1](#case:${result.policy.citations[0].id})`, result.citations, result.policy.citations), /outside its saved catalog/);
});

test("approval citation validation rejects incomplete, empty, and malformed markers", () => {
  const { input, catalog, output } = fixture();
  const result = materializeAnalysis(output, input, catalog);
  for (const body of ["Claim [1](#case:", "Claim [1](#case:)", "Claim [1](#case)", "Claim [1](#policy:missing"]) {
    assert.throws(() => validateLetterCitations(body, result.citations, result.policy.citations), /malformed citation/);
  }
});

test("approval cannot resolve a policy marker through a newer or absent Policy", () => {
  const { input, catalog, output } = fixture();
  const result = materializeAnalysis(output, input, catalog);
  assert.throws(() => validateLetterCitations(result.letter, result.citations, []), /outside its saved catalog/);
  assert.doesNotThrow(() => validateLetterCitations("An uncited editable draft.", [], []));
});

test("scoped provider schemas constrain policy and clinical reference arrays to their exact catalogs", () => {
  const { input, catalog, output } = fixture();
  const schema = scopedModelAnalysisSchema(input, catalog);
  assert(schema.safeParse(output).success);
  const wrong = structuredClone(output);
  wrong.outcome.policyPaths[0].blocks[0].evidenceCitationIds = [catalog[1].sourceId];
  assert.equal(schema.safeParse(wrong).success, false);
  wrong.outcome.policyPaths[0].blocks[0].evidenceCitationIds = [catalog[0].policyCitationId];
  assert.equal(schema.safeParse(wrong).success, false);
});

test("the real 221-passage packet keeps citation enums enabled within provider limits", async () => {
  const { input } = fixture();
  const documents = (await loadSyntheticDocuments()).map((source) => ({ ...document(source.id, source.content, source.format), name: source.name, provenance: source.provenance }));
  documents.push(document("schema-review-note", "Synthetic reviewer note for the schema limit regression."));
  const catalog = buildSourceCatalog(documents);
  assert.equal(catalog.length, 221);
  const schema = await zodSchema(scopedModelAnalysisSchema({ ...input, documents }, catalog)).jsonSchema;
  const enums = [];
  let countedCharacters = 0;
  function visit(value) {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value.enum)) {
      enums.push(value.enum);
      countedCharacters += value.enum.filter((item) => typeof item === "string").reduce((sum, item) => sum + item.length, 0);
    }
    if (typeof value.const === "string") countedCharacters += value.const.length;
    for (const kind of ["properties", "definitions", "$defs"]) {
      if (value[kind] && typeof value[kind] === "object") countedCharacters += Object.keys(value[kind]).reduce((sum, key) => sum + key.length, 0);
    }
    for (const child of Object.values(value)) visit(child);
  }
  visit(schema);
  assert(enums.some((values) => values.includes(catalog[0].policyCitationId)));
  assert(enums.some((values) => values.includes(catalog[0].evidenceCitationId)));
  assert.equal(enums.reduce((sum, values) => sum + values.length, 0), 886);
  assert(countedCharacters <= 120_000);
  for (const values of enums) {
    if (values.length > 250) assert(values.filter((value) => typeof value === "string").reduce((sum, value) => sum + value.length, 0) <= 15_000);
  }
});

test("one explicit correction can fix a rejected letter reference without accepting an alias or typo", async () => {
  const { input, catalog, output } = fixture();
  const wrong = withOutcome(output, { letter: `${output.outcome.letter} Claim [3](#case:src_mistyped)` });
  const model = new MockLanguageModelV4({ doGenerate: [
    response([{ type: "text", text: JSON.stringify(wrong), providerMetadata: { openai: { itemId: "msg_provider_only" } } }]),
    response([{ type: "text", text: JSON.stringify(output) }]),
  ] });
  const issues = [];
  const progress = [];
  const { result } = await analyzeAppeal(input, {
    model, onValidationIssue: (issue) => issues.push(issue), onProgress: (value) => progress.push(value),
  });
  assert.equal(model.doGenerateCalls.length, 2);
  assert.equal(result.letter, output.outcome.letter);
  assert.deepEqual(issues[0].diagnostic, { code: "unknown_citation", namespace: "case", referenceId: "src_mistyped" });
  const correction = JSON.stringify(model.doGenerateCalls[1].prompt);
  assert(correction.includes("src_mistyped"));
  assert(correction.includes(catalog[1].evidenceCitationId));
  assert(correction.includes("never invent a clinical fact"));
  assert(!correction.includes("msg_provider_only"), "repair must not replay provider item references");
  assert(progress.includes("Correcting analysis references."));
});

test("model letter citation prefixes use exact paired IDs while preserving declared case and policy roles", () => {
  const { input, catalog, output } = fixture();
  const mislabeled = withOutcome(output, {
    letter: output.outcome.letter.replace(`#policy:${catalog[0].policyCitationId}`, `#policy:${catalog[0].evidenceCitationId}`)
      .replace(`#case:${catalog[1].evidenceCitationId}`, `#case:${catalog[1].policyCitationId}`),
  });
  const result = materializeAnalysis(mislabeled, input, catalog);
  assert.equal(result.letter, output.outcome.letter);
  assert.equal(result.policy.citations[0].id, catalog[0].policyCitationId);
  assert.equal(result.citations[0].id, catalog[1].evidenceCitationId);
  assert.deepEqual(result.citations[0], citationFor(catalog[1], "case"));
  assert.deepEqual(result.policy.citations[0], citationFor(catalog[0], "policy"));
  assert.throws(() => materializeAnalysis(withOutcome(output, { letter: `${output.outcome.letter} [3](#case:p_unknown)` }), input, catalog), /unknown source passage/);
});

test("namespace normalization cannot add policy citations outside a reused Policy's own catalog", () => {
  const { input, catalog, output } = fixture();
  const previous = materializeAnalysis(output, input, catalog);
  input.policy = { ...previous.policy, model: "old", promptVersion: "old", createdAt: "2026-12-02T00:00:00.000Z" };
  const reused = { ...withOutcome(output, { letter: `${output.outcome.letter} [P2](#policy:${catalog[1].evidenceCitationId})` }), policy: null };
  assert.throws(() => materializeAnalysis(reused, input, catalog), /outside its saved catalog/);
});

test("provider error diagnostics contain class and status only", () => {
  const cause = Object.assign(new Error("private provider response"), { name: "AI_APICallError", statusCode: 400, responseHeaders: { authorization: "secret" } });
  const error = Object.assign(new Error("private outer message"), { name: "AI_RetryError", cause });
  const diagnostic = providerFailureDiagnostic(error);
  assert.deepEqual(diagnostic, { name: "AI_RetryError", causeName: "AI_APICallError", causeStatusCode: 400 });
  assert(!JSON.stringify(diagnostic).includes("private"));
  assert(!JSON.stringify(diagnostic).includes("secret"));
});

test("failed correction remains a failed operation after one retry", async () => {
  const { input, output } = fixture();
  const wrong = withOutcome(output, { letter: `${output.outcome.letter} Claim [3](#case:unknown)` });
  const model = new MockLanguageModelV4({ doGenerate: [
    response([{ type: "text", text: JSON.stringify(wrong) }]),
    response([{ type: "text", text: JSON.stringify(wrong) }]),
  ] });
  await assert.rejects(analyzeAppeal(input, { model }), /unknown source passage/);
  assert.equal(model.doGenerateCalls.length, 2);
});

test("caller cancellation reaches the SDK model and returns no completed analysis", async () => {
  const { input } = fixture();
  const controller = new AbortController();
  const model = new MockLanguageModelV4({ doGenerate: async (options) => {
    assert(options.abortSignal);
    controller.abort();
    options.abortSignal.throwIfAborted();
  } });
  await assert.rejects(analyzeAppeal(input, { model, signal: controller.signal }), { name: "AbortError" });
});

test("the last allocated SDK step disables tools and requires the complete structured result", async () => {
  const { input, output } = fixture();
  let count = 0;
  const model = new MockLanguageModelV4({ doGenerate: async (options) => {
    count += 1;
    if (options.toolChoice?.type === "none") {
      assert(!options.tools?.length);
      assert(JSON.stringify(options.prompt).includes("Finish now with the complete structured output"));
      return response([{ type: "text", text: JSON.stringify(output) }]);
    }
    return response([{
      type: "tool-call", toolCallId: `search-${count}`, toolName: "searchCaseEvidence",
      input: JSON.stringify({ query: "policy", documentIds: null, limit: 1 }),
    }], "tool-calls");
  } });
  const { result } = await analyzeAppeal(input, { model });
  assert.equal(result.assessment, "supported");
  assert.equal(count, 8, "the initial operation reserves two of its ten steps for a possible correction");
  assert.equal(model.doGenerateCalls[7].toolChoice.type, "none");
});

test("a model that ignores the final tool prohibition cannot publish an incomplete result", async () => {
  const { input } = fixture();
  let count = 0;
  const model = new MockLanguageModelV4({ doGenerate: async () => response([{
    type: "tool-call", toolCallId: `search-${count++}`, toolName: "searchCaseEvidence",
    input: JSON.stringify({ query: "policy", documentIds: null, limit: 1 }),
  }], "tool-calls") });
  await assert.rejects(analyzeAppeal(input, { model }), /could not finish/);
  assert.equal(count, 8);
  assert.equal(model.doGenerateCalls[7].toolChoice.type, "none");
});

test("initial tool work and one correction share the same ten-model-step budget", async () => {
  const { input, output } = fixture();
  let count = 0;
  const wrong = withOutcome(output, { letter: `${output.outcome.letter} [3](#case:unknown)` });
  const model = new MockLanguageModelV4({ doGenerate: async (options) => {
    count += 1;
    if (options.toolChoice?.type === "none") {
      assert(!options.tools?.length);
      return response([{ type: "text", text: JSON.stringify(count === 8 ? wrong : output) }]);
    }
    return response([{
      type: "tool-call", toolCallId: `search-${count}`, toolName: "searchCaseEvidence",
      input: JSON.stringify({ query: "policy", documentIds: null, limit: 1 }),
    }], "tool-calls");
  } });
  const { result } = await analyzeAppeal(input, { model });
  assert.equal(result.letter, output.outcome.letter);
  assert.equal(count, 10);
  assert.equal(model.doGenerateCalls[7].toolChoice.type, "none");
  assert.equal(model.doGenerateCalls[9].toolChoice.type, "none");
});

test("tools respect caller cancellation before accessing source text", async () => {
  const { input, catalog } = fixture();
  const controller = new AbortController();
  controller.abort();
  const tools = createAppealTools(input.documents, catalog, { signal: controller.signal });
  await assert.rejects(tools.readSourcePassage.execute({ sourceId: catalog[0].sourceId }, {}), { name: "AbortError" });
});


test("unclear results request information without a letter unless explicitly overridden", async () => {
  const { input, catalog, output } = fixture();
  const request = {
    policy: output.policy,
    outcome: { type: "information_request", message: `Please provide the final receptor result to establish the qualifying subtype [1](#case:${catalog[1].evidenceCitationId}) [P1](#policy:${catalog[0].policyCitationId}).` },
  };
  const result = materializeAnalysis(request, input, catalog);
  assert.equal(result.outputType, "information_request");
  assert.equal(result.letter, null);
  assert.equal(result.citations.length, 1, "request-only citations remain clickable");
  assert.throws(() => materializeAnalysis(withOutcome(request, { letter: "An unwanted provisional letter." }), input, catalog), /required result format/u);
  assert.throws(() => materializeAnalysis(withOutcome(request, { type: "appeal", letter: "An unwanted provisional letter." }), input, catalog), /required result format/u);
  assert.throws(() => materializeAnalysis(withOutcome(output, { letter: null }), input, catalog), /required result format/u);
  const model = new MockLanguageModelV4({ doGenerate: response([{ type: "text", text: JSON.stringify(request) }]) });
  const responseResult = await analyzeAppeal(input, { model });
  assert.equal(responseResult.result.outputType, "information_request");
  assert.equal(responseResult.result.letter, null);
});

test("Create Appeal Anyway requires a letter without fabricating a supported path", async () => {
  const { input, catalog, output } = fixture();
  input.createAppealAnywayFromRunId = "current-request";
  input.informationRequest = "Please provide the final receptor result.";
  const forced = withOutcome(output, {
    policyPaths: [],
    letter: "Please allow the final receptor result to supplement this appeal. The supplied record does not yet establish the qualifying subtype.",
  });
  const result = materializeAnalysis(forced, input, catalog);
  assert.equal(result.assessment, "unclear");
  assert.deepEqual(result.policyPaths, []);
  assert.equal(result.letter, forced.outcome.letter);
  assert.throws(() => materializeAnalysis({ policy: forced.policy, outcome: { type: "information_request", message: "Please provide the final result." } }, input, catalog), /required result format/u);
  const prompt = JSON.parse(analysisPrompt(input, catalog));
  assert.equal(prompt.createAppealAnywayFromRunId, "current-request");
  assert.equal(prompt.informationRequest, input.informationRequest);
  assert.equal(prompt.previousArchivedLetter, null);
  assert.match(prompt.outputRules.result, /Create Appeal Anyway/u);
  const schema = await zodSchema(scopedModelAnalysisSchema(input, catalog)).jsonSchema;
  assert.equal(schema.properties.outcome.anyOf, undefined);
  assert.equal(schema.properties.outcome.properties.type.const, "appeal");
  assert.equal(schema.properties.outcome.properties.policyPaths.minItems, 0);
});
