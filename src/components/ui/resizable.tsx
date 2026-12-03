"use client";

import { useState } from "react";
import { Group, Panel, Separator, type GroupProps, type PanelProps, type SeparatorProps } from "react-resizable-panels";

export function ResizablePanelGroup({ className, ...props }: GroupProps) {
  return <Group data-slot="resizable-panel-group" className={`relative min-h-0 min-w-0 ${className ?? ""}`} {...props} />;
}

export function ResizablePanel({ className, collapsible, inert, onResize, ...props }: PanelProps) {
  const [collapsed, setCollapsed] = useState(false);
  const hidden = collapsible && collapsed;

  return <Panel data-slot="resizable-panel" {...props} collapsible={collapsible} inert={inert || hidden}
    className={`${hidden ? "invisible" : ""} ${className ?? ""}`}
    onResize={(size, id, previousSize) => {
      setCollapsed(size.asPercentage === 0);
      onResize?.(size, id, previousSize);
    }} />;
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
