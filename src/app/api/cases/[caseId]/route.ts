import { getWorkspace } from "@/lib/appeal-store";
import { caseResponse, type CaseRouteContext } from "@/lib/appeal-http";

export const dynamic = "force-dynamic";

export async function GET(_request: Request, context: CaseRouteContext) {
  return caseResponse(async () => getWorkspace((await context.params).caseId));
}
