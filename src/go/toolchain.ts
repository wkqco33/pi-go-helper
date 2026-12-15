import { dirname, join, resolve } from 'node:path';
import type { AdapterContext, CommandPreview, Diagnostic, ToolchainInfo } from 'pi-helper-core';
import { isSpawnFailure, note, readTextIfExists, runCommand, warn } from 'pi-helper-core';

/**
 * Go toolchain discovery.
 *
 * Every child process here runs with `GOTOOLCHAIN=local`. Go 1.21+ otherwise
 * auto-downloads the toolchain named by `go.mod`'s `toolchain` directive — even
 * for a read-only `go env` — so a version mismatch would silently pull hundreds
 * of megabytes. With `local` the command fails with an explicit message instead,
 * which is reported before any build runs.
 */
export const GO_COMMAND_ENV: NodeJS.ProcessEnv = { GOTOOLCHAIN: 'local' };

/**
 * Environment for commands that only inspect the project (`go version`,
 * `go env`, `go list`, `go mod tidy -diff`).
 *
 * Inspection must never mutate the workspace or reach the network:
 * `GOTOOLCHAIN=local` blocks toolchain downloads, `GOPROXY=off` and `GOSUMDB=off`
 * block module downloads and checksum lookups, and overriding `GOFLAGS` to
 * `-mod=readonly` stops a caller's `-mod=mod` (or an implicit update) from
 * rewriting go.mod, go.sum, or go.work.sum. A dependency that is not already
 * in the module cache therefore makes inspection fail with
 * `DEPENDENCY_NOT_CACHED` instead of downloading it.
 */
export const GO_INSPECT_ENV: NodeJS.ProcessEnv = {
  GOTOOLCHAIN: 'local',
  GOPROXY: 'off',
  GOSUMDB: 'off',
  GOFLAGS: '-mod=readonly',
};

export const GO_INSPECTION_ENV_DESCRIPTION =
  'GOTOOLCHAIN=local GOPROXY=off GOSUMDB=off GOFLAGS=-mod=readonly';

export interface GoInfo {
  /** Normalized version without the `go` prefix, for example `1.27.5`. */
  version: string;
  /** Raw version token as printed by Go, for example `go1.27.5`. */
  raw: string;
  os?: string;
  arch?: string;
}

export interface GoEnv {
  goroot?: string;
  gopath?: string;
  gomodcache?: string;
  goversion?: string;
  goos?: string;
  goarch?: string;
  gotoolchain?: string;
  gowork?: string;
  gomod?: string;
  gocache?: string;
  cgoEnabled?: string;
}

export interface GoModDirectives {
  path: string;
  module?: string;
  go?: string;
  toolchain?: string;
}

export interface GoWorkInfo {
  path: string;
  go?: string;
  toolchain?: string;
  use: string[];
}

export interface ToolchainReport {
  toolchain: ToolchainInfo;
  go?: GoInfo;
  env?: GoEnv;
  directives?: GoModDirectives;
  goWork?: GoWorkInfo;
  warnings: Diagnostic[];
  errors: Diagnostic[];
  commands: CommandPreview[];
}

/** Strip the `go` prefix and whitespace from a Go version token. */
export function normalizeGoVersion(value: string): string {
  return value.trim().replace(/^go/, '');
}

function versionParts(value: string): [number, number, number] {
  const match = normalizeGoVersion(value).match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  if (!match) return [0, 0, 0];
  return [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)];
}

/** Compare two Go versions by numeric major.minor.patch; suffixes such as rc are ignored. */
export function compareGoVersions(left: string, right: string): number {
  const a = versionParts(left);
  const b = versionParts(right);
  for (let index = 0; index < 3; index += 1) {
    const difference = a[index] - b[index];
    if (difference !== 0) return difference > 0 ? 1 : -1;
  }
  return 0;
}

/** Parse `go version` output such as `go version go1.27.5 linux/amd64`. */
export function parseGoVersion(text: string): GoInfo | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  const tokens = trimmed.split(/\s+/);
  let raw: string | undefined;
  let platform: string | undefined;
  if (tokens[0] === 'go' && tokens[1] === 'version') {
    raw = tokens.find((token) => /^go\d/.test(token));
    platform = tokens.find((token) => /^[A-Za-z0-9_]+\/[A-Za-z0-9_]+$/.test(token));
  }
  if (!raw) {
    const match = trimmed.match(/\b(go\d+(?:\.\d+){0,2}[^\s]*)\b/);
    raw = match?.[1];
  }
  if (!raw) return undefined;
  const [os, arch] = platform?.split('/') ?? [];
  return {
    version: normalizeGoVersion(raw),
    raw: raw.startsWith('go') ? raw : `go${raw}`,
    os,
    arch,
  };
}

/** Parse the JSON document printed by `go env -json`. */
export function parseGoEnvJson(text: string): GoEnv | undefined {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start === -1 || end <= start) return undefined;
    try {
      parsed = JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>;
    } catch {
      return undefined;
    }
  }
  const read = (key: string): string | undefined => {
    const value = parsed[key];
    return typeof value === 'string' && value.length > 0 ? value : undefined;
  };
  return {
    goroot: read('GOROOT'),
    gopath: read('GOPATH'),
    gomodcache: read('GOMODCACHE'),
    goversion: read('GOVERSION'),
    goos: read('GOOS'),
    goarch: read('GOARCH'),
    gotoolchain: read('GOTOOLCHAIN'),
    gowork: read('GOWORK'),
    gomod: read('GOMOD'),
    gocache: read('GOCACHE'),
    cgoEnabled: read('CGO_ENABLED'),
  };
}

/** Read the `module`, `go`, and `toolchain` directives from a go.mod body. */
export function parseGoModDirectives(text: string, path: string): GoModDirectives {
  const module = text.match(/^\s*module\s+(?:"([^"]+)"|(\S+))/m);
  return {
    path,
    module: module?.[1] ?? module?.[2],
    go: text.match(/^\s*go\s+(\d[^\s]*)/m)?.[1],
    toolchain: text.match(/^\s*toolchain\s+(\S+)/m)?.[1],
  };
}

/** Read `go`, `toolchain`, and `use` entries from a go.work body. */
export function parseGoWork(text: string, path: string): GoWorkInfo {
  const use: string[] = [];
  let inBlock = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/\/\/.*$/, '').trim();
    if (!line) continue;
    if (inBlock) {
      if (line === ')') {
        inBlock = false;
        continue;
      }
      const entry = line.match(/^(?:use\s+)?(?:"([^"]+)"|(\S+))$/);
      if (entry) use.push(entry[1] ?? entry[2]);
      continue;
    }
    if (/^use\s*\($/.test(line)) {
      inBlock = true;
      continue;
    }
    const single = line.match(/^use\s+(?:"([^"]+)"|(\S+))$/);
    if (single) use.push(single[1] ?? single[2]);
  }
  return {
    path,
    go: text.match(/^\s*go\s+(\d[^\s]*)/m)?.[1],
    toolchain: text.match(/^\s*toolchain\s+(\S+)/m)?.[1],
    use,
  };
}

/** Walk up from `start` looking for `name`, returning the full path. */
export async function findFileUp(start: string, name: string): Promise<string | undefined> {
  let directory = resolve(start);
  for (let depth = 0; depth < 32; depth += 1) {
    const candidate = join(directory, name);
    if ((await readTextIfExists(candidate)) !== undefined) return candidate;
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  return undefined;
}

export async function inspectToolchain(ctx: AdapterContext): Promise<ToolchainReport> {
  const cwd = ctx.projectRoot ?? ctx.cwd;
  const warnings: Diagnostic[] = [];
  const errors: Diagnostic[] = [];
  const commands: CommandPreview[] = [];

  const goModPath = await findFileUp(cwd, 'go.mod');
  const directives = goModPath
    ? parseGoModDirectives((await readTextIfExists(goModPath)) ?? '', goModPath)
    : undefined;
  const goWorkPath = await findFileUp(cwd, 'go.work');
  const goWork = goWorkPath
    ? parseGoWork((await readTextIfExists(goWorkPath)) ?? '', goWorkPath)
    : undefined;

  const versionRun = await runCommand('go', ['version'], {
    cwd,
    env: GO_INSPECT_ENV,
    signal: ctx.signal,
    timeoutMs: 15000,
    maxBytes: 64 * 1024,
  });
  commands.push({ executable: 'go', args: ['version'], cwd, risk: 'read' });

  let go: GoInfo | undefined;
  let env: GoEnv | undefined;
  if (isSpawnFailure(versionRun)) {
    errors.push({
      code: 'GO_NOT_INSTALLED',
      message: 'go is not available on PATH, so no Go toolchain can run.',
      severity: 'error',
    });
  } else if (versionRun.code === 0) {
    go = parseGoVersion(`${versionRun.stdout}${versionRun.stderr}`);
    if (!go) {
      errors.push({
        code: 'GO_VERSION_FAILED',
        message: 'go version did not report a recognizable Go version.',
        severity: 'error',
      });
    }
  } else {
    errors.push({
      code: 'GO_VERSION_FAILED',
      message: 'go version did not complete, so the active toolchain is unknown.',
      severity: 'error',
    });
  }

  if (go) {
    const envRun = await runCommand('go', ['env', '-json'], {
      cwd,
      env: GO_INSPECT_ENV,
      signal: ctx.signal,
      timeoutMs: 15000,
      maxBytes: 256 * 1024,
    });
    commands.push({ executable: 'go', args: ['env', '-json'], cwd, risk: 'read' });
    if (envRun.code === 0) {
      env = parseGoEnvJson(envRun.stdout);
      if (!env) {
        warnings.push(
          warn(
            'GO_ENV_UNPARSEABLE',
            'go env -json did not return JSON, so GOROOT and GOMODCACHE are unknown.',
          ),
        );
      }
    } else {
      warnings.push(
        warn(
          'GO_ENV_FAILED',
          'go env -json did not complete, so GOROOT and GOMODCACHE are unknown.',
        ),
      );
    }

    if (directives?.go && compareGoVersions(directives.go, go.version) > 0) {
      warnings.push(
        warn(
          'GO_VERSION_UNSATISFIED',
          `go.mod requires go >= ${directives.go}, but the installed toolchain is ${go.version}. ` +
            'Commands run with GOTOOLCHAIN=local fail instead of downloading a toolchain; install Go ' +
            `${directives.go} or newer.`,
          directives.path,
        ),
      );
    }
    if (
      directives?.toolchain &&
      /^go\d/.test(directives.toolchain) &&
      compareGoVersions(directives.toolchain, go.version) > 0
    ) {
      // A `toolchain` line is a recommendation, not a requirement: only the
      // `go` line defines the minimum the module needs. Report the difference
      // as an informational note so it never blocks execution.
      warnings.push(
        note(
          'GO_TOOLCHAIN_DOWNLOAD_AVOIDED',
          `go.mod recommends toolchain ${directives.toolchain}, which is newer than the installed ${go.raw}. ` +
            'This helper runs go with GOTOOLCHAIN=local, so nothing is downloaded; the installed toolchain is used.',
          directives.path,
        ),
      );
    }
  }

  const host =
    go?.os && go.arch
      ? `${go.os}/${go.arch}`
      : env?.goos && env?.goarch
        ? `${env.goos}/${env.goarch}`
        : undefined;

  const toolchain: ToolchainInfo = {
    kind: 'go',
    version: go?.version,
    source: go ? 'path' : 'unknown',
    host,
    detail: {
      goVersion: go?.raw ?? '',
      goroot: env?.goroot ?? '',
      gopath: env?.gopath ?? '',
      gomodcache: env?.gomodcache ?? '',
      gocache: env?.gocache ?? '',
      gotoolchain: env?.gotoolchain ?? '',
      goos: env?.goos ?? go?.os ?? '',
      goarch: env?.goarch ?? go?.arch ?? '',
      goMod: directives?.path ?? '',
      declaredGo: directives?.go ?? '',
      declaredToolchain: directives?.toolchain ?? '',
      goWork: goWork?.path ?? '',
      inspectionEnv: GO_INSPECTION_ENV_DESCRIPTION,
      detection: 'go version + go env -json',
    },
  };

  return { toolchain, go, env, directives, goWork, warnings, errors, commands };
}

/** True when the report proves a usable toolchain, so go commands may be spawned. */
export function toolchainUsable(report: ToolchainReport): boolean {
  return report.errors.length === 0 && report.go !== undefined;
}
