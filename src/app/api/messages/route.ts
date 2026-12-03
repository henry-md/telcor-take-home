import OpenAI from "openai";
import type { ResponseInputItem } from "openai/resources/responses/responses";
import { db } from "@/lib/db";
import { Prisma } from "@/generated/prisma/client";
import { ChatRunError, replayChatItems, runChat, transcriptParts, transcriptText } from "@/lib/chat-run";
import type { ChatEvent, Message } from "@/lib/chat-types";
import { chatVersion, clearChat, saveExchange } from "@/lib/chat-store";
import { AppealStoreError, saveDraft } from "@/lib/appeal-store";
import { ChatToolError } from "@/lib/chat-tools";

export const dynamic = "force-dynamic";

const select = {
  id: true, role: true, content: true, createdAt: true, responseItems: true,
} as const;

function caseFromUrl(request: Request): string | undefined {
  const value = new URL(request.url).searchParams.get("caseId");
  if (value === null) return;
  if (!/^[a-zA-Z0-9_-]{1,100}$/.test(value)) throw new Error("Invalid case ID");
  return value;
}

async function history(caseId?: string): Promise<Message[]> {
  const rows = await db.message.findMany({ where: { caseId: caseId ?? null }, orderBy: { id: "asc" }, select });
  return rows.map(({ responseItems, ...message }) => ({
    ...message,
    createdAt: message.createdAt.toISOString(),
    ...(Array.isArray(responseItems)
      ? { parts: transcriptParts(responseItems as unknown as ResponseInputItem[]) }
      : {}),
  }));
}

export async function GET(request: Request) {
  try {
    return Response.json({ messages: await history(caseFromUrl(request)) }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("Message history failed", {
      name: error instanceof Error ? error.name : "UnknownError",
      code: error && typeof error === "object" && "code" in error ? error.code : undefined,
    });
    return Response.json({ error: "Couldn't load messages. Please try again." }, { status: 503 });
  }
}

export async function DELETE(request: Request) {
  try {
    await clearChat(db, caseFromUrl(request));
    return Response.json({ messages: [] }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return Response.json({ error: "Couldn't delete the chat. Please try again." }, { status: 503 });
  }
}

export async function POST(request: Request) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Send a valid JSON message." }, { status: 400 });
  }

  const { content, requestId, caseId, draftRevision: requestedDraftRevision } = (body ?? {}) as Record<string, unknown>;
  if (
    typeof content !== "string" || !content.trim() || content.trim().length > 10_000 ||
    typeof requestId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId) ||
    (caseId !== undefined && (typeof caseId !== "string" || !/^[a-zA-Z0-9_-]{1,100}$/.test(caseId))) ||
    (requestedDraftRevision !== undefined && (typeof requestedDraftRevision !== "number" || !Number.isSafeInteger(requestedDraftRevision) || requestedDraftRevision < 0))
  ) {
    return Response.json({ error: "Enter a message of up to 10,000 characters." }, { status: 400 });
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
      const emit = (event: ChatEvent) => {
        if (!closed) controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
      };
      // Empty records keep the connection alive during tool work; they add no UI text.
      heartbeat = setInterval(() => {
        if (!closed) controller.enqueue(encoder.encode("\n"));
      }, 15_000);

      void (async () => {
        try {
          abort.signal.throwIfAborted();
          const existing = await db.message.findUnique({ where: { requestId } });
          if (existing) {
            if (existing.caseId !== (caseId ?? null)) throw new ChatRunError("This request belongs to another conversation.");
            // A completed retry returns saved history directly, never simulated deltas.
            emit({ type: "done", messages: await history(caseId) });
            return;
          }
          if (!process.env.OPENAI_API_KEY) {
            emit({ type: "error", error: "Chat is not configured yet." });
            return;
          }

          const version = await chatVersion(db, caseId);
          const context = caseId ? await caseContext(caseId) : undefined;
          // A retry keeps its original baseline, so an edit already saved by an
          // interrupted request cannot be applied a second time.
          let draftRevision = requestedDraftRevision ?? context?.draftRevision;
          const editDraft = caseId && context?.canEditDraft ? async (body: string) => {
            abort.signal.throwIfAborted();
            try {
              const workspace = await saveDraft(caseId, body, draftRevision!);
              draftRevision = workspace.draft.revision;
              return { body: workspace.draft.body, revision: workspace.draft.revision };
            } catch (error) {
              if (error instanceof AppealStoreError) {
                throw new ChatToolError(error.message, error.status === 409 ? "draft_conflict" : undefined);
              }
              throw error;
            }
          } : undefined;
          const recent = await db.message.findMany({ where: { caseId: caseId ?? null }, orderBy: { id: "desc" }, take: 50, select });
          const input: ResponseInputItem[] = recent.reverse().flatMap((message): ResponseInputItem[] =>
            message.role === "assistant" && Array.isArray(message.responseItems)
              ? replayChatItems(message.responseItems as unknown as ResponseInputItem[])
              : [{ role: message.role, content: message.content }],
          );
          input.push({ role: "user", content: content.trim() });

          let result: ResponseInputItem[] | undefined;
          for await (const event of runChat(input, { signal: abort.signal, caseContext: context?.text, editDraft })) {
            if (event.type === "result") result = event.items;
            else emit(event);
          }
          abort.signal.throwIfAborted();
          if (!result || !transcriptParts(result).length) throw new ChatRunError("The response was interrupted. Please try again.");

          const answer = transcriptText(result);
          const responseItems = JSON.parse(JSON.stringify(result)) as Prisma.InputJsonValue;
          try {
            const saved = await saveExchange(db, version, {
              content: content.trim(), requestId, answer, responseItems, caseId,
            });
            if (!saved) {
              emit({ type: "reset" });
              return;
            }
          } catch (error) {
            if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")) throw error;
          }
          emit({ type: "done", messages: await history(caseId) });
        } catch (error) {
          if (!abort.signal.aborted) {
            const status = error instanceof OpenAI.APIError ? error.status : undefined;
            console.error("Chat stream failed", { status });
            emit({
              type: "error",
              error: error instanceof ChatRunError ? error.message
                : status === 429 ? "Chat is busy. Please try again in a moment."
                : "Couldn't complete the response. Please try again.",
              code: error instanceof ChatRunError ? error.code : undefined,
            });
          }
        } finally {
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
}

async function caseContext(caseId: string) {
  const record = await db.case.findUnique({
    where: { id: caseId },
    include: {
      documents: { where: { active: true } },
      currentPolicy: { include: { documents: true } },
      latestRun: true,
      draft: { include: { run: { select: { outputType: true } } } },
    },
  });
  if (!record?.draft) throw new ChatRunError("The selected case no longer exists.");
  const documents = [...new Map([
    ...record.documents, ...(record.currentPolicy?.documents ?? []),
  ].map((document) => [document.id, document])).values()];
  let remaining = 120_000;
  return {
    draftRevision: record.draft.revision,
    canEditDraft: record.draft.run?.outputType !== "information_request",
    text: JSON.stringify({
      title: record.title,
      documents: documents.map((document) => {
        const content = document.content.slice(0, Math.min(40_000, remaining));
        remaining -= content.length;
        return { id: document.id, name: document.name, content, truncated: content.length < document.content.length };
      }),
      policy: record.currentPolicy && {
        id: record.currentPolicy.id, scope: record.currentPolicy.scope,
        tree: record.currentPolicy.tree, citations: record.currentPolicy.citations,
      },
      assessment: record.latestRun && {
        outputType: record.latestRun.outputType, assessment: record.latestRun.assessment,
        message: record.latestRun.outputType === "information_request" ? record.latestRun.message : null,
        policyPaths: record.latestRun.policyPaths, citations: record.latestRun.citations,
      },
      workingDraft: record.draft.body,
      draftRevision: record.draft.revision,
    }),
  };
}
