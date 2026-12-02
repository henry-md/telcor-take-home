import { analyzeInputSchema } from "@/lib/appeal-types";
import { analyzeAppeal, AppealRunError } from "@/lib/appeal-run";
import { AppealValidationError } from "@/lib/appeal-validation";
import {
  AppealStoreError, commitAnalysis, getCompletedAnalysis, prepareAnalysis,
} from "@/lib/appeal-store";

const globalForAnalysis = globalThis as unknown as { appealAnalyses?: Map<string, string> };
const inFlight = globalForAnalysis.appealAnalyses ??= new Map<string, string>();

function errorMessage(error: unknown): string {
  if (error instanceof AppealStoreError || error instanceof AppealValidationError || error instanceof AppealRunError) return error.message;
  return "The analysis could not finish. Your working letter has been kept. Please try again.";
}

export async function POST(request: Request, { params }: { params: Promise<{ caseId: string }> }) {
  const { caseId } = await params;
  const body = await request.json().catch(() => null);
  const parsed = analyzeInputSchema.safeParse(body);
  if (!parsed.success) return Response.json({ error: "Send the saved draft revision and a valid analysis request ID." }, { status: 400 });
  const { requestId, revision, rebuildPolicy, createAppealAnywayFromRunId } = parsed.data;
  try {
    const completed = await getCompletedAnalysis(caseId, requestId);
    if (completed) {
      return new Response(`${JSON.stringify({ type: "done", workspace: completed })}\n`, {
        headers: { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store" },
      });
    }
    if (inFlight.has(caseId)) return Response.json({ error: "Analysis is already running." }, { status: 409 });
    if (!process.env.OPENAI_API_KEY) return Response.json({ error: "Analysis is not configured yet." }, { status: 503 });
    inFlight.set(caseId, requestId);
    let input;
    try {
      request.signal.throwIfAborted();
      input = await prepareAnalysis(caseId, revision, { requestId, rebuildPolicy, createAppealAnywayFromRunId });
      request.signal.throwIfAborted();
    } catch (error) {
      inFlight.delete(caseId);
      throw error;
    }

    const abort = new AbortController();
    const onAbort = () => abort.abort();
    request.signal.addEventListener("abort", onAbort, { once: true });
    if (request.signal.aborted) abort.abort();
    const encoder = new TextEncoder();
    let closed = false;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const emit = (value: unknown) => {
          if (!closed) controller.enqueue(encoder.encode(`${JSON.stringify(value)}\n`));
        };
        heartbeat = setInterval(() => {
          if (!closed) controller.enqueue(encoder.encode("\n"));
        }, 15_000);
        void (async () => {
          try {
            const { result, metadata } = await analyzeAppeal(input, {
              signal: abort.signal,
              onProgress: (message) => emit({ type: "progress", message }),
              onValidationIssue: (issue) => console.warn("Analysis validation issue", issue),
              onProviderError: (diagnostic) => console.warn("Analysis provider error", diagnostic),
            });
            abort.signal.throwIfAborted();
            emit({ type: "progress", message: "Saving analysis." });
            const workspace = await commitAnalysis(input, result, metadata);
            emit({ type: "done", workspace });
          } catch (error) {
            if (!abort.signal.aborted) {
              console.error("Analysis failed", {
                name: error instanceof Error ? error.name : "UnknownError",
                code: error && typeof error === "object" && "code" in error ? error.code : undefined,
              });
              emit({ type: "error", error: errorMessage(error) });
            }
          } finally {
            inFlight.delete(caseId);
            clearInterval(heartbeat);
            request.signal.removeEventListener("abort", onAbort);
            if (!closed) {
              closed = true;
              controller.close();
            }
          }
        })();
      },
      cancel() {
        closed = true;
        clearInterval(heartbeat);
        request.signal.removeEventListener("abort", onAbort);
        abort.abort();
      },
    });
    return new Response(stream, {
      headers: {
        "Content-Type": "application/x-ndjson; charset=utf-8",
        "Cache-Control": "no-store, no-transform",
        "X-Accel-Buffering": "no",
      },
    });
  } catch (error) {
    return Response.json({ error: errorMessage(error) }, { status: error instanceof AppealStoreError ? error.status : 503 });
  }
}
