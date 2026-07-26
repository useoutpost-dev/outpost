# Phase 9 — First Deployment & Real-Infra Validation

## Goal
Phase 8 built a deploy path and a race harness but validated neither — every open item
needs real infra. Phase 9 does the first real Fly deploy, then uses it to close the items
Phase 8 filed as unresolved with measured data instead of estimates.

## Deliverables
- [ ] First real Fly deploy from a CLEAN environment, following `docs/deploy-fly.md`
      verbatim as a stranger would. Every doc inaccuracy found is fixed. Two Fly apps
      (server + sandbox), volume, secrets via `flyctl secrets set`.
- [ ] Verify the Phase 8 deploy assumptions that have never run in prod: single-origin
      serving of `apps/web/dist` (SPA fallback + `SERVER_PATH_PREFIXES`), `/health`
      passing, `setpriv` root-drop in `docker-entrypoint.sh` actually dropping
      privileges, migrations running on boot, DB persisting on the mounted volume
      across a redeploy.
- [ ] End-to-end smoke on the deployed instance: GitHub OAuth login through the
      allowlist, create a sandbox, attach a terminal, run a real Claude Code session,
      verify session survival + reattach, telemetry rows landing in the usage tables.
- [ ] Credential-refresh race: RUN the harness. Human go/no-go required before running.
      Produce a report either way and update `.claude/docs/known-limitations.md` +
      the UNSETTLED note in `CLAUDE.md` with the outcome.
- [ ] Measure sandbox resource limits under a real Claude Code session with an active
      dev server; set `limits.ts` defaults from measurements; replace the "conservative
      estimates, NOT measured" caveats in `CLAUDE.md` / `known-limitations.md` /
      `docs/deploy-fly.md` with real numbers.
- [ ] Validate preview proxy on live Fly: wildcard DNS + TLS for
      `*.OUTPOST_PREVIEW_DOMAIN`, public/private port toggle, framework HMR over WSS.
- [ ] Rate limiting verified against a real deployment behind Fly's proxy —
      `OUTPOST_TRUST_PROXY` + `X-Forwarded-For` produce correct per-client buckets
      and cannot be spoofed when the opt-in is off. (`Fly-Client-IP` was named here
      originally; Fastify never reads it — measured 2026-07-26, claim removed.)
      Code fix landed: `trustProxy` is a hop count, not a boolean, because `true`
      meant trust-all and took the client-controlled LEFTMOST XFF entry. Live
      confirmation against the real deployment is still OUTSTANDING.
- [ ] Operational basics for day 2: DB backup/restore procedure for the SQLite volume,
      documented `OUTPOST_MASTER_KEY` rotation path with API-key re-encryption.
- [ ] Full regression green + `/security-check` on any code changed by this phase.

### Non-goals
- No Tier 1/Pro module work.
- No multi-user or multi-tenant features.
- No additional `SandboxProvider` (Hetzner/DO).
- No new product surface.

This phase is validation and debt closure, not feature work.

## Files to create/change
- `docs/deploy-fly.md` — fix every inaccuracy found during the clean-room walkthrough
- `docs/env-reference.md` — reconcile against actual deploy (`.env.example` diff per
  its own "Unverified" note)
- `docs/backup-restore.md` — new: SQLite volume backup/restore procedure
- `docs/key-rotation.md` — new: `OUTPOST_MASTER_KEY` rotation + API-key
  re-encryption procedure
- `apps/server/scripts/refresh-race-test.ts` — fixes only if the run surfaces a bug in
  the harness itself; the harness logic is not being re-designed
- `apps/server/src/sandboxes/limits.ts` — update `SANDBOX_LIMIT_SPECS` fallbacks from
  measured data
- `apps/server/src/credentials/**` — server-side refresh lock, ONLY if the race is
  reproduced AND the fix is small (see Risks)
- `.claude/docs/known-limitations.md` — update the race-condition, resource-limit, and
  preview-HMR entries with measured outcomes (execution phase, not this plan)
- `CLAUDE.md` — update the UNSETTLED credential-refresh note and the "conservative
  estimates" limits note with real outcomes (execution phase, not this plan)
- `apps/server/scripts/` — new one-off scripts as needed for backup/restore and
  key-rotation verification, if not documentation-only

## Task breakdown
1. Clean-room deploy walkthrough (fresh Fly org/app, unset shell — not the dev
   machine's configured env), fixing docs as issues are found —
   **implementer (opus)**, doc-only fixes handed to **refactorer (sonnet)**
2. Deploy-assumption verification (single-origin serving, `/health`, `setpriv`
   root-drop, migrations-on-boot, volume persistence across redeploy) —
   **implementer (opus)**
3. End-to-end product smoke (OAuth, sandbox, terminal, Claude Code session,
   reattach, telemetry) — **implementer (opus)**
4. Credential-refresh race — human go/no-go, then `/preflight`, then run —
   **implementer (opus)**
5. Resource-limit measurement under a real Claude Code session + dev server —
   **implementer (opus)**
6. Preview proxy live validation (DNS/TLS/HMR) — **implementer (opus)**, gated on
   DNS/TLS being ready; human go/no-go before provisioning
7. Rate-limit verification behind Fly's proxy — **implementer (opus)**
8. Backup/restore + key-rotation docs and any supporting scripts —
   **refactorer (sonnet)**
9. Doc/known-limitations/CLAUDE.md updates reflecting all measured outcomes —
   **refactorer (sonnet)**
10. Full regression: lint/typecheck/tests — **test-runner (haiku)**
11. Security pass on any changed code (credential lock, scripts, docs touching
    secrets) — **security-auditor (sonnet)**

Max 3 subagents in parallel. Tasks 4, 5, 6, and 7 each touch live Fly infra — do not
run more than one infra-mutating task at a time even if parallel slots are free,
unless they are confirmed to target different Fly apps/resources with no shared
state.

## Dependencies
- Phase 8 (merged, commit e5e3549 / PR #19) — this phase starts from its state.
- Deliverable 1 (first deploy) gates deliverables 2–8; nothing else can run without a
  live deployment.
- Deliverables 4 (race test) and 5 (limit measurement) can run in parallel once
  deployed — they exercise different sandboxes.
- Deliverable 6 (preview proxy) is gated on wildcard DNS + TLS being ready; this can
  block indefinitely on DNS propagation and is independent of 4/5.
- Deliverable 7 (rate limiting) only needs the base deployment, not 4/5/6.
- Deliverable 8 (backup/key-rotation docs) only needs the base deployment.

## Risks & gotchas
- **Real spend, no hard cap.** Deliverables 4, 5, and 6 all spend real Fly money.
  Require explicit human go/no-go before EACH one starts (not just once for the
  phase), run `/preflight` before each, and tear down every machine/volume created
  once the run ends — a forgotten 5-machine race test bills indefinitely. Print
  leaked-resource IDs loudly if teardown fails (the harness already does this; the
  human running it must actually check for leaks with `fly machines list` after).
- **Clean-room deploy cannot be faked from the dev machine.** The dev machine already
  has flyctl auth, env vars, and cached state. Use a fresh Fly org/app (or at minimum
  a fresh shell with no Outpost env vars set and a scratch clone) — otherwise doc
  gaps that a real stranger would hit get silently skipped.
- **A single race-test run does not prove absence of the race.** The race is
  timing-dependent on OAuth refresh-token TTL. State explicitly in the report how
  many runs and what duration constitute evidence (the harness already recommends
  overnight/480 min as the default — do not shorten it to save cost without noting
  the tradeoff). A negative result must be reported as "not observed", never
  "resolved" or "safe" — update `known-limitations.md` and the CLAUDE.md UNSETTLED
  note with that exact framing.
- **Measured resource limits are workload-dependent.** Document the exact workload
  used (what Claude Code session, what dev server, what language/toolchain) next to
  the numbers — a measurement without its workload is not reproducible and should not
  be trusted as a general default.
- **Wildcard TLS can block deliverable 6 indefinitely.** DNS propagation and cert
  issuance are outside this repo's control. If it's not ready within a reasonable
  window, file deliverable 6 as still-open with the blocking reason, do not stall the
  rest of the phase on it.
- **Compliance boundary on deliverable 4.** The race test must run against the
  operator's own single Claude subscription only — never brokering one user's OAuth
  subscription to other users. Self-host on the user's own infra is fine; this is not
  a multi-tenant test.
- Checklist/doc findings can balloon scope during the clean-room walkthrough — fix
  what's found, file the rest, don't let deliverable 1 become unbounded.

## Done when
- A clean-room deploy following `docs/deploy-fly.md` alone reaches a working login and
  a running sandbox, and every inaccuracy hit along the way is fixed in the doc.
- Every Phase 8 "never run in prod" assumption (single-origin serving, `/health`,
  `setpriv` root-drop, migrations-on-boot, volume persistence) is verified live, with
  the verification method noted.
- The end-to-end smoke (OAuth → sandbox → terminal → Claude Code session → reattach →
  telemetry) has actually run once against the live deployment.
- The credential-refresh race test has run at least one full-duration pass with human
  go/no-go and `/preflight` beforehand; its outcome is documented as CLOSED WITH DATA
  (reproduced + mitigated, or reproduced + filed with workaround) or RE-FILED as
  "not observed in N runs of duration D" — never re-worded as simply "resolved".
- `limits.ts` defaults reflect a documented measured workload, not a guess; the
  "conservative estimates, NOT measured" caveats are replaced everywhere they appear
  (CLAUDE.md, known-limitations.md, deploy-fly.md) or explicitly re-filed if
  measurement was inconclusive.
- Preview proxy is either validated live (DNS/TLS/HMR all confirmed) or re-filed in
  `known-limitations.md` with the specific blocker (e.g. DNS propagation) — not left
  silently unresolved.
- Rate limiting behind Fly's proxy is confirmed to bucket per real client IP with
  `OUTPOST_TRUST_PROXY=1`, and confirmed spoofable/broken when that opt-in is off
  (proving the flag does what the docs claim).
- Backup/restore and key-rotation procedures exist as docs, and key-rotation was
  actually exercised once against a test API key to confirm re-encryption works.
- Every open item this phase touched is either CLOSED WITH DATA or RE-FILED with a
  measured reason in `known-limitations.md` — not merely re-worded.
- Full regression (lint, typecheck, tests) is green and `/security-check` has run on
  any code this phase changed.
