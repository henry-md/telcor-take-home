# Telcor take-home

A shared chat built with Next.js, TypeScript, Tailwind CSS, Prisma, PostgreSQL, and the OpenAI Responses API. Everyone sees the same conversation. There is no sign-in.

[Open the app](https://telcor-take-home-production.up.railway.app) · [Railway project](https://railway.com/project/0d71fe52-4731-42d8-a0ee-3b5f70e21aa0)

## Local development

Use Node.js 24 and pnpm (the version is pinned in `package.json`). Local development connects to the same Railway PostgreSQL database as the deployed app. This checkout's `.env.local` is already configured with its public connection URL and TLS certificate.

```sh
pnpm install --frozen-lockfile
pnpm db:generate
pnpm dev
```

Open http://localhost:7535. `OPENAI_MODEL` defaults to `gpt-4.1-mini`.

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

Messages are stored in PostgreSQL. A user message and its complete reply are saved together after generation and any tool calls finish. Retrying a completed request returns the saved exchange without simulating another stream. Interrupted responses stay visibly incomplete and leave the draft available to resend.

The browser refreshes shared history every five seconds and when the window regains focus. The latest 50 messages provide model context; older messages remain in the chat history. Other visitors see completed exchanges through this shared history.

**Delete chat** opens a confirmation dialog before permanently clearing the conversation for everyone. Replies that were already streaming when the chat was deleted cannot save themselves back into the cleared history.

## Streaming and tools

OpenAI Responses API text and refusal deltas are forwarded immediately as newline-delimited JSON over one HTTP response. The browser renders each update as it arrives. There is no typewriter animation or replay of a fully generated answer.

Click **Try tool demo** in an empty chat, then send the filled prompt, or ask the assistant to run the demo tool. The model calls `demo_tool`, a server function that returns a confirmation and the current server time. Its card appears inline with the streamed text and is preserved after reload. The model may call the tool before producing any text; the card shows its progress during that time.

Model orchestration lives in `src/lib/chat-run.ts`, tool definitions and execution in `src/lib/chat-tools.ts`, and the browser transport in `src/lib/chat-api.ts`. The same response stays open across model/tool/model rounds. Adding a tool means adding its definition, executor, and public result formatter; the streaming transport stays the same.

Ordered model output and tool results are saved server-side so later turns retain tool context. Reasoning and raw tool arguments are excluded from public chat history. Only public text and tool cards are sent to the browser. Tool handlers receive the request and call IDs for any future side-effect deduplication; the demo tool has no external side effects.

## Checks

```sh
pnpm test
pnpm lint
pnpm typecheck
pnpm build
```
