import type { ChatEvent, ChatPart, ChatUpdate, Message } from "./chat-types";

export type { Message } from "./chat-types";

type MessagesResponse = { messages?: Message[]; error?: unknown };

const sendError = "Couldn't send your message. Please try again.";

class StreamError extends Error {}

export class ChatDraftConflictError extends StreamError {}

export class ChatResetError extends Error {
  constructor() {
    super("The chat was deleted.");
    this.name = "ChatResetError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isPart(value: unknown): value is ChatPart {
  if (!isRecord(value) || typeof value.id !== "string") return false;
  if (value.type === "text") return typeof value.text === "string";
  return value.type === "tool" && typeof value.name === "string" &&
    ["preparing", "running", "completed", "error"].includes(String(value.status)) &&
    (value.result === undefined || typeof value.result === "string");
}

function isMessages(value: unknown): value is Message[] {
  return Array.isArray(value) && value.every((message) =>
    isRecord(message) && typeof message.id === "number" &&
    ["user", "assistant"].includes(String(message.role)) &&
    typeof message.content === "string" && typeof message.createdAt === "string" &&
    (message.parts === undefined || (Array.isArray(message.parts) && message.parts.every(isPart))),
  );
}

function parseEvent(line: string): ChatEvent {
  let event: unknown;
  try {
    event = JSON.parse(line);
  } catch {
    throw new StreamError(sendError);
  }
  if (!isRecord(event)) throw new StreamError(sendError);

  if (event.type === "text_delta" && typeof event.id === "string" && typeof event.delta === "string") {
    return { type: event.type, id: event.id, delta: event.delta };
  }
  if (event.type === "tool" && isPart(event.part) && event.part.type === "tool") {
    return { type: event.type, part: event.part };
  }
  if (event.type === "status" && typeof event.message === "string") {
    return { type: event.type, message: event.message };
  }
  if (event.type === "done" && isMessages(event.messages)) {
    return { type: event.type, messages: event.messages };
  }
  if (event.type === "reset") return { type: "reset" };
  if (event.type === "error") {
    const message = typeof event.error === "string" && event.error.trim() ? event.error : sendError;
    if (event.code === "draft_conflict") throw new ChatDraftConflictError(message);
    throw new StreamError(message);
  }
  throw new StreamError(sendError);
}

async function chatResponse(options: RequestInit, fallback: string, caseId?: string): Promise<Response> {
  const url = caseId ? `/api/messages?caseId=${encodeURIComponent(caseId)}` : "/api/messages";
  return fetch(url, { cache: "no-store", ...options }).catch((error) => {
    if (options.signal?.aborted) throw error;
    throw new Error(fallback);
  });
}

async function responseData(response: Response): Promise<MessagesResponse | null> {
  return response.json().catch(() => null);
}

export async function requestMessages(options: RequestInit = {}, caseId?: string): Promise<Message[]> {
  const fallback = options.method === "POST" ? sendError : "Couldn't load messages. Please try again.";
  const response = await chatResponse(options, fallback, caseId);
  const data = await responseData(response);
  options.signal?.throwIfAborted();
  if (!response.ok || !isMessages(data?.messages)) {
    throw new Error(typeof data?.error === "string" && data.error.trim() ? data.error : fallback);
  }
  return data.messages;
}

export async function deleteChat(signal?: AbortSignal, caseId?: string): Promise<void> {
  const fallback = "Couldn't delete the chat. Please try again.";
  const response = await chatResponse({ method: "DELETE", signal }, fallback, caseId);
  const data = await responseData(response);
  signal?.throwIfAborted();
  if (!response.ok || !isMessages(data?.messages) || data.messages.length !== 0) {
    throw new Error(typeof data?.error === "string" && data.error.trim() ? data.error : fallback);
  }
}

export async function streamMessage(
  payload: { content: string; requestId: string; caseId?: string; draftRevision?: number },
  onUpdate: (update: ChatUpdate) => void,
  signal?: AbortSignal,
): Promise<Message[]> {
  const response = await chatResponse({
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal,
  }, sendError);

  if (!response.ok) {
    const data = await responseData(response);
    signal?.throwIfAborted();
    throw new Error(typeof data?.error === "string" && data.error.trim() ? data.error : sendError);
  }
  if (response.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/x-ndjson" || !response.body) {
    await response.body?.cancel().catch(() => {});
    throw new Error(sendError);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let buffer = "";

  function consume(line: string): Message[] | undefined {
    if (!line.trim()) return;
    const event = parseEvent(line);
    if (event.type === "done") return event.messages;
    if (event.type === "reset") throw new ChatResetError();
    if (event.type !== "error") onUpdate(event);
  }

  try {
    while (true) {
      const { value, done } = await reader.read();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      let boundary: number;
      while ((boundary = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 1);
        const messages = consume(line);
        if (messages) return messages;
      }
      if (done) {
        const messages = consume(buffer);
        if (messages) return messages;
        throw new StreamError(sendError);
      }
    }
  } catch (error) {
    if (signal?.aborted) throw error;
    if (error instanceof ChatResetError || error instanceof StreamError) throw error;
    throw new Error(sendError);
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
