"use client";

import { useEffect, useRef, useState } from "react";

type Message = {
  id: number;
  role: "user" | "assistant";
  content: string;
  createdAt: string;
};

type MessagesResponse = {
  messages?: Message[];
  error?: string;
};

export default function Home() {
  const [messages, setMessages] = useState<Message[]>([]);
  const [draft, setDraft] = useState("");
  const [loading, setLoading] = useState(true);
  const [historyError, setHistoryError] = useState("");
  const [sendError, setSendError] = useState("");
  const [pending, setPending] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const sending = useRef(false);
  const revision = useRef(0);
  const nearBottom = useRef(true);
  const scrollArea = useRef<HTMLDivElement>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const request = useRef<{ content: string; id: string } | null>(null);

  useEffect(() => {
    let active = true;
    let fetching = false;
    const controller = new AbortController();

    async function loadMessages() {
      if (fetching || sending.current || document.hidden) return;
      fetching = true;
      const startedAt = revision.current;

      try {
        const response = await fetch("/api/messages", {
          cache: "no-store",
          signal: controller.signal,
        });
        const data: MessagesResponse = await response.json();

        if (!response.ok || !data.messages) {
          throw new Error(data.error || "Could not load messages.");
        }

        if (active && startedAt === revision.current && !sending.current) {
          setMessages(data.messages);
          setHistoryError("");
          setLoading(false);
        }
      } catch (error) {
        if (active && !controller.signal.aborted && startedAt === revision.current) {
          setHistoryError(
            error instanceof Error ? error.message : "Could not load messages.",
          );
          setLoading(false);
        }
      } finally {
        fetching = false;
      }
    }

    void loadMessages();
    const interval = window.setInterval(loadMessages, 5000);
    window.addEventListener("focus", loadMessages);

    return () => {
      active = false;
      controller.abort();
      window.clearInterval(interval);
      window.removeEventListener("focus", loadMessages);
    };
  }, [refresh]);

  useEffect(() => {
    const element = scrollArea.current;
    if (element && nearBottom.current) {
      element.scrollTop = element.scrollHeight;
    }
  }, [messages, pending]);

  async function sendMessage() {
    const content = draft.trim();
    if (!content || sending.current || loading || historyError) return;

    if (request.current?.content !== content) {
      request.current = { content, id: crypto.randomUUID() };
    }

    sending.current = true;
    revision.current += 1;
    nearBottom.current = true;
    setPending(content);
    setDraft("");
    setSendError("");

    try {
      const response = await fetch("/api/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content, requestId: request.current.id }),
      });
      const data: MessagesResponse = await response.json();

      if (!response.ok || !data.messages) {
        throw new Error(data.error || "Could not send your message. Try again.");
      }

      setMessages(data.messages);
      setHistoryError("");
      request.current = null;
    } catch (error) {
      setDraft(content);
      setSendError(
        error instanceof Error
          ? error.message
          : "Could not send your message. Try again.",
      );
    } finally {
      sending.current = false;
      setPending(null);
      window.requestAnimationFrame(() => textarea.current?.focus());
    }
  }

  return (
    <main className="mx-auto flex h-dvh w-full max-w-3xl flex-col px-5 sm:px-8">
      <header className="flex shrink-0 items-baseline justify-between border-b border-zinc-200 py-6">
        <h1 className="text-lg font-medium tracking-tight">Telcor</h1>
        <p className="text-sm text-zinc-500">Shared chat</p>
      </header>

      <div
        ref={scrollArea}
        className="min-h-0 flex-1 overflow-y-auto py-8"
        onScroll={(event) => {
          const element = event.currentTarget;
          nearBottom.current =
            element.scrollHeight - element.scrollTop - element.clientHeight < 100;
        }}
        role="log"
        aria-label="Conversation"
        aria-busy={loading || pending !== null}
        aria-live="polite"
      >
        {loading ? (
          <p className="text-sm text-zinc-500">Loading messages…</p>
        ) : messages.length === 0 && !pending && !historyError ? (
          <div className="pt-10">
            <h2 className="text-lg font-medium">Start a conversation</h2>
            <p className="mt-2 text-sm leading-6 text-zinc-500">
              Messages are saved and visible to everyone who opens this page.
            </p>
          </div>
        ) : null}

        <div className="space-y-7">
          {messages.map((message) => (
            <article
              key={message.id}
              aria-label={`${message.role === "user" ? "User" : "Assistant"} message`}
              className={
                message.role === "user"
                  ? "ml-auto w-fit max-w-[90%] rounded-lg bg-zinc-100 px-4 py-3"
                  : "pr-2"
              }
            >
              <p className="mb-1 text-sm font-medium text-zinc-500">
                {message.role === "user" ? "User" : "Assistant"}
              </p>
              <p className="text-base leading-7 whitespace-pre-wrap [overflow-wrap:anywhere]">
                {message.content}
              </p>
            </article>
          ))}

          {pending !== null ? (
            <>
              <article
                aria-label="User message"
                className="ml-auto w-fit max-w-[90%] rounded-lg bg-zinc-100 px-4 py-3"
              >
                <p className="mb-1 text-sm font-medium text-zinc-500">User</p>
                <p className="text-base leading-7 whitespace-pre-wrap [overflow-wrap:anywhere]">
                  {pending}
                </p>
              </article>
              <p className="text-sm text-zinc-500" role="status">
                Thinking…
              </p>
            </>
          ) : null}
        </div>
      </div>

      <footer className="shrink-0 border-t border-zinc-200 pt-4 pb-[max(1.25rem,env(safe-area-inset-bottom))]">
        {historyError ? (
          <div className="mb-3 flex items-baseline gap-3 text-sm" role="alert">
            <p className="text-red-700">{historyError}</p>
            <button
              type="button"
              className="shrink-0 underline underline-offset-4"
              onClick={() => setRefresh((value) => value + 1)}
            >
              Retry
            </button>
          </div>
        ) : null}

        {sendError ? (
          <p className="mb-3 text-sm text-red-700" role="alert">
            {sendError}
          </p>
        ) : null}

        <form
          className="rounded-lg border border-zinc-300 p-3 focus-within:border-zinc-500"
          onSubmit={(event) => {
            event.preventDefault();
            void sendMessage();
          }}
        >
          <label htmlFor="message" className="sr-only">
            Message
          </label>
          <textarea
            ref={textarea}
            id="message"
            name="message"
            rows={2}
            maxLength={10000}
            value={draft}
            disabled={pending !== null}
            placeholder="Write a message…"
            aria-describedby="message-help"
            className="block max-h-48 min-h-16 w-full resize-y bg-transparent text-base leading-6 outline-none placeholder:text-zinc-400 disabled:opacity-60"
            onChange={(event) => {
              setDraft(event.target.value);
              setSendError("");
            }}
            onKeyDown={(event) => {
              if (
                event.key === "Enter" &&
                !event.shiftKey &&
                !event.nativeEvent.isComposing
              ) {
                event.preventDefault();
                void sendMessage();
              }
            }}
          />
          <div className="mt-2 flex items-center justify-between gap-3">
            <p id="message-help" className="text-xs text-zinc-500">
              Enter to send. Shift + Enter for a new line.
            </p>
            <button
              type="submit"
              disabled={
                loading || pending !== null || !draft.trim() || !!historyError
              }
              className="min-h-10 shrink-0 rounded-md bg-zinc-900 px-4 text-sm font-medium text-white hover:bg-zinc-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-zinc-900 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {pending !== null ? "Sending…" : sendError ? "Retry send" : "Send"}
            </button>
          </div>
        </form>
      </footer>
    </main>
  );
}
