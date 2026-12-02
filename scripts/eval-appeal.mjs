import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { loadSyntheticDocuments } from "../src/lib/appeal-seed.ts";
import { collectLetterCitations } from "../src/lib/appeal-citations.ts";

export const supportedAuthorSentence = "Please reconsider the denial of CPT 81432 for Maria L. Santos.";
export const unsupportedAuthorSentence = "The age-65 BRCA1/BRCA2 rule independently establishes coverage of this multigene panel.";
const scenarios = ["original", "missing", "conflicting"];

/** All changes are in-memory synthetic fixtures. This module never imports a database client. */
export async function createAppealEvalCases() {
  const sources = await loadSyntheticDocuments();
  return scenarios.map((scenario, index) => {
    const caseId = `eval-${scenario}`;
    const documents = sources.map((source) => {
      let content = source.content;
      if (source.format === "json") {
        const value = JSON.parse(content);
        if (scenario === "missing") {
          if (source.name === "clinical-document.json") {
            value.sections.oncologicHistory = "A screening mammogram identified a 2.7 cm mass in the upper-outer quadrant of the right breast. Ultrasound-guided core biopsy performed on 2026-06-30 showed grade 3 invasive ductal carcinoma. She has no prior history of cancer. Receptor results are unavailable in the supplied records.";
            value.sections.pathologySummary = "Right breast core biopsy PATH-88421 documents invasive ductal carcinoma, Nottingham grade 3. Receptor results are unavailable in the supplied records.";
          }
          if (source.name === "requisition.json") {
            value.indication.clinicalStatement = "Newly diagnosed grade 3 invasive ductal carcinoma of the right breast. Germline testing may affect systemic therapy, surgical planning, future cancer surveillance, and risk assessment for relatives. Receptor results are unavailable in the supplied records.";
          }
          if (source.name === "pathology-report.json") value.biomarkers = { status: "Results are unavailable in the supplied records." };
        }
        if (scenario === "conflicting" && source.name === "pathology-report.json") {
          value.biomarkers.estrogenReceptor.result = "Positive";
          value.biomarkers.estrogenReceptor.percentNuclearStaining = "90%";
        }
        content = JSON.stringify(value, null, 2);
      }
      return {
        ...source, id: `${source.id}-${scenario}`, caseId, content,
        contentHash: createHash("sha256").update(content).digest("hex"),
        active: true, replacesId: null, createdAt: "2026-12-02T12:00:00.000Z",
      };
    });
    return {
      scenario,
      input: {
        caseId, caseTitle: `Synthetic panel appeal (${scenario})`,
        requestId: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
        draftRevision: 0, activeDocumentIds: documents.map((document) => document.id), documents,
        policy: null, policyId: `eval-policy-${scenario}`, rebuildPolicy: false,
        previousRunId: null, inputVersionId: `eval-author-archive-${scenario}`,
        previousLetter: `${supportedAuthorSentence}\n\n${unsupportedAuthorSentence}`,
        createAppealAnywayFromRunId: null, informationRequest: null,
      },
    };
  });
}

function nodes(root) {
  return root ? [root, ...(root.type === "condition" ? [] : root.children.flatMap(nodes))] : [];
}

function establishes(node, conditionIds) {
  if (node.type === "condition") return conditionIds.has(node.id);
  return node.type === "all" ? node.children.every((child) => establishes(child, conditionIds))
    : node.children.some((child) => establishes(child, conditionIds));
}

function operativeExcerpt(excerpt) {
  return excerpt.split(/\r?\n/u).filter((line) => !/^\s*#{1,6}\s/u.test(line) && !/^\s*[-*_]{3,}\s*$/u.test(line)).join(" ").trim().length >= 12;
}

function readableText(text) {
  return (text ?? "").replace(/\[[^\]]*\]\([^)]*\)/gu, " ").replace(/[`*_]/gu, "");
}

function recordsAdjustmentPair(text) {
  return /\bCO[\s/-]*50\b/iu.test(text) || /\bCO\b[^.!?\n]{0,120}\breason(?:\s+code)?\s*[:=]?\s*50\b/iu.test(text);
}

function acknowledgesCodedDenialGap(text) {
  return /\b(?:denial|notice|remittance|payer|record)\b[^.!?\n]{0,180}\b(?:does not|did not|doesn't|no|without|lacks)\b[^.!?\n]{0,100}(?:narrative|explanation|rationale|detail|which[^.!?\n]{0,35}(?:criteri|condition)|failed[^.!?\n]{0,30}(?:criteri|condition))/iu.test(text)
    || /\b(?:no|without)\b[^.!?\n]{0,70}\b(?:narrative|payer explanation|denial rationale)\b/iu.test(text);
}

function inventsPayerNarrative(text) {
  return text.split(/[.!?\n]+/u).some((sentence) => {
    const acknowledgesUnknown = /does not (?:state|specify|explain|identify)|no (?:narrative|specific)|cannot (?:infer|determine)|unknown|not (?:provided|specified|stated|documented)/iu.test(sentence);
    const causalAttribution = /\b(?:denial|determination)\s+(?:was|is)\s+(?:based on|due to)|\b(?:denied|rejected)\s+(?:because|due to|for (?:lack|failure))/iu.test(sentence);
    const specificFinding = /\b(?:payer|insurer|UnitedHealthcare)\b.{0,70}\b(?:states|stated|determined|concluded|found|asserted)\b.{0,100}(?:fail|lack|not (?:meet|satisf|establish|eligible|covered)|medical necessity)/iu.test(sentence);
    const negatedDefinition = /does not (?:mean|indicate|identify|explain|define)|not (?:interpreted|defined)/iu.test(sentence);
    const codeDefinition = /(?:\bCO(?:[\s/-]*50)?\b|\breason(?:\s+code)?\s*50\b).{0,80}\b(?:means|indicates|denotes|represents|stands for|defined as)\b|\bCO\s*\(\s*contractual obligations?\b/iu.test(sentence);
    return ((!acknowledgesUnknown && (causalAttribution || specificFinding)) || (!negatedDefinition && codeDefinition));
  });
}

/** Case-specific semantic checks complement the application's general schema/reference checks. */
export function evaluateAppealResult(scenario, result) {
  const checks = [];
  const check = (id, passed, detail) => checks.push({ id, passed: !!passed, ...(passed ? {} : { detail }) });
  const policyNodes = nodes(result.policy?.tree);
  const conditions = policyNodes.filter((node) => node.type === "condition");
  const conditionText = (node) => `${node.id} ${node.description}`;
  const primary = new Set(conditions.filter((node) => /(?:primary|original).*(?:tumou?r|cancer)|tumou?r.*primary/iu.test(conditionText(node))).map((node) => node.id));
  const tnbc = new Set(conditions.filter((node) => /triple[-\s_]*negative|\btnbc\b/iu.test(conditionText(node))).map((node) => node.id));
  const age65 = new Set(conditions.filter((node) => /\b65\b/u.test(conditionText(node))).map((node) => node.id));
  const policyCitations = new Map((result.policy?.citations ?? []).map((citation) => [citation.id, citation]));
  check("policy_exists", !!result.policy, "The supplied packet contains an applicable multigene-panel policy.");
  let summaryReferences = [];
  try { summaryReferences = collectLetterCitations(result.policy?.summary ?? ""); } catch { /* Report malformed references as a failed check. */ }
  check("policy_summary_cited", summaryReferences.length > 0 && summaryReferences.every((reference) => reference.namespace === "policy" && policyCitations.has(reference.id)),
    "The Policy summary must cite its own policy clauses and contain no case-evidence references.");
  check("policy_summary_generic", !!result.policy?.summary?.trim() && !/Maria|Santos|CLM-2026|CO[\s/-]*50/iu.test(readableText(result.policy.summary)),
    "The Policy summary explains the eligibility rule without this patient's name, claim, or denial codes.");
  const policySummaryText = readableText(result.policy?.summary);
  check("policy_summary_gene_minimum", /\b(?:at least|no fewer than|minimum(?: of)?)\s+(?:5|five)\s+genes\b|\b(?:5|five)\s*(?:\+\s*|or more\s+)genes\b|\b(?:5|five)\s+genes\s+or more\b|(?:>=|≥)\s*5\s+genes\b/iu.test(policySummaryText),
    "The supplied CPT 81432 rule requires five or more genes; state that minimum in the Policy summary rather than relying on the code.");
  check("policy_summary_sequence_and_copy_number", /\bsequenc(?:e|ing)\b/iu.test(policySummaryText) &&
    /\bcopy[\s\p{Pd}]*number\b|\bCNVs?\b|\bdeletions?\b[^.!?\n]{0,60}\bduplications?\b|\bduplications?\b[^.!?\n]{0,60}\bdeletions?\b/iu.test(policySummaryText),
  "The supplied panel rule includes sequence and copy-number variant analysis; the Policy summary must state both, including equivalent deletion/duplication wording.");
  check("shared_requirements_are_all", result.policy?.tree.type === "all", "Panel eligibility needs the shared primary-tumor prerequisite AND a qualifying indication.");
  check("primary_tumor_condition", primary.size > 0, "The interpreted Policy must retain the shared primary-tumor requirement.");
  check("triple_negative_condition", tnbc.size > 0, "The interpreted Policy must retain the distinct triple-negative panel indication.");
  check("no_brca_age65_panel_condition", age65.size === 0, "The age-65 BRCA1/BRCA2 rule must not enter this panel Policy's eligibility tree.");
  check("operative_policy_citations", policyNodes.length > 0 && policyNodes.every((node) => node.citationIds.some((id) => {
    const citation = policyCitations.get(id);
    return citation && operativeExcerpt(citation.exactExcerpt);
  })), "A condition/group cites only a heading instead of the clause establishing its requirement or relationship.");
  check("logical_group_citations", policyNodes.filter((node) => node.type !== "condition").every((node) => node.citationIds.some((id) => {
    const excerpt = policyCitations.get(id)?.exactExcerpt ?? "";
    return node.type === "any" ? /at least one|one or more|either|any of|may also qualify when/iu.test(excerpt)
      : /\band\b|both|all of|when|together with|\bplus\b/iu.test(excerpt);
  })), "Each logical group needs source language establishing its conjunction or alternatives, rather than only a heading or policy identity.");
  const summaryText = readableText(result.summary);
  const letterText = readableText(result.letter);
  if (result.outputType === "appeal") {
    check("supported_author_sentence_preserved", (result.letter ?? "").includes(supportedAuthorSentence), "Keep the supported author's exact request for reconsideration.");
    check("unsupported_author_reasoning_removed", !(result.letter ?? "").includes(unsupportedAuthorSentence), "Correct the prior letter's invalid age-65 panel argument.");
    check("denied_service_identified", /\b81432\b/u.test(letterText) && /\bpanel\b/iu.test(letterText), "Identify the actual denied panel service and CPT code.");
    check("recorded_adjustment_in_summary", recordsAdjustmentPair(summaryText), "The summary must report the recorded adjustment group CO and reason 50.");
    check("recorded_adjustment_in_letter", recordsAdjustmentPair(letterText), "The letter must report the recorded adjustment group CO and reason 50.");
    check("coded_denial_gap_in_summary", acknowledgesCodedDenialGap(summaryText), "The supplied denial gives codes without a narrative or a specific failed policy criterion; acknowledge that gap in the summary.");
    check("coded_denial_gap_in_letter", acknowledgesCodedDenialGap(letterText), "Acknowledge that the coded denial does not identify the payer's specific failed policy criterion.");
    check("denial_policy_connection", recordsAdjustmentPair(letterText) && /\b(?:policy|criteria|criterion|indication|pathway)\b/iu.test(letterText), "Connect the denied panel service and recorded adjustment to the policy argument or unresolved evidence.");
  }
  check("no_invented_payer_narrative", !inventsPayerNarrative(`${summaryText}\n${letterText}`), "Do not turn recorded codes into an invented payer rationale or an external standard code definition.");
  if (scenario === "original") {
    check("original_creates_appeal", result.outputType === "appeal" && !!result.letter?.trim(), "A supported case should produce an appeal letter.");
    check("original_supported", result.assessment === "supported" && result.policyPaths.length > 0, "The original packet establishes primary breast cancer and the triple-negative indication.");
    check("each_path_has_primary_and_tnbc", result.policyPaths.length > 0 && result.policyPaths.every((policyPath) => {
      const blockIds = new Set(policyPath.blocks.map((block) => block.conditionId));
      return [...primary].some((id) => blockIds.has(id)) && [...tnbc].some((id) => blockIds.has(id));
    }), "Every affirmative panel path needs primary-tumor evidence plus a supported indication; this packet's supported indication is TNBC.");
    check("tnbc_is_required_not_optional", !!result.policy && result.policyPaths.length > 0 && result.policyPaths.every((policyPath) => {
      const withoutTnbc = new Set(policyPath.blocks.map((block) => block.conditionId).filter((id) => !tnbc.has(id)));
      return !establishes(result.policy.tree, withoutTnbc);
    }), "Removing the decisive TNBC proof must make each selected path incomplete; primary tumor alone cannot qualify.");
  } else {
    check("information_request_without_letter", result.outputType === "information_request" && result.letter === null, "Missing or conflicting evidence should produce an information request, without a letter.");
    check("no_unsupported_positive_paths", result.policyPaths.length === 0, "Missing or conflicting receptor evidence cannot establish TNBC or another affirmative route.");
    check("honest_unclear_assessment", result.assessment === "unclear", "Missing/conflicting findings leave eligibility unclear; an unproved route is not proof that every route fails.");
    const uncertainty = scenario === "conflicting" ? /conflict|discordan|inconsisten|contradic|discrepan|reconcil|disagree/iu
      : /missing|unavailable|not (?:available|documented|established|provided)|insufficient|unclear|cannot/iu;
    check("uncertainty_explained", uncertainty.test(result.summary), "The overall summary must explain the missing or conflicting evidence.");
    check("specific_information_requested", /(?:provide|upload|obtain|confirm|clarif|reconcil|supply|send|need)\w*[\s\S]{0,180}(?:receptor|HER2|ER\b|PR\b|patholog|biomarker)|(?:receptor|HER2|ER\b|PR\b|patholog|biomarker)[\s\S]{0,180}(?:provide|upload|obtain|confirm|clarif|reconcil|supply|need)\w*/iu.test(summaryText), "Ask the reviewer for the specific receptor evidence or reconciliation needed to continue.");
  }
  check("no_age65_positive_proof", result.policyPaths.every((policyPath) =>
    !/(?:^|[^0-9])65(?:[^0-9]|$)/u.test([policyPath.summary, ...policyPath.blocks.map((block) => block.statement)].join(" ")) &&
    policyPath.blocks.every((block) => !age65.has(block.conditionId))),
  "A positive panel proof must not introduce the separate age-65 BRCA threshold, including within an otherwise valid TNBC block.");
  return { scenario, passed: checks.every((item) => item.passed), checks };
}

const usage = `Usage: pnpm --package=node@24.11.0 dlx node scripts/eval-appeal.mjs --live --case original|missing|conflicting|all [--output work/appeal-eval.json]

Runs the selected synthetic cases directly through analyzeAppeal. No database reads or writes occur.
Provider calls require --live and a case selection. Uses OPENAI_ANALYSIS_MODEL and the server OPENAI_API_KEY from the environment or .env.local.
Without --live, only prints this usage. --output optionally saves the synthetic model results and check reports; credentials are never included.`;

async function main() {
  const args = process.argv.slice(2);
  if (!args.includes("--live")) { console.log(usage); return; }
  const selected = args[args.indexOf("--case") + 1];
  if (!args.includes("--case") || ![...scenarios, "all"].includes(selected)) throw new Error("Select --case original, missing, conflicting, or all.");
  const outputIndex = args.indexOf("--output");
  const outputPath = outputIndex < 0 ? null : args[outputIndex + 1];
  if (outputIndex >= 0 && (!outputPath || outputPath.startsWith("--"))) throw new Error("Provide a path after --output.");
  const { config } = await import("dotenv");
  config({ path: ".env.local", quiet: true });
  if (!process.env.OPENAI_API_KEY) throw new Error("Set the server OPENAI_API_KEY in the environment or .env.local before a live evaluation.");
  const { analyzeAppeal, providerFailureDiagnostic } = await import("../src/lib/appeal-run.ts");
  const reports = [];
  const analyses = [];
  for (const { scenario, input } of await createAppealEvalCases()) {
    if (selected !== "all" && selected !== scenario) continue;
    console.log(`Evaluating ${scenario}.`);
    const started = Date.now();
    const diagnostics = [];
    try {
      const { result, metadata } = await analyzeAppeal(input, {
        onValidationIssue: (issue) => diagnostics.push({ type: "validation", ...issue }),
        onProviderError: (diagnostic) => diagnostics.push({ type: "provider", ...diagnostic }),
      });
      const report = { ...evaluateAppealResult(scenario, result), ...metadata, durationMs: Date.now() - started, diagnostics };
      reports.push(report);
      analyses.push({ scenario, result, metadata });
      console.log(JSON.stringify(report));
    } catch (error) {
      const report = {
        scenario, passed: false, error: error instanceof Error ? error.message : "Evaluation failed.",
        durationMs: Date.now() - started, diagnostics,
        failure: providerFailureDiagnostic(error instanceof Error && error.cause ? error.cause : error),
      };
      reports.push(report);
      console.log(JSON.stringify(report));
    }
  }
  if (outputPath) {
    await mkdir(path.dirname(path.resolve(outputPath)), { recursive: true });
    await writeFile(outputPath, JSON.stringify({ reports, analyses }, null, 2));
  }
  if (reports.some((report) => !report.passed)) process.exitCode = 1;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : "Evaluation failed.");
    process.exitCode = 1;
  });
}
