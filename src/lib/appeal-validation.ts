import {
  analysisResultSchema, policyDefinition,
  type AnalysisInput, type AnalysisResult, type Citation, type PolicyNode,
} from "./appeal-types.ts";
import { buildSourceCatalog, citationFor } from "./appeal-tools.ts";
import { collectLetterCitations } from "./appeal-citations.ts";
import { CitationTargetError } from "./appeal-citation-target.ts";

export class AppealValidationError extends Error {
  readonly diagnostic?: { code: string; namespace?: "case" | "policy"; referenceId?: string };

  constructor(message: string, diagnostic?: AppealValidationError["diagnostic"]) {
    super(message);
    this.name = "AppealValidationError";
    this.diagnostic = diagnostic;
  }
}

function requireValid(condition: unknown, message: string): asserts condition {
  if (!condition) throw new AppealValidationError(message);
}

function unique(values: readonly string[], label: string) {
  requireValid(new Set(values).size === values.length, `${label} contain duplicate IDs.`);
}

function checkCitations(citations: Citation[], expected: Map<string, Citation>, label: string): Set<string> {
  unique(citations.map((citation) => citation.id), label);
  for (const citation of citations) {
    const source = expected.get(citation.id);
    requireValid(source && citation.documentId === source.documentId &&
      citation.location === source.location && citation.exactExcerpt === source.exactExcerpt,
    `${label} contain an unknown or changed source passage.`);
  }
  return new Set(citations.map((citation) => citation.id));
}

function checkReferences(ids: string[], catalog: Set<string>, label: string) {
  unique(ids, label);
  requireValid(ids.every((id) => catalog.has(id)), `${label} reference an unknown citation.`);
}

function conditionIds(node: PolicyNode, ids = new Set<string>(), conditions = new Set<string>()): Set<string> {
  requireValid(!ids.has(node.id), "Policy nodes contain duplicate IDs.");
  ids.add(node.id);
  if (node.type === "condition") conditions.add(node.id);
  else for (const child of node.children) conditionIds(child, ids, conditions);
  return conditions;
}

function satisfies(node: PolicyNode, established: Set<string>): boolean {
  if (node.type === "condition") return established.has(node.id);
  return node.type === "all"
    ? node.children.every((child) => satisfies(child, established))
    : node.children.some((child) => satisfies(child, established));
}

function checkPolicyReferences(node: PolicyNode, catalog: Set<string>) {
  checkReferences(node.citationIds, catalog, "Policy node citations");
  if (node.type !== "condition") {
    for (const child of node.children) checkPolicyReferences(child, catalog);
  }
}

/** Drafts may be edited freely; generated results and approval must resolve every marker. */
export function validateLetterCitations(body: string, caseCitations: Citation[], policyCitations: Citation[], subject: "letter" | "message" | "argument summary" | "argument statement" = "letter"): void {
  const evidenceIds = new Set(caseCitations.map((citation) => citation.id));
  const policyIds = new Set(policyCitations.map((citation) => citation.id));
  try {
    for (const target of collectLetterCitations(body)) {
      const catalog = target.namespace === "case" ? evidenceIds : policyIds;
      requireValid(catalog.has(target.id), `The ${subject} contains a citation outside its saved catalog.`);
    }
  } catch (error) {
    if (error instanceof CitationTargetError) throw new AppealValidationError(error.message.replace(/^The letter/u, `The ${subject}`));
    throw error;
  }
}

function validatePolicySummary(summary: string, citations: Set<string>) {
  requireValid(summary.trim().length > 0, "The Policy summary must contain a rule explanation.");
  try {
    const references = collectLetterCitations(summary);
    requireValid(references.length > 0, "The Policy summary must include at least one Policy citation.");
    requireValid(references.every((reference) => reference.namespace === "policy"),
      "The Policy summary can only reference Policy citations.");
    requireValid(references.every((reference) => citations.has(reference.id)),
      "The Policy summary contains a citation outside its saved catalog.");
  } catch (error) {
    if (error instanceof CitationTargetError) throw new AppealValidationError("The Policy summary contains a malformed citation link.");
    throw error;
  }
}

export function validateAnalysisResult(value: unknown, input: AnalysisInput): AnalysisResult {
  const parsed = analysisResultSchema.safeParse(value);
  if (!parsed.success) throw new AppealValidationError("The analysis did not match the required result format.");
  const result = parsed.data;
  const passages = buildSourceCatalog(input.documents);
  const policySources = new Map(passages.map((passage) => {
    const citation = citationFor(passage, "policy");
    return [citation.id, citation];
  }));
  const caseSources = new Map(passages.map((passage) => {
    const citation = citationFor(passage, "case");
    return [citation.id, citation];
  }));
  const evidenceIds = checkCitations(result.citations, caseSources, "Case citations");
  let policyIds = new Set<string>();
  let conditions = new Set<string>();
  const policy = result.policy;
  if (policy) {
    const reusingPolicy = !!input.policy && !input.rebuildPolicy;
    requireValid(policy.id === input.policyId, "The analysis used a different Policy ID.");
    if (input.policy && reusingPolicy) {
      requireValid(JSON.stringify(policy) === JSON.stringify(policyDefinition(input.policy)),
        "The analysis changed the saved Policy. Rebuild the Policy explicitly to change it.");
    }
    unique(policy.sourceDocumentIds, "Policy source documents");
    const documentIds = new Set(input.documents.map((document) => document.id));
    requireValid(policy.sourceDocumentIds.every((id) => documentIds.has(id)),
      "The Policy references a document outside this source snapshot.");
    policyIds = checkCitations(policy.citations, policySources, "Policy citations");
    requireValid(policy.summary !== null || reusingPolicy, "A new or rebuilt Policy requires a cited summary.");
    if (policy.summary !== null) validatePolicySummary(policy.summary, policyIds);
    requireValid(policy.citations.every((citation) => policy.sourceDocumentIds.includes(citation.documentId)),
      "A Policy citation is missing its source document relation.");
    checkReferences(policy.citationIds, policyIds, "Policy identity citations");
    conditions = conditionIds(policy.tree);
    checkPolicyReferences(policy.tree, policyIds);
  } else {
    requireValid(result.assessment === "unclear" && result.policyPaths.length === 0,
      "An analysis without an applicable Policy must be unclear and have no affirmative paths.");
  }

  unique(result.policyPaths.map((path) => path.id), "Policy paths");
  const combinations = new Set<string>();
  for (const path of result.policyPaths) {
    requireValid(policy && path.policyId === policy.id, "A path references a different Policy.");
    validateLetterCitations(path.summary, result.citations, policy.citations, "argument summary");
    unique(path.blocks.map((block) => block.conditionId), "Path blocks");
    const established = new Set(path.blocks.map((block) => block.conditionId));
    requireValid([...established].every((id) => conditions.has(id)), "A path references an unknown Policy condition.");
    for (const block of path.blocks) {
      checkReferences(block.evidenceCitationIds, evidenceIds, "Path evidence");
      validateLetterCitations(block.statement, result.citations, policy.citations, "argument statement");
    }
    requireValid(satisfies(policy.tree, established),
      "An affirmative path does not satisfy the Policy's required all/any branches.");
    const combination = [...established].sort().join("\0");
    requireValid(!combinations.has(combination), "The analysis repeats an affirmative path.");
    combinations.add(combination);
  }
  requireValid((result.assessment === "supported") === (result.policyPaths.length > 0),
    "The overall assessment disagrees with the affirmative paths.");

  if (result.outputType === "information_request") {
    requireValid(!input.createAppealAnywayFromRunId,
      "Create Appeal Anyway must produce an appeal, while keeping missing information explicit.");
    requireValid(result.assessment === "unclear" && result.policyPaths.length === 0 && result.letter === null,
      "An information request must be unclear, have no affirmative paths, and contain no letter.");
    validateLetterCitations(result.message, result.citations, policy?.citations ?? [], "message");
  } else {
    requireValid(result.letter !== null, "An appeal output must contain a letter.");
    requireValid(result.assessment !== "unclear" || !!input.createAppealAnywayFromRunId,
      "Missing information must produce an information request instead of a letter unless Create Appeal Anyway was requested.");
    validateLetterCitations(result.letter, result.citations, policy?.citations ?? []);
  }
  const letterNamespaces = new Set(collectLetterCitations(result.letter ?? "").map((target) => target.namespace));
  requireValid(result.assessment !== "supported" || (letterNamespaces.has("case") && letterNamespaces.has("policy")),
    "A supported letter needs both case-evidence and Policy citation links.");
  return result;
}
