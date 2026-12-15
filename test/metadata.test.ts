import assert from 'node:assert/strict';
import test from 'node:test';
import {
  findProjectRoot,
  modelFromData,
  modelDiagnostics,
  parseGoRequires,
  parseJsonStream,
  parseJsonStreamDetailed,
  readProjectModel,
  reverseDependenciesFromPackages,
  type RawModule,
  type RawPackage,
} from '../src/go/metadata.ts';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTransport, type CommandSpec, type RunResult } from 'pi-helper-core';

const MODULES: RawModule[] = [
  { Path: 'example.com/probe', Main: true, Dir: '/ws', GoMod: '/ws/go.mod', GoVersion: '1.21' },
  { Path: 'example.com/ext', Version: 'v1.2.3', Dir: '/mod/ext' },
];

const PACKAGES: RawPackage[] = [
  {
    Dir: '/ws',
    ImportPath: 'example.com/probe',
    Name: 'probe',
    Module: { Path: 'example.com/probe', Main: true, GoMod: '/ws/go.mod', GoVersion: '1.21' },
    GoFiles: ['probe.go'],
    TestGoFiles: ['probe_test.go'],
    Imports: ['example.com/probe/pkg/util'],
    TestImports: ['testing'],
  },
  {
    Dir: '/ws/pkg/util',
    ImportPath: 'example.com/probe/pkg/util',
    Name: 'util',
    Module: { Path: 'example.com/probe', Main: true, GoMod: '/ws/go.mod', GoVersion: '1.21' },
    GoFiles: ['util.go'],
    TestGoFiles: ['util_test.go'],
    Imports: [],
  },
  {
    Dir: '/ws/pkg/calc',
    ImportPath: 'example.com/probe/pkg/calc',
    Name: 'calc',
    Module: { Path: 'example.com/probe', Main: true, GoMod: '/ws/go.mod', GoVersion: '1.21' },
    GoFiles: ['calc.go'],
    Imports: ['example.com/probe/pkg/util'],
    XTestImports: ['example.com/probe/pkg/util'],
  },
];

function model(overrides: Partial<Parameters<typeof modelFromData>[0]> = {}) {
  return modelFromData({
    root: '/ws',
    goModPath: '/ws/go.mod',
    goModText: 'module example.com/probe\n\ngo 1.21\n',
    modules: MODULES,
    packages: PACKAGES,
    vendorPresent: false,
    vendorModulesTxt: false,
    goSumPresent: true,
    ...overrides,
  });
}

test('parseJsonStream splits concatenated go list JSON objects', () => {
  const text = [
    '{"ImportPath":"example.com/a","GoFiles":["a.go"]}',
    '{\n\t"ImportPath": "example.com/b",\n\t"Imports": ["fmt", "example.com/a"]\n}\n',
  ].join('\n');
  const objects = parseJsonStream(text) as { ImportPath: string }[];
  assert.deepEqual(
    objects.map((entry) => entry.ImportPath),
    ['example.com/a', 'example.com/b'],
  );
  assert.deepEqual(parseJsonStream('not json at all'), []);
});

test('parseGoRequires reads block, single-line, and indirect requirements', () => {
  const text = [
    'module example.com/probe',
    '',
    'go 1.21',
    '',
    'require example.com/single v1.0.0',
    '',
    'require (',
    '\texample.com/direct v0.1.0',
    '\texample.com/indirect v0.2.0 // indirect',
    ')',
  ].join('\n');
  assert.deepEqual(parseGoRequires(text), [
    { path: 'example.com/direct', version: 'v0.1.0', indirect: false },
    { path: 'example.com/indirect', version: 'v0.2.0', indirect: true },
    { path: 'example.com/single', version: 'v1.0.0', indirect: false },
  ]);
});

test('the model maps modules, packages, test files, and reverse dependencies', () => {
  const value = model();
  assert.equal(value.root, '/ws');
  assert.equal(value.modulePath, 'example.com/probe');
  assert.equal(value.directives.go, '1.21');
  assert.deepEqual(
    value.packages.map((entry) => entry.importPath),
    ['example.com/probe', 'example.com/probe/pkg/calc', 'example.com/probe/pkg/util'],
  );
  assert.deepEqual(
    value.testablePackages.map((entry) => entry.importPath),
    ['example.com/probe', 'example.com/probe/pkg/util'],
  );
  const util = value.packages.find((entry) => entry.packageName === 'util');
  assert.deepEqual(util?.testFiles, ['util_test.go']);
  const calc = value.packages.find((entry) => entry.packageName === 'calc');
  assert.deepEqual(calc?.testImports, ['example.com/probe/pkg/util']);
  assert.deepEqual(value.reverseDependencies, {
    'example.com/probe/pkg/util': ['example.com/probe', 'example.com/probe/pkg/calc'],
  });
  assert.equal(value.goSumPresent, true);
  assert.equal(value.workspace, false);
});

test('reverse dependencies ignore external imports and self references', () => {
  const packages = model().packages.map((entry) => ({
    ...entry,
    imports: [...entry.imports, 'fmt', entry.importPath],
  }));
  const reverse = reverseDependenciesFromPackages(packages);
  assert.equal(reverse['fmt'], undefined);
  assert.deepEqual(reverse['example.com/probe/pkg/util'], [
    'example.com/probe',
    'example.com/probe/pkg/calc',
  ]);
});

test('a missing go.sum is a warning with external requirements and info without', () => {
  const withRequires = model({
    goModText: 'module example.com/probe\n\ngo 1.21\n\nrequire example.com/ext v1.2.3\n',
    goSumPresent: false,
  });
  const warning = withRequires.warnings.find((entry) => entry.code === 'GO_SUM_MISSING');
  assert.equal(warning?.severity, 'warning');

  const withoutRequires = model({ goSumPresent: false });
  const info = withoutRequires.warnings.find((entry) => entry.code === 'GO_SUM_MISSING');
  assert.equal(info?.severity, 'info');
});

test('vendor presence is reported and an incomplete vendor tree is a warning', () => {
  const complete = model({ vendorPresent: true, vendorModulesTxt: true });
  assert.equal(
    complete.warnings.find((entry) => entry.code === 'VENDOR_PRESENT')?.severity,
    'info',
  );
  const incomplete = model({ vendorPresent: true, vendorModulesTxt: false });
  assert.equal(
    incomplete.warnings.find((entry) => entry.code === 'VENDOR_INCOMPLETE')?.severity,
    'warning',
  );
});

test('package errors and go.work are surfaced as diagnostics', () => {
  const withError = model({
    packages: [
      ...PACKAGES,
      {
        Dir: '/ws/pkg/bad',
        ImportPath: 'example.com/probe/pkg/bad',
        Name: 'bad',
        GoFiles: ['bad.go'],
        Incomplete: true,
        DepsErrors: [{ Err: 'no required module provides package example.com/missing' }],
      },
    ],
    goWork: { path: '/ws/go.work', go: '1.21', use: ['./app', './lib'] },
  });
  const values = modelDiagnostics(withError);
  assert.ok(values.some((entry) => entry.code === 'PACKAGE_ERROR'));
  assert.ok(values.some((entry) => entry.code === 'GO_WORKSPACE'));
});

test('findProjectRoot prefers go.mod and falls back to a go.work workspace root', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pi-go-root-'));
  try {
    await mkdir(join(root, 'mod', 'nested'), { recursive: true });
    await writeFile(join(root, 'mod', 'go.mod'), 'module example.com/m\n\ngo 1.21\n');
    assert.equal(await findProjectRoot(join(root, 'mod', 'nested')), join(root, 'mod'));

    const workspace = join(root, 'ws');
    await mkdir(join(workspace, 'app'), { recursive: true });
    await writeFile(join(workspace, 'go.work'), 'go 1.21\n\nuse ./app\n');
    assert.equal(await findProjectRoot(join(workspace, 'app')), workspace);
    assert.equal(await findProjectRoot(join(root, 'mod')), join(root, 'mod'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('parseJsonStreamDetailed surfaces truncated streams and unparseable objects', () => {
  const truncated = parseJsonStreamDetailed(
    '{"ImportPath":"example.com/a"}\n{"ImportPath":"example.com/b","GoFiles":["b.go"',
  );
  assert.equal(truncated.objects.length, 1);
  assert.equal(truncated.parseErrors, 0);
  assert.equal(truncated.unclosed, true);

  const broken = parseJsonStreamDetailed('{"ImportPath":"example.com/a"}\n{not json}\n');
  assert.equal(broken.objects.length, 1);
  assert.equal(broken.parseErrors, 1);
  assert.equal(broken.unclosed, false);
});

function runResult(overrides: Partial<RunResult>): RunResult {
  return {
    code: 0,
    stdout: '',
    stderr: '',
    timedOut: false,
    cancelled: false,
    truncated: false,
    durationMs: 1,
    ...overrides,
  };
}

async function withProjectAndTransport(
  goMod: string,
  exec: (spec: CommandSpec, calls: CommandSpec[]) => RunResult,
  run: (root: string, calls: CommandSpec[]) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'pi-go-list-'));
  await writeFile(join(root, 'go.mod'), goMod);
  const calls: CommandSpec[] = [];
  setTransport({
    id: 'test-metadata',
    mapCwd: (cwd) => cwd,
    async exec(spec) {
      calls.push(spec);
      return exec(spec, calls);
    },
  });
  try {
    await run(root, calls);
  } finally {
    setTransport(null);
    await rm(root, { recursive: true, force: true });
  }
}

test('readProjectModel forces offline read-only flags and maps uncached dependencies to DEPENDENCY_NOT_CACHED', async () => {
  await withProjectAndTransport(
    'module example.com/app\n\ngo 1.21\n\nrequire example.invalid/dep v1.0.0\n',
    () =>
      runResult({
        code: 1,
        stderr: 'go: example.invalid/dep@v1.0.0: module lookup disabled by GOPROXY=off\n',
      }),
    async (root, calls) => {
      const result = await readProjectModel({ cwd: root, projectRoot: root });
      assert.equal(result.ok, false);
      if (result.ok) return;
      assert.equal(result.code, 'DEPENDENCY_NOT_CACHED');
      assert.match(result.message, /GOPROXY=off/);
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0].args, ['list', '-m', '-json', 'all']);
      assert.equal(calls[0].env?.GOTOOLCHAIN, 'local');
      assert.equal(calls[0].env?.GOPROXY, 'off');
      assert.equal(calls[0].env?.GOSUMDB, 'off');
      assert.equal(calls[0].env?.GOFLAGS, '-mod=readonly');
    },
  );
});

test('readProjectModel maps a package listing blocked by offline flags to DEPENDENCY_NOT_CACHED', async () => {
  await withProjectAndTransport(
    'module example.com/app\n\ngo 1.21\n',
    (spec) => {
      if (spec.args.includes('all')) {
        return runResult({ stdout: '{"Path":"example.com/app","Main":true}\n' });
      }
      return runResult({
        code: 1,
        stderr: 'go: example.invalid/dep@v1.0.0: module lookup disabled by GOPROXY=off\n',
      });
    },
    async (root, calls) => {
      const result = await readProjectModel({ cwd: root, projectRoot: root });
      assert.equal(result.ok, false);
      if (result.ok) return;
      assert.equal(result.code, 'DEPENDENCY_NOT_CACHED');
      assert.ok(calls.some((call) => call.args[0] === 'list' && call.args[1] === '-json'));
    },
  );
});

test('readProjectModel rejects a truncated module listing instead of returning a partial model', async () => {
  await withProjectAndTransport(
    'module example.com/app\n\ngo 1.21\n',
    () =>
      runResult({
        stdout: '{"Path":"example.com/app","Main":true}\n{"Path":"example.com/trunc","Version":"v1',
      }),
    async (root) => {
      const result = await readProjectModel({ cwd: root, projectRoot: root });
      assert.equal(result.ok, false);
      if (result.ok) return;
      assert.equal(result.code, 'MODULE_LIST_INCOMPLETE');
      assert.match(result.message, /truncated/);
    },
  );
});

test('readProjectModel rejects a package listing with broken JSON objects', async () => {
  await withProjectAndTransport(
    'module example.com/app\n\ngo 1.21\n',
    (spec) => {
      if (spec.args.includes('all')) {
        return runResult({
          stdout: '{"Path":"example.com/app","Main":true,"Dir":"/ws","GoMod":"/ws/go.mod"}\n',
        });
      }
      return runResult({
        stdout:
          '{"ImportPath":"example.com/app","Dir":"/ws"}\n{"ImportPath":"example.com/app", bad}\n',
      });
    },
    async (root) => {
      const result = await readProjectModel({ cwd: root, projectRoot: root });
      assert.equal(result.ok, false);
      if (result.ok) return;
      assert.equal(result.code, 'PACKAGE_LIST_INCOMPLETE');
      assert.match(result.message, /unparseable/);
    },
  );
});
