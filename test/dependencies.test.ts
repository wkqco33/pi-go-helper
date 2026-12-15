import assert from 'node:assert/strict';
import test from 'node:test';
import {
  compareDependencies,
  dependencyCommands,
  isSafeImportPath,
  isStandardLibraryImport,
} from '../src/go/dependencies.ts';
import { modelFromData } from '../src/go/metadata.ts';

function model(imports: string[], testImports: string[] = [], goModText?: string) {
  return modelFromData({
    root: '/ws',
    goModPath: '/ws/go.mod',
    goModText:
      goModText ??
      [
        'module example.com/probe',
        '',
        'go 1.21',
        '',
        'require (',
        '\texample.com/ext v1.2.3',
        '\texample.com/unused v0.1.0',
        '\texample.com/indirect v0.2.0 // indirect',
        ')',
      ].join('\n'),
    modules: [{ Path: 'example.com/probe', Main: true }],
    packages: [
      {
        Dir: '/ws',
        ImportPath: 'example.com/probe',
        Name: 'probe',
        GoFiles: ['probe.go'],
        Imports: imports,
        TestImports: testImports,
      },
    ],
    vendorPresent: false,
    vendorModulesTxt: false,
    goSumPresent: true,
  });
}

test('standard library imports have no dot in their first path element', () => {
  assert.equal(isStandardLibraryImport('fmt'), true);
  assert.equal(isStandardLibraryImport('net/http'), true);
  assert.equal(isStandardLibraryImport('example.com/pkg'), false);
  assert.equal(isStandardLibraryImport('C'), false);
});

test('only well-formed import paths may appear in a suggested go get', () => {
  assert.equal(isSafeImportPath('example.com/missing/pkg'), true);
  assert.equal(isSafeImportPath('-exec=evil'), false);
  assert.equal(isSafeImportPath('example.com/../evil'), false);
  assert.equal(isSafeImportPath('example.com/has space'), false);
});

test('imports are classified as internal, standard, required, or missing', () => {
  const comparison = compareDependencies(
    model(
      ['fmt', 'example.com/probe/pkg/util', 'example.com/ext/pkg', 'example.com/missing/pkg'],
      ['testing', 'example.com/ext/testutil'],
    ),
  );
  assert.deepEqual(comparison.missing, [
    { importPath: 'example.com/missing/pkg', packages: ['example.com/probe'] },
  ]);
  assert.deepEqual(comparison.unused, [{ path: 'example.com/unused', version: 'v0.1.0' }]);
  assert.equal(comparison.importCount, 6);
  assert.equal(comparison.standardImports, 2);
  assert.equal(comparison.internalImports, 1);
  assert.equal(comparison.externalImports, 3);
});

test('dependency commands are previews for go get and go mod tidy only', () => {
  const value = model(['example.com/missing/pkg']);
  const comparison = compareDependencies(value);
  const commands = dependencyCommands(value, comparison);
  const rendered = commands.map((entry) => `${entry.executable} ${entry.args.join(' ')}`);
  assert.ok(rendered.includes('go get example.com/missing/pkg'));
  assert.ok(rendered.includes('go mod tidy'));
  for (const command of commands) {
    assert.equal(command.risk, 'mutating', `${rendered.join(' | ')} must be classified mutating`);
    assert.equal(command.cwd, '/ws');
  }
});

test('an unsafe import path never becomes a go get argument', () => {
  const value = model(['-exec=evil']);
  const comparison = compareDependencies(value);
  const commands = dependencyCommands(value, comparison);
  assert.equal(
    commands.some((entry) => entry.args.includes('-exec=evil')),
    false,
  );
  assert.ok(commands.some((entry) => entry.args.join(' ') === 'mod tidy'));
});

test('a clean module previews nothing', () => {
  const value = model(['fmt'], [], 'module example.com/probe\n\ngo 1.21\n');
  const comparison = compareDependencies(value);
  assert.deepEqual(comparison.missing, []);
  assert.deepEqual(comparison.unused, []);
  assert.deepEqual(dependencyCommands(value, comparison), []);
});
