# Updating the pinned Claude Code version

The sandbox image pins an exact Claude Code CLI version. This is deliberate —
sandboxes must be reproducible, and Claude Code's on-disk credential shape and
usage behavior are undocumented surfaces that can change between releases. This
doc covers bumping that pin safely.

## What pins the version

| File | What it pins |
|---|---|
| `packages/sandbox-image/Dockerfile` | `ARG CLAUDE_CODE_VERSION=2.1.208` — the exact `@anthropic-ai/claude-code` npm version installed into the image. |
| `packages/sandbox-image/README.md` | Documents the current pin in its "Pinned versions" table. Keep this in sync. |

## The rule: one adapter per undocumented surface

Per `CLAUDE.md`: all Claude Code internals — credential file paths, JSON
shapes, usage estimation — go through adapter modules in
`packages/shared/claude-adapters/src/`. Nothing outside those files may
hardcode this knowledge. When you bump the pinned version, re-verify each
adapter against the new CLI release; if something changed, the fix belongs
**only** in the relevant adapter file and its test — never in the entrypoint,
routes, repo, or UI that consume it.

Current adapters:

- `packages/shared/claude-adapters/src/credentials.ts` — owns the credential
  file path and JSON shape.
- `packages/shared/claude-adapters/src/usage-estimate.ts` — owns the
  subscription usage heuristic.

## Step-by-step

### 1. Find the target version

```sh
npm view @anthropic-ai/claude-code version
```

Also skim the CLI's changelog/release notes for anything touching
authentication, credential storage, or usage/cost reporting — those are the
areas the adapters depend on.

### 2. Bump the Dockerfile pin

Edit `ARG CLAUDE_CODE_VERSION=<x.y.z>` in `packages/sandbox-image/Dockerfile`
(one-line change per its own comment). Update the version in the "Pinned
versions" table in `packages/sandbox-image/README.md` to match.

### 3. Re-verify `credentials.ts`

`packages/shared/claude-adapters/src/credentials.ts` currently asserts:

- **Path**: `/home/outpost/.claude/.credentials.json` (Linux, `HOME=/home/outpost`,
  since sandboxes run Claude Code as the non-root `outpost` user).
- **Shape**: a top-level `claudeAiOauth` object with non-empty string
  `accessToken` and `refreshToken` (extra fields like `expiresAt`, `scopes`,
  `subscriptionType` are tolerated).

After bumping the version, build the new sandbox image, log in interactively
inside a running container, and inspect the actual credential file:

```sh
docker build -t outpost-sandbox:test packages/sandbox-image
docker run --rm -it --privileged outpost-sandbox:test bash
# inside the container, as outpost (or su outpost):
claude login   # or whatever the new CLI's login flow is
cat /home/outpost/.claude/.credentials.json
```

Confirm the path hasn't moved and the JSON still has `claudeAiOauth.accessToken`
/ `claudeAiOauth.refreshToken`. If either changed, update
`CLAUDE_CREDENTIALS_PATH` and/or `validateCredentialsBlob` in `credentials.ts`
— and only there.

### 4. Re-verify `usage-estimate.ts`

`packages/shared/claude-adapters/src/usage-estimate.ts` is explicitly
drift-prone: it estimates "% of weekly subscription allowance used" against a
hardcoded `NOTIONAL_WEEKLY_ALLOWANCE_USD = 250`, which has **no official
source** (see the file's own comments). This constant will go stale whenever
Anthropic revises pricing or tier limits, independent of the CLI version
itself — but a version bump is a natural checkpoint to also revisit it.

Re-check:

- Anthropic's current published pricing/tier pages for anything suggesting the
  notional weekly allowance should move.
- Whether the new CLI version changes what usage/cost fields Claude Code emits
  over OTLP telemetry (`CLAUDE_CODE_ENABLE_TELEMETRY=1`, consumed by the
  server's collector — see `apps/server/src/telemetry/`). If the emitted
  fields change shape, `UsageTotals` in `usage-estimate.ts` and whatever code
  builds it from collected metrics both need updating.

If you change the constant, update the comment block above it explaining the
reasoning and source (even if the source is "rough community consensus" —
honesty over false precision, per the file's own stated design goal of never
reporting `'high'` confidence).

### 5. Run the adapter tests

```sh
pnpm --filter @outpost/claude-adapters test
```

This runs `packages/shared/claude-adapters/src/__tests__/credentials.test.ts`
and `.../usage-estimate.test.ts` (vitest). Add or update test cases for any
shape change you made in steps 3–4 before merging.

You can also run the full workspace test/lint/typecheck to catch any code
outside the adapters that assumed the old shape (it shouldn't exist, per the
one-adapter rule, but verify):

```sh
pnpm test
pnpm typecheck
```

### 6. Rebuild and push the image

```sh
cd packages/sandbox-image
docker build \
  -t ghcr.io/useoutpost-dev/outpost-sandbox:cc-<x.y.z> \
  -t ghcr.io/useoutpost-dev/outpost-sandbox:latest .
docker push ghcr.io/useoutpost-dev/outpost-sandbox:cc-<x.y.z>
docker push ghcr.io/useoutpost-dev/outpost-sandbox:latest
```

### 7. Point the server at the new image

Update `OUTPOST_SANDBOX_IMAGE` on the server app (`flyctl secrets set
--app <your-server-app> OUTPOST_SANDBOX_IMAGE=ghcr.io/useoutpost-dev/outpost-sandbox:cc-<x.y.z>`).
New sandboxes pick up the new image on creation; existing running sandboxes
keep whatever image they were created with until destroyed and recreated
(`packages/sandbox-image/README.md`).

## When an adapter breaks

If, after a bump, sandboxes fail to seed credentials or usage numbers go
obviously wrong:

1. Confirm it's the adapter and not something else: check `entrypoint.sh`
   logs (`[entrypoint] warn: OUTPOST_CLAUDE_CREDENTIALS_B64 failed to decode`
   or similar) and the server logs around credential capture / usage routes.
2. Fix the adapter file only (`credentials.ts` or `usage-estimate.ts`), plus
   its test. Do not patch the symptom in the entrypoint, routes, repo, or UI —
   that recreates the exact hardcoding-in-multiple-places problem the adapter
   boundary exists to prevent.
3. If you cannot determine the new shape from your own testing, do not guess.
   Leave the adapter failing loud (throwing / returning `percent: null` with
   an honest `method` string) rather than emitting a plausible-looking wrong
   value.
4. Re-run `pnpm --filter @outpost/claude-adapters test` before pushing a new
   image.
