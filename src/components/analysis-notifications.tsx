"use client";

import { useEffect, useRef } from "react";
import { toast } from "sonner";
import { formatAnalysisDuration, type AnalysisTask } from "@/lib/analysis-tasks";
import { Toaster } from "./ui/sonner";

const toasterId = "analysis";
const noticeId = (task: AnalysisTask) => `${toasterId}:${task.id}:${task.startedAt}:${task.state}`;

function StatusIcon({ state }: { state: AnalysisTask["state"] }) {
  const color = state === "finished" ? "text-emerald-600" : state === "failed" ? "text-red-600" : "text-zinc-500";
  return <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" className={`size-6 ${color} ${state === "running" ? "motion-safe:animate-spin" : ""}`}>
    {state === "running" ? <><circle cx="10" cy="10" r="7.25" className="opacity-20" /><path d="M10 2.75A7.25 7.25 0 0 1 17.25 10" /></> : <>
      <circle cx="10" cy="10" r="7.25" />
      {state === "finished" ? <path d="m6.5 10 2.25 2.25 4.75-4.75" /> : state === "failed" ? <><path d="M10 6.5v4" /><path d="M10 13.5h.01" /></> : <path d="m7.5 7.5 5 5m0-5-5 5" />}
    </>}
  </svg>;
}

function taskStatus(task: AnalysisTask) {
  if (task.state === "running") return "Analysis started";
  const duration = task.durationMs ?? (task.finishedAt === null ? null : Math.max(0, task.finishedAt - task.startedAt));
  const elapsed = duration === null ? null : formatAnalysisDuration(duration);
  if (task.state === "finished") return elapsed ? `Analysis finished in ${elapsed}` : "Analysis finished";
  if (task.state === "cancelled") return elapsed ? `Analysis cancelled after ${elapsed}` : "Analysis cancelled";
  return elapsed ? `Analysis failed after ${elapsed}` : "Analysis failed";
}

export function AnalysisNotifications({ tasks, onOpen, onDismiss }: {
  tasks: readonly AnalysisTask[];
  onOpen: (task: AnalysisTask) => void;
  onDismiss: (id: string) => void;
}) {
  const shown = useRef(new Set<string>());

  useEffect(() => {
    const visible = new Set(tasks.filter((task) => task.noticeVisible).map(noticeId));
    const removed = [...shown.current].filter((id) => !visible.has(id));
    shown.current.clear();
    for (const id of visible) shown.current.add(id);
    for (const id of removed) toast.dismiss(id);

    for (const task of tasks) {
      if (!task.noticeVisible) continue;
      // A regular toast stays dismissible while its analysis is running.
      toast(
        <button type="button" onClick={() => onOpen(task)} title={task.state === "failed" ? task.error ?? undefined : undefined} className="block w-full rounded-sm text-left [overflow-wrap:anywhere] focus-visible:outline-offset-4">
          <span className="block text-sm leading-5 font-semibold">{task.caseTitle}</span>
          <span className={`mt-0.5 block text-[13px] leading-5 ${task.state === "failed" ? "text-red-700" : "text-zinc-600"}`}>{taskStatus(task)}</span>
        </button>, {
        id: noticeId(task),
        toasterId,
        duration: Infinity,
        icon: <StatusIcon state={task.state} />,
        cancel: null,
        onDismiss: () => { if (shown.current.has(noticeId(task))) onDismiss(task.id); },
      });
    }
  }, [tasks, onOpen, onDismiss]);

  useEffect(() => {
    const notices = shown.current;
    return () => {
      const ids = [...notices];
      notices.clear();
      for (const id of ids) toast.dismiss(id);
    };
  }, []);

  return <Toaster id={toasterId} containerAriaLabel="Analysis notifications" />;
}
