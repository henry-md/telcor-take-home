import { removeDocument } from "@/lib/appeal-store";
import { caseResponse } from "@/lib/appeal-http";

export async function DELETE(_request: Request, context: { params: Promise<{ caseId: string; documentId: string }> }) {
  return caseResponse(async () => {
    const { caseId, documentId } = await context.params;
    return removeDocument(caseId, documentId);
  });
}
