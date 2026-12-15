import type {
  AdapterContext,
  CheckCommandInput,
  CommandPreview,
  TestCommandInput,
} from 'pi-helper-core';
import { riskOf } from 'pi-helper-core';
import { GO_RISK_RULES, GO_SAFE_OVERRIDES } from './risk.ts';

/**
 * Every go command the helper runs is built here, as an argument array.
 *
 * Two consequences matter. First, a package pattern or path can never be
 * interpolated into a shell string. Second, the exact argv is reported in the
 * response, so "tests passed" can always be read next to what actually ran.
 */
const RULES = { patterns: GO_RISK_RULES, safeOverrides: GO_SAFE_OVERRIDES };

/** Default package pattern: cover every package under the module root. */
export const ALL_PACKAGES = './...';

function preview(executable: string, args: string[], ctx: AdapterContext): CommandPreview {
  return {
    executable,
    args,
    cwd: ctx.projectRoot ?? ctx.cwd,
    risk: riskOf([executable, ...args], RULES),
  };
}

function targetArgs(targets: string[] | undefined): string[] {
  const requested = (targets ?? []).filter((target) => target.length > 0);
  return requested.length > 0 ? requested : [ALL_PACKAGES];
}

/**
 * `go build` and `go vet` accept `-n` (print commands without executing them).
 * A run with that flag exits 0 without doing any work, so it is never evidence
 * that a build or vet passed and must be rejected before execution.
 */
const DRY_RUN_FLAG = /^--?n(?:=.*)?$/;

export function dryRunFlags(args: string[]): string[] {
  return args.filter((arg) => DRY_RUN_FLAG.test(arg));
}

export interface GoTestInput extends TestCommandInput {
  extraArgs?: string[];
}

/**
 * `go test -json -count=1` is the default for two reasons:
 *
 * `-json` is the structured event stream the parser reads, so package and test
 * results are attributed by field instead of by scraping human output.
 * `-count=1` disables the test cache, so a cached replay is never reported as a
 * fresh execution.
 */
export function goTestCommand(input: GoTestInput, ctx: AdapterContext): CommandPreview {
  const args = ['test', '-json', '-count=1'];
  args.push(...(input.extraArgs ?? []));
  args.push(...targetArgs(input.targets));
  return preview('go', args, ctx);
}

export interface GoBuildInput {
  targets?: string[];
  extraArgs?: string[];
}

export function goBuildCommand(input: GoBuildInput, ctx: AdapterContext): CommandPreview {
  const args = ['build', ...(input.extraArgs ?? []), ...targetArgs(input.targets)];
  return preview('go', args, ctx);
}

export interface GoVetInput extends CheckCommandInput {
  extraArgs?: string[];
}

export function goVetCommand(input: GoVetInput, ctx: AdapterContext): CommandPreview {
  const args = ['vet', ...(input.extraArgs ?? []), ...targetArgs(input.targets)];
  return preview('go', args, ctx);
}

/** Read-only module conformance check: prints a diff and exits non-zero when go.mod is untidy. */
export function goModTidyDiffCommand(ctx: AdapterContext): CommandPreview {
  return preview('go', ['mod', 'tidy', '-diff'], ctx);
}

/** Module graph listing used by the project model. */
export function goListModulesCommand(ctx: AdapterContext, all: boolean): CommandPreview {
  const args = ['list', '-m', '-json'];
  if (all) args.push('all');
  return preview('go', args, ctx);
}

/** Package listing used by the project model. */
export function goListPackagesCommand(ctx: AdapterContext): CommandPreview {
  return preview('go', ['list', '-json', ALL_PACKAGES], ctx);
}
