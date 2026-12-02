import { listCases } from "@/lib/appeal-store";
import { caseResponse } from "@/lib/appeal-http";

export const dynamic = "force-dynamic";

export async function GET() {
  return caseResponse(async () => ({ cases: await listCases() }));
}
