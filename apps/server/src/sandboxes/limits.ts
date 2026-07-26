import type { SandboxResources } from '@outpost/shared-api';

/**
 * Sandbox resource-limit defaults and their env overrides.
 *
 * !! CONSERVATIVE ESTIMATES — NOT MEASURED !!
 * These numbers were NOT measured under a real Claude Code session. They are
 * educated guesses sized for "Claude Code + Docker-in-DinD on the same machine":
 * the DinD daemon, a language toolchain, and a Claude Code process with a large
 * context all share this box, and 2GB proved tight. Actual measurement (peak RSS
 * and CPU under a sustained Claude Code session with an active dev server) is
 * OUTSTANDING; revisit these once that data exists.
 *
 * Every value is overridable per-deployment via env, and per-sandbox via the
 * `resources` field on the create-sandbox input.
 */

/** Minimal logger surface so callers can inject Fastify's logger or a test spy. */
export interface LimitsLogger {
  warn(message: string): void;
}

export interface LimitSpec {
  /** Env var that overrides this limit. */
  envVar: string;
  /** Fallback used when the env var is unset, empty, or invalid. */
  fallback: number;
  /** Inclusive lower bound. Values below this are rejected. */
  min: number;
  /** Inclusive upper bound. Guards against absurd values (typos, wrong units). */
  max: number;
}

/**
 * Upper bounds are deliberately generous but finite: they exist to catch typos
 * (`memoryMb=40960000`) and unit mistakes, not to express a provider quota. The
 * provider will still reject anything it cannot actually allocate.
 */
export const SANDBOX_LIMIT_SPECS = {
  cpus: { envVar: 'OUTPOST_SANDBOX_CPUS', fallback: 2, min: 1, max: 64 },
  memoryMb: { envVar: 'OUTPOST_SANDBOX_MEMORY_MB', fallback: 4096, min: 256, max: 262_144 },
  diskGb: { envVar: 'OUTPOST_SANDBOX_DISK_GB', fallback: 10, min: 1, max: 2_000 },
} as const satisfies Record<keyof SandboxResources, LimitSpec>;

/** The compiled-in defaults, ignoring env. Exported for tests and docs. */
export const DEFAULT_SANDBOX_RESOURCES: SandboxResources = {
  cpus: SANDBOX_LIMIT_SPECS.cpus.fallback,
  memoryMb: SANDBOX_LIMIT_SPECS.memoryMb.fallback,
  diskGb: SANDBOX_LIMIT_SPECS.diskGb.fallback,
};

/**
 * Parse one limit from a raw env string.
 *
 * Returns `spec.fallback` and warns (never throws, never crashes the boot) when
 * the value is present but unusable: non-numeric, non-integer, zero, negative,
 * or outside [min, max]. An unset/empty value is normal and warns nothing.
 *
 * The warning includes the offending value because these are operator-supplied
 * resource numbers — never secret material.
 */
export function parseLimit(raw: string | undefined, spec: LimitSpec, log?: LimitsLogger): number {
  const trimmed = raw?.trim();
  if (trimmed === undefined || trimmed.length === 0) return spec.fallback;

  // Number('') is 0 and Number('12abc') is NaN; require a clean integer literal
  // so '2.5', '1e3', '0x10' and ' 2 3' are all rejected rather than coerced.
  if (!/^[+-]?\d+$/.test(trimmed)) {
    log?.warn(
      `${spec.envVar}="${trimmed}" is not an integer; falling back to ${spec.fallback}`,
    );
    return spec.fallback;
  }

  const value = Number(trimmed);
  if (!Number.isSafeInteger(value)) {
    log?.warn(
      `${spec.envVar}="${trimmed}" is not a safe integer; falling back to ${spec.fallback}`,
    );
    return spec.fallback;
  }
  if (value < spec.min || value > spec.max) {
    log?.warn(
      `${spec.envVar}=${value} is outside the allowed range ${spec.min}–${spec.max}; ` +
        `falling back to ${spec.fallback}`,
    );
    return spec.fallback;
  }
  return value;
}

/**
 * Resolve the deployment-wide default sandbox resources from env, falling back
 * to {@link DEFAULT_SANDBOX_RESOURCES} for anything unset or invalid.
 *
 * Never throws: a bad env value degrades to the default with a warning so a
 * typo in a deploy secret cannot take the server down at boot.
 */
export function resolveSandboxResources(
  env: NodeJS.ProcessEnv = process.env,
  log?: LimitsLogger,
): SandboxResources {
  return {
    cpus: parseLimit(env[SANDBOX_LIMIT_SPECS.cpus.envVar], SANDBOX_LIMIT_SPECS.cpus, log),
    memoryMb: parseLimit(
      env[SANDBOX_LIMIT_SPECS.memoryMb.envVar],
      SANDBOX_LIMIT_SPECS.memoryMb,
      log,
    ),
    diskGb: parseLimit(env[SANDBOX_LIMIT_SPECS.diskGb.envVar], SANDBOX_LIMIT_SPECS.diskGb, log),
  };
}
