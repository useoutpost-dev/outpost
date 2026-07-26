# Known Limitations

Accepted risks and deployment caveats, grouped by phase. Each entry states the limitation,
why it is accepted, and the mitigation in place.

---

## Secrets as machine environment variables (Phase 4 / Phase 5)

### `OUTPOST_MASTER_KEY`

**What:** The server reads `OUTPOST_MASTER_KEY` from the Fly machine environment. Anyone
with Fly machine-config or API access for this app can read the value.

**Why accepted:** Tier 0 is single-user self-host. The user owns the Fly org and machine.
The risk profile is the same as any server secret stored in Fly secrets.

**Mitigation:** Rotate via `fly secrets set OUTPOST_MASTER_KEY=<new>` and restart. All
encrypted API keys in the DB must be re-encrypted after rotation (out of scope for Phase 4;
document backup guidance separately).

---

### `OTEL_EXPORTER_OTLP_HEADERS` (collector token)

**What:** Every sandbox receives `OTEL_EXPORTER_OTLP_HEADERS=Authorization=Bearer <token>`
as a machine environment variable, sourced from `OUTPOST_COLLECTOR_TOKEN`. The token is
visible to anyone with Fly machine-config access, and to processes running inside the
sandbox.

**Why accepted:** Same risk class as `OUTPOST_MASTER_KEY` — single-user self-host, user
owns the infra. The token is not a credential for Claude or Anthropic services.

**Mitigation:** The token grants only write access to the `POST /v1/metrics` collector
endpoint — nothing else. Rotate by restarting the app with a new value of
`OUTPOST_COLLECTOR_TOKEN`. A compromised token lets an attacker write junk usage rows;
it does not expose sandbox contents, credentials, or session data.

---

## Collector endpoint network exposure (Phase 5)

**What:** `POST /v1/metrics` is exempt from session auth. It is protected only by a Bearer
token (`OUTPOST_COLLECTOR_TOKEN`). A misconfigured deployment could expose this endpoint
on the public app URL.

**Why accepted:** On a correctly deployed Fly app, sandboxes reach the collector over the
Fly private network (6PN, `fdaa::/8`). The public-facing listener never needs to expose
this path.

**Mitigation:** Keep the endpoint reachable only over the Fly private network. Token auth
is defense-in-depth, not a substitute for network isolation — both controls must be present.
Do not remove token auth even if you are confident the network is private.

---

## Master key rotation (Phase 4)

**What:** There is no automated re-encryption path when `OUTPOST_MASTER_KEY` changes. All
stored API keys become unrecoverable after a key rotation until they are re-entered.

**Why accepted:** Out of scope for Phase 4. Single-user Tier 0 installs can re-add accounts
manually after a rotation event.

**Mitigation:** Back up `OUTPOST_MASTER_KEY` offline before rotating. Treat key loss the
same as losing a password manager master password.

---

## Preview wildcard TLS and DNS (Phase 6)

**What:** Preview URLs require wildcard DNS and a matching wildcard TLS certificate for
`*.OUTPOST_PREVIEW_DOMAIN`; setting the environment variable does not provision either.

**Why accepted:** DNS and certificate ownership are deployment-specific and remain under
the self-hosting operator's control.

**Mitigation:** Configure the wildcard DNS record and certificate before enabling the
preview domain. Keep the proxy disabled when either is unavailable.

---

## Live Fly preview HMR (Phase 6)

**What:** HTTP and WebSocket proxy behavior is covered locally, but framework HMR over a
live Fly deployment has not been validated end to end and may depend on framework-specific
host, origin, or secure-WebSocket settings.

**Why accepted:** Live Fly validation requires deployed infrastructure and application-
specific dev-server configuration outside the Phase 6 test harness.

**Mitigation:** Treat HMR as best-effort until verified on the target Fly deployment; use
a full page reload or configure the dev server's public host and WSS settings if needed.

---

## Preview grants are process-local (Phase 6)

**What:** Private-preview exchange codes and cookies are held in bounded server memory.
They expire after five minutes and are invalidated by a server restart. A multi-replica
server deployment would require sticky routing or a shared grant store.

**Why accepted:** Tier 0 is a single-user, single-server self-hosted deployment. Keeping
the short-lived grants out of the database also avoids persisting bearer material.

**Mitigation:** Run one Outpost server replica. Reopen the private preview from the manager
after a restart; the manager will mint a new audience-bound one-time exchange URL.

## Sandbox isolation depends on the provider being a microVM (Phase 8)

**What:** Inside a sandbox, `dockerd` runs as root with no hardening flags
(`packages/sandbox-image/entrypoint.sh:21` — no `userns-remap`, no `--default-ulimit`),
and the non-root `outpost` user is a member of the `docker` group. Anything Claude Code
executes in a sandbox can therefore talk to the Docker socket and escalate to root *inside
that sandbox*. There is no `no-new-privileges`, no seccomp profile, and no pids-limit
anywhere in the image.

**Why accepted:** On Fly, sandboxes are Firecracker microVMs with their own kernel, so those
are Docker-level controls with nothing to attach to — the Machines API has no `privileged`
field to set. The security boundary is the microVM, not in-container privilege separation,
and root-inside-your-own-sandbox is not a privilege escalation in a single-user product.
The security sweep in Phase 8 confirmed the missing flags are N/A under this provider.

**Mitigation / future risk:** This is a load-bearing assumption about the *provider*, not a
property of the image. `SandboxProvider` is designed to grow container-based backends
(Hetzner/DO are planned in `CLAUDE.md`). Under a plain-Docker provider the same image would
give a sandbox escape to the host daemon. Any non-microVM provider MUST add
`--security-opt no-new-privileges`, a seccomp profile, `--pids-limit`, and either drop the
`outpost` user from the `docker` group or run rootless dockerd — and must not reuse this
image unchanged. Note that the smoke-test command in `packages/sandbox-image/README.md:119`
runs it under `--privileged` for local testing, which is explicitly not a deployment posture.

---

## Rate limiting behind a proxy (Phase 9)

**What:** `OUTPOST_TRUST_PROXY=1` trusts exactly ONE proxy hop when deriving `req.ip` for
the pre-session rate limiter. It is correct for a standard Fly deploy, where Fly's edge is
the only proxy in the chain. If an operator puts an additional proxy in front of Fly (a
CDN, their own nginx), `req.ip` becomes that intermediary's address instead of the real
client's, and every client behind it shares one rate-limit bucket — the hop count is not
configurable.

**Why accepted:** Tier 0 self-host deployments are expected to run a plain single-proxy Fly
setup. Supporting a configurable hop count adds surface area for misconfiguration (trusting
too many hops re-opens the client-controlled-XFF bypass this same phase fixed) for a
deployment shape that is not the documented default.

**Also:** the preview proxy's own `PreviewUpgradeLimiter` (`apps/server/src/proxy/proxy.ts:293`)
is the mirror image of this and is NOT fixed by the hop-count change. It is registered as a
raw `server.on('upgrade')` handler, so it never enters Fastify's request pipeline and
`trustProxy` does not apply to it; it keys on `reqRaw.socket.remoteAddress`. Behind Fly's
edge that is the edge's address for every client, so all preview WS clients likely share one
120/min bucket. This is a legitimate-traffic availability risk, not a spoofing vector (a raw
socket peer cannot be forged by a header), and it predates Phase 9. Verified by reading the
call site 2026-07-26; NOT observed against the live deployment. Left as-is rather than
folded into the deliverable-7 fix, because making it hop-count-aware means parsing XFF by
hand outside Fastify — the exact thing `ipKey`'s contract says never to do — and Tier 0 is
single-user, so one shared bucket at 120/min is not currently reachable.

**Mitigation:** The rate limits are set far above human/browser rates, so a shared bucket
from an extra proxy hop is unlikely to trip in practice. Operators running a multi-proxy
chain in front of Fly should file an issue describing their topology rather than raising
`OUTPOST_TRUST_PROXY` past `1` — a higher trust count without a matching real hop count
re-introduces the spoofing bypass this phase closed.
