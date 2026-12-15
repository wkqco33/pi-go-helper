import { readdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { AdapterContext, Diagnostic } from 'pi-helper-core';
import { isSpawnFailure, readTextIfExists, runCommand, warn } from 'pi-helper-core';
import { parseJsonStreamDetailed } from './json-stream.ts';
import {
  modelFromData,
  packageErrors,
  type ModelResult,
  type RawModule,
  type RawPackage,
} from './model.ts';
import { GO_INSPECT_ENV, findFileUp, parseGoWork } from './toolchain.ts';

/**
 * The CLI listing side of the Go project model.
 *
 * `go list -m -json all` supplies the module graph and `go list -json ./...`
 * supplies the package set. Both listings are parsed with truncation and parse
 * errors surfaced as structured failures: a partial listing must never be
 * reported as a complete model or used for scope verification. Listing runs in
 * the read-only, offline inspection environment so it can neither download
 * modules nor rewrite the module manifest.
 */

export {
  modelFromData,
  modelDiagnostics,
  parseGoRequires,
  reverseDependenciesFromPackages,
  type GoModule,
  type GoPackage,
  type GoProjectModel,
  type GoRequire,
  type ModelResult,
  type RawModule,
  type RawPackage,
} from './model.ts';
export { parseJsonStream, parseJsonStreamDetailed } from './json-stream.ts';

/** Failure codes for a listing whose output cannot be trusted as complete. */
export type ListingFailureCode =
  | 'MODULE_LIST_INCOMPLETE'
  | 'PACKAGE_LIST_INCOMPLETE'
  | 'DEPENDENCY_NOT_CACHED'
  | 'PACKAGE_LIST_FAILED'
  | 'MODULE_LIST_FAILED';

interface GoListRun {
  code: number | null;
  timedOut: boolean;
  truncated: boolean;
  stdout: string;
  stderr: string;
  spawnFailure: boolean;
}

/**
 * Output text that proves a dependency could not be resolved from the local
 * module cache. In the offline inspection environment these are failures by
 * design: the helper reports them instead of downloading the missing modules.
 */
export function dependencyUnavailable(text: string): boolean {
  return /(?:module|import) lookup disabled|GOPROXY=off|missing go\.sum entry|cannot find module providing package|no required module provides package/i.test(
    text,
  );
}

function dependencyNotCachedMessage(output: string): string {
  const detail = output.trim().split(/\r?\n/)[0] ?? '';
  return (
    'A dependency is not available in the local module cache, so the offline read-only listing ' +
    'cannot complete. Inspection runs with GOPROXY=off and GOFLAGS=-mod=readonly and never ' +
    'downloads modules or edits go.mod/go.sum. Prepare the dependencies yourself (for example ' +
    '`go mod download`, or add missing requirements to go.mod) and retry.' +
    (detail ? ` (${detail})` : '')
  );
}

/** Nearest go.mod directory, falling back to the nearest go.work directory. */
export async function findProjectRoot(start: string): Promise<string | undefined> {
  const normalized = resolve(start);
  const goMod = await findFileUp(normalized, 'go.mod');
  if (goMod) return dirname(goMod);
  const goWork = await findFileUp(normalized, 'go.work');
  return goWork ? dirname(goWork) : undefined;
}

async function runGoList(
  args: string[],
  cwd: string,
  signal: AbortSignal | undefined,
): Promise<GoListRun> {
  const run = await runCommand('go', args, {
    cwd,
    env: GO_INSPECT_ENV,
    signal,
    timeoutMs: 120000,
    maxBytes: 4 * 1024 * 1024,
  });
  return {
    code: run.code,
    timedOut: run.timedOut,
    truncated: run.truncated,
    stdout: run.stdout,
    stderr: run.stderr,
    spawnFailure: isSpawnFailure(run),
  };
}

function parseListing(
  run: GoListRun,
): { ok: true; raw: unknown[] } | { ok: false; parseErrors: number; unclosed: boolean } {
  if (run.truncated) return { ok: false, parseErrors: 0, unclosed: true };
  const parsed = parseJsonStreamDetailed(run.stdout);
  if (parsed.parseErrors > 0 || parsed.unclosed) {
    return { ok: false, parseErrors: parsed.parseErrors, unclosed: parsed.unclosed };
  }
  return { ok: true, raw: parsed.objects };
}

function listingIncompleteMessage(label: string, detail: string): string {
  return `${label} exited 0 but its JSON output was incomplete (${detail}), so nothing is reported from that listing.`;
}

async function listPackagesIn(
  cwd: string,
  signal: AbortSignal | undefined,
): Promise<
  | { ok: true; raw: RawPackage[] }
  | {
      ok: false;
      code: ListingFailureCode;
      message: string;
      output: string;
      spawnFailure: boolean;
    }
> {
  const run = await runGoList(['list', '-json', './...'], cwd, signal);
  const output = `${run.stdout}\n${run.stderr}`.trim();
  if (run.code !== 0 || run.timedOut) {
    if (dependencyUnavailable(output)) {
      return {
        ok: false,
        code: 'DEPENDENCY_NOT_CACHED',
        message: dependencyNotCachedMessage(output),
        output,
        spawnFailure: run.spawnFailure,
      };
    }
    return {
      ok: false,
      code: 'PACKAGE_LIST_FAILED',
      message: 'go list ./... failed, so the package set is unavailable.',
      output,
      spawnFailure: run.spawnFailure,
    };
  }
  const parsed = parseListing(run);
  if (!parsed.ok) {
    const detail = [
      parsed.unclosed ? 'truncated JSON object' : '',
      parsed.parseErrors > 0 ? `${parsed.parseErrors} unparseable object(s)` : '',
    ]
      .filter(Boolean)
      .join(', ');
    return {
      ok: false,
      code: 'PACKAGE_LIST_INCOMPLETE',
      message: listingIncompleteMessage('go list -json ./...', detail),
      output,
      spawnFailure: false,
    };
  }
  const raw = parsed.raw.filter(
    (entry): entry is RawPackage => typeof entry === 'object' && entry !== null,
  );
  return { ok: true, raw };
}

export async function readProjectModel(ctx: AdapterContext): Promise<ModelResult> {
  const root = ctx.projectRoot ?? (await findProjectRoot(ctx.cwd));
  if (!root) {
    return {
      ok: false,
      code: 'PROJECT_NOT_FOUND',
      message: 'No go.mod or go.work was found, so there is no Go project to inspect.',
      output: '',
    };
  }
  const goModAtRoot = join(root, 'go.mod');
  const rootGoMod = await readTextIfExists(goModAtRoot);
  const goWorkPath = await findFileUp(root, 'go.work');
  const goWork = goWorkPath
    ? parseGoWork((await readTextIfExists(goWorkPath)) ?? '', goWorkPath)
    : undefined;
  // A workspace root with no go.mod of its own: every go.work `use` module
  // contributes packages and requirements.
  const useDirectories = goWork
    ? goWork.use
        .map((entry) => resolve(dirname(goWork.path), entry))
        .filter((entry) => entry !== root)
    : [];
  // A workspace root without its own go.mod is not a package directory:
  // `go list ./...` there fails because '.' is not a workspace module.
  const workspaceRoot = rootGoMod === undefined && goWork !== undefined;
  const packageDirectories = workspaceRoot ? useDirectories : [root];

  let goModText = rootGoMod ?? '';
  if (workspaceRoot) {
    const texts: string[] = [];
    for (const directory of packageDirectories) {
      const text = await readTextIfExists(join(directory, 'go.mod'));
      if (text !== undefined) texts.push(text);
    }
    goModText = texts.join('\n');
  }
  const goModPath = rootGoMod !== undefined ? goModAtRoot : (goWorkPath ?? goModAtRoot);

  const modulesRun = await runGoList(['list', '-m', '-json', 'all'], root, ctx.signal);
  const modulesOutput = `${modulesRun.stdout}\n${modulesRun.stderr}`.trim();
  let moduleObjects: unknown[];
  let moduleWarnings: Diagnostic[] = [];
  if (modulesRun.code === 0 && !modulesRun.timedOut) {
    const parsed = parseListing(modulesRun);
    if (!parsed.ok) {
      const detail = [
        parsed.unclosed ? 'truncated JSON object' : '',
        parsed.parseErrors > 0 ? `${parsed.parseErrors} unparseable object(s)` : '',
      ]
        .filter(Boolean)
        .join(', ');
      return {
        ok: false,
        code: 'MODULE_LIST_INCOMPLETE',
        message: listingIncompleteMessage('go list -m -json all', detail),
        output: modulesOutput,
      };
    }
    moduleObjects = parsed.raw;
  } else if (modulesRun.spawnFailure) {
    return {
      ok: false,
      code: 'GO_NOT_INSTALLED',
      message: 'go is not available on PATH.',
      output: modulesOutput,
    };
  } else if (dependencyUnavailable(modulesOutput)) {
    return {
      ok: false,
      code: 'DEPENDENCY_NOT_CACHED',
      message: dependencyNotCachedMessage(modulesOutput),
      output: modulesOutput,
    };
  } else {
    // Falling back to the main module keeps the model readable when resolving
    // `all` fails for a reason unrelated to missing modules, and is reported as
    // incomplete instead of pretending the dependency list is exhaustive.
    const fallback = await runGoList(['list', '-m', '-json'], root, ctx.signal);
    const fallbackOutput = `${fallback.stdout}\n${fallback.stderr}`.trim();
    if (fallback.code !== 0 || fallback.timedOut) {
      if (dependencyUnavailable(fallbackOutput)) {
        return {
          ok: false,
          code: 'DEPENDENCY_NOT_CACHED',
          message: dependencyNotCachedMessage(fallbackOutput),
          output: fallbackOutput,
        };
      }
      return {
        ok: false,
        code: 'MODULE_LIST_FAILED',
        message: 'go list -m failed, so the module graph is unavailable.',
        output: fallbackOutput || modulesOutput,
      };
    }
    const parsed = parseListing(fallback);
    if (!parsed.ok) {
      const detail = [
        parsed.unclosed ? 'truncated JSON object' : '',
        parsed.parseErrors > 0 ? `${parsed.parseErrors} unparseable object(s)` : '',
      ]
        .filter(Boolean)
        .join(', ');
      return {
        ok: false,
        code: 'MODULE_LIST_INCOMPLETE',
        message: listingIncompleteMessage('go list -m -json', detail),
        output: fallbackOutput,
      };
    }
    moduleObjects = parsed.raw;
    moduleWarnings = [
      warn(
        'MODULE_GRAPH_UNAVAILABLE',
        'go list -m all failed, so the dependency module list is incomplete; only main modules are reported.',
        goModPath || undefined,
      ),
    ];
  }

  const rawModules = moduleObjects.filter(
    (entry): entry is RawModule => typeof entry === 'object' && entry !== null,
  );

  const rawPackages: RawPackage[] = [];
  for (const directory of packageDirectories) {
    const listed = await listPackagesIn(directory, ctx.signal);
    if (!listed.ok) {
      if (listed.spawnFailure) {
        return {
          ok: false,
          code: 'GO_NOT_INSTALLED',
          message: 'go is not available on PATH.',
          output: listed.output,
        };
      }
      return {
        ok: false,
        code: listed.code,
        message: listed.message,
        output: listed.output,
      };
    }
    rawPackages.push(...listed.raw);
  }
  const dependencyErrors = rawPackages.flatMap((entry) =>
    packageErrors(entry).filter((message) => dependencyUnavailable(message)),
  );
  if (dependencyErrors.length > 0) {
    const output = dependencyErrors.join('\n');
    return {
      ok: false,
      code: 'DEPENDENCY_NOT_CACHED',
      message: dependencyNotCachedMessage(output),
      output,
    };
  }
  const seen = new Set<string>();
  const uniquePackages = rawPackages.filter((entry) => {
    if (!entry.ImportPath || seen.has(entry.ImportPath)) return false;
    seen.add(entry.ImportPath);
    return true;
  });

  const entries: string[] = await readdir(root).catch(() => []);
  const vendorPresent = entries.includes('vendor');
  const vendorModulesTxt =
    (await readTextIfExists(join(root, 'vendor', 'modules.txt'))) !== undefined;
  const goSumPresent = entries.includes('go.sum');

  const model = modelFromData({
    root,
    goModPath,
    goModText,
    goWork,
    modules: rawModules,
    packages: uniquePackages,
    vendorPresent,
    vendorModulesTxt,
    goSumPresent,
  });
  model.warnings = [...moduleWarnings, ...model.warnings];
  return { ok: true, model, modules: model.modules };
}
