"use client";

import { useEffect, useRef, useState } from "react";
import { ChatParts } from "@/components/chat-parts";
import { DeleteChatDialog } from "@/components/delete-chat-dialog";
import { ChatDraftConflictError, ChatResetError, deleteChat, requestMessages, streamMessage } from "@/lib/chat-api";
import type { ChatPart, ChatUpdate, Message } from "@/lib/chat-types";

type Preview = { user: string; parts: ChatPart[]; incomplete: boolean };
type ChatCallbacks = {
  beforeSend?: () => Promise<number | undefined>;
  onDraftUpdated?: () => Promise<void>;
};
type ChatRequest = { content: string; id: string; draftRevision?: number };
type CachedConversation = {
  messages: Message[] | null;
  draft: string;
  request: ChatRequest | null;
};

// Keep conversation data in this browser tab without persisting it to storage.
const conversations = new Map<string | undefined, CachedConversation>();

export function clearConversationCache() {
  conversations.clear();
}

function cachedConversation(caseId?: string): CachedConversation {
  return conversations.get(caseId) ?? { messages: null, draft: "", request: null };
}

function cacheConversation(caseId: string | undefined, changes: Partial<CachedConversation>) {
  conversations.set(caseId, { ...cachedConversation(caseId), ...changes });
}

function updatedParts(parts: ChatPart[], update: Exclude<ChatUpdate, { type: "status" }>): ChatPart[] {
  const id = update.type === "tool" ? update.part.id : update.id;
  const index = parts.findIndex((part) => part.id === id);
  const previous = parts[index];
  const next: ChatPart = update.type === "tool"
    ? update.part
    : { type: "text", id, text: (previous?.type === "text" ? previous.text : "") + update.delta };
  return index === -1 ? [...parts, next] : parts.map((part, i) => i === index ? next : part);
}

export function SharedChat({ caseId, active = true, ...callbacks }: { caseId?: string; active?: boolean } & ChatCallbacks) {
  return <Conversation key={caseId === undefined ? "shared" : `case:${caseId}`} caseId={caseId} active={active} {...callbacks} />;
}

function Conversation({ caseId, active, beforeSend, onDraftUpdated }: { caseId?: string; active: boolean } & ChatCallbacks) {
  const [cached] = useState(() => cachedConversation(caseId));
  const [messages, setMessages] = useState<Message[]>(cached.messages ?? []);
  const [draft, setDraft] = useState(cached.draft);
  const [loading, setLoading] = useState(cached.messages === null);
  const [historyError, setHistoryError] = useState("");
  const [sendError, setSendError] = useState("");
  const [pending, setPending] = useState<string | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [streamStatus, setStreamStatus] = useState("Thinking…");
  const [refresh, setRefresh] = useState(0);
  const [isDeleting, setIsDeleting] = useState(false);
  const sending = useRef(false);
  const deleting = useRef(false);
  const revision = useRef(0);
  const nearBottom = useRef(true);
  const scrollArea = useRef<HTMLDivElement>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const request = useRef(cached.request);
  const activeSend = useRef<AbortController | null>(null);
  const activeDelete = useRef<AbortController | null>(null);

  useEffect(() => () => {
    activeSend.current?.abort();
    activeDelete.current?.abort();
  }, []);

  useEffect(() => {
    if (!active) return;
    let subscribed = true;
    let fetching = false;
    const controller = new AbortController();

    async function loadMessages() {
      if (fetching || sending.current || deleting.current || document.hidden) return;
      fetching = true;
      const startedAt = revision.current;

      try {
        const history = await requestMessages({ signal: controller.signal }, caseId);
        if (subscribed && startedAt === revision.current && !sending.current && !deleting.current) {
          cacheConversation(caseId, { messages: history });
          setMessages(history);
          setHistoryError("");
          setLoading(false);
        }
      } catch (error) {
        if (subscribed && !controller.signal.aborted && startedAt === revision.current) {
          setHistoryError(error instanceof Error ? error.message : "Couldn't load messages. Please try again.");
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
      subscribed = false;
      controller.abort();
      window.clearInterval(interval);
      window.removeEventListener("focus", loadMessages);
    };
  }, [refresh, caseId, active]);

  useEffect(() => {
    const element = scrollArea.current;
    if (element && nearBottom.current) element.scrollTop = element.scrollHeight;
  }, [messages, pending, preview, streamStatus]);

  // A dropped acknowledgement can leave a saved reply visible on the next poll.
  const visiblePreview = preview?.incomplete && messages.some((message) =>
    message.parts?.some((part) => preview.parts.some((draftPart) => draftPart.id === part.id)),
  ) ? null : preview;

  function clearConversation() {
    revision.current += 1;
    activeSend.current?.abort();
    activeSend.current = null;
    sending.current = false;
    request.current = null;
    cacheConversation(caseId, { messages: [], draft: "", request: null });
    nearBottom.current = true;
    setMessages([]);
    setDraft("");
    setPreview(null);
    setPending(null);
    setSendError("");
    setHistoryError("");
    setLoading(false);
    setStreamStatus("Thinking…");
  }

  async function deleteConversation() {
    if (deleting.current) return;
    const controller = new AbortController();
    activeDelete.current = controller;
    deleting.current = true;
    setIsDeleting(true);
    revision.current += 1;
    try {
      await deleteChat(controller.signal, caseId);
      clearConversation();
    } finally {
      activeDelete.current = null;
      deleting.current = false;
      if (!controller.signal.aborted) setIsDeleting(false);
    }
  }

  async function sendMessage() {
    const content = draft.trim();
    if (!content || sending.current || deleting.current || loading || historyError) return;
    if (request.current?.content !== content) request.current = { content, id: crypto.randomUUID() };
    const retryingDraftRequest = request.current.draftRevision !== undefined;
    // An interrupted send can be retried with the same ID after switching cases.
    cacheConversation(caseId, { request: request.current, draft: content });

    const controller = new AbortController();
    activeSend.current = controller;
    sending.current = true;
    revision.current += 1;
    nearBottom.current = true;
    setPending(content);
    setPreview({ user: content, parts: [], incomplete: false });
    setDraft("");
    setSendError("");
    setStreamStatus("Thinking…");

    let requestStarted = false;
    let draftUpdated = false;
    let retryAfterConflict = false;
    try {
      const draftRevision = await beforeSend?.();
      controller.signal.throwIfAborted();
      // Retries keep the original baseline even if an interrupted reply already edited the draft.
      if (request.current.draftRevision === undefined && draftRevision !== undefined) {
        request.current = { ...request.current, draftRevision };
        cacheConversation(caseId, { request: request.current });
      }
      requestStarted = true;
      const history = await streamMessage({ content, requestId: request.current.id, caseId, draftRevision: request.current.draftRevision }, (update) => {
        if (controller.signal.aborted || activeSend.current !== controller) return;
        if (update.type === "status") {
          setStreamStatus(update.message);
        } else {
          if (update.type === "tool" && update.part.name === "Edit draft" && update.part.status === "completed") {
            draftUpdated = true;
            void onDraftUpdated?.();
          }
          setPreview((current) => current ? { ...current, parts: updatedParts(current.parts, update) } : current);
          setStreamStatus(update.type === "tool" && (update.part.status === "preparing" || update.part.status === "running")
            ? `${update.part.status === "preparing" ? "Preparing" : "Running"} ${update.part.name.toLowerCase()}…`
            : "Responding…");
        }
      }, controller.signal);
      if (controller.signal.aborted || activeSend.current !== controller) return;
      cacheConversation(caseId, { messages: history, draft: "", request: null });
      setMessages(history);
      setPreview(null);
      setHistoryError("");
      request.current = null;
    } catch (error) {
      if (controller.signal.aborted || activeSend.current !== controller) return;
      if (error instanceof ChatResetError) {
        clearConversation();
        return;
      }
      setDraft(content);
      setPreview((current) => current?.parts.length ? { ...current, incomplete: true } : null);
      if (error instanceof ChatDraftConflictError) {
        // Keep the original revision if an earlier attempt or tool call may have saved an edit.
        retryAfterConflict = !retryingDraftRequest && !draftUpdated;
        if (retryAfterConflict) {
          request.current = null;
          cacheConversation(caseId, { request: null });
        }
        setSendError(retryAfterConflict
          ? "The draft changed while chat was working. Review the latest draft before retrying."
          : "This request may have already changed the draft. Review the current draft and send any remaining edits as a new message.");
      } else {
        setSendError(error instanceof Error ? error.message : "Couldn't send your message. Please try again.");
      }
    } finally {
      // A draft save can commit even if its tool acknowledgement never reaches the browser.
      if (requestStarted) {
        const refreshDraft = onDraftUpdated?.();
        if (retryAfterConflict) await refreshDraft;
      }
      if (activeSend.current === controller) {
        sending.current = false;
        activeSend.current = null;
        if (!controller.signal.aborted) {
          setPending(null);
          window.requestAnimationFrame(() => textarea.current?.focus());
        }
      }
    }
  }

  function editDraft(content: string) {
    cacheConversation(caseId, { draft: content });
    setDraft(content);
    setSendError("");
    setPreview((current) => current?.incomplete ? null : current);
  }

  return (
    <section className="flex h-full min-h-0 flex-col">
      <header className="flex shrink-0 justify-end border-b border-zinc-200 px-5 py-3">
        <DeleteChatDialog onDelete={deleteConversation} />
      </header>

      <div
        ref={scrollArea}
        className="min-h-0 flex-1 overflow-y-auto px-5 py-5"
        onScroll={(event) => {
          const element = event.currentTarget;
          nearBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight < 100;
        }}
        role="log"
        aria-label="Conversation"
        aria-busy={loading || pending !== null}
        aria-live="polite"
      >
        {loading ? (
          <p className="text-sm text-zinc-500">Loading messages…</p>
        ) : messages.length === 0 && !visiblePreview && !historyError ? (
          <p className="text-sm text-zinc-500">No messages.</p>
        ) : null}

        <div className="space-y-7">
          {messages.map((message) => (
            <article
              key={message.id}
              aria-label={`${message.role === "user" ? "User" : "Assistant"} message`}
              className={message.role === "user"
                ? "ml-auto w-fit max-w-[90%] rounded-lg bg-zinc-100 px-4 py-3"
                : "pr-2"}
            >
              {message.role === "assistant" && message.parts?.length ? <ChatParts parts={message.parts} /> : (
                <p className="text-base leading-7 whitespace-pre-wrap [overflow-wrap:anywhere]">{message.content}</p>
              )}
            </article>
          ))}

          {visiblePreview ? (
            <>
              <article aria-label="User message" className="ml-auto w-fit max-w-[90%] rounded-lg bg-zinc-100 px-4 py-3">
                <p className="text-base leading-7 whitespace-pre-wrap [overflow-wrap:anywhere]">{visiblePreview.user}</p>
              </article>
              {visiblePreview.parts.length ? (
                <article aria-label={visiblePreview.incomplete ? "Incomplete assistant response" : "Assistant message"} className="pr-2">
                  {visiblePreview.incomplete ? <p className="mb-1 text-sm font-medium text-zinc-500">Incomplete response</p> : null}
                  <ChatParts parts={visiblePreview.parts} interrupted={visiblePreview.incomplete} />
                </article>
              ) : null}
            </>
          ) : null}
          {pending !== null ? <p className="text-sm text-zinc-500" role="status">{streamStatus}</p> : null}
        </div>
      </div>

      <footer className="shrink-0 border-t border-zinc-200 p-4">
        {historyError ? (
          <div className="mb-3 flex items-baseline gap-3 text-sm" role="alert">
            <p className="text-red-700">{historyError}</p>
            <button type="button" className="shrink-0 underline underline-offset-4" onClick={() => setRefresh((value) => value + 1)}>
              Retry
            </button>
          </div>
        ) : null}
        {sendError ? <p className="mb-3 text-sm text-red-700" role="alert">{sendError}</p> : null}

        <form className="rounded-lg border border-zinc-200 bg-white p-3 shadow-xs focus-within:border-zinc-400 focus-within:ring-2 focus-within:ring-zinc-100" onSubmit={(event) => {
          event.preventDefault();
          void sendMessage();
        }}>
          <label htmlFor="chat-message" className="sr-only">Message</label>
          <textarea
            ref={textarea}
            id="chat-message"
            name="message"
            rows={2}
            maxLength={10000}
            value={draft}
            disabled={pending !== null || isDeleting}
            placeholder="Write a message…"
            aria-describedby="chat-message-help"
            className="block field-sizing-content max-h-48 min-h-16 w-full resize-none bg-transparent text-base leading-6 outline-none placeholder:text-zinc-400 disabled:opacity-60"
            onChange={(event) => editDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                void sendMessage();
              }
            }}
          />
          <div className="mt-2 flex items-center justify-between gap-3">
            <p id="chat-message-help" className="text-xs text-zinc-500">Enter to send. Shift + Enter for a new line.</p>
            <button
              type="submit"
              disabled={loading || pending !== null || isDeleting || !draft.trim() || !!historyError}
              className="min-h-10 shrink-0 rounded-md bg-zinc-900 px-4 text-sm font-medium text-white hover:bg-zinc-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-zinc-900 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {pending !== null ? "Sending…" : sendError ? "Retry send" : "Send"}
            </button>
          </div>
        </form>
      </footer>
    </section>
  );
}
