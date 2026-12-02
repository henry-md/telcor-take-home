import { createHash } from "node:crypto";
import { tool } from "ai";
import { z } from "zod";
import type { Citation, SourceDocument } from "./appeal-types.ts";

export type SourcePassage = {
  sourceId: string;
  policyCitationId: string;
  evidenceCitationId: string;
  documentId: string;
  documentName: string;
  provenance: string;
  location: string;
  exactExcerpt: string;
};

const passageLength = 1800;

function* textBlocks(text: string): Generator<{ start: number; end: number }> {
  let start = 0;
  while (start < text.length) {
    while (start < text.length && /\s/u.test(text[start])) start += 1;
    if (start >= text.length) return;
    const separator = /\r?\n\s*\r?\n/gu;
    separator.lastIndex = start;
    const paragraphEnd = separator.exec(text)?.index ?? text.length;
    let end = Math.min(paragraphEnd, start + passageLength);
    if (end < paragraphEnd) {
      const boundary = text.lastIndexOf(" ", end);
      if (boundary > start + passageLength / 2) end = boundary;
    }
    while (end > start && /\s/u.test(text[end - 1])) end -= 1;
    if (end > start) yield { start, end };
    start = Math.max(end, start + 1);
  }
}

function pointerPart(key: string): string {
  return key.replaceAll("~", "~0").replaceAll("/", "~1");
}

function* jsonLeaves(value: unknown, path = ""): Generator<{ path: string; text: string }> {
  if (typeof value === "string") yield { path, text: value };
  else if (typeof value === "number" || typeof value === "boolean") yield { path, text: String(value) };
  else if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) yield* jsonLeaves(item, `${path}/${index}`);
  } else if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) yield* jsonLeaves(item, `${path}/${pointerPart(key)}`);
  }
}

/** Locations refer to decoded JSON field values, or directly to a text/Markdown document. */
export function buildSourceCatalog(documents: readonly SourceDocument[]): SourcePassage[] {
  const passages: SourcePassage[] = [];
  for (const document of documents) {
    const leaves = document.format === "json"
      ? jsonLeaves(JSON.parse(document.content))
      : [{ path: "", text: document.content }];
    for (const { path, text } of leaves) {
      for (const { start, end } of textBlocks(text)) {
        const location = `${document.format === "json" ? `json:${path || "/"}` : "text"}@${start}:${end}`;
        const anchor = createHash("sha256").update(`${document.id}\0${location}`).digest("hex").slice(0, 24);
        passages.push({
          sourceId: `src_${anchor}`,
          policyCitationId: `p_${anchor}`,
          evidenceCitationId: `e_${anchor}`,
          documentId: document.id,
          documentName: document.name,
          provenance: document.provenance,
          location,
          exactExcerpt: text.slice(start, end),
        });
      }
    }
  }
  return passages;
}

export function citationFor(passage: SourcePassage, namespace: "policy" | "case"): Citation {
  return {
    id: namespace === "policy" ? passage.policyCitationId : passage.evidenceCitationId,
    documentId: passage.documentId,
    location: passage.location,
    exactExcerpt: passage.exactExcerpt,
  };
}

function terms(value: string): string[] {
  const expanded = value.replace(/([A-Z]+)([A-Z][a-z])/gu, "$1 $2").replace(/([a-z0-9])([A-Z])/gu, "$1 $2");
  return [...new Set(expanded.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])];
}

export function searchPassages(
  passages: readonly SourcePassage[],
  query: string,
  documentIds: readonly string[] | null,
  limit: number,
): (SourcePassage & { matchedTerms: string[] })[] {
  const queryTerms = terms(query);
  if (!queryTerms.length) return [];
  const allowed = documentIds === null ? null : new Set(documentIds);
  return passages.flatMap((passage, index) => {
    if (allowed && !allowed.has(passage.documentId)) return [];
    const haystack = new Set(terms(`${passage.documentName} ${passage.location} ${passage.exactExcerpt}`));
    const matchedTerms = queryTerms.filter((term) => haystack.has(term));
    return matchedTerms.length ? [{ passage, matchedTerms, index }] : [];
  }).sort((a, b) => b.matchedTerms.length - a.matchedTerms.length || a.index - b.index)
    .slice(0, Math.max(1, Math.min(8, limit)))
    .map(({ passage, matchedTerms }) => ({ ...passage, matchedTerms }));
}

/** Neighbors retain their own anchors; context never changes the cited excerpt. */
export function surroundingPassages(passages: readonly SourcePassage[], passage: SourcePassage) {
  const documentPassages = passages.filter((candidate) => candidate.documentId === passage.documentId);
  const index = documentPassages.findIndex((candidate) => candidate.sourceId === passage.sourceId);
  return {
    before: documentPassages.slice(Math.max(0, index - 2), index),
    after: documentPassages.slice(index + 1, index + 3),
  };
}

export function createAppealTools(
  documents: readonly SourceDocument[],
  passages: readonly SourcePassage[],
  options: { signal?: AbortSignal; onProgress?: (message: string) => void } = {},
) {
  const snapshotDocuments = documents.map(({ id, name, format, provenance, active, content }) => ({
    id, name, format, provenance, active, content,
  }));
  const documentIds = new Set(snapshotDocuments.map((document) => document.id));
  const snapshotPassages = passages.filter((passage) => documentIds.has(passage.documentId));
  return {
    readAllDocuments: tool({
      description: "Read every original document in this analysis snapshot, including reused Policy source documents. Returns each document's full unchanged JSON, Markdown, or text content and metadata, plus its exact passage/citation anchors. Use this to understand complete document structure and cross-field relationships. Original contents are not reconstructed from passages. No other case or external sources are accessed.",
      strict: true,
      inputSchema: z.object({}).strict(),
      execute: async () => {
        options.signal?.throwIfAborted();
        options.onProgress?.("Reading all source documents.");
        return {
          documents: snapshotDocuments.map((document) => ({
            ...document,
            passages: snapshotPassages.filter((passage) => passage.documentId === document.id),
          })),
        };
      },
    }),
    searchCaseEvidence: tool({
      description: "Search this case's immutable source passages using literal words. Returns exact excerpts, application-issued citation IDs, and up to two neighboring passages on each side from the same document, in source order. JSON paths identify surrounding fields. Search policy clauses or clinical evidence. No match does not establish absence of evidence. Use documentIds=null to search every supplied source.",
      inputSchema: z.object({
        query: z.string().min(1).max(300),
        documentIds: z.array(z.string()).max(50).nullable(),
        limit: z.number().int().min(1).max(8),
      }).strict(),
      execute: async ({ query, documentIds, limit }) => {
        options.signal?.throwIfAborted();
        options.onProgress?.("Searching sources.");
        return { matches: searchPassages(snapshotPassages, query, documentIds, limit).map((passage) => ({
          ...passage, context: surroundingPassages(snapshotPassages, passage),
        })) };
      },
    }),
    readSourcePassage: tool({
      description: "Read a source passage and up to two neighboring passages on each side from the same document, in source order. Each has its own exact excerpt, JSON field path or text location, provenance, and citation IDs. Follow a neighbor's sourceId to read farther through the document when needed. Cite the exact passage supporting a claim, keeping its surrounding context in mind.",
      inputSchema: z.object({ sourceId: z.string().min(1) }).strict(),
      execute: async ({ sourceId }) => {
        options.signal?.throwIfAborted();
        options.onProgress?.("Reading source passage.");
        const passage = snapshotPassages.find((candidate) => candidate.sourceId === sourceId);
        return passage ? { passage, context: surroundingPassages(snapshotPassages, passage) }
          : { error: "That source passage does not exist in this case snapshot." };
      },
    }),
  };
}
