import { z } from "zod";
import { AppealStoreError } from "./appeal-store";

export async function readCaseJson<T>(request: Request, schema: z.ZodType<T>): Promise<T> {
  let value: unknown;
  try { value = await request.json(); } catch { throw new AppealStoreError("Send a valid JSON request."); }
  return schema.parse(value);
}

export async function caseResponse(action: () => Promise<unknown>): Promise<Response> {
  try {
    return Response.json(await action(), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof AppealStoreError) return Response.json({ error: error.message }, { status: error.status });
    if (error instanceof z.ZodError) return Response.json({ error: error.issues[0]?.message ?? "Invalid request." }, { status: 400 });
    const code = error && typeof error === "object" && "code" in error ? String(error.code) : undefined;
    console.error("Case request failed", { code });
    return Response.json({ error: "The case could not be saved or loaded. Please try again." }, { status: 503 });
  }
}

export type CaseRouteContext = { params: Promise<{ caseId: string }> };
