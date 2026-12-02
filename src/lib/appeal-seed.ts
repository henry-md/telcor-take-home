import { readFile } from "node:fs/promises";
import path from "node:path";
import type { DocumentFormat } from "./appeal-types";

export const sampleCaseId = "synthetic-appeal-case";
export const sampleCaseTitle = "Maria L. Santos";
const source = "Synthetic packet · sunjaymouli/fde-appeal-letter-assistant@1c2e9e6818faf7289f71cee24da24d988bef3996";
const sampleFiles = [
  "claim.json", "denial.json", "requisition.json", "clinical-document.json",
  "pathology-report.json", "policy.md",
] as const;

/** Fixtures initialize one example case; application readers accept arbitrary documents. */
export async function loadSyntheticDocuments() {
  return Promise.all(sampleFiles.map(async (name) => ({
    id: `synthetic-${name.replace(/\./g, "-")}`,
    name,
    format: (name.endsWith(".json") ? "json" : "markdown") as DocumentFormat,
    content: await readFile(path.join(process.cwd(), "data", "synthetic", name), "utf8"),
    provenance: source,
  })));
}
