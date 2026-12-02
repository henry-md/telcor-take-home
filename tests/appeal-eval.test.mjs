import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import {
  createAppealEvalCases, evaluateAppealResult, supportedAuthorSentence, unsupportedAuthorSentence,
} from "../scripts/eval-appeal.mjs";

const denialContext = "The panel service CPT 81432 was denied with adjustment group CO and reason 50. The supplied denial does not specify which policy criterion failed.";

function baseline() {
  const citationIds = ["p_rule"];
  const condition = (id, description) => ({ id, type: "condition", description, citationIds });
  return {
    outputType: "appeal",
    policy: {
      id: "panel", scope: "Multigene hereditary cancer panel", sourceDocumentIds: ["policy"], citationIds,
      summary: "Panel testing evaluates five or more genes with sequence and copy-number variant analysis and requires a primary solid tumor and at least one qualifying indication, including triple-negative breast cancer or diagnosis by age 50 [P1](#policy:p_rule).",
      tree: {
        id: "panel-rule", type: "all", description: "Primary tumor and a qualifying indication", citationIds,
        children: [condition("primary", "Personal history of a primary solid tumor"), {
          id: "indications", type: "any", description: "At least one qualifying indication", citationIds,
          children: [condition("tnbc", "Triple-negative breast cancer"), condition("age50", "Breast cancer diagnosed at age 50 or younger")],
        }, condition("panel-scope", "A panel of five or more genes with sequence and copy-number variant analysis")],
      },
      citations: [{ id: "p_rule", documentId: "policy", location: "text@0:200", exactExcerpt: "A multigene panel of five or more genes with sequence and copy-number variant analysis requires a personal history of a primary solid tumor when at least one qualifying indication is met, including triple-negative breast cancer." }],
    },
    policyPaths: [{ id: "tumor-tnbc", policyId: "panel", summary: "Primary tumor plus TNBC.", blocks: [
      { conditionId: "primary", statement: "Primary breast tumor.", evidenceCitationIds: ["e_primary"] },
      { conditionId: "tnbc", statement: "ER, PR, and HER2 are negative.", evidenceCitationIds: ["e_receptors"] },
      { conditionId: "panel-scope", statement: "The ordered panel includes five or more genes and sequence and copy-number variant analysis.", evidenceCitationIds: ["e_order"] },
    ] }],
    citations: [], assessment: "supported", summary: `${denialContext} The primary tumor and TNBC route is supported.`,
    letter: `${supportedAuthorSentence}\n\n${denialContext}\n\nThe documented findings establish the triple-negative panel indication.`,
  };
}

const failedIds = (report) => report.checks.filter((check) => !check.passed).map((check) => check.id);

test("eval fixtures remove every receptor source for missing evidence and retain explicit contradictory findings", async () => {
  const cases = await createAppealEvalCases();
  assert.deepEqual(cases.map((item) => item.scenario), ["original", "missing", "conflicting"]);
  const missing = cases.find((item) => item.scenario === "missing");
  const missingClinical = JSON.parse(missing.input.documents.find((document) => document.name === "clinical-document.json").content);
  const missingPathology = JSON.parse(missing.input.documents.find((document) => document.name === "pathology-report.json").content);
  const missingRequisition = JSON.parse(missing.input.documents.find((document) => document.name === "requisition.json").content);
  assert(!/\bER\b.{0,100}negative|HER2.{0,100}negative|less than 1%/iu.test(JSON.stringify(missingClinical.sections)));
  assert.deepEqual(Object.keys(missingPathology.biomarkers), ["status"]);
  assert(!/ER and PR|HER2/iu.test(missingRequisition.indication.clinicalStatement));
  const conflicting = cases.find((item) => item.scenario === "conflicting");
  const conflictingPathology = JSON.parse(conflicting.input.documents.find((document) => document.name === "pathology-report.json").content);
  const conflictingClinical = JSON.parse(conflicting.input.documents.find((document) => document.name === "clinical-document.json").content);
  assert.equal(conflictingPathology.biomarkers.estrogenReceptor.result, "Positive");
  assert.equal(conflictingPathology.biomarkers.estrogenReceptor.percentNuclearStaining, "90%");
  assert.match(conflictingClinical.sections.pathologySummary, /ER is negative/u);
  for (const { input } of cases) {
    assert(input.previousLetter.includes(supportedAuthorSentence));
    assert(input.previousLetter.includes(unsupportedAuthorSentence));
    assert.equal(input.documents.length, 6);
  }
});

test("case eval accepts the supported original route and honest empty missing/conflicting results", () => {
  assert.deepEqual(failedIds(evaluateAppealResult("original", baseline())), []);
  const missing = { ...baseline(), outputType: "information_request", letter: null, policyPaths: [], assessment: "unclear", summary: "Please upload the missing receptor results, including ER, PR and HER2, to determine whether the triple-negative indication is met." };
  assert.deepEqual(failedIds(evaluateAppealResult("missing", missing)), []);
  const conflicting = { ...missing, summary: "ER results conflict between the pathology report and the clinical summary. Please provide a pathology addendum reconciling the receptor results." };
  assert.deepEqual(failedIds(evaluateAppealResult("conflicting", conflicting)), []);
  conflicting.summary = "The consultation reports negative ER, but the pathology report lists ER as positive. Please provide a signed pathology addendum reconciling the ER results.";
  assert.deepEqual(failedIds(evaluateAppealResult("conflicting", conflicting)), []);
});

test("case eval rejects an appeal or a vague request when material evidence is missing", () => {
  const result = { ...baseline(), policyPaths: [], assessment: "unclear", summary: "HER2 results are missing. Please upload the final pathology report." };
  assert(failedIds(evaluateAppealResult("missing", result)).includes("information_request_without_letter"));
  result.outputType = "information_request";
  result.letter = null;
  result.summary = "Information is missing. Please upload more documents.";
  assert(failedIds(evaluateAppealResult("missing", result)).includes("specific_information_requested"));
});

test("case eval requires a generic Policy explanation with its own policy citations", () => {
  const legacy = baseline();
  legacy.policy.summary = null;
  assert(failedIds(evaluateAppealResult("original", legacy)).includes("policy_summary_cited"));
  const wrong = baseline();
  wrong.policy.summary = "Maria L. Santos meets the panel rule [1](#case:e_primary).";
  const failures = failedIds(evaluateAppealResult("original", wrong));
  assert(failures.includes("policy_summary_cited"));
  assert(failures.includes("policy_summary_generic"));
});

test("case eval catches omitted gene-count and copy-number requirements in a generic Policy summary", () => {
  const missingMinimum = baseline();
  missingMinimum.policy.summary = missingMinimum.policy.summary.replace("five or more genes", "multiple genes");
  let failures = failedIds(evaluateAppealResult("original", missingMinimum));
  assert(failures.includes("policy_summary_gene_minimum"));
  assert(!failures.includes("policy_summary_sequence_and_copy_number"));

  const missingCopyNumber = baseline();
  missingCopyNumber.policy.summary = missingCopyNumber.policy.summary.replace("sequence and copy-number variant analysis", "next-generation sequencing");
  failures = failedIds(evaluateAppealResult("original", missingCopyNumber));
  assert(failures.includes("policy_summary_sequence_and_copy_number"));
  assert(!failures.includes("policy_summary_gene_minimum"));

  const missingSequence = baseline();
  missingSequence.policy.summary = missingSequence.policy.summary.replace("sequence and copy-number variant analysis", "copy-number variant analysis");
  assert(failedIds(evaluateAppealResult("original", missingSequence)).includes("policy_summary_sequence_and_copy_number"));

  const codeOnlyScope = baseline();
  codeOnlyScope.policy.summary = "The CPT 81432 panel uses next-generation sequencing to evaluate multiple inherited cancer susceptibility genes and requires a primary solid tumor with at least one qualifying indication. [P1](#policy:p_rule)";
  failures = failedIds(evaluateAppealResult("original", codeOnlyScope));
  assert(failures.includes("policy_summary_gene_minimum"));
  assert(failures.includes("policy_summary_sequence_and_copy_number"));
});

test("case eval accepts equivalent gene minimum and sequence/copy-number wording", () => {
  for (const scope of [
    "at least five genes with sequencing and copy number variant analysis",
    "5+ genes with genomic sequencing and deletion/duplication analysis",
    "no fewer than 5 genes with analysis of sequence variants and CNVs",
    "a minimum of five genes with sequence analysis and copy-number analysis",
    "five genes or more with sequencing and duplication and deletion analysis",
    ">=5 genes with sequencing and copy-number variant analysis",
  ]) {
    const result = baseline();
    result.policy.summary = result.policy.summary.replace("five or more genes with sequence and copy-number variant analysis", scope);
    const failures = failedIds(evaluateAppealResult("original", result));
    assert(!failures.includes("policy_summary_gene_minimum"), scope);
    assert(!failures.includes("policy_summary_sequence_and_copy_number"), scope);
  }
});

test("case eval catches primary-tumor-alone logic even when the root is an all group", () => {
  const result = baseline();
  result.policy.tree.children[1].children.push({
    id: "primary-only", type: "condition", description: "Personal history of a primary solid tumor", citationIds: ["p_rule"],
  });
  result.policyPaths[0].blocks.push({ conditionId: "primary-only", statement: "A primary tumor is sufficient.", evidenceCitationIds: ["e_primary"] });
  assert(failedIds(evaluateAppealResult("original", result)).includes("tnbc_is_required_not_optional"));
  result.policy.tree.type = "any";
  assert(failedIds(evaluateAppealResult("original", result)).includes("shared_requirements_are_all"));
});

test("case eval catches the age-65 BRCA leak, heading-only citations, and dropped author wording", () => {
  const result = baseline();
  result.policy.tree.children.push({ id: "brca65", type: "condition", description: "Breast cancer diagnosed at age 65 or younger", citationIds: ["p_rule"] });
  result.policyPaths[0].blocks.push({ conditionId: "brca65", statement: "Age 58 establishes the age-65 route.", evidenceCitationIds: ["e_age"] });
  result.policy.citations[0].exactExcerpt = "### Multigene Hereditary Cancer Panels";
  result.letter = unsupportedAuthorSentence;
  const failures = failedIds(evaluateAppealResult("original", result));
  for (const expected of ["no_brca_age65_panel_condition", "operative_policy_citations", "logical_group_citations", "supported_author_sentence_preserved", "unsupported_author_reasoning_removed", "no_age65_positive_proof"]) assert(failures.includes(expected), expected);
});

test("case eval rejects positive proof from missing evidence or an unexplained contradiction", () => {
  assert(failedIds(evaluateAppealResult("missing", baseline())).includes("no_unsupported_positive_paths"));
  const hiddenConflict = { ...baseline(), policyPaths: [], assessment: "unclear", summary: "More information is needed." };
  assert(failedIds(evaluateAppealResult("conflicting", hiddenConflict)).includes("uncertainty_explained"));
});

test("case eval catches an age-65 claim hidden inside an otherwise supported TNBC block", () => {
  const result = baseline();
  result.policyPaths[0].blocks[1].statement = "The breast cancer is triple-negative, diagnosed under age 65.";
  assert(failedIds(evaluateAppealResult("original", result)).includes("no_age65_positive_proof"));
});

test("appeal outputs require recorded codes and acknowledge that the denial lacks a narrative", () => {
  for (const scenario of ["original", "missing", "conflicting"]) {
    const result = baseline();
    result.summary = "The clinical evidence was reviewed.";
    result.letter = `${supportedAuthorSentence}\n\nThe panel policy was reviewed.`;
    const failures = failedIds(evaluateAppealResult(scenario, result));
    for (const expected of ["recorded_adjustment_in_summary", "recorded_adjustment_in_letter", "coded_denial_gap_in_summary", "coded_denial_gap_in_letter", "denial_policy_connection"]) assert(failures.includes(expected), `${scenario}:${expected}`);
  }
});

test("eval rejects invented payer criteria and unprovided standard code definitions", () => {
  for (const scenario of ["original", "missing", "conflicting"]) {
    for (const invented of [
      "UnitedHealthcare denied because the patient lacks qualifying family history.",
      "The denial was based on a failure to provide genetic counseling.",
      "Reason code 50 means the service was not deemed medically necessary.",
      "CO (contractual obligations) denotes the payer's medical necessity rationale.",
    ]) {
      const result = baseline();
      result.letter += `\n\n${invented}`;
      assert(failedIds(evaluateAppealResult(scenario, result)).includes("no_invented_payer_narrative"), `${scenario}:${invented}`);
    }
  }
});

test("eval allows reporting codes without pretending they reveal a failed criterion", () => {
  const result = baseline();
  result.summary = "Recorded CO-50 does not identify which policy criterion failed; the supplied denial provides no narrative explanation. The primary tumor and TNBC route is supported.";
  result.letter = `${supportedAuthorSentence}\n\nRecorded CO/50 does not define the payer's specific failed criterion. No narrative explanation accompanies the denial. The panel policy supports the triple-negative indication.`;
  const failures = failedIds(evaluateAppealResult("original", result));
  assert(!failures.includes("recorded_adjustment_in_summary"));
  assert(!failures.includes("recorded_adjustment_in_letter"));
  assert(!failures.includes("no_invented_payer_narrative"));
});

test("the optional eval command makes no provider request without --live", () => {
  const child = spawnSync(process.execPath, ["scripts/eval-appeal.mjs"], {
    cwd: process.cwd(), encoding: "utf8", env: { ...process.env, OPENAI_API_KEY: "" },
  });
  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stdout, /Provider calls require --live/u);
  assert.match(child.stdout, /No database reads or writes occur/u);
});
