import type { FunctionTool, ResponseFunctionToolCall } from "openai/resources/responses/responses";
import type { ToolPart } from "./chat-types";

export type EditDraft = (body: string) => Promise<{ body: string; revision: number }>;

export class ChatToolError extends Error {}

type ToolContext = {
  signal?: AbortSignal;
  editDraft?: EditDraft;
};

type ChatTool = {
  definition: FunctionTool;
  label: string;
  execute: (argumentsJson: string, context: ToolContext) => Promise<string>;
  publicResult: (output: string) => string | undefined;
};

const editDraftTool: ChatTool = {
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
};

const tools = new Map([[editDraftTool.definition.name, editDraftTool]]);

export function chatTools(canEditDraft = false): FunctionTool[] {
  return canEditDraft ? [editDraftTool.definition] : [];
}

export function isChatTool(name: string): boolean {
  return tools.has(name);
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
