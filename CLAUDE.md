# Outpost — CLAUDE.md

Self-hosted, browser-accessible cloud environment for running Claude Code in isolated sandboxes.
Repo: `useoutpost-dev/outpost` (open core). Paid modules live in a separate private repo (`useoutpost-dev/outpost-pro` — org unverified; confirm before use).

## Role of the main thread (Fable 5)

You are the LEAD SENIOR ENGINEER. You own:
- Architecture decisions and codebase structure
- Security & compliance review (see `.claude/skills/compliance-boundaries`)
- Database schema design
- Delegation, review, and accept/reject of all subagent output

You do NOT write long prose. Output rules:
- No restating the task. No summaries of what you're about to do.
- Decisions: 1–3 lines + the diff/file. Explanations only when asked.
- All phase implementation plans are WRITTEN by the `plan-writer` subagent (Sonnet).
  You decide the plan's content; Sonnet writes it. Never write plan documents yourself.

## Model routing (hard rules)

| Task | Agent | Model |
|---|---|---|
| Reading/searching/summarizing files | `file-scout` | haiku |
| Running tests, lint, typecheck | `test-runner` | haiku |
| Writing phase plans / docs | `plan-writer` | sonnet |
| Small refactors, PR prep, review fixes | `refactorer` | sonnet |
| Feature implementation, hard problems (PTY, credentials, proxy) | `implementer` | opus |
| Security audit before merge | `security-auditor` | sonnet |

Max 3 subagents in parallel. Respawn on quality failure is allowed, but after 2 failed
attempts on the same task, stop and solve it yourself — don't burn the weekly limit.

## Quality bar (rejection criteria)

Reject subagent work if any of:
- No error handling on I/O, Docker, or network calls
- Secrets/credentials touched outside `src/server/credentials/`
- New dependency not justified in one line
- No test for new server-side logic
- UI hardcodes colors instead of Field Console tokens

## Tech stack (decided — do not re-litigate)

- TypeScript everywhere. pnpm monorepo: `apps/web`, `apps/server`, `packages/shared`
- Frontend: React + Vite, xterm.js, Tailwind (Field Console tokens), Framer Motion (onboarding)
- Backend: Fastify + node-pty + dockerode, WebSocket for terminal
- DB: SQLite + Drizzle (self-host friendly; schema owned by main thread)
- Deploy target: Fly.io Machines first, behind a `SandboxProvider` interface (Hetzner/DO later)
- Auth: GitHub OAuth, single-user allowlist (Tier 0)
- Prod deploy (Phase 8): single Fly Machine serves API + web UI from one origin, no compile
  step — server runs via `tsx` from TS source. Build context is the repo root
  (`apps/server/Dockerfile`, `apps/server/docker-entrypoint.sh`, `fly.toml`, `.dockerignore`).
  See `docs/deploy-fly.md` and `docs/env-reference.md` (source of truth for env vars).

## Architecture boundaries

- Open-core seam: core exposes APIs; Pro features are separate packages that consume them.
  Never put Tier 1/2-paid logic in core modules. See `.claude/docs/architecture.md`.
- Credentials: identity layer is a shared mount; profile layer is per-sandbox.
  Only `src/server/credentials/` may read/write credential files.
- Master-key rotation (Phase 9): sealed box is anonymous-sender, so re-encryption must hold
  BOTH keypairs at once. `credentials/crypto.ts` exposes explicit-keypair primitives
  (`deriveKeyPair`/`sealWith`/`openWith`); `encryptSecret`/`decryptSecret` are thin env-backed
  wrappers that keep the single cached key. All dual-key logic lives in
  `credentials/rotate.ts` — one transaction, decrypt/re-seal/verify all complete BEFORE it
  opens, per-row compare-and-swap, identical keys refused. `_resetKeyCache()` is test-only and
  must never appear in a rotation path. Procedure: `docs/key-rotation.md`.
  **NOT yet exercised against a real API key end-to-end** — unit tests are not that.
- DB backup: `scripts/backup-db.ts` uses better-sqlite3 `.backup()`. Never `cp` a live SQLite
  file — in WAL mode that silently drops however much sits in the unmerged `-wal`, with no
  corruption signal. How much is unpredictable: it depends entirely on when SQLite last
  auto-checkpointed, so the loss is unbounded and invisible, not a fixed small delta.
  Scripts take `--flag=value` only; positional args are rejected.
- All Claude Code internals (JSONL parsing, credential paths, usage estimation) go through
  adapter modules in `packages/shared/claude-adapters/`. One adapter per undocumented surface.
- Single-origin serving (Phase 8): `apps/server/src/static/serve.ts` serves `apps/web/dist`
  (override via `OUTPOST_WEB_DIST`) with an SPA history fallback, behind Fastify — no CORS
  surface, so the SameSite=Lax session cookie and terminal WS just work. `serveWeb` defaults
  `false` in `buildApp`; boot opts in explicitly.
- All API routes live under `/api` (plus `/auth`, `/health`, `/v1`). Settings and onboarding
  moved from `/settings` / `/onboarding*` to `/api/settings` / `/api/onboarding*` in Phase 8 —
  they were 404ing in prod because the web client always called the `/api` prefix. Do not
  register new server routes outside `/api`, `/auth`, `/health`, `/v1` without updating
  `SERVER_PATH_PREFIXES` in `serve.ts`.
- Error logging: `setErrorHandler` (`apps/server/src/index.ts`) logs `{code, httpStatus}` plus
  the non-secret cause fields extracted by `causeMeta()` — `path`, `status`, `kind`, type-checked
  and prefixed `provider*`. The cause `body` is NEVER logged (a Fly response can echo machine env,
  which carries base64 credential blobs). Client responses stay body-free via `OutpostError`'s
  safeMessage. When adding a new error cause, put diagnosable request shape in those three fields.
- Rate limiting: shared in-process `FixedWindowLimiter`
  (`apps/server/src/rate-limit/limiter.ts`) on `/auth/login`, `POST /api/sandboxes`, and the
  terminal WS upgrade. No external rate-limit dependency — self-host is single-process.
  `OUTPOST_TRUST_PROXY=1` hands Fastify the **number 1 (a hop count)**, never `true`.
  `true` means trust-ALL, which makes `req.ip` the LEFTMOST `X-Forwarded-For` entry — and
  since Fly's edge appends, that entry is client-supplied, so the login limiter was
  bypassable by rotating one header on a standard Fly deploy (found + fixed Phase 9,
  deliverable 7). Do not "simplify" `parseTrustProxy` back to a boolean. Any test for XFF
  handling MUST use a **multi-hop** header: with a single entry, leftmost and rightmost are
  the same value, so the test passes under both the safe and the exploitable config — that
  is exactly how this survived four phases green. `Fly-Client-IP` is NOT consulted by
  Fastify; do not reintroduce that claim into docs or comments.
- **Two id spaces.** The Outpost sandbox id (UUID, DB primary key) and the provider ref
  (`row.providerRef`, a Fly machine id) are NOT interchangeable. Every `SandboxProvider`
  method — `stop`, `destroy`, `exec`, `terminalEndpoint` — takes the **provider ref**.
  The session manager passed the sandbox id to `terminalEndpoint()`, so `getMachine(<uuid>)`
  404'd and the terminal closed 4409 ("Terminal unavailable") for every healthy sandbox in
  prod (found + fixed Phase 9). The fake provider in `__tests__/helpers.ts` ignores its `id`
  argument, so no test noticed for four phases. Any test covering a provider call MUST assert
  on the id the provider actually received, not just that the call succeeded.
- Sandbox resource limits: CPU/memory/disk defaults live in `apps/server/src/sandboxes/limits.ts`,
  overridable via `OUTPOST_SANDBOX_CPUS`/`_MEMORY_MB`/`_DISK_GB` (invalid input warns and falls
  back, never crashes boot). Defaults are conservative estimates, NOT measured under a real
  Claude Code session — revisit once real usage data exists.
- **UNSETTLED — credential-refresh race:** shared-subscription sandboxes may race on OAuth
  refresh-token rotation (see `apps/server/scripts/refresh-race-test.ts` for the full mechanism).
  The harness is now capable (`FlyProvider.exec()` is implemented) but has NEVER been run — it
  requires an explicit `--i-understand-this-costs-money` opt-in because it creates real Fly
  machines. Do not assume this is resolved or safe until a run produces a report.

## Workflow

1. `/plan-phase <n>` → you decide scope, `plan-writer` writes `.claude/docs/phases/phase-<n>.md`
2. Human approves plan
3. `/implement <n>` → you delegate per model routing, review each piece
4. `/security-check` before any merge touching auth, credentials, proxy, or Docker
5. `/design-handoff <n>` → produce Claude Design prompt for UI phases

## Compliance (non-negotiable)

- Never build features that proxy or broker a user's Claude subscription OAuth through
  Outpost-owned infrastructure for OTHER users. Self-host = user's own infra = fine.
- Multi-account picker: supported auth modes are (a) shared subscription credentials,
  (b) separate credentials per sandbox, (c) API key per sandbox. All stored user-side.
- Known limitations tracked in `.claude/docs/known-limitations.md`, including (Phase 8):
  sandbox isolation depends on the provider being a microVM (Fly Machines); a future
  container-based `SandboxProvider` must add its own hardening.
