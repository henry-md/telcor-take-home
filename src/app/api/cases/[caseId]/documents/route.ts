import { addDocument } from "@/lib/appeal-store";
import { documentInputSchema } from "@/lib/appeal-types";
import { caseResponse, readCaseJson, type CaseRouteContext } from "@/lib/appeal-http";

export async function POST(request: Request, context: CaseRouteContext) {
  return caseResponse(async () => addDocument((await context.params).caseId, await readCaseJson(request, documentInputSchema)));
}
