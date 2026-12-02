import OpenAI from "openai";
import type { ResponseInputItem } from "openai/resources/responses/responses";
import { db } from "@/lib/db";
import { Prisma } from "@/generated/prisma/client";
import { ChatRunError, runChat, transcriptParts, transcriptText } from "@/lib/chat-run";
import type { ChatEvent, Message } from "@/lib/chat-types";
import { chatVersion, clearChat, saveExchange } from "@/lib/chat-store";

export const dynamic = "force-dynamic";

const select = {
  id: true, role: true, content: true, createdAt: true, responseItems: true,
} as const;

async function history(): Promise<Message[]> {
  const rows = await db.message.findMany({ orderBy: { id: "asc" }, select });
  return rows.map(({ responseItems, ...message }) => ({
    ...message,
    createdAt: message.createdAt.toISOString(),
    ...(Array.isArray(responseItems)
      ? { parts: transcriptParts(responseItems as unknown as ResponseInputItem[]) }
      : {}),
  }));
}

export async function GET() {
  try {
    return Response.json({ messages: await history() }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("Message history failed", {
      name: error instanceof Error ? error.name : "UnknownError",
      code: error && typeof error === "object" && "code" in error ? error.code : undefined,
    });
    return Response.json({ error: "Couldn't load messages. Please try again." }, { status: 503 });
  }
}

export async function DELETE() {
  try {
    await clearChat(db);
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

  const { content, requestId } = (body ?? {}) as Record<string, unknown>;
  if (
    typeof content !== "string" || !content.trim() || content.trim().length > 10_000 ||
    typeof requestId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId)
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
            // A completed retry returns saved history directly, never simulated deltas.
            emit({ type: "done", messages: await history() });
            return;
          }
          if (!process.env.OPENAI_API_KEY) {
            emit({ type: "error", error: "Chat is not configured yet." });
            return;
          }

          const version = await chatVersion(db);
          const recent = await db.message.findMany({ orderBy: { id: "desc" }, take: 50, select });
          const input: ResponseInputItem[] = recent.reverse().flatMap((message): ResponseInputItem[] =>
            message.role === "assistant" && Array.isArray(message.responseItems)
              ? message.responseItems as unknown as ResponseInputItem[]
              : [{ role: message.role, content: message.content }],
          );
          input.push({ role: "user", content: content.trim() });

          let result: ResponseInputItem[] | undefined;
          for await (const event of runChat(input, { signal: abort.signal, requestId })) {
            if (event.type === "result") result = event.items;
            else emit(event);
          }
          abort.signal.throwIfAborted();
          if (!result || !transcriptParts(result).length) throw new ChatRunError("The response was interrupted. Please try again.");

          const answer = transcriptText(result);
          const responseItems = JSON.parse(JSON.stringify(result)) as Prisma.InputJsonValue;
          try {
            const saved = await saveExchange(db, version, {
              content: content.trim(), requestId, answer, responseItems,
            });
            if (!saved) {
              emit({ type: "reset" });
              return;
            }
          } catch (error) {
            if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")) throw error;
          }
          emit({ type: "done", messages: await history() });
        } catch (error) {
          if (!abort.signal.aborted) {
            const status = error instanceof OpenAI.APIError ? error.status : undefined;
            console.error("Chat stream failed", { status });
            emit({
              type: "error",
              error: error instanceof ChatRunError ? error.message
                : status === 429 ? "Chat is busy. Please try again in a moment."
                : "Couldn't complete the response. Please try again.",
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
