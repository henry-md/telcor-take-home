import type { Prisma } from "../generated/prisma/client.ts";

type HistoryRun = {
  id: string; policyId: string | null; previousRunId: string | null;
  inputVersionId: string | null; sourceDocumentIds: string[];
};
type HistoryVersion = { id: string; runId: string | null; deleted: boolean };
type HistoryPolicy = { id: string; sourceDocumentIds: string[] };

export function historyCasePointers(
  record: { latestRunId: string | null; currentPolicyId: string | null },
  draftRunId: string | null,
  runs: Pick<HistoryRun, "id" | "policyId">[],
  versions: HistoryVersion[],
) {
  if (!record.latestRunId || record.latestRunId === draftRunId ||
    versions.some((version) => !version.deleted && version.runId === record.latestRunId)) return null;
  // After restoring an older letter, a later analysis is only a case cache once
  // its final history entry is removed. Follow the surviving working draft.
  return { latestRunId: draftRunId, currentPolicyId: runs.find((run) => run.id === draftRunId)?.policyId ?? null };
}

export function planHistoryCleanup(input: {
  runs: HistoryRun[]; versions: HistoryVersion[]; policies: HistoryPolicy[];
  rootRunIds: string[]; rootVersionIds: string[];
}) {
  const runs = new Map(input.runs.map((run) => [run.id, run]));
  const policies = new Map(input.policies.map((policy) => [policy.id, policy]));
  const keptVersions = new Set(input.rootVersionIds);
  const keptRuns = new Set(input.rootRunIds);
  for (const version of input.versions) {
    if (!version.deleted) keptVersions.add(version.id);
    if (keptVersions.has(version.id) && version.runId) keptRuns.add(version.runId);
  }
  // Unclear runs can retain an earlier Policy's sources without adopting it.
  // Approval still needs that immediate Policy context; older editing lineage
  // does not otherwise keep deleted letters and analyses alive.
  for (const id of keptRuns) {
    const run = runs.get(id);
    const previous = run?.previousRunId ? runs.get(run.previousRunId) : undefined;
    if (!run?.policyId && previous?.policyId &&
      policies.get(previous.policyId)?.sourceDocumentIds.some((source) => run?.sourceDocumentIds.includes(source))) {
      keptRuns.add(previous.id);
    }
  }
  return {
    runIds: input.runs.filter((run) => !keptRuns.has(run.id)).map((run) => run.id),
    versionIds: input.versions.filter((version) => version.deleted && !keptVersions.has(version.id)).map((version) => version.id),
  };
}

/** Called under the case write lock; all foreign-reference checks remain global. */
export async function collectUnusedHistory(transaction: Prisma.TransactionClient, caseId: string) {
  const [runs, versions, policies, record, draft] = await Promise.all([
    transaction.run.findMany({ where: { caseId }, include: { documents: { select: { id: true } } } }),
    transaction.archivedVersion.findMany({ where: { caseId } }),
    transaction.policy.findMany({ where: { OR: [
      { runs: { some: { caseId } } }, { documents: { some: { caseId } } }, { currentFor: { some: { id: caseId } } },
    ] }, include: { documents: { select: { id: true } } } }),
    transaction.case.findUnique({ where: { id: caseId }, select: { latestRunId: true, currentPolicyId: true } }),
    transaction.draft.findUnique({ where: { caseId }, select: { runId: true } }),
  ]);
  if (record && draft) {
    const pointers = historyCasePointers(record, draft.runId, runs,
      versions.map((version) => ({ ...version, deleted: version.deletedAt !== null })));
    if (pointers) await transaction.case.update({ where: { id: caseId }, data: pointers });
  }
  const runIds = runs.map((run) => run.id);
  const versionIds = versions.map((version) => version.id);
  const [cases, drafts, externalRuns] = await Promise.all([
    transaction.case.findMany({ where: { latestRunId: { in: runIds } }, select: { latestRunId: true } }),
    transaction.draft.findMany({ where: { OR: [
      { runId: { in: runIds } }, { approvedVersionId: { in: versionIds } },
    ] }, select: { runId: true, approvedVersionId: true } }),
    transaction.run.findMany({ where: { caseId: { not: caseId }, OR: [
      { previousRunId: { in: runIds } }, { inputVersionId: { in: versionIds } },
    ] }, select: { previousRunId: true, inputVersionId: true } }),
  ]);
  const present = (id: string | null): id is string => id !== null;
  const plan = planHistoryCleanup({
    runs: runs.map((run) => ({ ...run, sourceDocumentIds: run.documents.map((source) => source.id) })),
    versions: versions.map((version) => ({ ...version, deleted: version.deletedAt !== null })),
    policies: policies.map((policy) => ({ ...policy, sourceDocumentIds: policy.documents.map((source) => source.id) })),
    rootRunIds: [...cases.map((record) => record.latestRunId), ...drafts.map((draft) => draft.runId),
      ...externalRuns.map((run) => run.previousRunId)].filter(present),
    rootVersionIds: [...drafts.map((draft) => draft.approvedVersionId),
      ...externalRuns.map((run) => run.inputVersionId)].filter(present),
  });
  if (plan.versionIds.length) {
    await transaction.run.updateMany({ where: { caseId, inputVersionId: { in: plan.versionIds } }, data: { inputVersionId: null } });
    await transaction.archivedVersion.deleteMany({ where: {
      caseId, id: { in: plan.versionIds }, deletedAt: { not: null }, inputForRuns: { none: {} }, approvedDrafts: { none: {} },
    } });
  }
  if (plan.runIds.length) {
    await transaction.run.updateMany({ where: { caseId, previousRunId: { in: plan.runIds } }, data: { previousRunId: null } });
    await transaction.run.deleteMany({ where: {
      caseId, id: { in: plan.runIds }, versions: { none: {} }, drafts: { none: {} },
      latestFor: { none: {} }, subsequentRuns: { none: {} },
    } });
  }
  if (policies.length) await transaction.policy.deleteMany({ where: {
    id: { in: policies.map((policy) => policy.id) }, runs: { none: {} }, currentFor: { none: {} },
  } });
  const unusedSources = await transaction.document.findMany({ where: {
    caseId, active: false, runs: { none: {} }, policies: { none: {} },
  }, select: { id: true } });
  if (unusedSources.length) {
    const ids = unusedSources.map((source) => source.id);
    // Replacement pointers are editing lineage. Retained citations keep their
    // original documents through Run/Policy relations, independently of it.
    await transaction.document.updateMany({ where: { caseId, replacesId: { in: ids } }, data: { replacesId: null } });
    await transaction.document.deleteMany({ where: {
      caseId, id: { in: ids }, active: false, runs: { none: {} }, policies: { none: {} }, replacements: { none: {} },
    } });
  }
}
