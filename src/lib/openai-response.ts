import type { Response } from "openai/resources/responses/responses";

export function assistantText(response: Pick<Response, "output">): string {
  return response.output
    .flatMap((item) => item.type === "message" ? item.content : [])
    .map((part) => part.type === "refusal" ? part.refusal : part.text)
    .join("\n")
    .trim();
}
