"use client";

import { useRef, useState } from "react";
import * as AlertDialog from "@radix-ui/react-alert-dialog";

export function DeleteChatDialog({ onDelete }: { onDelete: () => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const submitting = useRef(false);
  const cancelButton = useRef<HTMLButtonElement>(null);

  async function confirmDelete() {
    if (submitting.current) return;
    submitting.current = true;
    setPending(true);
    setError("");
    try {
      await onDelete();
      setOpen(false);
    } catch (error) {
      setError(error instanceof Error ? error.message : "Couldn't delete the chat. Please try again.");
    } finally {
      submitting.current = false;
      setPending(false);
    }
  }

  return (
    <AlertDialog.Root open={open} onOpenChange={(value) => {
      if (!submitting.current) {
        setOpen(value);
        setError("");
      }
    }}>
      <AlertDialog.Trigger asChild>
        <button type="button" className="shrink-0 rounded-md px-2 py-1.5 text-sm text-zinc-600 hover:bg-zinc-100 hover:text-zinc-900">
          Delete chat
        </button>
      </AlertDialog.Trigger>
      <AlertDialog.Portal>
        <AlertDialog.Overlay className="fixed inset-0 z-40 bg-black/40" />
        <AlertDialog.Content
          className="fixed top-1/2 left-1/2 z-50 w-[calc(100%_-_2.5rem)] max-w-md -translate-x-1/2 -translate-y-1/2 rounded-lg border border-zinc-200 bg-white p-6 shadow-lg"
          aria-busy={pending}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            cancelButton.current?.focus();
          }}
          onEscapeKeyDown={(event) => {
            if (submitting.current) event.preventDefault();
          }}
        >
          <AlertDialog.Title className="text-lg font-medium">Delete the shared chat?</AlertDialog.Title>
          <AlertDialog.Description className="mt-2 text-sm leading-6 text-zinc-600">
            This permanently deletes the conversation for everyone. This action cannot be undone.
          </AlertDialog.Description>
          {error ? <p className="mt-3 text-sm leading-6 text-red-700" role="alert">{error}</p> : null}
          <form className="mt-6 flex flex-wrap justify-end gap-3" onSubmit={(event) => {
            event.preventDefault();
            void confirmDelete();
          }}>
            <AlertDialog.Cancel asChild>
              <button ref={cancelButton} type="button" disabled={pending} className="min-h-10 rounded-md border border-zinc-300 px-4 text-sm font-medium hover:bg-zinc-50 disabled:opacity-50">
                Cancel
              </button>
            </AlertDialog.Cancel>
            <button type="submit" disabled={pending} className="min-h-10 rounded-md bg-red-700 px-4 text-sm font-medium text-white hover:bg-red-800 disabled:cursor-not-allowed disabled:opacity-60">
              {pending ? "Deleting…" : "Delete chat"}
            </button>
          </form>
        </AlertDialog.Content>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}
