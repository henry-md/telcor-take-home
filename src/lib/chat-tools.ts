import type { FunctionTool, ResponseFunctionToolCall } from "openai/resources/responses/responses";
import type { ToolPart } from "./chat-types";

type ToolContext = {
  callId: string;
  requestId?: string;
  signal?: AbortSignal;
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
}]]);

export const chatTools: FunctionTool[] = [...tools.values()].map((tool) => tool.definition);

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
