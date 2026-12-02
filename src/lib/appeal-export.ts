import type { Citation, SourceDocument } from "./appeal-types";
import { parseLetterReferences } from "./appeal-citations.ts";
import { CitationTargetError } from "./appeal-citation-target.ts";

/** Render only the cited passages into a portable Markdown letter. */
export function exportLetter(
  body: string,
  caseCitations: Citation[],
  policyCitations: Citation[],
  documents: Pick<SourceDocument, "id" | "name">[],
) {
  const references = new Map<string, number>();
  const notes: string[] = [];
  let parsed: ReturnType<typeof parseLetterReferences>;
  try { parsed = parseLetterReferences(body); } catch (error) {
    if (error instanceof CitationTargetError) return body;
    throw error;
  }
  const usedFootnotes = new Set(parsed.footnoteIdentifiers);
  let nextNumber = 1;
  const changes = new Map<number, { start: number; end: number; text: string }>();
  for (const target of parsed.citations) {
    const key = `${target.namespace}:${target.id}`;
    const catalog = target.namespace === "policy" ? policyCitations : caseCitations;
    const citation = catalog.find((item) => item.id === target.id);
    if (!citation) continue;
    let number = references.get(key);
    if (!number) {
      while (usedFootnotes.has(String(nextNumber))) nextNumber += 1;
      number = nextNumber++;
      usedFootnotes.add(String(number));
      references.set(key, number);
      const name = documents.find((document) => document.id === citation.documentId)?.name ?? citation.documentId;
      const quote = citation.exactExcerpt.replace(/\r?\n/g, "\n    ");
      notes.push(`[^${number}]: ${name} (${citation.location})\n    ${quote}`);
    }
    changes.set(target.start, { start: target.start, end: target.end, text: `[^${number}]` });
    if (target.definitionRange) changes.set(target.definitionRange.start, { ...target.definitionRange, text: "" });
  }
  let letter = body;
  for (const change of [...changes.values()].sort((left, right) => right.start - left.start)) {
    letter = letter.slice(0, change.start) + change.text + letter.slice(change.end);
  }
  return notes.length ? `${letter.trimEnd()}\n\n${notes.join("\n\n")}\n` : letter;
}
