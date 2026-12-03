import { z } from "zod";

export const documentFormatSchema = z.enum(["json", "markdown", "text"]);
export type DocumentFormat = z.infer<typeof documentFormatSchema>;

export const citationSchema = z.object({
  id: z.string().min(1),
  documentId: z.string().min(1),
  location: z.string().min(1),
  exactExcerpt: z.string().min(1),
}).strict();
export type Citation = z.infer<typeof citationSchema>;

export type PolicyNode = {
  id: string;
  type: "condition";
  description: string;
  citationIds: string[];
} | {
  id: string;
  type: "all" | "any";
  description: string;
  citationIds: string[];
  children: PolicyNode[];
};

export const policyNodeSchema: z.ZodType<PolicyNode> = z.lazy(() => z.union([
  z.object({
    id: z.string().min(1), type: z.literal("condition"),
    description: z.string().min(1), citationIds: z.array(z.string().min(1)).min(1),
  }).strict(),
  z.object({
    id: z.string().min(1), type: z.enum(["all", "any"]),
    description: z.string().min(1), citationIds: z.array(z.string().min(1)).min(1),
    children: z.array(policyNodeSchema).min(1),
  }).strict(),
]));

export const policySchema = z.object({
  id: z.string().min(1),
  scope: z.string().min(1),
  summary: z.string().min(1).nullable(),
  sourceDocumentIds: z.array(z.string().min(1)).min(1),
  citationIds: z.array(z.string().min(1)).min(1),
  tree: policyNodeSchema,
  citations: z.array(citationSchema).min(1),
}).strict();
export type Policy = z.infer<typeof policySchema>;

export const policyPathSchema = z.object({
  id: z.string().min(1),
  policyId: z.string().min(1),
  summary: z.string().min(1),
  blocks: z.array(z.object({
    conditionId: z.string().min(1),
    statement: z.string().min(1),
    evidenceCitationIds: z.array(z.string().min(1)).min(1),
  }).strict()).min(1),
}).strict();
export type PolicyPath = z.infer<typeof policyPathSchema>;

export const assessmentSchema = z.enum(["supported", "not_supported", "unclear"]);
export type Assessment = z.infer<typeof assessmentSchema>;
export const outputTypeSchema = z.enum(["appeal", "information_request"]);
export type OutputType = z.infer<typeof outputTypeSchema>;

const analysisResultBaseSchema = z.object({
  policy: policySchema.nullable(),
  citations: z.array(citationSchema),
}).strict();

/** Completed application results keep the two output shapes distinct. */
export const analysisResultSchema = z.discriminatedUnion("outputType", [
  analysisResultBaseSchema.extend({
    outputType: z.literal("appeal"),
    policyPaths: z.array(policyPathSchema),
    assessment: z.enum(["supported", "unclear"]),
    message: z.null(),
    letter: z.string().min(1).max(150_000),
  }).strict(),
  analysisResultBaseSchema.extend({
    outputType: z.literal("information_request"),
    policyPaths: z.array(policyPathSchema).max(0),
    assessment: z.literal("unclear"),
    message: z.string().min(1).max(150_000),
    letter: z.null(),
  }).strict(),
]);
export type AnalysisResult = z.infer<typeof analysisResultSchema>;

export type SourceDocument = {
  id: string; caseId: string; name: string; format: DocumentFormat;
  content: string; contentHash: string; provenance: string;
  active: boolean; replacesId: string | null; createdAt: string;
};
export type StoredPolicy = Policy & { model: string; promptVersion: string; createdAt: string };
export function policyDefinition(policy: Policy): Policy {
  return {
    id: policy.id, scope: policy.scope, summary: policy.summary, sourceDocumentIds: policy.sourceDocumentIds,
    citationIds: policy.citationIds, tree: policy.tree, citations: policy.citations,
  };
}
export type StoredRun = {
  id: string; caseId: string; requestId: string; policyId: string | null;
  sourceDocumentIds: string[]; previousRunId: string | null; inputVersionId: string | null;
  outputType: OutputType; policyPaths: PolicyPath[]; citations: Citation[]; assessment: Assessment;
  message: string | null; model: string; promptVersion: string; createdAt: string;
};
export type AppealCase = {
  id: string; title: string; currentPolicyId: string | null; latestRunId: string | null;
  activeDocumentIds: string[]; createdAt: string; updatedAt: string;
};
export type WorkingDraft = {
  caseId: string; body: string; runId: string | null; revision: number;
  approvedVersionId: string | null; updatedAt: string;
};
export const archiveKindSchema = z.enum(["generated", "manual", "pre_reanalysis", "approved", "information_request"]);
export type ArchiveKind = z.infer<typeof archiveKindSchema>;
export type ArchivedVersion = {
  id: string; caseId: string; name: string | null; body: string; runId: string | null;
  kind: ArchiveKind; createdAt: string; approvedAt: string | null;
};
export type CaseWorkspace = {
  case: AppealCase;
  /** Includes inactive/historical and reused-policy sources for citation resolution. */
  documents: SourceDocument[];
  policy: StoredPolicy | null;
  run: StoredRun | null;
  policies: StoredPolicy[];
  runs: StoredRun[];
  draft: WorkingDraft;
  versions: ArchivedVersion[];
};

export type AnalysisInput = {
  caseId: string; caseTitle: string; requestId: string;
  draftRevision: number; activeDocumentIds: string[];
  documents: SourceDocument[];
  policy: StoredPolicy | null;
  /** Existing ID when reusing; a server-generated ID when creating/rebuilding. */
  policyId: string;
  rebuildPolicy: boolean;
  previousRunId: string | null; inputVersionId: string | null;
  previousLetter: string;
  createAppealAnywayFromRunId: string | null;
  informationRequest: string | null;
};
export type AnalysisMetadata = { model: string; promptVersion: string };

export const documentInputSchema = z.object({
  name: z.string().trim().min(1).max(200),
  content: z.string().min(1).max(500_000),
  format: documentFormatSchema,
  replacesId: z.string().min(1).optional(),
}).strict();
export type DocumentInput = z.infer<typeof documentInputSchema>;
export const draftInputSchema = z.object({
  body: z.string().max(150_000), revision: z.number().int().nonnegative(),
}).strict();
export const revisionInputSchema = z.object({ revision: z.number().int().nonnegative() }).strict();
export const versionNameInputSchema = z.object({
  name: z.string().trim().max(120).transform((value) => value || null).nullable(),
}).strict();
export const restoreInputSchema = revisionInputSchema.extend({ versionId: z.string().min(1) }).strict();
export const analyzeInputSchema = revisionInputSchema.extend({
  requestId: z.string().uuid(), rebuildPolicy: z.boolean().default(false),
  createAppealAnywayFromRunId: z.string().min(1).optional(),
}).strict();
