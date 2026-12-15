import assert from 'node:assert/strict';
import test from 'node:test';
import { setTransport } from 'pi-helper-core';
import {
  allTools,
  assertEnvelope,
  errorCodes,
  invokeTool,
  warningCodes,
  withFixture,
} from './helpers/harness.ts';

test('the extension registers a capped, consistently named set of tools', () => {
  const tools = allTools();
  assert.equal(tools.length, 10);
  assert.ok(tools.length <= 10, 'the tool count cap is 10');
  assert.equal(new Set(tools.map((tool) => tool.name)).size, tools.length);
  for (const tool of tools) {
    assert.match(tool.name, /^go_/, `${tool.name} must use the go_ prefix`);
    assert.ok(tool.label.length > 0, `${tool.name} needs a label`);
    assert.ok(tool.description.length > 20, `${tool.name} needs a description`);
    assert.ok(tool.promptSnippet && tool.promptSnippet.length > 0, `${tool.name} needs a snippet`);
    assert.equal(
      (tool.parameters as { type?: string }).type,
      'object',
      `${tool.name} must take an object`,
    );
  }
  const names = tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, [
    'go_build',
    'go_check',
    'go_completion_evidence',
    'go_environment',
    'go_failure_diagnose',
    'go_project_inspect',
    'go_tdd_checkpoint',
    'go_test',
    'go_test_select',
    'go_validation_bundle',
  ]);
});

test('command previews report that nothing was executed', async () => {
  await withFixture('basic-module', async (directory) => {
    for (const [name, params, expectedCommands] of [
      ['go_test', {}, 1],
      ['go_check', {}, 1],
      ['go_build', {}, 1],
      ['go_validation_bundle', {}, 4],
    ] as const) {
      const value = await invokeTool(name, params, directory);
      assertEnvelope(value, name);
      assert.equal(value.ok, false, `${name} preview must not claim a pass`);
      assert.ok(warningCodes(value).includes('PREVIEW_ONLY'), `${name} preview must disclose that`);
      assert.equal(value.commands?.length, expectedCommands, `${name} command preview count`);
      assert.equal(typeof value.metadata.toolVersion, 'string');
      assert.equal(typeof value.metadata.durationMs, 'number');
    }

    const testPreview = await invokeTool('go_test', {}, directory);
    assert.deepEqual(testPreview.commands?.[0].args, ['test', '-json', '-count=1', './...']);
    const build = await invokeTool('go_build', {}, directory);
    assert.equal(build.commands?.[0].risk, 'mutating');
    const bundle = await invokeTool('go_validation_bundle', {}, directory);
    const bundleArgs = bundle.commands?.map((command) => command.args.join(' ')) ?? [];
    assert.deepEqual(bundleArgs, [
      'mod tidy -diff',
      'build ./...',
      'test -json -count=1 ./...',
      'vet ./...',
    ]);
    assert.equal(bundle.commands?.[1].risk, 'mutating');
  });
});

test('a preview never starts a subprocess', async () => {
  await withFixture('basic-module', async (directory) => {
    const calls: string[] = [];
    setTransport({
      id: 'test-preview',
      mapCwd: (cwd) => cwd,
      async exec(spec) {
        calls.push(`${spec.executable} ${spec.args.join(' ')}`);
        throw new Error('Preview started a subprocess.');
      },
    });
    try {
      for (const name of ['go_test', 'go_check', 'go_build', 'go_validation_bundle']) {
        const result = await invokeTool(name, { execute: false }, directory);
        assert.equal(result.ok, false, name);
        assert.ok(warningCodes(result).includes('PREVIEW_ONLY'), name);
      }
      assert.deepEqual(calls, []);
    } finally {
      setTransport(null);
    }
  });
});

test('unconfirmed execution returns a cancelled result without running go', async () => {
  await withFixture('basic-module', async (directory) => {
    const build = await invokeTool('go_build', { execute: true }, directory, { confirm: false });
    assertEnvelope(build, 'go_build(cancelled)');
    assert.equal(build.ok, false);
    assert.ok(warningCodes(build).includes('BUILD_NOT_CONFIRMED'));

    const testRun = await invokeTool('go_test', { execute: true }, directory, { confirm: false });
    assertEnvelope(testRun, 'go_test(cancelled)');
    assert.equal(testRun.ok, false);
    assert.ok(warningCodes(testRun).includes('TEST_NOT_CONFIRMED'));

    const bundle = await invokeTool('go_validation_bundle', { execute: true }, directory, {
      confirm: false,
    });
    assertEnvelope(bundle, 'go_validation_bundle(cancelled)');
    assert.equal(bundle.ok, false);
    assert.ok(warningCodes(bundle).includes('VALIDATION_NOT_CONFIRMED'));
  });
});

test('go_failure_diagnose turns Go output into a project frame', async () => {
  const output = [
    JSON.stringify({
      ImportPath: 'example.com/broken',
      Action: 'build-output',
      Output: './broken.go:3:28: undefined: undefinedName\n',
    }),
  ].join('\n');
  const value = await invokeTool(
    'go_failure_diagnose',
    { output, path: process.cwd() },
    process.cwd(),
  );
  assertEnvelope(value, 'go_failure_diagnose');
  assert.equal(value.ok, false);
  assert.ok(errorCodes(value).includes('FAILURE_DIAGNOSED'));
  const data = value.data as { kind: string; firstUserFrame?: { path: string; line: number } };
  assert.equal(data.kind, 'undefined_identifier');
  assert.equal(data.firstUserFrame?.path, './broken.go');
  assert.equal(data.firstUserFrame?.line, 3);
});

test('go_failure_diagnose reports unknown output without inventing a cause', async () => {
  const value = await invokeTool(
    'go_failure_diagnose',
    { output: 'no recognizable error here' },
    process.cwd(),
  );
  assertEnvelope(value, 'go_failure_diagnose(unknown)');
  assert.equal(value.ok, false);
  assert.ok(warningCodes(value).includes('UNCLASSIFIED_FAILURE'));
  assert.deepEqual(errorCodes(value), []);
});

test('go_tdd_checkpoint accepts a same-package test change and blocks an unrelated one', async () => {
  const related = await invokeTool(
    'go_tdd_checkpoint',
    {
      changedPaths: ['pkg/util/util.go'],
      testChangedPaths: ['pkg/util/util_test.go'],
    },
    process.cwd(),
  );
  assertEnvelope(related, 'go_tdd_checkpoint');
  assert.equal(related.ok, true);
  const relatedData = related.data as {
    associations: { strength: string }[];
    weakAssociation: boolean;
  };
  assert.ok(relatedData.associations.length > 0);
  assert.equal(relatedData.weakAssociation, true, 'same-package matches are disclosed as weak');

  const unrelated = await invokeTool(
    'go_tdd_checkpoint',
    {
      changedPaths: ['pkg/util/util.go'],
      testChangedPaths: ['pkg/calc/calc_test.go'],
    },
    process.cwd(),
  );
  assertEnvelope(unrelated, 'go_tdd_checkpoint(unrelated)');
  assert.equal(unrelated.ok, false);
  assert.ok(warningCodes(unrelated).includes('TDD_CHECKPOINT'));
});

test('go_tdd_checkpoint rejects a same-token test from another package directory', async () => {
  const crossPackage = await invokeTool<{ associations: unknown[] }>(
    'go_tdd_checkpoint',
    {
      changedPaths: ['pkg/util/util.go'],
      testChangedPaths: ['pkg/utilx/util_test.go'],
    },
    process.cwd(),
  );
  assertEnvelope(crossPackage, 'go_tdd_checkpoint(cross-package)');
  assert.equal(crossPackage.ok, false);
  assert.equal(crossPackage.data?.associations.length, 0);
  assert.ok(warningCodes(crossPackage).includes('TDD_CHECKPOINT'));
});

test('go_build and go_check reject dry-run flags without spawning a process', async () => {
  await withFixture('basic-module', async (directory) => {
    const calls: string[] = [];
    setTransport({
      id: 'test-dry-run',
      mapCwd: (cwd) => cwd,
      async exec(spec) {
        calls.push(`${spec.executable} ${spec.args.join(' ')}`);
        throw new Error('A dry-run flag must be rejected before spawning.');
      },
    });
    try {
      const built = await invokeTool<{ executed: boolean; dryRunFlags: string[] }>(
        'go_build',
        { execute: true, extraArgs: ['-n'] },
        directory,
      );
      assertEnvelope(built, 'go_build(dry-run)');
      assert.equal(built.ok, false);
      assert.ok(errorCodes(built).includes('DRY_RUN_FLAG_REJECTED'));
      assert.ok(warningCodes(built).includes('DRY_RUN_REJECTED'));
      assert.equal(built.data?.executed, false);
      assert.deepEqual(built.data?.dryRunFlags, ['-n']);

      const checked = await invokeTool<{ executed: boolean; dryRunFlags: string[] }>(
        'go_check',
        { execute: true, extraArgs: ['-n'] },
        directory,
      );
      assertEnvelope(checked, 'go_check(dry-run)');
      assert.equal(checked.ok, false);
      assert.ok(errorCodes(checked).includes('DRY_RUN_FLAG_REJECTED'));
      assert.ok(warningCodes(checked).includes('DRY_RUN_REJECTED'));
      assert.equal(checked.data?.executed, false);
      assert.deepEqual(checked.data?.dryRunFlags, ['-n']);
      assert.deepEqual(calls, []);
    } finally {
      setTransport(null);
    }
  });
});

test('go_completion_evidence blocks an unproven completion', async () => {
  const insufficient = await invokeTool(
    'go_completion_evidence',
    {
      preparationExecuted: false,
      preparationOk: false,
      testExecuted: false,
      testOk: false,
      changedPaths: ['pkg/util/util.go'],
    },
    process.cwd(),
  );
  assertEnvelope(insufficient, 'completion_evidence');
  assert.equal(insufficient.ok, false);
  assert.ok(errorCodes(insufficient).includes('COMPLETION_NOT_PROVEN'));

  const sufficient = await invokeTool(
    'go_completion_evidence',
    {
      preparationExecuted: true,
      preparationOk: true,
      testExecuted: true,
      testOk: true,
      changedPaths: ['pkg/util/util.go'],
    },
    process.cwd(),
  );
  assertEnvelope(sufficient, 'completion_evidence');
  assert.equal(sufficient.ok, true);
  assert.equal(sufficient.attention, false);
});

test('go_environment returns a valid envelope with or without a toolchain', async () => {
  await withFixture('basic-module', async (directory) => {
    const value = await invokeTool<{
      go: { version: string } | null;
      directives: { go: string | null };
    }>('go_environment', {}, directory);
    assertEnvelope(value, 'go_environment');
    assert.equal(value.data?.directives.go, '1.21');
    assert.equal(value.metadata.toolchain?.kind, 'go');
    if (value.data?.go) {
      assert.equal(value.ok, true, value.summary);
      assert.match(value.data.go.version, /^\d+\.\d+/);
    } else {
      assert.equal(value.ok, false);
      assert.ok(errorCodes(value).includes('GO_NOT_INSTALLED'));
    }
  });
});

test('a missing project is a failure with an actionable diagnostic', async () => {
  const value = await invokeTool(
    'go_project_inspect',
    { path: '/definitely/not/a/project' },
    process.cwd(),
  );
  assertEnvelope(value, 'go_project_inspect');
  assert.equal(value.ok, false);
  assert.ok(errorCodes(value).includes('PROJECT_NOT_FOUND'));
});
