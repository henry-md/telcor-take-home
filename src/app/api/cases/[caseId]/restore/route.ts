import { restoreVersion } from "@/lib/appeal-store";
import { restoreInputSchema } from "@/lib/appeal-types";
import { caseResponse, readCaseJson, type CaseRouteContext } from "@/lib/appeal-http";

export async function POST(request: Request, context: CaseRouteContext) {
  return caseResponse(async () => {
    const { versionId, revision } = await readCaseJson(request, restoreInputSchema);
    return restoreVersion((await context.params).caseId, versionId, revision);
  });
}
