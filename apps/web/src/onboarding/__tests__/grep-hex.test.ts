import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

// Regression guard: no hardcoded 6-digit hex color literals should ever land in
// apps/web/src/**/*.{ts,tsx}. All colors must go through the Field Console
// Tailwind tokens (basalt, console, bonewhite, ash, beacon, moss, rust).
const SRC_ROOT = join(__dirname, '..', '..');

// Files where hex is the canonical source of truth (token definitions) or
// documentation-only (comments referencing CSS variables) — excluded by design.
const EXCLUDED_FILES = new Set([
  join(SRC_ROOT, '..', 'tailwind.config.ts'),
  join(SRC_ROOT, 'styles', 'globals.css'),
  join(SRC_ROOT, 'lib', 'term-theme.ts'),
]);

const HEX_RE = /#[0-9a-fA-F]{6}/g;

function collectFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      out.push(...collectFiles(full));
    } else if (/\.(ts|tsx)$/.test(entry)) {
      out.push(full);
    }
  }
  return out;
}

describe('grep-hex regression guard', () => {
  it('has zero hardcoded 6-digit hex literals outside token-source files', () => {
    const files = collectFiles(SRC_ROOT).filter((f) => !EXCLUDED_FILES.has(f));

    const offenders: string[] = [];
    for (const file of files) {
      const content = readFileSync(file, 'utf8');
      const lines = content.split('\n');
      lines.forEach((line, i) => {
        if (HEX_RE.test(line)) {
          offenders.push(`${relative(SRC_ROOT, file)}:${i + 1}`);
        }
        HEX_RE.lastIndex = 0;
      });
    }

    if (offenders.length > 0) {
      throw new Error(
        `Found ${offenders.length} hardcoded hex literal(s) outside allowed files:\n` +
          offenders.join('\n')
      );
    }

    expect(offenders).toHaveLength(0);
  });
});
