# Environment variable reference

Every environment variable Outpost's server reads, what it's for, and what
happens if it's missing or malformed. This is the source of truth; other docs
link here instead of repeating the table.

- Setup walkthrough (which vars to set, in what order): `docs/deploy-fly.md`
- Bumping the pinned Claude Code version: `docs/updating.md`

All required vars are validated at boot in `loadBootConfig()`
(`apps/server/src/index.ts`). A missing or malformed required var makes the
server refuse to start, with a loud error — it never boots into a half-broken
state. Values are never echoed back in error messages.

## Required

These must be set for the server to start.

| Var | Required | Default | Example | Notes |
|---|---|---|---|---|
| `GITHUB_CLIENT_ID` | yes | none | `Iv1.a1b2c3d4e5f6a7b8` | GitHub OAuth App client ID. Read in `auth/github.ts: loadGithubConfig`. |
| `GITHUB_CLIENT_SECRET` | yes | none | `9f8e7d6c5b4a3f2e1d0c9b8a7f6e5d4c3b2a1f0e` | GitHub OAuth App client secret. Never logged. |
| `OUTPOST_BASE_URL` | yes | none | `https://outpost-server.fly.dev` | Public base URL of this server instance. The OAuth callback URL (`/auth/callback`) is derived from this, never hardcoded (`auth/github.ts: callbackUrl`). No trailing slash needed. |
| `OUTPOST_ALLOWED_GITHUB_IDS` | yes | none — empty means refuse to boot | `12345678,98765432` | Comma-separated **numeric** GitHub user IDs (not usernames — usernames can be re-registered by someone else). Every non-empty entry must be numeric or boot throws. Re-checked on every request, never cached (`auth/middleware.ts: parseAllowedIds`, `isAllowed`). |
| `FLY_API_TOKEN` | yes | none | `fo1_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789` | Fly API token the server uses to create/destroy sandbox machines via the Fly Machines API. |
| `FLY_SANDBOX_APP` | yes | none | `outpost-sandboxes` | Name of the (separate, never-deployed-to) Fly app that holds sandbox machines. |
| `FLY_REGION` | yes | none | `iad` | Fly region code. Sandbox volume and machine must share this region or machine start silently fails. |
| `OUTPOST_SANDBOX_IMAGE` | yes | none | `ghcr.io/useoutpost-dev/outpost-sandbox:cc-2.1.208` | Image reference sandbox machines are created from. |
| `OUTPOST_COLLECTOR_ENDPOINT` | yes | none | `https://outpost-server.fly.dev/v1/metrics` | OTLP endpoint the server exposes; injected into every sandbox as `OTEL_EXPORTER_OTLP_ENDPOINT`. |
| `OUTPOST_COLLECTOR_TOKEN` | yes | none | `3f2c9a8b7e6d5c4b3a2f1e0d9c8b7a6f5e4d3c2b1a0f9e8d7c6b5a4f3e2d1c0b` | Bearer token gating `POST /v1/metrics`. Must be at least 32 characters or boot throws. Generate with `openssl rand -hex 32`. Injected into every sandbox's `OTEL_EXPORTER_OTLP_HEADERS`; never logged. |
| `OUTPOST_MASTER_KEY` | yes | none | `Nk3f8s7Qy1v0Xw2ZbT6c4Rp9LmD5hUgAeKjSiVoNqIw=` | Encrypts stored credentials/API keys at rest (libsodium sealed box). Must decode from base64 to exactly 32 bytes or boot throws. Generate with `openssl rand -base64 32`. **Losing this key is unrecoverable** — every stored credential/API key becomes permanently undecryptable (`credentials/crypto.ts`). Back it up out-of-band, never commit it. Rotation (as opposed to recovery) *is* supported: see `docs/key-rotation.md` and `credentials/rotate.ts`. Changing this value without running that rotation invalidates all existing ciphertext. |

## Optional

Unset falls back to the listed default; nothing here stops the server from
starting.

| Var | Required | Default | Example | Notes |
|---|---|---|---|---|
| `OUTPOST_PREVIEW_DOMAIN` | no | unset — preview proxy not wired | `preview.example.com` | Bare domain only: no scheme, no port, no path. Validated at boot; a malformed value throws (fails loud rather than silently disabling the proxy). When set, port-forwarding preview requests are proxied ahead of the auth gate (public ports skip auth; private ports are checked inside the proxy). |
| `OUTPOST_DB_PATH` | no | `outpost.db` (relative to process cwd) | `/data/outpost.db` | SQLite file path, used by both the runtime (`db/client.ts`) and `drizzle-kit` migrations (`drizzle.config.ts`). Point this at a mounted volume for persistence across deploys. |
| `PORT` | no | `3001` | `8080` | HTTP port the server listens on. A blank or non-numeric value (e.g. a stray `PORT=` line) falls back to `3001` rather than binding a random ephemeral port. |
| `OUTPOST_WEB_DIST` | no | `apps/web/dist` (resolved relative to the server source) | `/app/apps/web/dist` | Directory holding the built web UI, served on the same origin as the API with an SPA history fallback (`static/serve.ts`). If the directory has no `index.html`, the server logs a warning and serves the API only — it does not crash. Build it with `pnpm --filter @outpost/web build`; the Docker image does this for you. |
| `OUTPOST_INSECURE_COOKIES` | no | unset — cookies are `Secure` | `1` | Dev-only escape hatch: set to exactly `1` to drop the `Secure` flag on session/state cookies for plain-HTTP local development. **Never set this in production** — it lets the session cookie travel over unencrypted HTTP. |
| `NODE_ENV` | no | unset | `test` | Only ever compared `=== 'test'` (`proxy/proxy.ts`), to gate a test-only DNS lookup override for the preview proxy. Not a general-purpose env-mode switch; do not rely on other values doing anything. |
| `OUTPOST_SANDBOX_CPUS` | no | `2` | `4` | Deployment-wide default vCPU count for new sandboxes (per-sandbox `resources` input can override). Must be a plain integer in `[1, 64]`; anything else (non-integer, out of range, unset) logs a warning and falls back to the default rather than failing boot. Defined in `apps/server/src/sandboxes/limits.ts`. |
| `OUTPOST_SANDBOX_MEMORY_MB` | no | `4096` | `8192` | Deployment-wide default sandbox memory in MB. Same integer/range validation as above, range `[256, 262144]`. |
| `OUTPOST_SANDBOX_DISK_GB` | no | `10` | `20` | Deployment-wide default sandbox disk in GB. Same integer/range validation as above, range `[1, 2000]`. |
| `OUTPOST_TRUST_PROXY` | no | unset — `req.ip` is the raw socket peer | `1` | Set to exactly `1` to derive `req.ip` (used as the pre-session rate-limit key, e.g. `/auth/login`) from the last (proxy-appended) entry of `X-Forwarded-For` instead of the socket peer (`index.ts: parseTrustProxy`). This trusts exactly one proxy hop, so Fastify takes the rightmost XFF entry, not the leftmost. Only set this when a proxy you trust (like Fly's edge) sits in front of the server and appends that header itself — if the server is directly reachable, the header is attacker-controlled and the login rate limiter can be bypassed by rotating it. |

## Sandbox-injected (do not set these yourself)

These are written into each sandbox machine's env by the server at create
time (`apps/server/src/sandboxes/service.ts`) and read inside the sandbox
image (`packages/sandbox-image/entrypoint.sh`). They are not operator-facing
config — they're generated per-sandbox and change per-sandbox. Listed here
only for completeness.

| Var | Set by | Purpose |
|---|---|---|
| `OUTPOST_CLAUDE_CREDENTIALS_B64` | `credentialsService.envForAccount` → sandbox env, decoded in `entrypoint.sh` | Base64-encoded Claude credential file, seeded into `/home/outpost/.claude/.credentials.json` (600/700 perms) on boot. A bad decode logs a warning and the sandbox boots without seeded credentials rather than failing. |
| `OUTPOST_TERMINAL_TOKEN` | `sandboxes/service.ts: create` (`crypto.randomBytes(32).toString('hex')`, per sandbox) | Bearer token required by the in-sandbox terminal daemon (`entrypoint.sh`); the daemon refuses to start without it. Never appears in event payloads or logs. |
| `ANTHROPIC_API_KEY` | `credentialsService.envForAccount` (api-key accounts only) | Set only when the attached account uses the API-key auth mode instead of shared/per-sandbox subscription credentials. Absent for OAuth-credential accounts. |
| `CLAUDE_CODE_ENABLE_TELEMETRY`, `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_PROTOCOL`, `OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_RESOURCE_ATTRIBUTES` | `sandboxes/service.ts: create` | OTLP telemetry wiring so Claude Code inside the sandbox reports usage back to the server's collector. `OTEL_EXPORTER_OTLP_HEADERS` carries `OUTPOST_COLLECTOR_TOKEN` as a bearer header, sourced from server config, never from `process.env` directly. |
| `OTEL_LOG_USER_PROMPTS` | never set — intentional | **Deliberately never enabled.** If set, Claude Code's telemetry would include the literal text of user prompts. Outpost's collector is designed to capture usage/cost metrics only, never prompt content, so this stays off unconditionally. Do not add it. |

## `.env.example`

A tracked template lives at `apps/server/.env.example` — note it is under
`apps/server/`, not the repo root, which is easy to miss. Copy it to
`apps/server/.env` and fill in the Required values before first boot.

Every var in the Required and Optional tables above belongs in that template;
sandbox-injected vars in the third table should not, since operators never set
them directly.

Reconciled against these tables on 2026-07-26; the template now carries every
Required and Optional var, split under explicit `REQUIRED` / `OPTIONAL` headers.
The gap that mattered was `OUTPOST_MASTER_KEY`: required since phase 4 and absent
from the template, so anyone setting up from it hit a boot failure with no
corresponding line to fill in. `OUTPOST_WEB_DIST`, `OUTPOST_TRUST_PROXY`, and the
three `OUTPOST_SANDBOX_*` resource vars were also missing and are now present as
commented-out lines with their valid ranges.

Note that the three `OUTPOST_SANDBOX_*` vars are read via
`SANDBOX_LIMIT_SPECS[...].envVar` in `sandboxes/limits.ts`, not as literal
`env.OUTPOST_SANDBOX_CPUS` property reads — grepping the source for the literal
names will not find them.
