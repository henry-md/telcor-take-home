import { deleteVersion, renameVersion } from "@/lib/appeal-store";
import { versionNameInputSchema } from "@/lib/appeal-types";
import { caseResponse, readCaseJson } from "@/lib/appeal-http";

type Context = { params: Promise<{ caseId: string; versionId: string }> };

export async function PATCH(request: Request, context: Context) {
  return caseResponse(async () => {
    const { caseId, versionId } = await context.params;
    const { name } = await readCaseJson(request, versionNameInputSchema);
    return renameVersion(caseId, versionId, name);
  });
}

export async function DELETE(_request: Request, context: Context) {
  return caseResponse(async () => {
    const { caseId, versionId } = await context.params;
    return deleteVersion(caseId, versionId);
  });
}
