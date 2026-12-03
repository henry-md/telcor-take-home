import { createHash, randomUUID } from "node:crypto";
import { db } from "@/lib/db";
import { Prisma } from "@/generated/prisma/client";
import {
  archiveKindSchema, assessmentSchema, citationSchema, documentFormatSchema, outputTypeSchema,
  policyDefinition, policyNodeSchema, policyPathSchema, policySchema,
  type AnalysisInput, type AnalysisMetadata, type AnalysisResult, type AppealCase,
  type ArchiveKind, type ArchivedVersion, type CaseWorkspace, type DocumentInput,
  type SourceDocument, type StoredPolicy, type StoredRun, type WorkingDraft,
} from "./appeal-types";
import { loadSyntheticDocuments, sampleCaseId, sampleCaseTitle } from "./appeal-seed";
import { AppealValidationError, validateAnalysisResult, validateLetterCitations } from "./appeal-validation";
import { collectUnusedHistory } from "./appeal-history";

type Transaction = Prisma.TransactionClient;
type StoreClient = Transaction | typeof db;
const relations = { documents: true } as const;

export class AppealStoreError extends Error {
  readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = "AppealStoreError";
    this.status = status;
  }
}

function json(value: unknown): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
}

export function contentHash(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  const sortedRight = [...right].sort();
  return left.length === right.length && [...left].sort().every((id, index) => id === sortedRight[index]);
}

function sourceDocument(row: Prisma.DocumentGetPayload<object>): SourceDocument {
  return { ...row, format: documentFormatSchema.parse(row.format), createdAt: row.createdAt.toISOString() };
}

function storedPolicy(row: Prisma.PolicyGetPayload<{ include: typeof relations }>): StoredPolicy {
  const policy = policySchema.parse({
    id: row.id, scope: row.scope, summary: row.summary,
    sourceDocumentIds: row.documents.map((document) => document.id),
    tree: policyNodeSchema.parse(row.tree), citationIds: row.citationIds, citations: row.citations,
  });
  return { ...policy, model: row.model, promptVersion: row.promptVersion, createdAt: row.createdAt.toISOString() };
}

function storedRun(row: Prisma.RunGetPayload<{ include: typeof relations }>): StoredRun {
  return {
    id: row.id, caseId: row.caseId, requestId: row.requestId, policyId: row.policyId,
    sourceDocumentIds: row.documents.map((document) => document.id),
    previousRunId: row.previousRunId, inputVersionId: row.inputVersionId,
    policyPaths: policyPathSchema.array().parse(row.policyPaths),
    citations: citationSchema.array().parse(row.citations),
    outputType: outputTypeSchema.parse(row.outputType), assessment: assessmentSchema.parse(row.assessment),
    message: row.outputType === "information_request" ? row.message : null,
    model: row.model, promptVersion: row.promptVersion, createdAt: row.createdAt.toISOString(),
  };
}

function workingDraft(row: Prisma.DraftGetPayload<object>): WorkingDraft {
  return { ...row, updatedAt: row.updatedAt.toISOString() };
}

function archivedVersion(row: Prisma.ArchivedVersionGetPayload<object>): ArchivedVersion {
  return {
    id: row.id, caseId: row.caseId, name: row.name, body: row.body, runId: row.runId,
    kind: archiveKindSchema.parse(row.kind),
    createdAt: row.createdAt.toISOString(), approvedAt: row.approvedAt?.toISOString() ?? null,
  };
}

function caseRecord(row: Prisma.CaseGetPayload<{ include: { documents: true } }>): AppealCase {
  return {
    id: row.id, title: row.title, currentPolicyId: row.currentPolicyId, latestRunId: row.latestRunId,
    activeDocumentIds: row.documents.filter((document) => document.active).map((document) => document.id),
    createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(),
  };
}

async function requireCase(client: StoreClient, caseId: string) {
  const record = await client.case.findUnique({ where: { id: caseId } });
  if (!record) throw new AppealStoreError("Case not found.", 404);
  return record;
}

async function lockCase(transaction: Transaction, caseId: string) {
  const rows = await transaction.$queryRaw<{ id: string }[]>`SELECT id FROM "Case" WHERE id = ${caseId} FOR UPDATE`;
  if (!rows.length) throw new AppealStoreError("Case not found.", 404);
}

async function requireDraft(transaction: Transaction, caseId: string, revision: number) {
  const draft = await transaction.draft.findUnique({ where: { caseId } });
  if (!draft) throw new AppealStoreError("The working letter is unavailable.", 404);
  if (draft.revision !== revision) {
    throw new AppealStoreError("The letter changed in another request. Reload the saved version before continuing.", 409);
  }
  return draft;
}

async function captureDraft(transaction: Transaction, draft: Prisma.DraftGetPayload<object>, kind: ArchiveKind, reuse = false) {
  if (!draft.body.trim()) return null;
  if (draft.runId) {
    const run = await transaction.run.findUnique({ where: { id: draft.runId }, select: { outputType: true } });
    if (run?.outputType === "information_request") {
      return transaction.archivedVersion.findFirst({
        where: { caseId: draft.caseId, runId: draft.runId, kind: "information_request", deletedAt: null },
        orderBy: { createdAt: "desc" },
      });
    }
  }
  if (reuse) {
    const existing = await transaction.archivedVersion.findFirst({
      where: { caseId: draft.caseId, body: draft.body, runId: draft.runId, deletedAt: null }, orderBy: { createdAt: "desc" },
    });
    if (existing) return existing;
  }
  return transaction.archivedVersion.create({
    data: { caseId: draft.caseId, body: draft.body, runId: draft.runId, kind },
  });
}

async function requireLetterDraft(transaction: Transaction, draft: Prisma.DraftGetPayload<object>) {
  if (!draft.runId) return;
  const run = await transaction.run.findUnique({ where: { id: draft.runId }, select: { outputType: true } });
  if (run?.outputType === "information_request") {
    throw new AppealStoreError("This output requests information. Create an appeal before editing or approving a letter.", 409);
  }
}

/** Idempotent example initialization, invoked by the explicit case-list request. */
export async function ensureSampleCase(): Promise<void> {
  const existing = await db.case.findUnique({ where: { id: sampleCaseId }, select: { id: true, title: true } });
  if (existing) {
    if (existing.title === "Hereditary cancer panel appeal") {
      await db.case.updateMany({ where: { id: sampleCaseId, title: existing.title }, data: { title: sampleCaseTitle } });
    }
    return;
  }
  const documents = await loadSyntheticDocuments();
  try {
    await db.case.create({ data: {
      id: sampleCaseId, title: sampleCaseTitle, draft: { create: {} },
      documents: { create: documents.map((document) => ({ ...document, contentHash: contentHash(document.content) })) },
    } });
  } catch (error) {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")) throw error;
  }
}

export async function listCases(): Promise<AppealCase[]> {
  await ensureSampleCase();
  const rows = await db.case.findMany({ include: { documents: true }, orderBy: { createdAt: "asc" } });
  return rows.map(caseRecord);
}

async function loadWorkspace(client: StoreClient, caseId: string): Promise<CaseWorkspace> {
  const record = await client.case.findUnique({ where: { id: caseId }, include: {
    documents: { orderBy: { createdAt: "asc" } }, draft: true,
    runs: { include: relations, orderBy: { createdAt: "desc" } },
    versions: { where: { deletedAt: null }, orderBy: { createdAt: "desc" } },
  } });
  if (!record || !record.draft) throw new AppealStoreError("Case not found.", 404);
  const policyIds = [...new Set([record.currentPolicyId, ...record.runs.map((run) => run.policyId)].filter((id): id is string => id !== null))];
  const policyRows = policyIds.length ? await client.policy.findMany({ where: { id: { in: policyIds } }, include: relations }) : [];
  const documents = new Map(record.documents.map((document) => [document.id, document]));
  for (const policy of policyRows) for (const document of policy.documents) documents.set(document.id, document);
  for (const run of record.runs) for (const document of run.documents) documents.set(document.id, document);
  const runs = record.runs.map(storedRun);
  const policies = policyRows.map(storedPolicy);
  return {
    case: caseRecord(record), documents: [...documents.values()].map(sourceDocument),
    policy: policies.find((policy) => policy.id === record.currentPolicyId) ?? null,
    run: runs.find((run) => run.id === record.latestRunId) ?? null,
    policies, runs, draft: workingDraft(record.draft), versions: record.versions.map(archivedVersion),
  };
}

export async function getWorkspace(caseId: string): Promise<CaseWorkspace> {
  return db.$transaction((transaction) => loadWorkspace(transaction, caseId), { isolationLevel: "RepeatableRead" });
}

export async function addDocument(caseId: string, input: DocumentInput): Promise<CaseWorkspace> {
  const provenance = "Uploaded document";
  if (input.format === "json") {
    try { JSON.parse(input.content); } catch { throw new AppealStoreError("The document is not valid JSON."); }
  }
  return db.$transaction(async (transaction) => {
    await lockCase(transaction, caseId);
    if (input.replacesId) {
      const prior = await transaction.document.findFirst({ where: { id: input.replacesId, caseId, active: true } });
      if (!prior) throw new AppealStoreError("The source to replace is no longer active.", 409);
      if (prior.contentHash === contentHash(input.content) && prior.format === input.format &&
        prior.name === input.name && prior.provenance === provenance) return loadWorkspace(transaction, caseId);
      await transaction.document.update({ where: { id: prior.id }, data: { active: false } });
    } else {
      const duplicate = await transaction.document.findFirst({ where: {
        caseId, active: true, name: input.name, provenance, contentHash: contentHash(input.content),
      } });
      if (duplicate) return loadWorkspace(transaction, caseId);
    }
    await transaction.document.create({ data: {
      caseId, name: input.name, content: input.content, format: input.format,
      contentHash: contentHash(input.content), provenance, replacesId: input.replacesId,
    } });
    await transaction.draft.update({ where: { caseId }, data: { approvedVersionId: null } });
    await transaction.case.update({ where: { id: caseId }, data: { updatedAt: new Date() } });
    return loadWorkspace(transaction, caseId);
  });
}

export async function removeDocument(caseId: string, documentId: string): Promise<CaseWorkspace> {
  return db.$transaction(async (transaction) => {
    await lockCase(transaction, caseId);
    const result = await transaction.document.updateMany({ where: { id: documentId, caseId, active: true }, data: { active: false } });
    if (!result.count) throw new AppealStoreError("Active document not found.", 404);
    await transaction.draft.update({ where: { caseId }, data: { approvedVersionId: null } });
    await transaction.case.update({ where: { id: caseId }, data: { updatedAt: new Date() } });
    return loadWorkspace(transaction, caseId);
  });
}

export async function saveDraft(caseId: string, body: string, revision: number): Promise<CaseWorkspace> {
  return db.$transaction(async (transaction) => {
    await lockCase(transaction, caseId);
    const draft = await requireDraft(transaction, caseId, revision);
    await requireLetterDraft(transaction, draft);
    if (draft.body === body) return loadWorkspace(transaction, caseId);
    await transaction.draft.update({ where: { caseId }, data: {
      body, revision: { increment: 1 }, approvedVersionId: null,
    } });
    if (draft.approvedVersionId) await collectUnusedHistory(transaction, caseId);
    return loadWorkspace(transaction, caseId);
  });
}

export async function archiveDraft(caseId: string, revision: number): Promise<CaseWorkspace> {
  return db.$transaction(async (transaction) => {
    await lockCase(transaction, caseId);
    const draft = await requireDraft(transaction, caseId, revision);
    await requireLetterDraft(transaction, draft);
    if (!await captureDraft(transaction, draft, "manual", true)) throw new AppealStoreError("Write a letter before archiving a version.");
    return loadWorkspace(transaction, caseId);
  });
}

export async function renameVersion(caseId: string, versionId: string, name: string | null): Promise<CaseWorkspace> {
  return db.$transaction(async (transaction) => {
    await lockCase(transaction, caseId);
    const result = await transaction.archivedVersion.updateMany({
      where: { id: versionId, caseId, deletedAt: null }, data: { name },
    });
    if (!result.count) throw new AppealStoreError("History entry not found.", 404);
    return loadWorkspace(transaction, caseId);
  });
}

export async function deleteVersion(caseId: string, versionId: string): Promise<CaseWorkspace> {
  return db.$transaction(async (transaction) => {
    await lockCase(transaction, caseId);
    const result = await transaction.archivedVersion.updateMany({
      where: { id: versionId, caseId, deletedAt: null }, data: { deletedAt: new Date() },
    });
    if (!result.count) throw new AppealStoreError("History entry not found.", 404);
    await collectUnusedHistory(transaction, caseId);
    return loadWorkspace(transaction, caseId);
  });
}

export async function restoreVersion(caseId: string, versionId: string, revision: number): Promise<CaseWorkspace> {
  return db.$transaction(async (transaction) => {
    await lockCase(transaction, caseId);
    const draft = await requireDraft(transaction, caseId, revision);
    const version = await transaction.archivedVersion.findFirst({ where: { id: versionId, caseId, deletedAt: null } });
    if (!version) throw new AppealStoreError("Archived version not found.", 404);
    const versionRun = version.runId ? await transaction.run.findUnique({ where: { id: version.runId }, select: { outputType: true } }) : null;
    if (version.kind === "information_request" || versionRun?.outputType === "information_request") {
      throw new AppealStoreError("An information request cannot be restored as a letter.", 409);
    }
    if (version.body === draft.body && version.runId === draft.runId) return loadWorkspace(transaction, caseId);
    await captureDraft(transaction, draft, "manual", true);
    await transaction.draft.update({ where: { caseId }, data: {
      body: version.body, runId: version.runId, revision: { increment: 1 }, approvedVersionId: null,
    } });
    await collectUnusedHistory(transaction, caseId);
    return loadWorkspace(transaction, caseId);
  });
}

export async function approveDraft(caseId: string, revision: number): Promise<CaseWorkspace> {
  return db.$transaction(async (transaction) => {
    await lockCase(transaction, caseId);
    const draft = await requireDraft(transaction, caseId, revision);
    await requireLetterDraft(transaction, draft);
    if (!draft.body.trim()) throw new AppealStoreError("Write a letter before approving a version.");
    if (!draft.runId) throw new AppealStoreError("Analyze this case before approving the letter.");
    const record = await requireCase(transaction, caseId);
    const run = await transaction.run.findUnique({ where: { id: draft.runId }, include: {
      documents: true, policy: { include: relations },
      previousRun: { include: { policy: { include: relations } } },
    } });
    if (!run || run.caseId !== caseId || record.currentPolicyId !== run.policyId) {
      throw new AppealStoreError("The letter uses an earlier Policy. Reanalyze before approving it.", 409);
    }
    const active = await transaction.document.findMany({ where: { caseId, active: true }, select: { id: true } });
    const savedSourceIds = new Set(run.documents.map((document) => document.id));
    const expectedSources = new Set(active.map((document) => document.id));
    for (const document of run.policy?.documents ?? []) expectedSources.add(document.id);
    // An unclear result can retain the previous Policy's sources as input context
    // without claiming that the Policy applies. Only retain sources actually read.
    for (const document of run.previousRun?.policy?.documents ?? []) {
      if (savedSourceIds.has(document.id)) expectedSources.add(document.id);
    }
    if (!sameIds([...savedSourceIds], [...expectedSources])) {
      throw new AppealStoreError("The source documents changed after this analysis. Reanalyze before approving the letter.", 409);
    }
    try {
      validateLetterCitations(draft.body,
        citationSchema.array().parse(run.citations),
        citationSchema.array().parse(run.policy?.citations ?? []));
    } catch (error) {
      if (!(error instanceof AppealValidationError)) throw error;
      throw new AppealStoreError("The letter contains a broken citation. Open its source and correct the reference before approving it.");
    }
    const version = await captureDraft(transaction, draft, "approved", true);
    if (!version) throw new AppealStoreError("The working letter is empty.");
    if (!version.approvedAt) await transaction.archivedVersion.update({ where: { id: version.id }, data: { approvedAt: new Date() } });
    await transaction.draft.update({ where: { caseId }, data: {
      approvedVersionId: version.id, revision: { increment: 1 },
    } });
    return loadWorkspace(transaction, caseId);
  });
}

export async function getCompletedAnalysis(caseId: string, requestId: string): Promise<CaseWorkspace | null> {
  const run = await db.run.findUnique({ where: { requestId }, select: { caseId: true } });
  if (!run) return null;
  if (run.caseId !== caseId) throw new AppealStoreError("That request belongs to another case.", 409);
  return getWorkspace(caseId);
}

export async function prepareAnalysis(caseId: string, revision: number, options: {
  requestId: string; rebuildPolicy?: boolean; createAppealAnywayFromRunId?: string;
}): Promise<AnalysisInput> {
  return db.$transaction(async (transaction) => {
    await lockCase(transaction, caseId);
    const record = await requireCase(transaction, caseId);
    const draft = await requireDraft(transaction, caseId, revision);
    const previousRun = draft.runId ? await transaction.run.findUnique({ where: { id: draft.runId } }) : null;
    if (options.createAppealAnywayFromRunId && (options.rebuildPolicy ||
      options.createAppealAnywayFromRunId !== record.latestRunId ||
      options.createAppealAnywayFromRunId !== draft.runId || previousRun?.caseId !== caseId ||
      previousRun.outputType !== "information_request")) {
      throw new AppealStoreError("Create Appeal Anyway is only available for the current information request.", 409);
    }
    const documents = await transaction.document.findMany({ where: { caseId, active: true }, orderBy: { id: "asc" } });
    if (!documents.length) throw new AppealStoreError("Add source documents before analyzing this case.");
    const policyRow = record.currentPolicyId ? await transaction.policy.findUnique({ where: { id: record.currentPolicyId }, include: relations }) : null;
    const allDocuments = new Map(documents.map((document) => [document.id, document]));
    if (policyRow && !options.rebuildPolicy) for (const document of policyRow.documents) allDocuments.set(document.id, document);
    const inputVersion = await captureDraft(transaction, draft, "pre_reanalysis", true);
    return {
      caseId, caseTitle: record.title, requestId: options.requestId, draftRevision: draft.revision,
      activeDocumentIds: documents.map((document) => document.id),
      documents: [...allDocuments.values()].map(sourceDocument),
      policy: policyRow ? storedPolicy(policyRow) : null,
      policyId: policyRow && !options.rebuildPolicy ? policyRow.id : randomUUID(),
      rebuildPolicy: options.rebuildPolicy ?? false,
      previousRunId: record.latestRunId, inputVersionId: inputVersion?.id ?? null,
      previousLetter: previousRun?.outputType === "information_request" ? "" : draft.body,
      createAppealAnywayFromRunId: options.createAppealAnywayFromRunId ?? null,
      informationRequest: previousRun?.outputType === "information_request" ? previousRun.message : null,
    };
  });
}

export async function commitAnalysis(input: AnalysisInput, output: AnalysisResult, metadata: AnalysisMetadata): Promise<CaseWorkspace> {
  const result = validateAnalysisResult(output, input);
  const body = result.outputType === "information_request" ? result.message : result.letter;
  if (body === null) throw new AppealStoreError("An appeal output must contain a letter.");
  return db.$transaction(async (transaction) => {
    await lockCase(transaction, input.caseId);
    const existing = await transaction.run.findUnique({ where: { requestId: input.requestId } });
    if (existing) {
      if (existing.caseId !== input.caseId) throw new AppealStoreError("That request belongs to another case.", 409);
      return loadWorkspace(transaction, input.caseId);
    }
    const record = await requireCase(transaction, input.caseId);
    const draft = await requireDraft(transaction, input.caseId, input.draftRevision);
    if (input.createAppealAnywayFromRunId &&
      (record.latestRunId !== input.createAppealAnywayFromRunId || draft.runId !== input.createAppealAnywayFromRunId)) {
      throw new AppealStoreError("This information request is no longer current. Open the current output before creating an appeal.", 409);
    }
    if (input.inputVersionId && !await transaction.archivedVersion.findFirst({ where: {
      id: input.inputVersionId, caseId: input.caseId, deletedAt: null,
    }, select: { id: true } })) {
      throw new AppealStoreError("The input history entry was deleted during analysis. The saved letter was kept; analyze again.", 409);
    }
    const active = await transaction.document.findMany({ where: { caseId: input.caseId, active: true }, select: { id: true } });
    if (!sameIds(active.map((document) => document.id), input.activeDocumentIds) || record.currentPolicyId !== (input.policy?.id ?? null)) {
      throw new AppealStoreError("The case inputs changed during analysis. The saved letter was kept; analyze the updated documents again.", 409);
    }
    if (result.policy) {
      if (input.policy && !input.rebuildPolicy) {
        if (JSON.stringify(policyDefinition(result.policy)) !== JSON.stringify(policyDefinition(input.policy))) {
          throw new AppealStoreError("Reanalysis cannot modify an existing Policy. Rebuild it explicitly.", 409);
        }
      } else {
        if (result.policy.id !== input.policyId) throw new AppealStoreError("The new Policy ID does not match this analysis.");
        await transaction.policy.create({ data: {
          id: result.policy.id, scope: result.policy.scope, summary: result.policy.summary, tree: json(result.policy.tree),
          citationIds: json(result.policy.citationIds), citations: json(result.policy.citations),
          model: metadata.model, promptVersion: metadata.promptVersion,
          documents: { connect: result.policy.sourceDocumentIds.map((id) => ({ id })) },
        } });
      }
    }
    const run = await transaction.run.create({ data: {
      caseId: input.caseId, requestId: input.requestId, policyId: result.policy?.id,
      previousRunId: input.previousRunId, inputVersionId: input.inputVersionId,
      policyPaths: json(result.policyPaths), citations: json(result.citations),
      outputType: result.outputType, assessment: result.assessment, message: result.message ?? "",
      model: metadata.model, promptVersion: metadata.promptVersion,
      documents: { connect: input.documents.map((document) => ({ id: document.id })) },
    } });
    await transaction.archivedVersion.create({ data: {
      caseId: input.caseId, body, runId: run.id,
      kind: result.outputType === "information_request" ? "information_request" : "generated",
    } });
    await transaction.draft.update({ where: { caseId: input.caseId }, data: {
      body, runId: run.id, revision: draft.revision + 1, approvedVersionId: null,
    } });
    await transaction.case.update({ where: { id: input.caseId }, data: {
      currentPolicyId: result.policy?.id ?? null, latestRunId: run.id,
    } });
    await collectUnusedHistory(transaction, input.caseId);
    return loadWorkspace(transaction, input.caseId);
  });
}
