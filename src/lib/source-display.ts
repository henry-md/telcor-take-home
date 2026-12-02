import type { Citation, DocumentFormat } from "./appeal-types";

export type SourceDisplay = { text: string; range: { start: number; end: number } | null };

function bounds(text: string, start: number, end: number, excerpt: string) {
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && end > start &&
    end <= text.length && text.slice(start, end) === excerpt;
}

/** Map a decoded UTF-16 string offset into its JSON-escaped representation. */
function escapedOffset(encoded: string, offset: number) {
  let source = 1;
  for (let decoded = 0; decoded < offset; decoded += 1) {
    source += encoded[source] === "\\" ? encoded[source + 1] === "u" ? 6 : 2 : 1;
  }
  return source;
}

function pointerPart(value: string) {
  return value.replaceAll("~", "~0").replaceAll("/", "~1");
}

/** JSON citations address decoded field values; text citations address original text. */
export function sourceDisplay(content: string, format: DocumentFormat, citation: Pick<Citation, "location" | "exactExcerpt"> | null): SourceDisplay {
  if (format !== "json") {
    const match = /^text@(\d+):(\d+)$/u.exec(citation?.location ?? "");
    const start = Number(match?.[1]), end = Number(match?.[2]);
    return { text: content, range: citation && match && bounds(content, start, end, citation.exactExcerpt) ? { start, end } : null };
  }

  let value: unknown;
  try { value = JSON.parse(content); } catch { return { text: content, range: null }; }
  const match = /^json:(.*)@(\d+):(\d+)$/u.exec(citation?.location ?? "");
  const target = match?.[1], start = Number(match?.[2]), end = Number(match?.[3]);
  const chunks: string[] = [];
  let length = 0;
  let range: SourceDisplay["range"] = null;
  function append(text: string) { chunks.push(text); length += text.length; }
  function render(item: unknown, path: string, depth: number) {
    const indent = "  ".repeat(depth);
    const children = Array.isArray(item) ? item.map((child, index) => [String(index), child] as const)
      : item !== null && typeof item === "object" ? Object.entries(item) : null;
    if (children) {
      const array = Array.isArray(item);
      append(array ? "[" : "{");
      if (children.length) append("\n");
      children.forEach(([key, child], index) => {
        append(`${indent}  ${array ? "" : `${JSON.stringify(key)}: `}`);
        render(child, `${path}/${pointerPart(key)}`, depth + 1);
        append(index < children.length - 1 ? ",\n" : `\n${indent}`);
      });
      append(array ? "]" : "}");
      return;
    }
    const encoded = JSON.stringify(item);
    const decoded = typeof item === "string" ? item : String(item);
    if (citation && target === (path || "/") && bounds(decoded, start, end, citation.exactExcerpt)) {
      range = typeof item === "string"
        ? { start: length + escapedOffset(encoded, start), end: length + escapedOffset(encoded, end) }
        : { start: length + start, end: length + end };
    }
    append(encoded);
  }
  render(value, "", 0);
  return { text: chunks.join(""), range };
}
