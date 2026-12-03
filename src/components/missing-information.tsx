import { AppealMarkdown, type CitationNamespace } from "./appeal-markdown";

export function MissingInformation({ body, disabled, onCreateAppeal, onCitation }: {
  body: string;
  disabled: boolean;
  onCreateAppeal: () => void;
  onCitation: (namespace: CitationNamespace, id: string) => void;
}) {
  return <div className="min-h-0 flex-1 overflow-y-auto px-5 py-10 sm:px-9 lg:px-12">
    <div className="mx-auto flex min-h-full w-full max-w-xl flex-col items-start justify-center gap-6">
      <h2 className="text-base font-medium">More information needed</h2>
      <AppealMarkdown body={body} onCitation={onCitation} />
      <button type="button" className="min-h-9 rounded-md border border-zinc-900 bg-zinc-900 px-3.5 text-sm font-medium text-white shadow-xs hover:border-zinc-700 hover:bg-zinc-700 disabled:cursor-not-allowed disabled:opacity-40" disabled={disabled} onClick={onCreateAppeal}>Create Appeal Anyway</button>
    </div>
  </div>;
}
