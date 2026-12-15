import assert from 'node:assert/strict';
import test from 'node:test';
import { checkTdd } from 'pi-helper-core';
import { modelFromData, type RawPackage } from '../src/go/metadata.ts';
import {
  GO_SELECTION_SIGNALS,
  GO_TDD_SIGNALS,
  checkGoTdd,
  expectedPackages,
  goTestDirectories,
  isRunnableTestFile,
  isSourceFile,
  isTestFile,
  listGoTestFiles,
  packageForPath,
  packagesForChangedFiles,
  pathTokens,
  withDependents,
} from '../src/go/selection.ts';

const PACKAGES: RawPackage[] = [
  {
    Dir: '/ws',
    ImportPath: 'example.com/probe',
    Name: 'probe',
    GoFiles: ['probe.go'],
    TestGoFiles: ['probe_test.go'],
    Imports: ['example.com/probe/pkg/util'],
  },
  {
    Dir: '/ws/pkg/util',
    ImportPath: 'example.com/probe/pkg/util',
    Name: 'util',
    GoFiles: ['util.go'],
    TestGoFiles: ['util_test.go'],
    Imports: [],
  },
  {
    Dir: '/ws/pkg/calc',
    ImportPath: 'example.com/probe/pkg/calc',
    Name: 'calc',
    GoFiles: ['calc.go'],
    Imports: ['example.com/probe/pkg/util'],
  },
];

function model() {
  return modelFromData({
    root: '/ws',
    goModPath: '/ws/go.mod',
    goModText: 'module example.com/probe\n\ngo 1.21\n',
    modules: [{ Path: 'example.com/probe', Main: true }],
    packages: PACKAGES,
    vendorPresent: false,
    vendorModulesTxt: false,
    goSumPresent: true,
  });
}

test('Go files are classified by suffix and layout', () => {
  assert.equal(isSourceFile('pkg/util/util.go'), true);
  assert.equal(isSourceFile('go.mod'), true);
  assert.equal(isSourceFile('README.md'), false);
  assert.equal(isTestFile('pkg/util/util_test.go'), true);
  assert.equal(isTestFile('pkg/util/util.go'), false);
  assert.equal(isRunnableTestFile('pkg/util/util_test.go'), true);
  assert.equal(isRunnableTestFile('go.mod'), false);
});

test('path tokens drop structural directory names', () => {
  assert.deepEqual(pathTokens('pkg/util/add.go'), ['util', 'add']);
  assert.deepEqual(pathTokens('internal/data/store.go'), ['data', 'store']);
});

test('a changed Go file maps to its package directory', () => {
  const value = model();
  assert.equal(packageForPath(value, 'pkg/util/util.go'), 'example.com/probe/pkg/util');
  assert.equal(packageForPath(value, 'pkg/util/util_test.go'), 'example.com/probe/pkg/util');
  assert.equal(packageForPath(value, './probe.go'), 'example.com/probe');
  assert.equal(packageForPath(value, 'pkg/calc/calc.go'), 'example.com/probe/pkg/calc');
  assert.equal(packageForPath(value, 'docs/readme.md'), undefined);
});

test('reverse dependencies widen the affected package set', () => {
  const value = model();
  assert.deepEqual(withDependents(value, ['example.com/probe/pkg/util']), [
    'example.com/probe',
    'example.com/probe/pkg/calc',
    'example.com/probe/pkg/util',
  ]);
  assert.deepEqual(withDependents(value, ['example.com/probe/pkg/calc']), [
    'example.com/probe/pkg/calc',
  ]);
});

test('changed files produce changed and affected packages including reverse deps', () => {
  const value = model();
  const selection = packagesForChangedFiles(value, ['pkg/util/util.go', 'README.md']);
  assert.deepEqual(selection.changedPackages, ['example.com/probe/pkg/util']);
  assert.deepEqual(selection.affectedPackages, [
    'example.com/probe',
    'example.com/probe/pkg/calc',
    'example.com/probe/pkg/util',
  ]);
  assert.deepEqual(selection.unmatched, []);
});

test('a changed test file maps to its package too', () => {
  const selection = packagesForChangedFiles(model(), ['pkg/util/util_test.go']);
  assert.deepEqual(selection.changedPackages, ['example.com/probe/pkg/util']);
});

test('a root go.mod change affects every package and a new directory is unmatched', () => {
  const manifest = packagesForChangedFiles(model(), ['go.mod']);
  assert.deepEqual(manifest.changedPackages, [
    'example.com/probe',
    'example.com/probe/pkg/calc',
    'example.com/probe/pkg/util',
  ]);
  const unmatched = packagesForChangedFiles(model(), ['pkg/newpkg/new.go']);
  assert.deepEqual(unmatched.changedPackages, []);
  assert.deepEqual(unmatched.unmatched, ['pkg/newpkg/new.go']);
});

test('test files and directories are derived from the model', () => {
  const value = model();
  assert.deepEqual(listGoTestFiles(value), ['pkg/util/util_test.go', 'probe_test.go']);
  assert.deepEqual(goTestDirectories(value), ['', 'pkg/calc', 'pkg/util']);
});

test('expected packages follow test files and target patterns', () => {
  const value = model();
  assert.deepEqual(
    expectedPackages(value).map((entry) => entry.importPath),
    ['example.com/probe', 'example.com/probe/pkg/util'],
  );
  assert.deepEqual(
    expectedPackages(value, ['./pkg/util']).map((entry) => entry.importPath),
    ['example.com/probe/pkg/util'],
  );
  assert.deepEqual(
    expectedPackages(value, ['example.com/probe/pkg/util']).map((entry) => entry.importPath),
    ['example.com/probe/pkg/util'],
  );
  assert.deepEqual(
    expectedPackages(value, ['./...']).map((entry) => entry.importPath),
    ['example.com/probe', 'example.com/probe/pkg/util'],
  );
  assert.deepEqual(
    expectedPackages(value, ['./pkg/...']).map((entry) => entry.importPath),
    ['example.com/probe/pkg/util'],
  );
  assert.deepEqual(
    expectedPackages(value, ['.']).map((entry) => entry.importPath),
    ['example.com/probe'],
  );
  // A package without test files is never expected to produce a test result.
  assert.deepEqual(expectedPackages(value, ['./pkg/calc']), []);
});

test('the selection signals satisfy the shared contract', () => {
  assert.equal(GO_SELECTION_SIGNALS.isTestFile('pkg/util/util_test.go'), true);
  assert.equal(GO_SELECTION_SIGNALS.isRunnableTestFile('pkg/util/util_test.go'), true);
  assert.equal(GO_SELECTION_SIGNALS.packageName('pkg/util/util.go'), 'pkg/util');
  assert.equal(GO_TDD_SIGNALS.isSourceFile('pkg/util/util.go'), true);
  assert.ok(GO_TDD_SIGNALS.prefixTokens.has('pkg'));
  assert.ok(GO_TDD_SIGNALS.prefixTokens.has('internal'));
});

test('the TDD checkpoint associates a same-package test and rejects an unrelated one', () => {
  const samePackage = checkTdd(['pkg/util/util.go'], ['pkg/util/util_test.go'], GO_TDD_SIGNALS);
  assert.equal(samePackage.ok, true);
  assert.ok(samePackage.associations.length > 0);

  const unrelated = checkTdd(['pkg/util/util.go'], ['pkg/calc/calc_test.go'], GO_TDD_SIGNALS);
  assert.equal(unrelated.ok, false);
  assert.equal(unrelated.associations.length, 0);
});

test('the Go TDD checkpoint rejects a token match from another package directory', () => {
  // The core token matcher pairs these by the shared `util` token, but Go tests
  // only cover the package directory they live in.
  const coreMatch = checkTdd(['pkg/util/util.go'], ['pkg/utilx/util_test.go'], GO_TDD_SIGNALS);
  assert.equal(coreMatch.ok, true);

  const crossPackage = checkGoTdd(['pkg/util/util.go'], ['pkg/utilx/util_test.go'], '/ws');
  assert.equal(crossPackage.ok, false);
  assert.deepEqual(crossPackage.associations, []);
  assert.match(crossPackage.reasons[0] ?? '', /same package directory/);
});

test('the Go TDD checkpoint accepts a same-package test regardless of filename tokens', () => {
  const samePackage = checkGoTdd(['pkg/util/util.go'], ['pkg/util/helper_test.go'], '/ws');
  assert.equal(samePackage.ok, true);
  assert.equal(samePackage.associations.length, 1);
  assert.equal(samePackage.weakAssociation, true);

  const normalized = checkGoTdd(['./pkg/util/util.go'], ['pkg/util/util_test.go'], '/ws');
  assert.equal(normalized.ok, true);
  assert.equal(normalized.associations.length, 1);
});
