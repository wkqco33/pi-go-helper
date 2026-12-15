import type { RiskRule } from 'pi-helper-core';

/**
 * Go command risk rules.
 *
 * The universal rules in the core already cover `git`, file deletion, and
 * `curl | sh`. These add only what is specific to the Go toolchain, and the
 * classification is used for the helper's own commands rather than for shell
 * strings from the caller.
 */
export const GO_RISK_RULES: RiskRule[] = [
  // Mutating: recoverable, but changes build artifacts, go.mod/go.sum, or the
  // module cache.
  {
    risk: 'mutating',
    pattern: /\bgo\s+(?:build|run|install|generate)\b/,
    reason: 'Writes build artifacts, generated files, or installed binaries.',
  },
  {
    risk: 'mutating',
    pattern: /\bgo\s+get\b/,
    reason: 'Edits go.mod and go.sum and downloads modules.',
  },
  {
    risk: 'mutating',
    pattern: /\bgo\s+mod\s+(?:tidy|vendor|download|edit)\b/,
    reason: 'Rewrites go.mod/go.sum or the module cache.',
  },
  {
    risk: 'mutating',
    pattern: /\bgo\s+clean\b/,
    reason: 'Deletes build cache or installed artifacts.',
  },
];

/**
 * Forms that look mutating in the rule table but only read state. Kept explicit
 * so `go mod tidy -diff` (the read-only conformance check) and `go build -n`
 * are not classified as writes.
 */
export const GO_SAFE_OVERRIDES: RegExp[] = [
  /\bgo\s+mod\s+tidy\b[^;&|]*-diff\b/,
  /\bgo\s+(?:build|test|vet|list)\b[^;&|]*-n\b/,
];
