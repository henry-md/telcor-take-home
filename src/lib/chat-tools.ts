import type { FunctionTool, ResponseFunctionToolCall } from "openai/resources/responses/responses";
import type { ToolPart } from "./chat-types";

export type EditDraft = (body: string) => Promise<{ body: string; revision: number }>;

export class ChatToolError extends Error {}

type ToolContext = {
  callId: string;
  requestId?: string;
  signal?: AbortSignal;
  editDraft?: EditDraft;
};

type ChatTool = {
  definition: FunctionTool;
  label: string;
  execute: (argumentsJson: string, context: ToolContext) => Promise<string>;
  publicResult: (output: string) => string | undefined;
};

const tools = new Map<string, ChatTool>([["demo_tool", {
  definition: {
    type: "function",
    name: "demo_tool",
    description: "Run a harmless server-side demonstration when the user asks to test a tool call or streaming with tools. Returns a confirmation and the current server time.",
    parameters: { type: "object", properties: {}, required: [], additionalProperties: false },
    strict: true,
  },
  label: "Demo tool",
  async execute(argumentsJson, { signal }) {
    signal?.throwIfAborted();
    const args: unknown = JSON.parse(argumentsJson);
    if (!args || typeof args !== "object" || Array.isArray(args) || Object.keys(args).length !== 0) {
      throw new Error("Invalid demo tool arguments");
    }
    return JSON.stringify({ message: "The demo tool ran successfully.", serverTime: new Date().toISOString() });
  },
  publicResult(output) {
    try {
      const value = JSON.parse(output) as { message?: unknown; serverTime?: unknown };
      if (typeof value.message === "string" && typeof value.serverTime === "string") {
        return `${value.message}\nServer time: ${value.serverTime}`;
      }
    } catch {
      // Historical tool output can be omitted from the public card if its shape changes.
    }
  },
}], ["edit_draft", {
  definition: {
    type: "function",
    name: "edit_draft",
    description: "Edit the selected case's current working draft when the reviewer requests a change. Supply the complete updated Markdown letter, including all unchanged text and citations. Err on the side of keeping the author's original words; make only the requested changes. Saves directly to the current draft without creating a historical snapshot. Returns the full saved draft and its revision.",
    parameters: {
      type: "object",
      properties: { body: { type: "string", description: "The complete updated draft. Preserve the author's original wording and citation links wherever possible." } },
      required: ["body"],
      additionalProperties: false,
    },
    strict: true,
  },
  label: "Edit draft",
  async execute(argumentsJson, { editDraft }) {
    if (!editDraft) throw new ChatToolError("Draft editing is unavailable in this conversation.");
    const args: unknown = JSON.parse(argumentsJson);
    if (!args || typeof args !== "object" || Array.isArray(args) ||
      Object.keys(args).length !== 1 || !("body" in args) ||
      typeof args.body !== "string" || !args.body.trim() || args.body.length > 150_000) {
      throw new ChatToolError("Provide the complete draft, up to 150,000 characters.");
    }
    const draft = await editDraft(args.body);
    return JSON.stringify({ message: "Draft updated.", ...draft });
  },
  publicResult(output) {
    try {
      const value = JSON.parse(output) as { message?: unknown };
      if (value.message === "Draft updated.") return value.message;
    } catch {
      // Older tool output may not contain a public confirmation.
    }
  },
}]]);

export function chatTools(canEditDraft = false): FunctionTool[] {
  return [...tools.values()].filter((tool) => canEditDraft || tool.definition.name !== "edit_draft").map((tool) => tool.definition);
}

export async function executeTool(call: ResponseFunctionToolCall, context: ToolContext): Promise<string> {
  context.signal?.throwIfAborted();
  const tool = tools.get(call.name);
  if (!tool) throw new Error("Unknown tool");
  const output = await tool.execute(call.arguments, context);
  context.signal?.throwIfAborted();
  return output;
}

export function toolPart(call: ResponseFunctionToolCall, status: ToolPart["status"], output?: string): ToolPart {
  const tool = tools.get(call.name);
  const part: ToolPart = { type: "tool", id: call.call_id, name: tool?.label ?? "Tool", status };
  const result = output === undefined ? undefined : tool?.publicResult(output);
  return result === undefined ? part : { ...part, result };
}
