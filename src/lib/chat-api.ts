export type Message = {
  id: number;
  role: "user" | "assistant";
  content: string;
  createdAt: string;
};

type MessagesResponse = {
  messages?: Message[];
  error?: unknown;
};

export async function requestMessages(options: RequestInit = {}): Promise<Message[]> {
  const fallback = options.method === "POST"
    ? "Couldn't send your message. Please try again."
    : "Couldn't load messages. Please try again.";

  const response = await fetch("/api/messages", { cache: "no-store", ...options }).catch((error) => {
    if (options.signal?.aborted) throw error;
    throw new Error(fallback);
  });
  const data: MessagesResponse | null = await response.json().catch(() => null);

  if (!response.ok || !Array.isArray(data?.messages)) {
    throw new Error(typeof data?.error === "string" && data.error.trim() ? data.error : fallback);
  }

  return data.messages;
}
