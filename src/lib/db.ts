import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/generated/prisma/client";
import { developmentDatabase, type DevDatabaseCache } from "./dev-db-cache.ts";

const globalForPrisma = globalThis as unknown as {
  prisma?: PrismaClient;
  prismaCache?: DevDatabaseCache<PrismaClient>;
};

const connection = {
  connectionString: process.env.DATABASE_URL,
  max: 5,
  connectionTimeoutMillis: 10_000,
};
const transactionOptions = { maxWait: 10_000, timeout: 30_000 };

function createDatabase() {
  return new PrismaClient({ adapter: new PrismaPg(connection), transactionOptions });
}

function developmentClient() {
  // Adopt the old cache once so its superseded pool is also disconnected.
  const cache = globalForPrisma.prismaCache ??= { client: globalForPrisma.prisma };
  delete globalForPrisma.prisma;
  // Regeneration exports a new constructor containing the complete generated schema.
  // Plain application edits keep that constructor and reuse the connection pool.
  return developmentDatabase(cache, [PrismaClient, PrismaPg, JSON.stringify(connection), JSON.stringify(transactionOptions)], createDatabase);
}

export const db = process.env.NODE_ENV === "production" ? createDatabase() : developmentClient();
