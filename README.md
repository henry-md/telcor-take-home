# Telcor take-home

An appeal-letter workspace built with Next.js, TypeScript, Tailwind CSS, Prisma, PostgreSQL, and the Vercel AI SDK. It includes case chat using the OpenAI Responses API. There is no sign-in.

[Open the app](https://telcor-take-home-production.up.railway.app) · [System design](https://telcor-take-home-production.up.railway.app/system-design.html) · [Railway project](https://railway.com/project/0d71fe52-4731-42d8-a0ee-3b5f70e21aa0)

The standalone design document lives in `public/system-design.html`. Its styles and scripts are embedded in the file.

## Local development

Use Node.js 24 and pnpm (the version is pinned in `package.json`). Local development connects to the same Railway PostgreSQL database as the deployed app. This checkout's `.env.local` is already configured with its public connection URL and TLS certificate.

```sh
pnpm install --frozen-lockfile
pnpm db:generate
pnpm dev
```

Open http://localhost:7535. `OPENAI_ANALYSIS_MODEL` defaults to `gpt-6.2-sol`; `OPENAI_MODEL` controls chat and defaults to `gpt-4.1-mini`.

For a fresh checkout, copy `.env.example` to `.env.local` and set `DATABASE_URL` to this project's Railway PostgreSQL public URL and `OPENAI_API_KEY` to the app's key. Keep the database's TLS CA certificate outside Git. The deployed app uses the private connection URL for the same database.

Use `pnpm db:deploy` to apply committed migrations. No local PostgreSQL server is needed.

## Railway

The Railway project contains the app and PostgreSQL. The app's `DATABASE_URL` references the database service; `OPENAI_API_KEY` is a server environment variable. Neither secret belongs in Git.

Pushes to `main` deploy automatically from GitHub. Database migrations run before the new app version starts.

The app service uses Railway's native Node.js builder (Railpack), Node.js 24, and these commands:

| Setting | Value |
| --- | --- |
| Build | `pnpm run build` |
| Pre-deploy | `pnpm run db:deploy` |
| Start | `pnpm start` |
| Health check | `/api/health` |

Railway supplies `PORT`. The server binds to `0.0.0.0`.

Local development runs with `pnpm dev`.

## Behavior

The Cases panel selects the working case. The initial Maria L. Santos case loads the synthetic packet from `data/synthetic/`. Documents are generic JSON, Markdown, or text records; their filenames and categories are not required input slots. Upload sources in **Sources**. Replacing a source creates a new immutable document. Removing a source makes it inactive; historical citations still open the original document.

**Analyze** reads the selected case and produces a cited Policy, supported PolicyPaths, and a letter. **Reanalyze** reuses the saved Policy, archives prior edits when needed, and replaces the letter while preserving wording whose facts and policy reasoning remain valid. Use **Rebuild policy and reanalyze** when the policy interpretation or source needs replacing. Uploading documents and autosaving never start analysis.

Analysis continues while you switch cases or review panels. Other cases stay editable; the case being analyzed remains available to read. Dismissible notifications appear at the bottom right when analysis starts and stops. Completion shows elapsed time as minutes and seconds. Click a notification to open that case's analysis; finishing never switches cases automatically. Dismissing a running notice does not cancel the request.

The circular arrows beside Analyze reseed every case, clearing analyses, policies, letters, history, and all chats while keeping the cases and source documents. Analyze then creates the first analysis. Reseeding is available after running analyses finish.

The working letter saves every second while changed. In **Preview**, each citation opens and highlights the supporting passage in **Sources**. **Archive version** creates a separate immutable checkpoint. **History** opens the exact saved letter with its original citations; **Restore** brings it back into the working editor. The **Download letter** icon exports Markdown with the cited source excerpts as footnotes.

Each history entry can be renamed or deleted. Names change only the label. Deletion removes the entry and reclaims analyses, policy trees, and inactive sources once nothing still uses them. The working draft and its approval remain intact.

Policies own policy citations and are reused across runs. Runs own case-evidence citations and reference immutable source documents. Archives share those records through their originating run. TypeScript types and Zod schemas validate nested Policy and PolicyPath JSON before storage. See [DESIGN.md](DESIGN.md) for the full model.

The case chat receives the selected case's documents, assessment, and full current working letter as context. When asked to edit the letter, it uses **Edit draft** to save directly to the current draft without creating a history snapshot. It preserves the author's original wording wherever possible and rejects edits if the saved draft changed during generation. The editor refreshes after a chat edit; changes made while chat is running remain available for review if they conflict. Chat does not modify the saved analysis, Policy, sources, or history. A user message and its complete reply are saved together after generation and any tool calls finish. Retrying a completed request returns the saved exchange. An edit can be saved even if the following reply is interrupted; the editor still refreshes, and the incomplete reply remains available to resend.

The browser refreshes history every five seconds and when the window regains focus. The latest 50 messages provide model context; older messages remain in the chat history.

**Delete chat** opens a confirmation dialog before clearing that case's conversation. It leaves documents, analysis, drafts, and other conversations intact. Replies already streaming when the conversation is deleted cannot save themselves back into its history.

## Streaming and tools

OpenAI Responses API text and refusal deltas are forwarded immediately as newline-delimited JSON over one HTTP response. The browser renders each update as it arrives. There is no typewriter animation or replay of a fully generated answer.

Analysis uses the Vercel AI SDK with three source tools. `readAllDocuments` returns the full original documents in the case's analysis snapshot, including any retained sources for the reused Policy. `searchCaseEvidence` and `readSourcePassage` return original passages and nearby text from the same document. All three provide application-issued citation anchors. Each neighboring passage keeps its own anchor, so context does not widen a cited excerpt. Citation bodies are copied from source text, not generated by the model. The server validates source references, complete affirmative rule branches, and the separation between policy and case-evidence citations before saving a completed run and its letter. One bounded correction can address rejected model references; failed or cancelled analysis preserves the working letter.

Analysis orchestration, source tools, and validation live in `src/lib/appeal-run.ts`, `appeal-tools.ts`, and `appeal-validation.ts`. All system prompts live in `src/lib/system-prompts.ts`. Persistence and the case API use `appeal-store.ts` and `src/app/api/cases/`.

Model orchestration lives in `src/lib/chat-run.ts`, tool definitions and execution in `src/lib/chat-tools.ts`, and the browser transport in `src/lib/chat-api.ts`. The same response stays open across model/tool/model rounds. Adding a tool means adding its definition, executor, and public result formatter; the streaming transport stays the same.

Ordered model output and tool results are saved server-side so later turns retain tool context. Reasoning and raw tool arguments are excluded from public chat history. Only public text and tool cards are sent to the browser. Tool handlers receive the request and call IDs for any future side-effect deduplication; the demo tool has no external side effects.

## Checks

```sh
pnpm test
pnpm lint
pnpm typecheck
pnpm build
```

Run the optional model evaluations with:

```sh
pnpm eval:appeal --live --case all --output work/appeal-eval.json
```

These use the original packet and variants with missing or conflicting receptor results. They check policy logic, source citations, and preservation of valid author wording without accessing the database. They make provider calls only when `--live` is supplied.
