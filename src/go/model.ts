import { join } from 'node:path';
import type { Diagnostic, ProjectModel, ProjectPackage } from 'pi-helper-core';
import { note, warn } from 'pi-helper-core';
import { parseGoModDirectives, type GoModDirectives, type GoWorkInfo } from './toolchain.ts';

/**
 * The Go module and package model.
 *
 * `go list -m -json all` is the authority for the module graph and
 * `go list -json ./...` for the package set, so imports, test files, and
 * package directories come from the go command rather than a hand-written
 * source scanner. go.mod is parsed only for what go list does not expose in a
 * convenient form: the raw `require` list with its `// indirect` markers.
 */

export interface GoRequire {
  path: string;
  version: string;
  indirect: boolean;
}

export interface GoModule {
  path: string;
  version?: string;
  main: boolean;
  dir?: string;
  goMod?: string;
  goVersion?: string;
  indirect: boolean;
  replacedBy?: string;
}

export interface GoPackage extends ProjectPackage {
  importPath: string;
  packageName: string;
  dir: string;
  module: string;
  files: string[];
  testFiles: string[];
  imports: string[];
  testImports: string[];
  standard: boolean;
  incomplete: boolean;
  errors: string[];
}

export interface GoProjectModel extends ProjectModel {
  root: string;
  modulePath: string;
  goModPath: string;
  directives: GoModDirectives;
  goWork?: GoWorkInfo;
  workspace: boolean;
  vendorPresent: boolean;
  vendorModulesTxt: boolean;
  goSumPresent: boolean;
  modules: GoModule[];
  dependencies: GoModule[];
  requires: GoRequire[];
  packages: GoPackage[];
  testablePackages: GoPackage[];
  /** Import path -> packages (including test imports) that import it directly. */
  reverseDependencies: Record<string, string[]>;
}

export interface RawModule {
  Path?: string;
  Version?: string;
  Main?: boolean;
  Dir?: string;
  GoMod?: string;
  GoVersion?: string;
  Indirect?: boolean;
  Replace?: { Path?: string; Version?: string; Dir?: string; GoMod?: string };
  Error?: { Err?: string };
}

export interface RawPackage {
  Dir?: string;
  ImportPath?: string;
  Name?: string;
  Module?: {
    Path?: string;
    Main?: boolean;
    Dir?: string;
    GoMod?: string;
    GoVersion?: string;
  } | null;
  GoFiles?: string[];
  TestGoFiles?: string[];
  XTestGoFiles?: string[];
  Imports?: string[];
  TestImports?: string[];
  XTestImports?: string[];
  Standard?: boolean;
  Incomplete?: boolean;
  Error?: { Err?: string; Pos?: string };
  DepsErrors?: { Err?: string; Pos?: string }[];
}

export type ModelResult =
  | { ok: true; model: GoProjectModel; modules: GoModule[] }
  | { ok: false; code: string; message: string; output: string };

/** Parse `require` directives, single-line and block, with `// indirect` markers. */
export function parseGoRequires(text: string): GoRequire[] {
  const requires = new Map<string, GoRequire>();
  let inBlock = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const indirect = /\/\/\s*indirect\b/.test(rawLine);
    const line = rawLine.replace(/\/\/.*$/, '').trim();
    if (!line) continue;
    if (/^require\s*\($/.test(line)) {
      inBlock = true;
      continue;
    }
    if (inBlock) {
      if (line === ')') {
        inBlock = false;
        continue;
      }
      const parts = line.split(/\s+/);
      if (parts.length >= 2) {
        requires.set(parts[0], { path: parts[0], version: parts[1], indirect });
      }
      continue;
    }
    const single = line.match(/^require\s+(\S+)\s+(\S+)/);
    if (single) requires.set(single[1], { path: single[1], version: single[2], indirect });
  }
  return [...requires.values()].sort((left, right) => left.path.localeCompare(right.path));
}

function toGoModule(raw: RawModule): GoModule | undefined {
  if (!raw.Path) return undefined;
  const replaced = raw.Replace
    ? [raw.Replace.Path, raw.Replace.Version].filter(Boolean).join('@') || undefined
    : undefined;
  return {
    path: raw.Path,
    version: raw.Version,
    main: raw.Main === true,
    dir: raw.Dir,
    goMod: raw.GoMod,
    goVersion: raw.GoVersion,
    indirect: raw.Indirect === true,
    replacedBy: replaced,
  };
}

export function packageErrors(raw: RawPackage): string[] {
  const errors: string[] = [];
  if (raw.Error?.Err) errors.push(raw.Error.Err);
  for (const entry of raw.DepsErrors ?? []) {
    if (entry.Err && !errors.includes(entry.Err)) errors.push(entry.Err);
  }
  return errors;
}

export function modelFromData(input: {
  root: string;
  goModPath: string;
  goModText: string;
  goWork?: GoWorkInfo;
  modules: RawModule[];
  packages: RawPackage[];
  vendorPresent: boolean;
  vendorModulesTxt: boolean;
  goSumPresent: boolean;
}): GoProjectModel {
  const directives = parseGoModDirectives(input.goModText, input.goModPath);
  const modules = input.modules
    .map(toGoModule)
    .filter((entry): entry is GoModule => entry !== undefined)
    .sort((left, right) => left.path.localeCompare(right.path));
  const mainModules = modules.filter((entry) => entry.main);
  const modulePath =
    directives.module ?? (mainModules.length === 1 ? (mainModules[0]?.path ?? '') : '');
  const requires = parseGoRequires(input.goModText);

  const packages: GoPackage[] = input.packages
    .filter(
      (raw): raw is RawPackage & { ImportPath: string; Dir: string } =>
        typeof raw.ImportPath === 'string' &&
        raw.ImportPath.length > 0 &&
        typeof raw.Dir === 'string',
    )
    .map((raw) => {
      const files = raw.GoFiles ?? [];
      const testFiles = [...(raw.TestGoFiles ?? []), ...(raw.XTestGoFiles ?? [])];
      return {
        name: raw.ImportPath,
        importPath: raw.ImportPath,
        packageName: raw.Name ?? raw.ImportPath.slice(raw.ImportPath.lastIndexOf('/') + 1),
        manifest: raw.Module?.GoMod ?? input.goModPath,
        dir: raw.Dir,
        module: raw.Module?.Path ?? modulePath,
        member: true,
        defaultMember: true,
        minimumToolchain: raw.Module?.GoVersion,
        version: undefined,
        files,
        testFiles,
        imports: raw.Imports ?? [],
        testImports: [...(raw.TestImports ?? []), ...(raw.XTestImports ?? [])],
        standard: raw.Standard === true,
        incomplete: raw.Incomplete === true,
        errors: packageErrors(raw),
        detail: {
          packageName: raw.Name ?? '',
          goFiles: files.join(', '),
          testFiles: testFiles.join(', '),
        },
      };
    })
    .sort((left, right) => left.importPath.localeCompare(right.importPath));

  const model: GoProjectModel = {
    root: input.root,
    modulePath,
    goModPath: input.goModPath,
    directives,
    goWork: input.goWork,
    workspace: input.goWork !== undefined,
    vendorPresent: input.vendorPresent,
    vendorModulesTxt: input.vendorModulesTxt,
    goSumPresent: input.goSumPresent,
    modules,
    dependencies: modules.filter((entry) => !entry.main),
    requires,
    packages,
    testablePackages: packages.filter((entry) => entry.testFiles.length > 0),
    reverseDependencies: reverseDependenciesFromPackages(packages),
    toolchain: { kind: 'go' },
    warnings: [],
  };
  model.warnings = modelDiagnostics(model);
  return model;
}

/** Direct reverse dependency edges between packages, including test imports. */
export function reverseDependenciesFromPackages(packages: GoPackage[]): Record<string, string[]> {
  const known = new Set(packages.map((entry) => entry.importPath));
  const reverse: Record<string, string[]> = {};
  for (const pkg of packages) {
    for (const imported of new Set([...pkg.imports, ...pkg.testImports])) {
      if (imported === pkg.importPath || !known.has(imported)) continue;
      const list = reverse[imported] ?? [];
      if (!list.includes(pkg.importPath)) list.push(pkg.importPath);
      reverse[imported] = list.sort();
    }
  }
  return reverse;
}

/** Consistency diagnostics derived from the model alone. */
export function modelDiagnostics(model: GoProjectModel): Diagnostic[] {
  const warnings: Diagnostic[] = [];
  const mainPaths = new Set([
    ...model.modules.filter((entry) => entry.main).map((entry) => entry.path),
    ...(model.modulePath ? [model.modulePath] : []),
  ]);
  const externalRequires = model.requires.filter((entry) => !mainPaths.has(entry.path));
  if (!model.goSumPresent) {
    if (externalRequires.length > 0) {
      warnings.push(
        warn(
          'GO_SUM_MISSING',
          `go.sum is missing while go.mod requires ${externalRequires.length} external module(s); builds fail with a missing go.sum entry until go.sum is committed.`,
          join(model.root, 'go.sum'),
        ),
      );
    } else {
      warnings.push(
        note(
          'GO_SUM_MISSING',
          'No go.sum is committed; this module has no external requirements.',
          join(model.root, 'go.sum'),
        ),
      );
    }
  }
  if (model.vendorPresent && !model.vendorModulesTxt) {
    warnings.push(
      warn(
        'VENDOR_INCOMPLETE',
        'vendor/ exists but vendor/modules.txt is missing, so Go may ignore the vendored tree.',
        join(model.root, 'vendor'),
      ),
    );
  } else if (model.vendorPresent) {
    warnings.push(
      note(
        'VENDOR_PRESENT',
        'A vendor/ directory is present; Go builds use vendored dependencies by default.',
        join(model.root, 'vendor'),
      ),
    );
  }
  if (model.goWork) {
    warnings.push(
      note(
        'GO_WORKSPACE',
        `A go.work workspace file includes ${model.goWork.use.length} module(s): ${model.goWork.use.join(', ') || '(none)'}.`,
        model.goWork.path,
      ),
    );
  }
  for (const pkg of model.packages) {
    for (const message of pkg.errors) {
      warnings.push(warn('PACKAGE_ERROR', `${pkg.importPath}: ${message}`, pkg.dir));
    }
  }
  return warnings;
}
