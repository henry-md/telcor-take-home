"use client";

import type { CSSProperties } from "react";
import { Toaster as Sonner, type ToasterProps } from "sonner";

export function Toaster(props: ToasterProps) {
  return <Sonner
    theme="light"
    position="bottom-right"
    closeButton
    offset={20}
    mobileOffset={12}
    gap={12}
    style={{ "--width": "384px", "--border-radius": "12px", fontFamily: "Arial, Helvetica, sans-serif" } as CSSProperties}
    toastOptions={{
      closeButtonAriaLabel: "Dismiss analysis notification",
      classNames: {
        toast: "items-start! gap-3! border-zinc-200! p-4! pr-11! text-zinc-900! shadow-lg!",
        icon: "size-6! self-center! ml-0! mr-0!",
        content: "gap-0!",
        title: "text-sm! font-normal!",
        closeButton: "top-2! right-2! left-auto! size-7! transform-none! rounded-md! border-0! text-zinc-400! hover:bg-zinc-100! hover:text-zinc-900!",
      },
    }}
    {...props}
  />;
}
