"use client";

import { Group, Panel, Separator, type GroupProps, type PanelProps, type SeparatorProps } from "react-resizable-panels";

export function ResizablePanelGroup({ className, ...props }: GroupProps) {
  return <Group data-slot="resizable-panel-group" className={`min-h-0 min-w-0 ${className ?? ""}`} {...props} />;
}

export function ResizablePanel(props: PanelProps) {
  return <Panel data-slot="resizable-panel" {...props} />;
}

export function ResizableHandle({ withHandle, className, ...props }: SeparatorProps & { withHandle?: boolean }) {
  return <Separator data-slot="resizable-handle"
    className={`group relative hidden w-px shrink-0 items-center justify-center bg-zinc-200 outline-none hover:bg-zinc-400 focus-visible:bg-zinc-500 focus-visible:ring-1 focus-visible:ring-zinc-500 data-[separator=active]:bg-zinc-500 lg:flex ${className ?? ""}`} {...props}>
    {withHandle ? <span className="z-10 flex h-5 w-2.5 shrink-0 items-center justify-center rounded-sm border border-zinc-200 bg-white text-zinc-400 group-hover:border-zinc-400 group-hover:text-zinc-600 group-focus-visible:border-zinc-500 group-focus-visible:text-zinc-600 group-data-[separator=active]:border-zinc-500 group-data-[separator=active]:text-zinc-600">
      <svg aria-hidden="true" viewBox="0 0 10 14" fill="currentColor" className="h-3 w-2">
        <circle cx="3" cy="3" r=".8" /><circle cx="7" cy="3" r=".8" />
        <circle cx="3" cy="7" r=".8" /><circle cx="7" cy="7" r=".8" />
        <circle cx="3" cy="11" r=".8" /><circle cx="7" cy="11" r=".8" />
      </svg>
    </span> : null}
  </Separator>;
}
