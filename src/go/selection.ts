import { join, relative } from 'node:path';
import type { SelectionSignals, TddAssociation, TddCheckpoint, TddSignals } from 'pi-helper-core';
import { checkTdd } from 'pi-helper-core';
import type { GoPackage, GoProjectModel } from './metadata.ts';

/**
 * Go file classification and package naming for the shared selection algorithm.
 *
 * Go tests always live in the package directory as `*_test.go`, so a changed
 * file maps to a *package* (import path) rather than to an individual test
 * file. The shared ranker still ranks test files for context; the package
 * mapping is what turns the result into `go test <import paths>`.
 */

const PREFIX_TOKENS = new Set([
  'internal',
  'cmd',
  'pkg',
  'vendor',
  'test',
  'tests',
  'src',
  'lib',
  'main',
  'mod',
  'build',
  'tools',
  'examples',
  'scripts',
]);

const MODULE_FILES = new Set(['go.mod', 'go.sum', 'go.work']);

export function toPosix(path: string): string {
  return path.replace(/\\/g, '/');
}

export function baseName(path: string): string {
  const posix = toPosix(path);
  return posix.slice(posix.lastIndexOf('/') + 1);
}

export function isSourceFile(path: string): boolean {
  const normalized = toPosix(path);
  return normalized.endsWith('.go') || MODULE_FILES.has(baseName(normalized));
}

export function isTestFile(path: string): boolean {
  return toPosix(path).endsWith('_test.go');
}

/** Go collects tests from every `*_test.go` file in a package directory. */
export function isRunnableTestFile(path: string): boolean {
  return toPosix(path).endsWith('_test.go');
}

export function pathTokens(path: string): string[] {
  return toPosix(path)
    .replace(/\.[A-Za-z0-9]+$/, '')
    .split(/[^A-Za-z0-9]+/)
    .map((token) => token.toLowerCase())
    .filter((token) => token.length >= 3 && !PREFIX_TOKENS.has(token));
}

/** Go files are imported by package directory; expose the path and directory names. */
export function moduleNamesForFile(path: string): string[] {
  const normalized = toPosix(path).replace(/\.go$/, '');
  const names = new Set<string>();
  if (normalized) names.add(normalized);
  const directory = packageDirectoryFromPath(path);
  if (directory) names.add(directory);
  return [...names];
}

export function packageDirectoryFromPath(path: string): string {
  const normalized = toPosix(path);
  const index = normalized.lastIndexOf('/');
  return index === -1 ? '' : normalized.slice(0, index);
}

export const GO_SELECTION_SIGNALS: SelectionSignals = {
  isSourceFile,
  isTestFile,
  isRunnableTestFile,
  pathTokens,
  moduleNamesForFile,
  packageName: packageDirectoryFromPath,
  supportFileNames: new Set(),
  testNameAffixes: { prefixes: [], suffixes: ['_test'] },
};

export const GO_TDD_SIGNALS: TddSignals = {
  isSourceFile,
  isTestFile,
  prefixTokens: PREFIX_TOKENS,
  minTokenLength: 3,
};

/**
 * Package directory a Go file belongs to, relative to the project root when
 * one is known. Go tests only cover the package they live in, so two files can
 * only be associated when this directory is identical.
 */
export function goPackageDirectory(path: string, root?: string): string {
  const normalized = root ? normalizeChangedPath(root, path) : toPosix(path).replace(/^\.\//, '');
  return packageDirectoryFromPath(normalized);
}

/**
 * Go TDD checkpoint: the core token matcher still supplies the association
 * strength, but a pair only counts when the test lives in the same package
 * directory as the production file. A same-package test whose filename shares
 * no token with the source is still an association for Go, disclosed as weak.
 */
export function checkGoTdd(
  changedPaths: string[],
  testChangedPaths: string[],
  root?: string,
): TddCheckpoint {
  const base = checkTdd(changedPaths, testChangedPaths, GO_TDD_SIGNALS);
  const associations: TddAssociation[] = [];
  for (const source of base.sourceChanges) {
    for (const test of base.testChanges) {
      if (goPackageDirectory(source, root) !== goPackageDirectory(test, root)) continue;
      const existing = base.associations.find(
        (entry) => entry.source === source && entry.test === test,
      );
      associations.push(
        existing ?? { source, test, sharedTokens: [], strength: 'package' as const },
      );
    }
  }

  const reasons: string[] = [];
  if (base.sourceChanges.length > 0 && base.testChanges.length === 0) {
    reasons.push('Production source files changed without any test file change.');
  } else if (base.sourceChanges.length > 0 && associations.length === 0) {
    reasons.push(
      'Changed test files are not in the same package directory as the changed production Go files.',
    );
  }

  return {
    ok: reasons.length === 0,
    reasons,
    sourceChanges: base.sourceChanges,
    testChanges: base.testChanges,
    associations,
    weakAssociation:
      associations.length > 0 && !associations.some((entry) => entry.strength === 'module'),
  };
}

/** Package directory relative to the model root, POSIX separators; root package is `''`. */
export function relativePackageDir(model: GoProjectModel, pkg: Pick<GoPackage, 'dir'>): string {
  return toPosix(relative(model.root, pkg.dir)).replace(/^\.\//, '');
}

export function normalizeChangedPath(root: string, path: string): string {
  const posix = toPosix(path);
  if (posix.startsWith('/')) {
    const rel = toPosix(relative(root, posix));
    if (rel && !rel.startsWith('..')) return rel;
  }
  return posix.replace(/^\.\//, '');
}

/** The package whose directory contains the path; the longest directory wins. */
export function packageForPath(model: GoProjectModel, path: string): string | undefined {
  const normalized = normalizeChangedPath(model.root, path);
  let best: { importPath: string; length: number } | undefined;
  for (const pkg of model.packages) {
    const dir = relativePackageDir(model, pkg);
    const matches = dir === '' ? !normalized.includes('/') : normalized.startsWith(`${dir}/`);
    if (!matches) continue;
    if (!best || dir.length > best.length) {
      best = { importPath: pkg.importPath, length: dir.length };
    }
  }
  return best?.importPath;
}

/** Widen a set of packages to include every direct and transitive importer. */
export function withDependents(model: GoProjectModel, packages: string[]): string[] {
  const affected = new Set<string>();
  const queue = [...packages];
  while (queue.length > 0) {
    const current = queue.shift() as string;
    if (affected.has(current)) continue;
    affected.add(current);
    for (const dependent of model.reverseDependencies[current] ?? []) queue.push(dependent);
  }
  return [...affected].sort();
}

export interface GoSelection {
  changedPackages: string[];
  /** `changedPackages` plus reverse dependents, which is what has to be retested. */
  affectedPackages: string[];
  unmatched: string[];
}

export function packagesForChangedFiles(
  model: GoProjectModel,
  changedPaths: string[],
): GoSelection {
  const changed = new Set<string>();
  const unmatched: string[] = [];
  const allPackages = model.packages.map((pkg) => pkg.importPath);
  for (const raw of changedPaths) {
    const path = normalizeChangedPath(model.root, raw);
    const name = baseName(path);
    if (!path.endsWith('.go') && !MODULE_FILES.has(name)) continue;
    if (/(^|\/)(?:vendor|testdata)\//.test(path)) continue;
    // A module manifest change can affect every package in the module; a
    // workspace-level change is treated as touching the whole model.
    if (MODULE_FILES.has(name)) {
      for (const importPath of allPackages) changed.add(importPath);
      continue;
    }
    const pkg = packageForPath(model, path);
    if (pkg) changed.add(pkg);
    else unmatched.push(path);
  }
  const changedPackages = [...changed].sort();
  return {
    changedPackages,
    affectedPackages: withDependents(model, changedPackages),
    unmatched,
  };
}

/** Target patterns (`./pkg/...`, `./pkg/a`, or an import path) against one package. */
export function packageMatchesTarget(target: string, pkg: GoPackage, relDir: string): boolean {
  const normalized = target.trim().replace(/\/+$/, '');
  if (!normalized) return false;
  if (normalized === './...' || normalized === '...' || normalized === 'all') return true;
  if (normalized === '.' || normalized === './') return relDir === '';
  if (normalized === pkg.importPath) return true;
  const relativeTarget = normalized.startsWith('./') ? normalized.slice(2) : normalized;
  if (relativeTarget === relDir) return true;
  if (normalized.endsWith('...')) {
    const prefix = relativeTarget.replace(/\/?\.\.\.$/, '');
    if (!prefix) return true;
    if (relDir === prefix || relDir.startsWith(`${prefix}/`)) return true;
    if (pkg.importPath === prefix || pkg.importPath.startsWith(`${prefix}/`)) return true;
  }
  return false;
}

/**
 * Packages that a test invocation should cover and that therefore have to be
 * compared against what actually ran. A package with no test files is not
 * expected to produce a test result.
 */
export function expectedPackages(model: GoProjectModel, targets?: string[]): GoPackage[] {
  const requested = (targets ?? []).filter((target) => target.length > 0);
  const testable = model.packages.filter((pkg) => pkg.testFiles.length > 0);
  if (requested.length === 0) return testable;
  return testable.filter((pkg) =>
    requested.some((target) => packageMatchesTarget(target, pkg, relativePackageDir(model, pkg))),
  );
}

/** Directory `go test` would collect tests from, relative to the root. */
export function goTestDirectories(model: GoProjectModel): string[] {
  return [...new Set(model.packages.map((pkg) => relativePackageDir(model, pkg)))].sort();
}

/** Test files the model knows about, as root-relative POSIX paths. */
export function listGoTestFiles(model: GoProjectModel): string[] {
  const files = new Set<string>();
  for (const pkg of model.packages) {
    for (const file of pkg.testFiles) {
      files.add(toPosix(relative(model.root, join(pkg.dir, file))));
    }
  }
  return [...files].sort();
}
