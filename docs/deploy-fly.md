# Deploying Outpost on Fly.io

This walks through getting a self-hosted Outpost instance running on Fly.io: from
`git clone` to a working GitHub login and a running sandbox.

Outpost is **two Fly apps**:

1. **Server app** — the Fastify API, auth, and DB. You `fly deploy` this one.
2. **Sandbox app** — an empty Fly app that only exists to hold sandbox machines.
   The server creates and destroys machines in it programmatically via the Fly
   Machines API (`apps/server/src/sandboxes/providers/fly/fly-client.ts`). You
   never `fly deploy` into it.

The server app ships with `fly.toml` (repo root) and `apps/server/Dockerfile`.

**Verified against a real Fly account on 2026-07-26** (apps `outpost-server` /
`outpost-sandboxes`, region `iad`): `flyctl deploy` succeeds, the machine passes
its `/health` check, migrations run at boot, the SQLite DB persists on the
mounted `outpost_data` volume, the web UI and its SPA deep-link fallback serve
from the same origin, and `/api/*` returns `401` when unauthenticated. A sandbox
image built per step 4 boots on a Fly machine as `x86_64` with `dockerd` running
as root, the terminal daemon dropped to the non-root `outpost` user, and
Docker-in-Docker usable from that user.

Still unverified: app names, region, and volume sizing are this deploy's
choices, not defaults you should inherit — check them for your own setup. The
full application smoke (GitHub OAuth login, sandbox create through the API,
terminal attach, telemetry rows) has not been run end-to-end.

## Prerequisites

- A Fly.io account with billing enabled (volumes and machines are not free-tier).
- [`flyctl`](https://fly.io/docs/flyctl/install/) installed and logged in
  (`flyctl auth login`).
- `docker` installed locally (to build the sandbox image).
- A GitHub account you control, to create an OAuth App.
- Node >=22 and pnpm 9.10.0 locally if you want to run anything outside Docker
  (`packageManager` pin in the root `package.json`).

## 1. Clone and install

```sh
git clone https://github.com/useoutpost-dev/outpost.git
cd outpost
pnpm install
```

## 2. Decide your server's base URL

You need a stable public URL for the server app before creating the GitHub OAuth
app, because the OAuth callback URL is derived from it
(`apps/server/src/auth/github.ts: callbackUrl`) — never hardcoded. If you deploy
the server as a Fly app named `outpost-server`, its default Fly URL is:

```
https://outpost-server.fly.dev
```

Substitute your own app name throughout this guide. This value is
`OUTPOST_BASE_URL` in step 6.

## 3. Create the GitHub OAuth App

GitHub Settings → Developer settings → OAuth Apps → New OAuth App.

- **Homepage URL**: `https://<your-server-app>.fly.dev`
- **Authorization callback URL**: `https://<your-server-app>.fly.dev/auth/callback`
  (this is exactly `OUTPOST_BASE_URL` + `/auth/callback`, per
  `apps/server/src/auth/github.ts: callbackUrl`)

Save the app and note the **Client ID** and a generated **Client Secret**. These
become `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` in step 6.

You also need your own GitHub numeric user ID (not your username) for the
allowlist — Outpost gates every route by immutable GitHub ID
(`apps/server/src/auth/middleware.ts: parseAllowedIds`), never by login name.
Get it with:

```sh
curl -s https://api.github.com/users/<your-github-username> | grep '"id"'
```

## 4. Build and push the sandbox image

The sandbox image (`packages/sandbox-image/`) is a separate build artifact — not
a Fly app you deploy, just a container image the server points sandbox machines
at.

**Build for `linux/amd64` explicitly.** Fly Machines are x86_64. On an Apple
Silicon Mac a plain `docker build` produces an arm64 image that pushes and
pulls without complaint, then fails at sandbox boot with `exec format error` —
the failure surfaces far from its cause, so pass `--platform`:

```sh
cd packages/sandbox-image
docker login ghcr.io
docker buildx build --platform linux/amd64 --provenance=false \
  -t ghcr.io/useoutpost-dev/outpost-sandbox:cc-2.1.208 \
  -t ghcr.io/useoutpost-dev/outpost-sandbox:latest \
  --push .
```

(`buildx --push` is one step; a plain `docker build --platform` followed by
`docker push` also works. `--provenance=false` keeps buildx from wrapping the
image in an index with an extra `unknown/unknown` attestation entry — harmless
to Fly, but it makes the arch check below noisier to read.)

**Check the arch of what you actually pushed**, not what you meant to push —
`--platform` typos and stale local tags both fail silently otherwise:

```sh
docker manifest inspect ghcr.io/useoutpost-dev/outpost-sandbox:cc-2.1.208 \
  | grep -E '"architecture"|"platform"' -A2
```

It must report `amd64`. If it says `arm64`, rebuild — do not deploy it.

Then **make the package public**, or Fly cannot pull it. A private GHCR package
returns `403` to Fly's anonymous pull, boot still succeeds, and every *sandbox
create* fails afterwards — again, far from the cause. On GitHub: the package
page → Package settings → Change visibility → Public. Verify from a shell with
no credentials:

```sh
TOKEN=$(curl -s "https://ghcr.io/token?scope=repository:useoutpost-dev/outpost-sandbox:pull" \
  | sed -n 's/.*"token":"\([^"]*\)".*/\1/p')
curl -s -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer $TOKEN" \
  -H 'Accept: application/vnd.oci.image.index.v1+json,application/vnd.oci.image.manifest.v1+json,application/vnd.docker.distribution.manifest.v2+json' \
  https://ghcr.io/v2/useoutpost-dev/outpost-sandbox/manifests/cc-2.1.208
```

(Send all three `Accept` types: a `--provenance=false` build pushes a plain
manifest rather than an index, and asking only for the index type can fail on an
image that is in fact public.)

`200` means Fly can pull it. `403` means it is still private or was never
pushed. To keep it private instead, you must configure registry auth on the
machine-create call — Outpost does not currently pass registry credentials, so
public is the supported path today.

If you don't have push access to `useoutpost-dev`'s GHCR namespace, push to your
own registry/namespace instead and use that image reference for
`OUTPOST_SANDBOX_IMAGE` in step 6. See `packages/sandbox-image/README.md` for
the full pinned-version table and rebuild notes.

## 5. Create the two Fly apps and the server's volume

```sh
# The sandbox app: never deployed to directly, just a container for
# server-managed machines and volumes (packages/sandbox-image/README.md).
flyctl apps create <your-sandbox-app-name>

# The server app.
flyctl apps create <your-server-app-name>
```

The server's SQLite DB lives on a Fly volume. `fly.toml` declares
`[mounts] source = "outpost_data"` on `/data` and sets
`OUTPOST_DB_PATH=/data/outpost.db`, so create a volume with that name in the
same region as the app:

```sh
flyctl volumes create outpost_data --app <your-server-app-name> --region <region> --size 1
```

Drizzle migrations are applied at boot (`apps/server/src/db/migrate.ts`, called
from `apps/server/src/index.ts`). Keep this app at **one machine**: better-sqlite3
opens the file locally, and a second machine would get its own separate volume.

> **Unverified**: volume size (1 GB is a guess for single-user usage) and the
> `primary_region`/app name in the shipped `fly.toml` — edit both for your setup.

Sandbox machines get their own per-sandbox `/workspace` volumes automatically;
the server creates and deletes those for you
(`fly-provider.ts: create`/`destroy`). You do not create sandbox volumes by
hand.

## 6. Set server secrets

Set these with `flyctl secrets set --app <your-server-app-name>`. Every value
below is validated at boot and the server refuses to start if any required one
is missing (`apps/server/src/index.ts: loadBootConfig`).

| Var | Required | Notes |
|---|---|---|
| `GITHUB_CLIENT_ID` | yes | From step 3. |
| `GITHUB_CLIENT_SECRET` | yes | From step 3. |
| `OUTPOST_BASE_URL` | yes | From step 2, no trailing slash needed. |
| `OUTPOST_ALLOWED_GITHUB_IDS` | yes | Comma-separated numeric GitHub IDs. Must be non-empty or the server refuses to boot (`loadBootConfig`). |
| `FLY_API_TOKEN` | yes | A Fly API token the server uses to call the Machines API for the sandbox app. Create with `flyctl tokens create deploy` or an org token scoped to the sandbox app. |
| `FLY_SANDBOX_APP` | yes | The sandbox app name from step 5. |
| `FLY_REGION` | yes | Fly region code, e.g. `iad`. Sandbox volume and machine must share this region (`fly-provider.ts` comment: mismatched region silently fails machine start). |
| `OUTPOST_SANDBOX_IMAGE` | yes | The image tag from step 4, e.g. `ghcr.io/useoutpost-dev/outpost-sandbox:cc-2.1.208`. |
| `OUTPOST_COLLECTOR_ENDPOINT` | yes | OTLP endpoint the server's telemetry collector exposes to sandboxes. See `docs/env-reference.md` for how this is wired. |
| `OUTPOST_COLLECTOR_TOKEN` | yes | Bearer token gating `POST /v1/metrics`, min 32 chars. Generate with `openssl rand -hex 32`. |
| `OUTPOST_MASTER_KEY` | yes | 32-byte base64 key encrypting stored credentials/API keys at rest. Generate with `openssl rand -base64 32`. **Losing this key is unrecoverable** — every stored credential is sealed to it (`packages/sandbox-image/README.md` known limitations). Back it up out-of-band. |
| `OUTPOST_PREVIEW_DOMAIN` | no | Bare domain (no scheme/port/path) for the preview proxy, e.g. `preview.example.com`. Omit to leave the preview proxy unwired. |
| `OUTPOST_DB_PATH` | no | Defaults to `outpost.db`. Set to a path under your mounted volume (step 5) for persistence. |
| `PORT` | no | Defaults to `3001` if unset or non-numeric. |
| `OUTPOST_TRUST_PROXY` | no | Set to `1` on Fly, since its edge proxy fronts the app and sets `X-Forwarded-For`/`Fly-Client-IP` — without it, every user can share one `/auth/login` rate-limit bucket. **Do not set this if the server is directly reachable on a public port** (not the case for a standard Fly deploy): the header becomes attacker-controlled and the login limiter can be bypassed. See `docs/env-reference.md`. |

```sh
flyctl secrets set --app <your-server-app-name> \
  GITHUB_CLIENT_ID=... \
  GITHUB_CLIENT_SECRET=... \
  OUTPOST_BASE_URL=https://<your-server-app-name>.fly.dev \
  OUTPOST_ALLOWED_GITHUB_IDS=<your-numeric-github-id> \
  FLY_API_TOKEN=... \
  FLY_SANDBOX_APP=<your-sandbox-app-name> \
  FLY_REGION=<region> \
  OUTPOST_SANDBOX_IMAGE=ghcr.io/useoutpost-dev/outpost-sandbox:cc-2.1.208 \
  OUTPOST_COLLECTOR_ENDPOINT=... \
  OUTPOST_COLLECTOR_TOKEN=$(openssl rand -hex 32) \
  OUTPOST_MASTER_KEY=$(openssl rand -base64 32)
```

Cross-check the full list, including any not covered here, against
`docs/env-reference.md`.

## 7. Deploy the server app

Edit `app` and `primary_region` in the repo-root `fly.toml` to match step 5,
then from the repo root:

```sh
flyctl deploy --app <your-server-app-name>
```

`fly.toml` points at `apps/server/Dockerfile` with the repo root as build
context (required: workspace deps use `workspace:*`). That image installs the
pnpm workspace, builds the web UI into `apps/web/dist`, and runs the server
under `tsx` as the non-root `node` user. The UI is served from the same origin
as the API — there is no separate frontend deploy.

Migrations run automatically at boot (`runMigrations()` in
`apps/server/src/index.ts`) — no separate migration step is needed on a normal
deploy. To apply them without booting the full server, run
`pnpm --filter @outpost/server db:migrate` against the same `OUTPOST_DB_PATH`.

To build the image locally without Fly:

```sh
docker build -f apps/server/Dockerfile -t outpost-server .
```

## 8. Verify login

1. Visit `https://<your-server-app-name>.fly.dev/health` — expect `{"ok":true}`.
2. Visit `https://<your-server-app-name>.fly.dev/auth/login` — you should be
   redirected to GitHub's OAuth authorize page.
3. Approve the app. GitHub redirects back to `/auth/callback`, which sets a
   session cookie and redirects to `/` (`apps/server/src/auth/routes.ts`).
4. If your GitHub ID isn't on `OUTPOST_ALLOWED_GITHUB_IDS`, you'll get a `403`
   (`FORBIDDEN`) instead of a session — double-check step 3's numeric ID.
5. `GET /auth/me` while logged in should return `{"login":"<your-github-login>"}`.

## 9. Create a sandbox

Once logged in, use the web UI (or the sandbox API routes registered in
`apps/server/src/sandboxes/routes.ts`) to create a sandbox. The server will:

- create a Fly volume + machine in your sandbox app (`fly-provider.ts: create`),
- inject `OUTPOST_TERMINAL_TOKEN`, OTEL env, and (if you've added an account)
  credential env into the machine (`sandboxes/service.ts`),
- and expose a terminal over the in-sandbox daemon on port 8022, reachable only
  over Fly's private 6PN network.

Default sandbox resources are 2 shared CPUs, 4096 MB memory, 10 GB disk
(`apps/server/src/sandboxes/limits.ts: SANDBOX_LIMIT_SPECS`), overridable via
`OUTPOST_SANDBOX_CPUS` / `OUTPOST_SANDBOX_MEMORY_MB` / `OUTPOST_SANDBOX_DISK_GB`.

## Known limitations to be aware of

- Sandbox secrets (`OUTPOST_TERMINAL_TOKEN`, `ANTHROPIC_API_KEY`,
  `OUTPOST_CLAUDE_CREDENTIALS_B64`) live in Fly machine config, readable by
  anyone with Fly API access to your sandbox app. Fine for single-user
  self-host where you own that access.
- `OUTPOST_MASTER_KEY` has no rotation or recovery path. Back it up.

See `packages/sandbox-image/README.md` for the full list.
