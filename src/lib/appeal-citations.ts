import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import { CitationTargetError, parseCitationTarget, type CitationTarget } from "./appeal-citation-target.ts";

type MarkdownNode = {
  type: string;
  url?: string;
  identifier?: string;
  children?: MarkdownNode[];
  position?: { start: { offset?: number }; end: { offset?: number } };
};
export type LetterCitation = CitationTarget & {
  start: number;
  end: number;
  definitionRange?: { start: number; end: number };
};
const markdown = unified().use(remarkParse).use(remarkGfm);

function identifier(value: string) {
  return value.replace(/[\t\n\r ]+/gu, " ").trim().toUpperCase();
}

function range(node: MarkdownNode) {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  if (start === undefined || end === undefined) throw new Error("The Markdown link has no source position.");
  return { start, end };
}

function escaped(value: string, index: number) {
  let slashes = 0;
  for (let i = index - 1; i >= 0 && value[i] === "\\"; i -= 1) slashes += 1;
  return slashes % 2 === 1;
}

/** Resolve the same Markdown and GFM destinations used by the preview. */
export function parseLetterReferences(body: string): { citations: LetterCitation[]; footnoteIdentifiers: string[] } {
  const tree: MarkdownNode = markdown.parse(body);
  const definitions = new Map<string, MarkdownNode>();
  const citations: LetterCitation[] = [];
  const footnoteIdentifiers: string[] = [];
  function findDefinitions(node: MarkdownNode) {
    if (node.type === "definition" && node.identifier) {
      const key = identifier(node.identifier);
      if (!definitions.has(key)) definitions.set(key, node);
    }
    if (node.type === "footnoteDefinition" && node.identifier) footnoteIdentifiers.push(identifier(node.identifier));
    for (const child of node.children ?? []) findDefinitions(child);
  }
  findDefinitions(tree);

  function visit(node: MarkdownNode) {
    if (node.type === "link" || node.type === "linkReference") {
      const definition = node.type === "linkReference" && node.identifier
        ? definitions.get(identifier(node.identifier)) : undefined;
      const destination = node.type === "link" ? node.url : definition?.url;
      const target = destination === undefined ? null : parseCitationTarget(destination);
      if (target) citations.push({ ...target, ...range(node), ...(definition ? { definitionRange: range(definition) } : {}) });
      return;
    }
    if (node.type === "text") {
      const position = range(node);
      const raw = body.slice(position.start, position.end);
      // CommonMark keeps an unfinished link as text. Reject unfinished citation
      // attempts while leaving inline/fenced code and unrelated anchors alone.
      for (const marker of raw.matchAll(/\]\(\s*<?(#[^\s)>]*)/gu)) {
        if (escaped(raw, marker.index)) continue;
        const opening = raw.lastIndexOf("[", marker.index);
        if (opening >= 0 && escaped(raw, opening)) continue;
        if (parseCitationTarget(marker[1])) throw new CitationTargetError();
      }
    }
    if (node.type === "definition" || node.type === "code" || node.type === "inlineCode") return;
    for (const child of node.children ?? []) visit(child);
  }
  visit(tree);
  return { citations, footnoteIdentifiers };
}

export function collectLetterCitations(body: string): LetterCitation[] {
  return parseLetterReferences(body).citations;
}
