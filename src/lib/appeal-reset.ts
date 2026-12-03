import type { PrismaClient } from "../generated/prisma/client.ts";
import { restoreSyntheticDocuments, sampleCaseId } from "./appeal-seed.ts";

export async function reseedCases(db: PrismaClient): Promise<void> {
  await db.$transaction(async (transaction) => {
    const cases = await transaction.case.findMany({ select: { id: true }, orderBy: { id: "asc" } });
    // Take the same locks as chat writes before locking case rows, so a chat
    // deletion waiting to update its case cannot deadlock with this reset.
    await transaction.$queryRaw`SELECT pg_advisory_xact_lock(1)::text`;
    for (const record of cases) {
      await transaction.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${record.id}, 0))::text`;
    }
    await transaction.$queryRaw`SELECT id FROM "Case" ORDER BY id FOR UPDATE`;

    if (cases.some(({ id }) => id === sampleCaseId)) await restoreSyntheticDocuments(transaction);

    await transaction.case.updateMany({ data: {
      currentPolicyId: null, latestRunId: null, chatVersion: { increment: 1 },
    } });
    await transaction.draft.updateMany({ data: {
      body: "", runId: null, approvedVersionId: null, revision: { increment: 1 },
    } });
    await transaction.draft.createMany({
      data: cases.map((record) => ({ caseId: record.id })), skipDuplicates: true,
    });
    await transaction.chatState.upsert({
      where: { id: 1 }, create: { id: 1, version: 1 }, update: { version: { increment: 1 } },
    });
    await transaction.message.deleteMany({});

    // Runs and archived versions reference one another. Detach the optional
    // lineage before deleting either side of those restricted relations.
    await transaction.run.updateMany({ data: { previousRunId: null, inputVersionId: null } });
    await transaction.archivedVersion.deleteMany({});
    await transaction.run.deleteMany({});
    await transaction.policy.deleteMany({});
  });
}
