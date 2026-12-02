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

Messages are stored in PostgreSQL. A user message and its reply are saved together after a successful API response. Retrying the same request does not duplicate the saved exchange. Failed requests leave the draft available to resend.

The browser refreshes shared history every five seconds and when the window regains focus. The latest 50 messages provide model context; older messages remain in the chat history. Responses are displayed as plain text.

## Checks

```sh
pnpm test
pnpm lint
pnpm typecheck
pnpm build
```
