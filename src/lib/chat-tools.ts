import type { FunctionTool, ResponseFunctionToolCall } from "openai/resources/responses/responses";
import { draftInputSchema } from "./appeal-types.ts";
import type { ToolPart } from "./chat-types";

export type EditDraft = (body: string) => Promise<{ body: string; revision: number }>;

export class ChatToolError extends Error {
  readonly code?: "draft_conflict";

  constructor(message: string, code?: "draft_conflict") {
    super(message);
    this.code = code;
  }
}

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

const editDraftArguments = draftInputSchema.pick({ body: true });
const editDraftTool: ChatTool = {
  definition: {
    type: "function",
    name: "edit_draft",
    description: "Edit the selected case's current working draft when the reviewer requests a change. Supply the complete updated Markdown letter, including all unchanged text and citations. Err on the side of keeping the author's original words; make only the requested changes. Saves directly to the current draft without creating a historical snapshot. Returns the full saved draft and its revision.",
    parameters: {
      type: "object",
      properties: { body: { type: "string", description: "The complete updated draft. Preserve the author's original wording and citation links wherever possible. Use an empty string if the reviewer asks to clear the draft." } },
      required: ["body"],
      additionalProperties: false,
    },
    strict: true,
  },
  label: "Edit draft",
  async execute(argumentsJson, { editDraft }) {
    if (!editDraft) throw new ChatToolError("Draft editing is unavailable in this conversation.");
    const args = editDraftArguments.safeParse(JSON.parse(argumentsJson));
    if (!args.success) {
      throw new ChatToolError("Provide the complete draft, up to 150,000 characters.");
    }
    const draft = await editDraft(args.data.body);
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
