import type { Prisma, PrismaClient } from "../generated/prisma/client.ts";

type Exchange = {
  content: string;
  requestId: string;
  answer: string;
  responseItems: Prisma.InputJsonValue;
  caseId?: string;
};

type VersionStore = Pick<Prisma.TransactionClient, "chatState" | "case">;

export async function chatVersion(db: VersionStore, caseId?: string): Promise<number> {
  if (caseId) {
    const state = await db.case.findUniqueOrThrow({ where: { id: caseId }, select: { chatVersion: true } });
    return state.chatVersion;
  }
  const state = await db.chatState.findUniqueOrThrow({ where: { id: 1 }, select: { version: true } });
  return state.version;
}

export async function saveExchange(db: PrismaClient, version: number, exchange: Exchange): Promise<boolean> {
  return db.$transaction(async (transaction) => {
    await lockChat(transaction, exchange.caseId);
    if (await chatVersion(transaction, exchange.caseId) !== version) return false;
    await transaction.message.create({
      data: { role: "user", content: exchange.content, requestId: exchange.requestId, caseId: exchange.caseId ?? null },
    });
    await transaction.message.create({
      data: { role: "assistant", content: exchange.answer, responseItems: exchange.responseItems, caseId: exchange.caseId ?? null },
    });
    return true;
  });
}

async function lockChat(transaction: Prisma.TransactionClient, caseId?: string) {
  if (caseId) await transaction.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${caseId}, 0))::text`;
  else await transaction.$queryRaw`SELECT pg_advisory_xact_lock(1)::text`;
}

export async function clearChat(db: PrismaClient, caseId?: string): Promise<void> {
  await db.$transaction(async (transaction) => {
    await lockChat(transaction, caseId);
    if (caseId) await transaction.case.update({ where: { id: caseId }, data: { chatVersion: { increment: 1 } } });
    else await transaction.chatState.update({ where: { id: 1 }, data: { version: { increment: 1 } } });
    await transaction.message.deleteMany({ where: { caseId: caseId ?? null } });
  });
}
