import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { Prisma } from "../generated/prisma/client.ts";
import type { DocumentFormat } from "./appeal-types";

export const sampleCaseId = "synthetic-appeal-case";
export const sampleCaseTitle = "Maria L. Santos";
const source = "Synthetic packet · sunjaymouli/fde-appeal-letter-assistant@1c2e9e6818faf7289f71cee24da24d988bef3996";
const sampleFiles = [
  "claim.json", "denial.json", "requisition.json", "clinical-document.json",
  "pathology-report.json", "policy.md",
] as const;

export function contentHash(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

/** Fixtures initialize one example case; application readers accept arbitrary documents. */
export async function loadSyntheticDocuments() {
  return Promise.all(sampleFiles.map(async (name) => {
    const content = await readFile(path.join(process.cwd(), "data", "synthetic", name), "utf8");
    return {
      id: `synthetic-${name.replace(/\./g, "-")}`,
      name,
      format: (name.endsWith(".json") ? "json" : "markdown") as DocumentFormat,
      content,
      contentHash: contentHash(content),
      provenance: source,
    };
  }));
}

export async function restoreSyntheticDocuments(transaction: Prisma.TransactionClient): Promise<void> {
  const documents = await loadSyntheticDocuments();
  await transaction.document.createMany({
    data: documents.map((document) => ({ ...document, caseId: sampleCaseId })),
    skipDuplicates: true,
  });
  await transaction.document.updateMany({
    where: { caseId: sampleCaseId, active: false, id: { in: documents.map(({ id }) => id) } },
    data: { active: true },
  });
}
