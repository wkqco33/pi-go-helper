import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTransport, type CommandSpec, type RunResult } from 'pi-helper-core';
import {
  compareGoVersions,
  findFileUp,
  inspectToolchain,
  parseGoEnvJson,
  parseGoModDirectives,
  parseGoVersion,
  parseGoWork,
  toolchainUsable,
} from '../src/go/toolchain.ts';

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

const ENV_JSON = JSON.stringify({
  GOROOT: '/opt/go',
  GOPATH: '/home/u/go',
  GOMODCACHE: '/home/u/go/pkg/mod',
  GOVERSION: 'go1.27.5',
  GOOS: 'linux',
  GOARCH: 'amd64',
  GOTOOLCHAIN: 'local',
  GOWORK: '',
  GOMOD: '/ws/go.mod',
  GOCACHE: '/home/u/.cache/go-build',
});

test('go version output yields the version, raw token, and platform', () => {
  const parsed = parseGoVersion('go version go1.27.5 linux/amd64\n');
  assert.equal(parsed?.version, '1.27.5');
  assert.equal(parsed?.raw, 'go1.27.5');
  assert.equal(parsed?.os, 'linux');
  assert.equal(parsed?.arch, 'amd64');
  assert.equal(parseGoVersion('not go output'), undefined);
  assert.equal(parseGoVersion('go version go1.21rc2 linux/amd64')?.version, '1.21rc2');
});

test('Go versions compare by numeric component, ignoring suffixes', () => {
  assert.equal(compareGoVersions('1.99.0', '1.27.5'), 1);
  assert.equal(compareGoVersions('1.27.5', '1.27.5'), 0);
  assert.equal(compareGoVersions('1.21', '1.21.0'), 0);
  assert.equal(compareGoVersions('1.21.1', '1.21'), 1);
  assert.equal(compareGoVersions('1.100.0', '1.99.0'), 1);
  assert.equal(compareGoVersions('go1.21rc2', '1.20.0'), 1);
});

test('go env -json maps the uppercase keys to the fields the helper uses', () => {
  const env = parseGoEnvJson(ENV_JSON);
  assert.equal(env?.goroot, '/opt/go');
  assert.equal(env?.gomodcache, '/home/u/go/pkg/mod');
  assert.equal(env?.goversion, 'go1.27.5');
  assert.equal(env?.goos, 'linux');
  assert.equal(env?.goarch, 'amd64');
  assert.equal(parseGoEnvJson('not json'), undefined);
});

test('go.mod directives expose module, go, and toolchain lines', () => {
  const directives = parseGoModDirectives(
    ['module example.com/app', '', 'go 1.21.5', '', 'toolchain go1.22.0', ''].join('\n'),
    '/ws/go.mod',
  );
  assert.equal(directives.module, 'example.com/app');
  assert.equal(directives.go, '1.21.5');
  assert.equal(directives.toolchain, 'go1.22.0');
  const quoted = parseGoModDirectives('module "example.com/quoted"\n', '/ws/go.mod');
  assert.equal(quoted.module, 'example.com/quoted');
  assert.equal(quoted.go, undefined);
});

test('go.work exposes go, toolchain, and use entries in both forms', () => {
  const work = parseGoWork(
    ['go 1.21', '', 'use (', '  ./app // app module', '  "./lib"', ')', 'use ./tools'].join('\n'),
    '/ws/go.work',
  );
  assert.equal(work.go, '1.21');
  assert.deepEqual(work.use, ['./app', './lib', './tools']);
  assert.equal(work.toolchain, undefined);
});

test('findFileUp walks up to the nearest marker', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pi-go-up-'));
  try {
    await mkdir(join(root, 'nested', 'deeper'), { recursive: true });
    await writeFile(join(root, 'go.mod'), 'module example.com/root\n\ngo 1.21\n');
    const found = await findFileUp(join(root, 'nested', 'deeper'), 'go.mod');
    assert.equal(found, join(root, 'go.mod'));
    assert.equal(await findFileUp(join(root, 'nested'), 'go.work'), undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('inspection runs go offline with read-only flags and reports the toolchain', async () => {
  const calls: CommandSpec[] = [];
  setTransport({
    id: 'test-inspect',
    mapCwd: (cwd) => cwd,
    async exec(spec) {
      calls.push(spec);
      if (spec.args[0] === 'version') {
        return runResult({ stdout: 'go version go1.27.5 linux/amd64\n' });
      }
      if (spec.args[0] === 'env') return runResult({ stdout: ENV_JSON });
      throw new Error(`unexpected command ${spec.executable} ${spec.args.join(' ')}`);
    },
  });
  try {
    const root = await mkdtemp(join(tmpdir(), 'pi-go-inspect-'));
    try {
      await writeFile(join(root, 'go.mod'), 'module example.com/app\n\ngo 1.21\n');
      const report = await inspectToolchain({ cwd: root, projectRoot: root });
      assert.equal(toolchainUsable(report), true);
      assert.equal(report.go?.version, '1.27.5');
      assert.equal(report.toolchain.kind, 'go');
      assert.equal(report.toolchain.host, 'linux/amd64');
      assert.equal(report.env?.goroot, '/opt/go');
      assert.equal(report.directives?.go, '1.21');
      assert.deepEqual(report.warnings, []);
      assert.deepEqual(report.errors, []);
      for (const call of calls) {
        assert.equal(
          call.env?.GOTOOLCHAIN,
          'local',
          'every inspection child must force GOTOOLCHAIN=local',
        );
        assert.equal(
          call.env?.GOPROXY,
          'off',
          'every inspection child must refuse module downloads',
        );
        assert.equal(
          call.env?.GOSUMDB,
          'off',
          'every inspection child must refuse checksum lookups',
        );
        assert.equal(
          call.env?.GOFLAGS,
          '-mod=readonly',
          'every inspection child must override GOFLAGS to a read-only value',
        );
      }
      assert.match(
        report.toolchain.detail?.inspectionEnv ?? '',
        /GOPROXY=off.*GOFLAGS=-mod=readonly/,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  } finally {
    setTransport(null);
  }
});

test('a go.mod requiring a newer Go than installed is reported as a warning', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pi-go-newer-'));
  try {
    await writeFile(
      join(root, 'go.mod'),
      'module example.com/newer\n\ngo 1.99.0\n\ntoolchain go1.99.0\n',
    );
    setTransport({
      id: 'test-newer',
      mapCwd: (cwd) => cwd,
      async exec(spec) {
        if (spec.args[0] === 'version') {
          return runResult({ stdout: 'go version go1.27.5 linux/amd64\n' });
        }
        return runResult({ stdout: ENV_JSON });
      },
    });
    const report = await inspectToolchain({ cwd: root, projectRoot: root });
    assert.equal(toolchainUsable(report), true);
    const codes = report.warnings.map((entry) => entry.code);
    assert.ok(codes.includes('GO_VERSION_UNSATISFIED'));
    assert.ok(codes.includes('GO_TOOLCHAIN_DOWNLOAD_AVOIDED'));
    assert.equal(report.directives?.go, '1.99.0');
  } finally {
    setTransport(null);
    await rm(root, { recursive: true, force: true });
  }
});

test('a missing go binary is reported as GO_NOT_INSTALLED without throwing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pi-go-missing-'));
  try {
    await writeFile(join(root, 'go.mod'), 'module example.com/missing\n\ngo 1.21\n');
    setTransport({
      id: 'test-missing',
      mapCwd: (cwd) => cwd,
      async exec() {
        return runResult({
          code: null,
          stderr: 'ENOENT: go not found',
          spawnErrorCode: 'ENOENT',
        });
      },
    });
    const report = await inspectToolchain({ cwd: root, projectRoot: root });
    assert.equal(toolchainUsable(report), false);
    assert.equal(report.errors[0]?.code, 'GO_NOT_INSTALLED');
    assert.equal(report.directives?.go, '1.21');
    assert.equal(report.toolchain.version, undefined);
  } finally {
    setTransport(null);
    await rm(root, { recursive: true, force: true });
  }
});

test('a newer recommended toolchain is an informational note, not a blocker', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pi-go-recommended-'));
  try {
    await writeFile(
      join(root, 'go.mod'),
      'module example.com/recommended\n\ngo 1.21\n\ntoolchain go1.99.0\n',
    );
    setTransport({
      id: 'test-recommended',
      mapCwd: (cwd) => cwd,
      async exec(spec) {
        if (spec.args[0] === 'version') {
          return runResult({ stdout: 'go version go1.27.5 linux/amd64\n' });
        }
        return runResult({ stdout: ENV_JSON });
      },
    });
    const report = await inspectToolchain({ cwd: root, projectRoot: root });
    assert.equal(toolchainUsable(report), true);
    const codes = report.warnings.map((entry) => entry.code);
    assert.equal(codes.includes('GO_VERSION_UNSATISFIED'), false);
    const toolchainNote = report.warnings.find(
      (entry) => entry.code === 'GO_TOOLCHAIN_DOWNLOAD_AVOIDED',
    );
    assert.equal(toolchainNote?.severity, 'info');
  } finally {
    setTransport(null);
    await rm(root, { recursive: true, force: true });
  }
});
