export type TextPart = { type: "text"; id: string; text: string };

export type ToolPart = {
  type: "tool";
  id: string;
  name: string;
  status: "preparing" | "running" | "completed" | "error";
  result?: string;
};

export type ChatPart = TextPart | ToolPart;

export type Message = {
  id: number;
  role: "user" | "assistant";
  content: string;
  createdAt: string;
  parts?: ChatPart[];
};

export type ChatUpdate =
  | { type: "text_delta"; id: string; delta: string }
  | { type: "tool"; part: ToolPart }
  | { type: "status"; message: string };

export type ChatEvent = ChatUpdate
  | { type: "done"; messages: Message[] }
  | { type: "reset" }
  | { type: "error"; error: string; code?: "draft_conflict" };
