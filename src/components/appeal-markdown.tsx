import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { parseCitationTarget, type CitationNamespace } from "@/lib/appeal-citation-target";

export type { CitationNamespace } from "@/lib/appeal-citation-target";

export function AppealMarkdown({ body, onCitation }: {
  body: string;
  onCitation: (namespace: CitationNamespace, id: string) => void;
}) {
  return (
    <div className="appeal-prose">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={{
        a({ href, children }) {
          let target: ReturnType<typeof parseCitationTarget>;
          try { target = parseCitationTarget(href ?? ""); } catch { return <span>{children}</span>; }
          return target ? (
            <button type="button" className="citation-link" onClick={() => onCitation(target.namespace, target.id)}>
              {children}
            </button>
          ) : <a href={href} target="_blank" rel="noreferrer">{children}</a>;
        },
      }}>{body}</ReactMarkdown>
    </div>
  );
}
