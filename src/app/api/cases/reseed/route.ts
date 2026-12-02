import { db } from "@/lib/db";
import { caseResponse } from "@/lib/appeal-http";
import { reseedCases } from "@/lib/appeal-reset";
import { ensureSampleCase, listCases } from "@/lib/appeal-store";

export async function POST() {
  return caseResponse(async () => {
    await ensureSampleCase();
    await reseedCases(db);
    return { cases: await listCases() };
  });
}
