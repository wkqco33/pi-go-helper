import type { CommandPreview } from 'pi-helper-core';
import { riskOf } from 'pi-helper-core';
import { GO_RISK_RULES, GO_SAFE_OVERRIDES } from './risk.ts';
import type { GoProjectModel, GoRequire } from './metadata.ts';

/**
 * Import versus go.mod requirement comparison.
 *
 * Every finding here is informational: build tags, code generation, and tools
 * that are imported only by generated files can make a source-only comparison
 * wrong in either direction. The previewed `go get` and `go mod tidy` commands
 * are never executed by the helper; they exist so the caller has the exact argv.
 */

export interface MissingRequirement {
  importPath: string;
  packages: string[];
}

export interface UnusedRequirement {
  path: string;
  version: string;
}

export interface DependencyComparison {
  declared: GoRequire[];
  missing: MissingRequirement[];
  unused: UnusedRequirement[];
  importCount: number;
  externalImports: number;
  standardImports: number;
  internalImports: number;
}

/** Standard library package paths have no dot in their first path element. */
export function isStandardLibraryImport(importPath: string): boolean {
  if (importPath === 'C') return false;
  const first = importPath.split('/')[0];
  return first.length > 0 && !first.includes('.');
}

/**
 * Import paths come from repository sources, so only a well-formed path may
 * appear in a suggested `go get` command. A leading `-` would otherwise be
 * parsed as a flag by anything that later runs the string.
 */
export function isSafeImportPath(importPath: string): boolean {
  return /^[A-Za-z0-9_][A-Za-z0-9._~/-]*$/.test(importPath) && !importPath.includes('..');
}

function matchesModulePrefix(importPath: string, modulePath: string): boolean {
  return importPath === modulePath || importPath.startsWith(`${modulePath}/`);
}

export function compareDependencies(model: GoProjectModel): DependencyComparison {
  const mainPaths = new Set(
    [
      model.modulePath,
      ...model.modules.filter((entry) => entry.main).map((entry) => entry.path),
    ].filter((entry) => entry.length > 0),
  );
  const packagePaths = new Set(model.packages.map((entry) => entry.importPath));
  const declaredPaths = model.requires.map((entry) => entry.path);
  const used = new Set<string>();

  let importCount = 0;
  let externalImports = 0;
  let standardImports = 0;
  let internalImports = 0;
  const missing = new Map<string, Set<string>>();

  for (const pkg of model.packages) {
    for (const importPath of new Set([...pkg.imports, ...pkg.testImports])) {
      if (importPath === 'C') continue;
      importCount += 1;
      const internal =
        [...mainPaths].some((modulePath) => matchesModulePrefix(importPath, modulePath)) ||
        [...packagePaths].some((packagePath) => matchesModulePrefix(importPath, packagePath));
      if (internal) {
        internalImports += 1;
        continue;
      }
      const requirement = declaredPaths.find((modulePath) =>
        matchesModulePrefix(importPath, modulePath),
      );
      if (requirement) {
        used.add(requirement);
        externalImports += 1;
        continue;
      }
      if (isStandardLibraryImport(importPath)) {
        standardImports += 1;
        continue;
      }
      externalImports += 1;
      const importers = missing.get(importPath) ?? new Set<string>();
      importers.add(pkg.importPath);
      missing.set(importPath, importers);
    }
  }

  const unused: UnusedRequirement[] = model.requires
    .filter((entry) => !entry.indirect && !used.has(entry.path) && !mainPaths.has(entry.path))
    .map((entry) => ({ path: entry.path, version: entry.version }))
    .sort((left, right) => left.path.localeCompare(right.path));

  return {
    declared: model.requires,
    missing: [...missing.entries()]
      .map(([importPath, packages]) => ({
        importPath,
        packages: [...packages].sort(),
      }))
      .sort((left, right) => left.importPath.localeCompare(right.importPath)),
    unused,
    importCount,
    externalImports,
    standardImports,
    internalImports,
  };
}

function preview(executable: string, args: string[], cwd: string): CommandPreview {
  return {
    executable,
    args,
    cwd,
    risk: riskOf([executable, ...args], {
      patterns: GO_RISK_RULES,
      safeOverrides: GO_SAFE_OVERRIDES,
    }),
  };
}

/**
 * Preview the commands that would resolve the findings. Nothing here is
 * executed: `go get` and `go mod tidy` rewrite go.mod/go.sum.
 */
export function dependencyCommands(
  model: GoProjectModel,
  comparison: DependencyComparison,
): CommandPreview[] {
  if (comparison.missing.length === 0 && comparison.unused.length === 0) return [];
  const commands: CommandPreview[] = [];
  for (const entry of comparison.missing) {
    if (!isSafeImportPath(entry.importPath)) continue;
    commands.push(preview('go', ['get', entry.importPath], model.root));
  }
  if (comparison.unused.length > 0 || commands.length === 0) {
    commands.push(preview('go', ['mod', 'tidy'], model.root));
  }
  return commands;
}
