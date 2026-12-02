## Project database

Local development and the deployed app use the same Railway PostgreSQL database. Local `.env.local` uses its public connection URL; the deployed app uses its private connection URL. Do not create or use a local PostgreSQL or SQLite database for this project. Use HTTP fixtures for isolated UI failure tests.

Use pnpm for installs, scripts, and dependency changes. Keep `pnpm-lock.yaml` committed and use the pnpm version pinned in `package.json`.

Deploy with Railway's native Node.js builder (Railpack). Keep the repository free of Docker-specific build files. Start local development with `pnpm dev`.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

<!-- BEGIN:nextjs-agent-upgrade -->

## Next.js upgrade reminders

Upgrade reminders emitted by this project's installed Next.js CLI during `next dev` or `next build` are part of the `experimental.agentUpgrade` workflow. Follow these reminders' instructions while respecting user instructions declining upgrades.

<!-- END:nextjs-agent-upgrade -->
