export type CitationNamespace = "case" | "policy";
export type CitationTarget = { namespace: CitationNamespace; id: string };

export class CitationTargetError extends Error {
  constructor() {
    super("The letter contains a malformed citation link.");
    this.name = "CitationTargetError";
  }
}

/** Markdown has already decoded entities/escapes; fragments can still be URI encoded. */
export function parseCitationTarget(destination: string): CitationTarget | null {
  if (!destination.startsWith("#")) return null;
  const fragment = destination.slice(1);
  let decoded: string;
  try {
    decoded = decodeURIComponent(fragment);
  } catch {
    const partial = fragment.replace(/%([0-9a-f]{2})/giu, (_match, hex: string) => String.fromCharCode(parseInt(hex, 16)));
    if (/^(?:case|policy)(?::|$)/u.test(partial)) throw new CitationTargetError();
    return null;
  }
  if (!/^(?:case|policy)(?::|$)/u.test(decoded)) return null;
  const match = /^(case|policy):([A-Za-z0-9_-]+)$/u.exec(decoded);
  if (!match) throw new CitationTargetError();
  return { namespace: match[1] as CitationNamespace, id: match[2] };
}
