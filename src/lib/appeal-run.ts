import { generateText, isStepCount, Output, type LanguageModel, type ModelMessage } from "ai";
import { openai } from "@ai-sdk/openai";
import { z } from "zod";
import {
  policyDefinition, policySchema, policyPathSchema,
  type AnalysisInput, type AnalysisMetadata, type AnalysisResult, type PolicyNode,
} from "./appeal-types.ts";
import { APPEAL_PROMPT_VERSION, appealInstructions } from "./appeal-prompt.ts";
import { buildSourceCatalog, citationFor, createAppealTools, type SourcePassage } from "./appeal-tools.ts";
import { AppealValidationError, validateAnalysisResult } from "./appeal-validation.ts";
import { collectLetterCitations } from "./appeal-citations.ts";
import { CitationTargetError } from "./appeal-citation-target.ts";

const policyOutlineSchema = policySchema.omit({ id: true, sourceDocumentIds: true, citations: true }).extend({
  summary: z.string().min(1),
});
const pathOutlineSchema = policyPathSchema.omit({ policyId: true });

const informationRequestOutcomeSchema = z.object({
  type: z.literal("information_request"),
  message: z.string().min(1).max(150_000),
}).strict();

function modelResultSchema(
  policy: z.ZodType<z.infer<typeof policyOutlineSchema> | null>,
  path: z.ZodType<z.infer<typeof pathOutlineSchema>>,
  createAppealAnyway = false,
) {
  const appealOutcomeSchema = z.object({
    type: z.literal("appeal"),
    summary: z.string().min(1),
    policyPaths: z.array(path).min(createAppealAnyway ? 0 : 1),
    letter: z.string().min(1).max(150_000),
  }).strict();
  return z.object({
    policy,
    // Literal tags make these branches mutually exclusive. z.union emits the
    // nested anyOf supported by OpenAI; z.discriminatedUnion emits oneOf.
    outcome: createAppealAnyway ? appealOutcomeSchema
      : z.union([appealOutcomeSchema, informationRequestOutcomeSchema]),
  }).strict();
}

// Citation bodies, assessment, and Policy identity come from application code.
export const modelAnalysisSchema = modelResultSchema(policyOutlineSchema.nullable(), pathOutlineSchema);
export type ModelAnalysis = z.infer<typeof modelAnalysisSchema>;

/** Small packets can expose the allowed references directly in the provider schema. */
export function scopedModelAnalysisSchema(input: AnalysisInput, passages: readonly SourcePassage[]) {
  const policyIds = input.policy && !input.rebuildPolicy
    ? input.policy.citations.map((citation) => citation.id)
    : passages.map((passage) => passage.policyCitationId);
  const evidenceIds = passages.map((passage) => passage.evidenceCitationId);
  // Repeated enum definitions count toward provider schema limits. Larger packets
  // still use exact runtime validation and the same bounded correction path.
  const createAppealAnyway = !!input.createAppealAnywayFromRunId;
  if (!policyIds.length || !evidenceIds.length || 3 * policyIds.length + evidenceIds.length > 950) {
    return modelResultSchema(input.policy && !input.rebuildPolicy ? z.null() : policyOutlineSchema.nullable(),
      pathOutlineSchema, createAppealAnyway);
  }
  const policyReferences = z.array(z.enum(policyIds as [string, ...string[]])).min(1);
  const evidenceReferences = z.array(z.enum(evidenceIds as [string, ...string[]])).min(1);
  const nodeSchema: z.ZodType<PolicyNode> = z.lazy(() => z.union([
    z.object({ id: z.string().min(1), type: z.literal("condition"), description: z.string().min(1), citationIds: policyReferences }).strict(),
    z.object({
      id: z.string().min(1), type: z.enum(["all", "any"]), description: z.string().min(1),
      citationIds: policyReferences, children: z.array(nodeSchema).min(1),
    }).strict(),
  ]));
  return modelResultSchema(
    input.policy && !input.rebuildPolicy ? z.null() : policyOutlineSchema.extend({ citationIds: policyReferences, tree: nodeSchema }).nullable(),
    pathOutlineSchema.extend({
      blocks: z.array(z.object({
        conditionId: z.string().min(1), statement: z.string().min(1), evidenceCitationIds: evidenceReferences,
      }).strict()).min(1),
    }),
    createAppealAnyway,
  );
}

export class AppealRunError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "AppealRunError";
  }
}

function collectPolicyCitations(node: PolicyNode): string[] {
  return [...node.citationIds, ...(node.type === "condition" ? [] : node.children.flatMap(collectPolicyCitations))];
}

function letterCitationIds(letter: string, namespace: "case" | "policy"): string[] {
  try {
    return collectLetterCitations(letter).filter((target) => target.namespace === namespace).map((target) => target.id);
  } catch (error) {
    if (error instanceof CitationTargetError) throw new AppealValidationError(error.message);
    throw error;
  }
}

/** Keep the declared role; substitute only its issued paired ID for the same source passage. */
export function normalizeLetterCitationNamespaces(letter: string, caseIds: Set<string>, policyIds: Set<string>): string {
  return letter.replace(/\]\(#(case|policy):([A-Za-z0-9_-]+)\)/gu, (marker, namespace: string, id: string) => {
    if (namespace === "case" && /^p_[0-9a-f]{24}$/u.test(id)) {
      const pairedId = `e_${id.slice(2)}`;
      if (caseIds.has(pairedId)) return `](#case:${pairedId})`;
    }
    if (namespace === "policy" && /^e_[0-9a-f]{24}$/u.test(id)) {
      const pairedId = `p_${id.slice(2)}`;
      if (policyIds.has(pairedId)) return `](#policy:${pairedId})`;
    }
    return marker;
  });
}

export function providerFailureDiagnostic(error: unknown): {
  name: string; statusCode?: number; causeName?: string; causeStatusCode?: number; finishReason?: string;
} {
  const record = error && typeof error === "object" ? error as Record<string, unknown> : {};
  const cause = record.cause && typeof record.cause === "object" ? record.cause as Record<string, unknown> : {};
  const safeName = (value: unknown) => typeof value === "string" && /^[A-Za-z0-9_.:-]{1,80}$/u.test(value) ? value : undefined;
  return {
    name: safeName(record.name) ?? "UnknownError",
    ...(typeof record.statusCode === "number" ? { statusCode: record.statusCode } : {}),
    ...(safeName(cause.name) ? { causeName: safeName(cause.name) } : {}),
    ...(typeof cause.statusCode === "number" ? { causeStatusCode: cause.statusCode } : {}),
    ...(safeName(record.finishReason) ? { finishReason: safeName(record.finishReason) } : {}),
  };
}

export function materializeAnalysis(
  value: ModelAnalysis,
  input: AnalysisInput,
  passages: readonly SourcePassage[],
): AnalysisResult {
  const parsed = modelResultSchema(policyOutlineSchema.nullable(), pathOutlineSchema,
    !!input.createAppealAnywayFromRunId).safeParse(value);
  if (!parsed.success) throw new AppealValidationError("The analysis did not match the required result format.");
  value = parsed.data;
  const outcome = value.outcome;
  const policyCatalog = new Map(passages.map((passage) => [passage.policyCitationId, citationFor(passage, "policy")]));
  const evidenceCatalog = new Map(passages.map((passage) => [passage.evidenceCitationId, citationFor(passage, "case")]));
  const savedPolicy = input.policy && !input.rebuildPolicy ? policyDefinition(input.policy) : null;
  const allowedPolicyIds = new Set(savedPolicy ? savedPolicy.citations.map((citation) => citation.id)
    : value.policy ? policyCatalog.keys() : []);
  const allowedCaseIds = new Set(evidenceCatalog.keys());
  const letter = outcome.type === "appeal" ? normalizeLetterCitationNamespaces(outcome.letter, allowedCaseIds, allowedPolicyIds) : null;
  const summary = normalizeLetterCitationNamespaces(outcome.type === "appeal" ? outcome.summary : outcome.message, allowedCaseIds, allowedPolicyIds);
  const policyPaths = outcome.type === "appeal" ? outcome.policyPaths.map((path) => ({
    ...path,
    summary: normalizeLetterCitationNamespaces(path.summary, allowedCaseIds, allowedPolicyIds),
    blocks: path.blocks.map((block) => ({
      ...block,
      statement: normalizeLetterCitationNamespaces(block.statement, allowedCaseIds, allowedPolicyIds),
    })),
  })) : [];
  const argumentTexts = policyPaths.flatMap((path) => [path.summary, ...path.blocks.map((block) => block.statement)]);
  function citations(ids: string[], catalog: typeof policyCatalog, namespace: "case" | "policy") {
    return [...new Set(ids)].map((id) => {
      const citation = catalog.get(id);
      if (!citation) throw new AppealValidationError("The analysis references an unknown source passage.", {
        code: "unknown_citation", namespace,
        referenceId: /^[A-Za-z0-9_:-]{1,80}$/u.test(id) ? id : "invalid-reference-format",
      });
      return citation;
    });
  }

  let policy = savedPolicy;
  if (policy && value.policy !== null) {
    throw new AppealValidationError("The analysis tried to replace the saved Policy without a rebuild.");
  }
  if (!policy && value.policy) {
    const policySummary = normalizeLetterCitationNamespaces(value.policy.summary, new Set<string>(), allowedPolicyIds);
    const selected = citations([
      ...value.policy.citationIds,
      ...collectPolicyCitations(value.policy.tree),
      ...letterCitationIds(policySummary, "policy"),
      ...letterCitationIds(letter ?? "", "policy"),
      ...letterCitationIds(summary, "policy"),
      ...argumentTexts.flatMap((body) => letterCitationIds(body, "policy")),
    ], policyCatalog, "policy");
    policy = {
      ...value.policy,
      id: input.policyId,
      summary: policySummary,
      sourceDocumentIds: [...new Set(selected.map((citation) => citation.documentId))],
      citations: selected,
    };
  }
  return validateAnalysisResult({
    outputType: outcome.type,
    assessment: policyPaths.length ? "supported" : "unclear",
    letter,
    summary,
    policy,
    policyPaths: policyPaths.map((path) => ({ ...path, policyId: input.policyId })),
    citations: citations([
      ...policyPaths.flatMap((path) => path.blocks.flatMap((block) => block.evidenceCitationIds)),
      ...letterCitationIds(letter ?? "", "case"),
      ...letterCitationIds(summary, "case"),
      ...argumentTexts.flatMap((body) => letterCitationIds(body, "case")),
    ], evidenceCatalog, "case"),
  }, input);
}

export function analysisPrompt(input: AnalysisInput, passages: readonly SourcePassage[]): string {
  const inline = passages.reduce((sum, passage) => sum + passage.exactExcerpt.length, 0) <= 100_000;
  return JSON.stringify({
    caseTitle: input.caseTitle,
    letterDate: new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date()),
    mode: input.policy && !input.rebuildPolicy ? "reuse_saved_policy" : "interpret_policy",
    outputRules: {
      result: input.createAppealAnywayFromRunId
        ? "The reviewer explicitly selected Create Appeal Anyway for the information request below. Return outcome:{type:appeal,summary,policyPaths,letter} with a full letter. policyPaths may be empty if the evidence still cannot support a complete argument. Preserve every material uncertainty and do not invent missing evidence or an affirmative path."
        : "Choose exactly one outcome. Use outcome:{type:appeal,summary,policyPaths,letter} when you recommend submitting an appeal and can establish at least one complete supported policy argument. Otherwise use outcome:{type:information_request,message}. Write message directly to the user, explaining what prevents a recommendation and what information or clarification would let you proceed. Explain missing, conflicting, ambiguous, or contrary evidence in your own prose without assigning a reason category. Do not include letter, policyPaths, summary, or assessment in an information-request outcome.",
      policy: input.policy && !input.rebuildPolicy
        ? "Return policy:null. The application will retain the saved Policy, including its summary, unchanged. Use its existing condition IDs and citation IDs. A legacy summary:null stays null until an explicit rebuild. If its scope does not apply, choose an information-request outcome explaining the scope mismatch unless Create Appeal Anyway was explicitly requested."
        : "Return a neutral Policy outline with a generic cited summary if applicable source policy exists, otherwise null. The summary explains the complete all/any rule and its qualifying alternatives without patient facts or conclusions. Use only #policy links in Policy.summary. The application assigns the Policy ID and derives its catalog from your citation ID references.",
      citations: "Use policyCitationId values on Policy nodes and evidenceCitationId values in path evidence. Use the matching namespace in letter links. Citation locations and excerpts are assigned by the application.",
      sourceCoverage: inline
        ? "The entire packet is included as exact source passages below. Review all passages."
        : "This packet is too large to inline. The source manifest and all sourceIds are below. Use readAllDocuments for full original contents or searchCaseEvidence/readSourcePassage for targeted reading before concluding. Do not assume an unread source has no relevant evidence.",
      fullDocumentAccess: "readAllDocuments returns all original unchanged documents in this snapshot, including reused Policy sources, with full JSON nesting or Markdown/text and each document's passage/citation anchors.",
    },
    savedPolicy: input.policy && !input.rebuildPolicy ? policyDefinition(input.policy) : null,
    documents: input.documents.map((document) => ({
      id: document.id, name: document.name, format: document.format, provenance: document.provenance,
      active: input.activeDocumentIds.includes(document.id),
    })),
    passages: passages.map((passage) => inline ? passage : ({
      sourceId: passage.sourceId, policyCitationId: passage.policyCitationId,
      evidenceCitationId: passage.evidenceCitationId, documentId: passage.documentId,
      location: passage.location,
    })),
    previousArchivedLetter: input.previousLetter || null,
    informationRequest: input.informationRequest ?? null,
    createAppealAnywayFromRunId: input.createAppealAnywayFromRunId ?? null,
    previousLetterRule: "Editing context only. Preserve wording only where facts and policy reasoning remain valid. Replace obsolete citation links with references from the current catalogs.",
  });
}

export async function analyzeAppeal(input: AnalysisInput, options: {
  signal?: AbortSignal;
  onProgress?: (message: string) => void;
  model?: LanguageModel;
  onValidationIssue?: (issue: { message: string; diagnostic?: AppealValidationError["diagnostic"] }) => void;
  onProviderError?: (diagnostic: ReturnType<typeof providerFailureDiagnostic>) => void;
} = {}): Promise<{ result: AnalysisResult; metadata: AnalysisMetadata }> {
  options.signal?.throwIfAborted();
  const passages = buildSourceCatalog(input.documents);
  if (!passages.length) throw new AppealRunError("Add a source document with readable text before analyzing.");
  options.onProgress?.("Reading case sources.");
  const modelId = process.env.OPENAI_ANALYSIS_MODEL || "gpt-6.2-sol";
  const messages: ModelMessage[] = [{ role: "user", content: analysisPrompt(input, passages) }];
  const deadline = Date.now() + 180_000;
  let remainingSteps = 10;
  try {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const stepBudget = attempt === 0 ? Math.max(1, remainingSteps - 2) : remainingSteps;
      const response = await generateText({
        model: options.model ?? openai(modelId),
        providerOptions: { openai: { store: false } },
        instructions: appealInstructions,
        messages,
        tools: createAppealTools(input.documents, passages, options),
        output: Output.object({ schema: scopedModelAnalysisSchema(input, passages) }),
        stopWhen: isStepCount(stepBudget),
        prepareStep({ stepNumber }) {
          if (stepNumber >= stepBudget - 1) return {
            toolChoice: "none",
            activeTools: [],
            instructions: `${appealInstructions}\nFinish now with the complete structured output using the sources already supplied. No further tool calls are available. Choose the information-request outcome if you cannot support a recommendation to appeal, unless Create Appeal Anyway was explicitly requested.`,
          };
        },
        maxOutputTokens: 16_000,
        maxRetries: 1,
        abortSignal: options.signal,
        timeout: Math.max(1, deadline - Date.now()),
        onStepStart() {
          options.signal?.throwIfAborted();
          options.onProgress?.("Checking policy and evidence.");
        },
      });
      remainingSteps -= response.steps.length;
      options.signal?.throwIfAborted();
      options.onProgress?.("Validating analysis.");
      try {
        const result = materializeAnalysis(response.output, input, passages);
        return {
          result,
          metadata: {
            model: typeof options.model === "object" ? options.model.modelId : modelId,
            promptVersion: APPEAL_PROMPT_VERSION,
          },
        };
      } catch (error) {
        if (!(error instanceof AppealValidationError)) throw error;
        options.onValidationIssue?.({ message: error.message, diagnostic: error.diagnostic });
        if (attempt > 0 || remainingSteps < 1 || Date.now() >= deadline) throw error;
        options.onProgress?.("Correcting analysis references.");
        messages.push({ role: "assistant", content: JSON.stringify(response.output) }, {
          role: "user",
          content: JSON.stringify({
            validationIssue: { message: error.message, diagnostic: error.diagnostic },
            correction: "Return the complete corrected result with exactly one outcome. Copy exact allowed citation IDs. sourceId values are tool handles, not citation IDs. Recheck the reasoning against the sources; never invent a clinical fact or add an unsupported positive block merely to pass validation. If the evidence cannot establish a complete affirmative path, choose outcome:{type:information_request,message} unless Create Appeal Anyway was explicitly requested; then choose the appeal outcome with an honest letter and no unsupported path. Explain the obstacle in prose without a missing-versus-conflicting category. Keep the saved Policy unchanged when reusing it.",
            allowedPolicyCitationIds: input.policy && !input.rebuildPolicy
              ? input.policy.citations.map((citation) => citation.id) : passages.map((passage) => passage.policyCitationId),
            allowedCaseCitationIds: passages.map((passage) => passage.evidenceCitationId),
          }),
        });
      }
    }
    throw new AppealRunError("The analysis did not produce a validated result. Your working letter has been kept.");
  } catch (error) {
    options.signal?.throwIfAborted();
    if (error instanceof AppealValidationError || error instanceof AppealRunError) throw error;
    options.onProviderError?.(providerFailureDiagnostic(error));
    throw new AppealRunError("The analysis could not finish. Your working letter has been kept. Please try again.", { cause: error });
  }
}
