import type { Citation, StoredPolicy, StoredRun } from "@/lib/appeal-types";
import type { CitationNamespace } from "./appeal-markdown";
import { AppealMarkdown } from "./appeal-markdown";

type OpenCitation = (namespace: CitationNamespace, id: string) => void;

export function CitationLinks({ ids, catalog, namespace, onCitation }: {
  ids: string[];
  catalog: Citation[];
  namespace: CitationNamespace;
  onCitation: OpenCitation;
}) {
  return <span className="ml-1 inline-flex flex-wrap gap-1">
    {ids.map((id) => {
      const index = catalog.findIndex((citation) => citation.id === id);
      return <button key={id} type="button" className="citation-link text-xs" onClick={() => onCitation(namespace, id)}>
        [{namespace === "policy" ? "P" : ""}{index >= 0 ? index + 1 : "?"}]
      </button>;
    })}
  </span>;
}

export function PolicyReview({ run, policy, onCitation, onRebuild, busy }: {
  run: StoredRun | null;
  policy: StoredPolicy | null;
  onCitation: OpenCitation;
  onRebuild: () => void;
  busy: boolean;
}) {
  if (!run) return <p className="text-sm text-zinc-500">No analysis yet.</p>;
  return <div className="space-y-6">
    {run.outputType !== "information_request" ? <p className="text-sm font-medium">Determination: {run.assessment === "supported" ? "Send Appeal" : run.assessment === "unclear" ? "Missing Information" : "Appeal Not Supported"}</p> : null}
    {policy ? <details key={policy.id} aria-label="Policy summary" open className="group overflow-hidden rounded-lg border border-zinc-300">
      <summary className="flex cursor-pointer list-none items-center justify-between gap-3 bg-zinc-50 px-4 py-3 text-sm font-medium focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-zinc-500 [&::-webkit-details-marker]:hidden">
        <span>Policy</span>
        <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4 shrink-0 text-zinc-500 transition-transform group-open:rotate-90"><path d="m9 5 7 7-7 7" /></svg>
      </summary>
      <div className="border-t border-zinc-200 p-4 [&_.appeal-prose]:text-sm [&_.appeal-prose]:leading-6 [&_.appeal-prose>:last-child]:mb-0">
        {policy.summary ? <AppealMarkdown body={policy.summary} onCitation={onCitation} />
          : <p className="text-sm text-zinc-500">Rebuild the policy to generate its summary.</p>}
      </div>
    </details> : null}
    {run.policyPaths.map((path, index) => <section key={path.id}>
      <h3 className="text-sm font-medium">{run.policyPaths.length > 1 ? `Summary ${index + 1}` : "Summary"}</h3>
      <div className="mt-2 [&_.appeal-prose]:text-sm [&_.appeal-prose]:leading-6"><AppealMarkdown body={path.summary} onCitation={onCitation} /></div>
      <ol role="list" aria-label="Supporting evidence" className="mt-3 space-y-3">
        {path.blocks.map((block, blockIndex) => <li key={`${block.conditionId}-${blockIndex}`} className="flex items-start gap-3 rounded-md border border-zinc-200 p-4 text-sm leading-6">
          <span aria-hidden="true" className="shrink-0 font-medium text-zinc-500">{blockIndex + 1}.</span>
          <div className="min-w-0 flex-1 [&_.appeal-prose]:text-sm [&_.appeal-prose]:leading-6 [&_.appeal-prose_p]:mb-2">
            <AppealMarkdown body={block.statement} onCitation={onCitation} />
            <CitationLinks ids={block.evidenceCitationIds} catalog={run.citations} namespace="case" onCitation={onCitation} />
          </div>
        </li>)}
      </ol>
    </section>)}
    {policy ? <button type="button" className="text-sm underline underline-offset-4 disabled:opacity-40" disabled={busy} onClick={onRebuild}>Rebuild policy and reanalyze</button> : null}
  </div>;
}
