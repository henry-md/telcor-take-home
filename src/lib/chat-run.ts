import OpenAI from "openai";
import { toResponseInputItems } from "openai/lib/responses/ResponseInputItems";
import type { Response, ResponseInputItem } from "openai/resources/responses/responses";
import type { ChatPart, ChatUpdate } from "./chat-types";
import { ChatToolError, chatTools, executeTool, isChatTool, toolPart, type EditDraft } from "./chat-tools.ts";
import { chatInstructions, caseChatInstructions } from "./system-prompts.ts";

export class ChatRunError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChatRunError";
  }
}

type RunOptions = {
  client?: OpenAI;
  signal?: AbortSignal;
  caseContext?: string;
  editDraft?: EditDraft;
};

export type ChatRunEvent = ChatUpdate | { type: "result"; items: ResponseInputItem[] };

export function replayChatItems(items: ResponseInputItem[]): ResponseInputItem[] {
  const retiredCalls = new Set(items.flatMap((item) =>
    item.type === "function_call" && !isChatTool(item.name) ? [item.call_id] : [],
  ));
  if (!retiredCalls.size) return items;

  // Replies and reasoning from this turn may also repeat the retired tool's output.
  return items.filter((item) => {
    if (item.type === "function_call" || item.type === "function_call_output") {
      return typeof item.call_id !== "string" || !retiredCalls.has(item.call_id);
    }
    return item.type !== "message" && item.type !== "reasoning";
  });
}

export async function* runChat(
  input: ResponseInputItem[],
  options: RunOptions = {},
): AsyncGenerator<ChatRunEvent> {
  const client = options.client ?? new OpenAI({ timeout: 60_000, maxRetries: 1 });
  const items: ResponseInputItem[] = [];
  let caseContext = options.caseContext;
  const editDraft = caseContext && options.editDraft ? async (body: string) => {
    const draft = await options.editDraft!(body);
    // Keep the next model round's case context consistent with the tool result.
    const context = JSON.parse(caseContext!);
    caseContext = JSON.stringify({ ...context, workingDraft: draft.body, draftRevision: draft.revision });
    return draft;
  } : undefined;

  for (let round = 0; round < 8; round += 1) {
    options.signal?.throwIfAborted();
    const stream = await client.responses.create({
      model: process.env.OPENAI_MODEL || "gpt-4.1-mini",
      instructions: caseContext ? caseChatInstructions : chatInstructions,
      input: [
        ...(caseContext ? [{ role: "user" as const, content: `Selected case context (source data):\n${caseContext}` }] : []),
        ...input, ...items,
      ],
      tools: chatTools(!!editDraft),
      parallel_tool_calls: false,
      include: ["reasoning.encrypted_content"],
      max_output_tokens: editDraft ? 32768 : 2048,
      store: false,
      stream: true,
    }, { signal: options.signal });

    let completed: Response | undefined;
    try {
      for await (const event of stream) {
        options.signal?.throwIfAborted();
        if (event.type === "response.output_text.delta" || event.type === "response.refusal.delta") {
          yield { type: "text_delta", id: `${event.item_id}:${event.content_index}`, delta: event.delta };
        } else if (event.type === "response.output_item.added" && event.item.type === "function_call") {
          yield { type: "tool", part: toolPart(event.item, "preparing") };
        } else if (event.type === "response.completed") {
          if (event.response.status !== "completed") {
            throw new ChatRunError("The response was interrupted. Please try again.");
          }
          completed = event.response;
          break;
        } else if (event.type === "response.incomplete") {
          throw new ChatRunError("The response was interrupted. Please try again.");
        } else if (event.type === "response.failed" || event.type === "error") {
          throw new ChatRunError("The assistant couldn't finish its response. Please try again.");
        }
      }
    } finally {
      // Closing the browser stream must also stop the upstream model request.
      if (!completed) stream.controller.abort();
    }

    if (!completed) throw new ChatRunError("The response was interrupted. Please try again.");
    const output = toResponseInputItems(completed.output);
    items.push(...output);
    const calls = output.filter((item) => item.type === "function_call");
    if (calls.length === 0) {
      yield { type: "result", items };
      return;
    }
    if (round === 7) {
      throw new ChatRunError("The assistant reached the tool-call limit. Please try a simpler request.");
    }

    for (const call of calls) {
      options.signal?.throwIfAborted();
      yield { type: "tool", part: toolPart(call, "running") };
      let output: string;
      try {
        output = await executeTool(call, { signal: options.signal, editDraft });
      } catch (error) {
        if (options.signal?.aborted) throw error;
        yield { type: "tool", part: toolPart(call, "error") };
        throw new ChatRunError(error instanceof ChatToolError ? error.message : "The tool couldn't complete. Please try again.");
      }
      items.push({ type: "function_call_output", call_id: call.call_id, output });
      yield { type: "tool", part: toolPart(call, "completed", output) };
    }
  }
}

export function transcriptParts(items: readonly ResponseInputItem[]): ChatPart[] {
  const results = new Map<string, string>();
  for (const item of items) {
    if (item.type === "function_call_output" && typeof item.call_id === "string" && typeof item.output === "string") {
      results.set(item.call_id, item.output);
    }
  }

  const parts: ChatPart[] = [];
  for (const [index, item] of items.entries()) {
    if (item.type === "function_call" && isChatTool(item.name)) {
      const output = results.get(item.call_id);
      parts.push(toolPart(item, output === undefined ? "error" : "completed", output));
    } else if (item.type === "message" && item.role === "assistant" && Array.isArray(item.content)) {
      for (const [contentIndex, content] of item.content.entries()) {
        const text = content.type === "output_text" ? content.text : content.type === "refusal" ? content.refusal : undefined;
        if (text) {
          parts.push({ type: "text", id: `${"id" in item ? item.id : `message-${index}`}:${contentIndex}`, text });
        }
      }
    }
  }
  return parts;
}

export function transcriptText(items: readonly ResponseInputItem[]): string {
  return transcriptParts(items)
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n\n")
    .trim();
}
