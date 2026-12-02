import { saveDraft } from "@/lib/appeal-store";
import { draftInputSchema } from "@/lib/appeal-types";
import { caseResponse, readCaseJson, type CaseRouteContext } from "@/lib/appeal-http";

export async function PATCH(request: Request, context: CaseRouteContext) {
  return caseResponse(async () => {
    const { body, revision } = await readCaseJson(request, draftInputSchema);
    return saveDraft((await context.params).caseId, body, revision);
  });
}
