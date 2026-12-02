# Telcor take-home

A shared chat built with Next.js, TypeScript, Tailwind CSS, Prisma, PostgreSQL, and the OpenAI Responses API. Everyone sees the same conversation. There is no sign-in.

[Open the app](https://telcor-take-home-production.up.railway.app) · [Railway project](https://railway.com/project/0d71fe52-4731-42d8-a0ee-3b5f70e21aa0)

## Local development

Use Node.js 24 and a PostgreSQL database.

```sh
npm ci
cp .env.example .env.local
```

Set `DATABASE_URL` and `OPENAI_API_KEY` in `.env.local`, then run:

```sh
npm run db:generate
npm run db:deploy
npm run dev
```

Open http://localhost:7535. `OPENAI_MODEL` defaults to `gpt-4.1-mini`.

## Railway

The Railway project contains the app and PostgreSQL. The app's `DATABASE_URL` references the database service; `OPENAI_API_KEY` is a server environment variable. Neither secret belongs in Git.

Pushes to `main` deploy automatically from GitHub. Database migrations run before the new app version starts.

The app service builds the included Dockerfile with Node.js 24 and uses these commands:

| Setting | Value |
| --- | --- |
| Build | `npm run build` |
| Pre-deploy | `npm run db:deploy` |
| Start | `npm start` |
| Health check | `/api/health` |

Railway supplies `PORT`. The server binds to `0.0.0.0`.

## Behavior

Messages are stored in PostgreSQL. A user message and its reply are saved together after a successful API response. Retrying the same request does not duplicate the saved exchange. Failed requests leave the draft available to resend.

The browser refreshes shared history every five seconds and when the window regains focus. The latest 50 messages provide model context; older messages remain in the chat history. Responses are displayed as plain text.

## Checks

```sh
npm test
npm run lint
npm run typecheck
npm run build
```
