import type { CaseWorkspace, DocumentInput, AppealCase } from "./appeal-types";

export class AppealApiError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "AppealApiError";
    this.status = status;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isWorkspace(value: unknown): value is CaseWorkspace {
  return isRecord(value) && isRecord(value.case) && typeof value.case.id === "string" &&
    isRecord(value.draft) && typeof value.draft.body === "string" && typeof value.draft.revision === "number" &&
    Array.isArray(value.documents) && Array.isArray(value.runs) && Array.isArray(value.policies) && Array.isArray(value.versions);
}

async function request(path: string, options: RequestInit = {}): Promise<unknown> {
  const response = await fetch(path, { cache: "no-store", ...options }).catch((error) => {
    if (options.signal?.aborted) throw error;
    throw new AppealApiError("Couldn't reach the server. Your edits are still here.", 0);
  });
  const result: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    throw new AppealApiError(isRecord(result) && typeof result.error === "string" ? result.error : "The request failed. Please try again.", response.status);
  }
  return result;
}

async function workspaceRequest(path: string, options: RequestInit = {}): Promise<CaseWorkspace> {
  const result = await request(path, options);
  if (!isWorkspace(result)) throw new AppealApiError("The server returned an incomplete case.", 502);
  return result;
}

function json(method: string, body: unknown): RequestInit {
  return { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
}

const casePath = (id: string) => `/api/cases/${encodeURIComponent(id)}`;

export async function loadCases(signal?: AbortSignal): Promise<AppealCase[]> {
  const result = await request("/api/cases", { signal });
  if (!isRecord(result) || !Array.isArray(result.cases)) throw new AppealApiError("Couldn't load cases.", 502);
  return result.cases as AppealCase[];
}

export const loadWorkspace = (id: string, signal?: AbortSignal) => workspaceRequest(casePath(id), { signal });
export async function reseedCases(): Promise<AppealCase[]> {
  const result = await request("/api/cases/reseed", { method: "POST" });
  if (!isRecord(result) || !Array.isArray(result.cases)) throw new AppealApiError("Couldn't reload the reset cases.", 502);
  return result.cases as AppealCase[];
}

export const saveDraft = (id: string, body: string, revision: number) => workspaceRequest(`${casePath(id)}/draft`, json("PATCH", { body, revision }));
export const addDocument = (id: string, document: DocumentInput) => workspaceRequest(`${casePath(id)}/documents`, json("POST", document));
export const removeDocument = (id: string, documentId: string) => workspaceRequest(`${casePath(id)}/documents/${encodeURIComponent(documentId)}`, { method: "DELETE" });
export const archiveDraft = (id: string, revision: number) => workspaceRequest(`${casePath(id)}/archive`, json("POST", { revision }));
export const renameVersion = (id: string, versionId: string, name: string | null) => workspaceRequest(`${casePath(id)}/versions/${encodeURIComponent(versionId)}`, json("PATCH", { name }));
export const deleteVersion = (id: string, versionId: string) => workspaceRequest(`${casePath(id)}/versions/${encodeURIComponent(versionId)}`, { method: "DELETE" });
export const approveDraft = (id: string, revision: number) => workspaceRequest(`${casePath(id)}/approve`, json("POST", { revision }));
export const restoreDraft = (id: string, versionId: string, revision: number) => workspaceRequest(`${casePath(id)}/restore`, json("POST", { versionId, revision }));

export async function analyzeCase(
  id: string,
  input: { revision: number; requestId: string; rebuildPolicy: boolean; createAppealAnywayFromRunId?: string },
  onProgress: (message: string) => void,
  signal: AbortSignal,
): Promise<CaseWorkspace> {
  const response = await fetch(`${casePath(id)}/analyze`, { ...json("POST", input), signal });
  if (!response.ok) {
    const error: unknown = await response.json().catch(() => null);
    throw new AppealApiError(isRecord(error) && typeof error.error === "string" ? error.error : "Analysis failed. Please try again.", response.status);
  }
  if (!response.body || !response.headers.get("Content-Type")?.includes("application/x-ndjson")) {
    throw new AppealApiError("The analysis response was interrupted.", 502);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let buffer = "";
  function consume(line: string): CaseWorkspace | undefined {
    if (!line.trim()) return;
    const event: unknown = JSON.parse(line);
    if (!isRecord(event)) throw new Error("Invalid analysis update.");
    if (event.type === "progress" && typeof event.message === "string") onProgress(event.message);
    else if (event.type === "done" && isWorkspace(event.workspace)) return event.workspace;
    else if (event.type === "error") throw new AppealApiError(typeof event.error === "string" ? event.error : "Analysis failed. Your saved draft is unchanged.", 500);
  }
  try {
    while (true) {
      const { value, done } = await reader.read();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      let boundary: number;
      while ((boundary = buffer.indexOf("\n")) >= 0) {
        const workspace = consume(buffer.slice(0, boundary));
        buffer = buffer.slice(boundary + 1);
        if (workspace) return workspace;
      }
      if (done) {
        if (buffer.trim()) {
          const workspace = consume(buffer);
          if (workspace) return workspace;
        }
        throw new AppealApiError("The connection ended before analysis was saved. Your working draft is unchanged.", 502);
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
