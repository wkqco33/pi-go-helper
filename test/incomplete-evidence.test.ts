import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { setTransport, type CommandSpec, type RunResult } from 'pi-helper-core';
import { assertEnvelope, errorCodes, invokeTool, withFixture } from './helpers/harness.ts';

const UTIL = 'example.com/probe/pkg/util';
const CALC = 'example.com/probe/pkg/calc';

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

function event(fields: Record<string, unknown>): string {
  return JSON.stringify(fields);
}

interface MockOptions {
  listPackages?: string;
  testStdout?: string;
}

function mockGo(directory: string, options: MockOptions): CommandSpec[] {
  const calls: CommandSpec[] = [];
  const goMod = join(directory, 'go.mod');
  const module = {
    Path: 'example.com/probe',
    Main: true,
    Dir: directory,
    GoMod: goMod,
    GoVersion: '1.21',
  };
  const packages =
    options.listPackages ??
    [
      {
        ImportPath: UTIL,
        Name: 'util',
        Dir: join(directory, 'pkg', 'util'),
        Module: module,
        GoFiles: ['util.go'],
        TestGoFiles: ['util_test.go'],
      },
      {
        ImportPath: CALC,
        Name: 'calc',
        Dir: join(directory, 'pkg', 'calc'),
        Module: module,
        GoFiles: ['calc.go'],
        TestGoFiles: ['calc_test.go'],
      },
    ]
      .map((entry) => JSON.stringify(entry))
      .join('\n');
  setTransport({
    id: 'test-incomplete-evidence',
    mapCwd: (cwd) => cwd,
    async exec(spec) {
      calls.push(spec);
      const args = spec.args;
      if (args[0] === 'version') {
        return runResult({ stdout: 'go version go1.27.5 linux/amd64\n' });
      }
      if (args[0] === 'env') {
        return runResult({
          stdout: JSON.stringify({
            GOROOT: '/opt/go',
            GOMODCACHE: '/opt/mod',
            GOVERSION: 'go1.27.5',
          }),
        });
      }
      if (args[0] === 'list' && args[1] === '-m') {
        return runResult({ stdout: `${JSON.stringify(module)}\n` });
      }
      if (args[0] === 'list') return runResult({ stdout: packages });
      if (args[0] === 'test') return runResult({ stdout: options.testStdout ?? '' });
      if (args[0] === 'mod' || args[0] === 'build' || args[0] === 'vet') {
        return runResult({ stdout: '' });
      }
      throw new Error(`unexpected command in mock: go ${args.join(' ')}`);
    },
  });
  return calls;
}

function completePackagesWithoutCalcTerminal(): string {
  return [
    event({ Action: 'start', Package: UTIL }),
    event({ Action: 'run', Package: UTIL, Test: 'TestAdd' }),
    event({ Action: 'pass', Package: UTIL, Test: 'TestAdd' }),
    event({ Action: 'pass', Package: UTIL }),
    event({ Action: 'start', Package: CALC }),
    event({ Action: 'run', Package: CALC, Test: 'TestTriple' }),
    event({ Action: 'pass', Package: CALC, Test: 'TestTriple' }),
  ].join('\n');
}

function completePackagesBothTerminals(): string {
  return [
    event({ Action: 'start', Package: UTIL }),
    event({ Action: 'run', Package: UTIL, Test: 'TestAdd' }),
    event({ Action: 'pass', Package: UTIL, Test: 'TestAdd' }),
    event({ Action: 'pass', Package: UTIL }),
    event({ Action: 'start', Package: CALC }),
    event({ Action: 'run', Package: CALC, Test: 'TestTriple' }),
    event({ Action: 'pass', Package: CALC, Test: 'TestTriple' }),
    event({ Action: 'pass', Package: CALC }),
  ].join('\n');
}

interface TestData {
  parseErrors: number;
  incomplete: boolean;
  missingTerminalPackages: string[];
  unterminatedPackages: string[];
}

test('go_test rejects a stream where a requested package has no terminal event', async () => {
  await withFixture('basic-module', async (directory) => {
    mockGo(directory, { testStdout: completePackagesWithoutCalcTerminal() });
    try {
      const value = await invokeTool<TestData>('go_test', { execute: true }, directory);
      assertEnvelope(value, 'go_test(missing terminal)');
      assert.equal(value.ok, false);
      assert.deepEqual(value.data?.missingTerminalPackages, [CALC]);
      assert.deepEqual(value.data?.unterminatedPackages, [CALC]);
      assert.equal(value.data?.incomplete, true);
      assert.ok(errorCodes(value).includes('INCOMPLETE_TEST_OUTPUT'));
    } finally {
      setTransport(null);
    }
  });
});

test('go_test rejects a stream with a truncated JSON line even when every package terminated', async () => {
  await withFixture('basic-module', async (directory) => {
    const truncated = `${completePackagesBothTerminals()}\n{"Time":"2026-01-01T00:00:00Z","Action":"output"`;
    mockGo(directory, { testStdout: truncated });
    try {
      const value = await invokeTool<TestData>('go_test', { execute: true }, directory);
      assertEnvelope(value, 'go_test(truncated)');
      assert.equal(value.ok, false);
      assert.equal(value.data?.parseErrors, 1);
      assert.equal(value.data?.incomplete, true);
      assert.ok(errorCodes(value).includes('INCOMPLETE_TEST_OUTPUT'));
    } finally {
      setTransport(null);
    }
  });
});

test('go_validation_bundle rejects a stream where a requested package has no terminal event', async () => {
  await withFixture('basic-module', async (directory) => {
    mockGo(directory, { testStdout: completePackagesWithoutCalcTerminal() });
    try {
      const value = await invokeTool<{
        checks: { test: boolean };
        test: TestData;
      }>('go_validation_bundle', { execute: true }, directory);
      assertEnvelope(value, 'validation_bundle(missing terminal)');
      assert.equal(value.ok, false);
      assert.equal(value.data?.checks.test, false);
      assert.deepEqual(value.data?.test.missingTerminalPackages, [CALC]);
      assert.equal(value.data?.test.incomplete, true);
      assert.ok(errorCodes(value).includes('INCOMPLETE_TEST_OUTPUT'));
      assert.ok(errorCodes(value).includes('VALIDATION_FAILED'));
    } finally {
      setTransport(null);
    }
  });
});

test('go_project_inspect fails on a listing with broken JSON objects instead of returning a partial model', async () => {
  await withFixture('basic-module', async (directory) => {
    const validPackage = JSON.stringify({
      ImportPath: UTIL,
      Name: 'util',
      Dir: join(directory, 'pkg', 'util'),
      Module: {
        Path: 'example.com/probe',
        Main: true,
        Dir: directory,
        GoMod: join(directory, 'go.mod'),
        GoVersion: '1.21',
      },
      GoFiles: ['util.go'],
      TestGoFiles: ['util_test.go'],
    });
    mockGo(directory, { listPackages: `${validPackage}\n{"ImportPath": broken}\n` });
    try {
      const value = await invokeTool('go_project_inspect', {}, directory);
      assertEnvelope(value, 'go_project_inspect(incomplete listing)');
      assert.equal(value.ok, false);
      assert.ok(errorCodes(value).includes('PACKAGE_LIST_INCOMPLETE'));
      assert.match(value.summary, /incomplete/);
    } finally {
      setTransport(null);
    }
  });
});
