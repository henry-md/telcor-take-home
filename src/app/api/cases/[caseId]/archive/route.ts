import { archiveDraft } from "@/lib/appeal-store";
import { revisionInputSchema } from "@/lib/appeal-types";
import { caseResponse, readCaseJson, type CaseRouteContext } from "@/lib/appeal-http";

export async function POST(request: Request, context: CaseRouteContext) {
  return caseResponse(async () => archiveDraft((await context.params).caseId, (await readCaseJson(request, revisionInputSchema)).revision));
}
