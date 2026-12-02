import type { Prisma, PrismaClient } from "../generated/prisma/client.ts";

type Exchange = {
  content: string;
  requestId: string;
  answer: string;
  responseItems: Prisma.InputJsonValue;
};

type VersionStore = Pick<Prisma.TransactionClient, "chatState">;

export async function chatVersion(db: VersionStore): Promise<number> {
  const state = await db.chatState.findUniqueOrThrow({ where: { id: 1 }, select: { version: true } });
  return state.version;
}

export async function saveExchange(db: PrismaClient, version: number, exchange: Exchange): Promise<boolean> {
  return db.$transaction(async (transaction) => {
    await transaction.$queryRaw`SELECT pg_advisory_xact_lock(1)::text`;
    if (await chatVersion(transaction) !== version) return false;
    await transaction.message.create({
      data: { role: "user", content: exchange.content, requestId: exchange.requestId },
    });
    await transaction.message.create({
      data: { role: "assistant", content: exchange.answer, responseItems: exchange.responseItems },
    });
    return true;
  });
}

export async function clearChat(db: PrismaClient): Promise<void> {
  await db.$transaction(async (transaction) => {
    await transaction.$queryRaw`SELECT pg_advisory_xact_lock(1)::text`;
    await transaction.chatState.update({ where: { id: 1 }, data: { version: { increment: 1 } } });
    await transaction.message.deleteMany();
  });
}
