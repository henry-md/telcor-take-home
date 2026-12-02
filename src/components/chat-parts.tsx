import type { ChatPart } from "@/lib/chat-types";

const toolStatus = {
  preparing: "Preparing…",
  running: "Running…",
  completed: "Completed",
  error: "Failed",
};

export function ChatParts({ parts, interrupted = false }: { parts: ChatPart[]; interrupted?: boolean }) {
  return (
    <div className="space-y-4">
      {parts.map((part) => {
        if (part.type === "text") return (
          <p key={part.id} className="text-base leading-7 whitespace-pre-wrap [overflow-wrap:anywhere]">
            {part.text}
          </p>
        );

        const awaitingResult = part.status === "preparing" || part.status === "running";
        return (
          <section key={part.id} aria-label={`${part.name} call`} className="rounded-md border border-zinc-200 px-4 py-3">
            <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-sm">
              <h3 className="font-medium [overflow-wrap:anywhere]">{part.name}</h3>
              <p className={part.status === "error" ? "text-red-700" : "text-zinc-500"} role="status">
                {interrupted && awaitingResult ? "Status unknown" : toolStatus[part.status]}
              </p>
            </div>
            {part.result ? (
              <p className="mt-2 text-sm leading-6 whitespace-pre-wrap [overflow-wrap:anywhere]">{part.result}</p>
            ) : interrupted && awaitingResult ? (
              <p className="mt-2 text-sm leading-6 text-zinc-500">The connection ended before the result arrived.</p>
            ) : null}
          </section>
        );
      })}
    </div>
  );
}
