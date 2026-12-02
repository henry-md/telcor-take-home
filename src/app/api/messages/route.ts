import OpenAI from "openai";
import { db } from "@/lib/db";
import { Prisma } from "@/generated/prisma/client";
import { assistantText } from "@/lib/openai-response";

export const dynamic = "force-dynamic";

const select = { id: true, role: true, content: true, createdAt: true } as const;

async function messagesResponse() {
  const messages = await db.message.findMany({ orderBy: { id: "asc" }, select });
  return Response.json({ messages }, { headers: { "Cache-Control": "no-store" } });
}

export async function GET() {
  try {
    return await messagesResponse();
  } catch {
    return Response.json({ error: "Couldn't load messages. Please try again." }, { status: 503 });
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

  try {
    const existing = await db.message.findUnique({ where: { requestId } });
    if (existing) return await messagesResponse();

    if (!process.env.OPENAI_API_KEY) {
      return Response.json({ error: "Chat is not configured yet." }, { status: 503 });
    }

    const recent = await db.message.findMany({ orderBy: { id: "desc" }, take: 50, select });
    const client = new OpenAI({ timeout: 60_000, maxRetries: 1 });
    const response = await client.responses.create({
      model: process.env.OPENAI_MODEL || "gpt-4.1-mini",
      instructions: "You are a helpful assistant. Keep answers clear and concise.",
      input: [
        ...recent.reverse().map(({ role, content }) => ({ role, content })),
        { role: "user", content: content.trim() },
      ],
      max_output_tokens: 2048,
      store: false,
    });

    const answer = assistantText(response);
    if (!answer) throw new Error("Empty response");

    // Save each exchange together so a failed request can be retried safely.
    await db.$transaction(async (transaction) => {
      // Keep simultaneous exchanges adjacent in the shared history.
      await transaction.$queryRaw`SELECT pg_advisory_xact_lock(1)::text`;
      await transaction.message.create({ data: { role: "user", content: content.trim(), requestId } });
      await transaction.message.create({ data: { role: "assistant", content: answer } });
    });
    return await messagesResponse();
  } catch (error) {
    // A retried request may already have been saved by the original request.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      return await messagesResponse();
    }
    const status = error instanceof OpenAI.APIError ? error.status : undefined;
    console.error("Chat request failed", { status });
    return Response.json(
      { error: status === 429 ? "Chat is busy. Please try again in a moment." : "Couldn't send your message. Please try again." },
      { status: 503 },
    );
  }
}
