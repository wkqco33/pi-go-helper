import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assertEnvelope,
  errorCodes,
  goAvailable,
  invokeTool,
  warningCodes,
  withFixture,
} from './helpers/harness.ts';

const hasGo = await goAvailable();
const goTest = { skip: hasGo ? false : 'no Go toolchain available' };

interface TestData {
  counts: { passed: number; failed: number; skipped: number; errors: number };
  ranTargets: string[];
  missingPackages: string[];
  noTestsRan: boolean;
  incomplete: boolean;
  buildFailed: boolean;
  failures: { test: string; package: string; file?: string; line?: number; message: string }[];
  packages: { importPath: string; action: string; noTestFiles: boolean }[];
  firstFailure?: { kind: string; firstUserFrame?: { path: string; line: number } };
}

test('a full go test run reports every package that ran', goTest, async () => {
  await withFixture('basic-module', async (directory) => {
    const value = await invokeTool<TestData>('go_test', { execute: true }, directory);
    assertEnvelope(value, 'go_test');
    assert.equal(value.ok, true, value.summary);
    assert.deepEqual(value.data?.counts, { passed: 3, failed: 0, skipped: 0, errors: 0 });
    assert.deepEqual([...(value.data?.ranTargets ?? [])].sort(), [
      'example.com/probe',
      'example.com/probe/pkg/calc',
      'example.com/probe/pkg/util',
    ]);
    assert.deepEqual(value.data?.missingPackages, []);
    assert.equal(value.data?.noTestsRan, false);
    assert.equal(value.data?.buildFailed, false);
    assert.deepEqual(value.data?.failures, []);
    assert.ok(value.evidence.some((entry) => entry.kind === 'go_test'));
    assert.ok(value.commands?.[0].args.includes('-count=1'));
  });
});

test('a run that executes zero tests is not proven', goTest, async () => {
  await withFixture('zero-tests', async (directory) => {
    const value = await invokeTool<TestData>('go_test', { execute: true }, directory);
    assertEnvelope(value, 'go_test(zero)');
    assert.equal(value.ok, false);
    assert.equal(value.data?.noTestsRan, true);
    assert.equal(value.data?.counts.passed, 0);
    assert.deepEqual(value.data?.ranTargets, []);
    assert.ok(errorCodes(value).includes('ZERO_TESTS_RUN'));
    assert.equal(value.data?.packages[0].noTestFiles, true);
  });
});

test(
  'an all-skipped test run is not proven by go_test or the validation bundle',
  goTest,
  async () => {
    await withFixture('skipped-tests', async (directory) => {
      const value = await invokeTool<
        TestData & { allTestsSkipped: boolean; passingEvidence: boolean }
      >('go_test', { execute: true }, directory);
      assertEnvelope(value, 'go_test(all skipped)');
      assert.equal(value.ok, false);
      assert.equal(value.data?.counts.skipped, 1);
      assert.equal(value.data?.counts.passed, 0);
      assert.equal(value.data?.noTestsRan, false);
      assert.equal(value.data?.allTestsSkipped, true);
      assert.equal(value.data?.passingEvidence, false);
      assert.equal(value.data?.incomplete, false);
      assert.ok(errorCodes(value).includes('ALL_TESTS_SKIPPED'));

      const bundle = await invokeTool<{
        checks: { test: boolean };
        test: { allTestsSkipped: boolean; counts: { skipped: number; passed: number } };
      }>('go_validation_bundle', { execute: true }, directory);
      assertEnvelope(bundle, 'validation_bundle(all skipped)');
      assert.equal(bundle.ok, false);
      assert.equal(bundle.data?.checks.test, false);
      assert.equal(bundle.data?.test.allTestsSkipped, true);
      assert.equal(bundle.data?.test.counts.skipped, 1);
      assert.equal(bundle.data?.test.counts.passed, 0);
      assert.ok(errorCodes(bundle).includes('ALL_TESTS_SKIPPED'));
      assert.ok(errorCodes(bundle).includes('VALIDATION_FAILED'));
      assert.match(bundle.summary, /skipped every test/);
    });
  },
);

test(
  'a newer recommended toolchain is informational and does not block environment or bundle',
  goTest,
  async () => {
    await withFixture('recommended-toolchain', async (directory) => {
      const environment = await invokeTool<{
        directives: { go: string | null; toolchain: string | null };
      }>('go_environment', {}, directory);
      assertEnvelope(environment, 'go_environment(recommended toolchain)');
      assert.equal(environment.ok, true, environment.summary);
      assert.equal(environment.attention, false);
      assert.equal(environment.data?.directives.go, '1.21');
      assert.equal(environment.data?.directives.toolchain, 'go1.99.0');
      const recommendation = environment.warnings.find(
        (entry) => entry.code === 'GO_TOOLCHAIN_DOWNLOAD_AVOIDED',
      );
      assert.equal(recommendation?.severity, 'info');
      assert.equal(warningCodes(environment).includes('GO_VERSION_UNSATISFIED'), false);

      const bundle = await invokeTool<{
        checks: { preparation: boolean; test: boolean };
      }>('go_validation_bundle', { execute: true }, directory);
      assertEnvelope(bundle, 'validation_bundle(recommended toolchain)');
      assert.equal(bundle.ok, true, bundle.summary);
      assert.equal(bundle.data?.checks.preparation, true);
      assert.equal(bundle.data?.checks.test, true);
    });
  },
);

test('a failing test is reported with its file and line', goTest, async () => {
  await withFixture('failing-test', async (directory) => {
    const value = await invokeTool<TestData>('go_test', { execute: true }, directory);
    assertEnvelope(value, 'go_test(failing)');
    assert.equal(value.ok, false);
    assert.equal(value.data?.counts.failed, 1);
    assert.ok(errorCodes(value).includes('TESTS_FAILED'));
    assert.equal(value.data?.failures.length, 1);
    assert.equal(value.data?.failures[0].test, 'TestAdd');
    assert.equal(value.data?.failures[0].package, 'example.com/failing');
    assert.match(value.data?.failures[0].file ?? '', /fail_test\.go$/);
    assert.equal(value.data?.failures[0].line, 7);
    assert.equal(value.data?.firstFailure?.kind, 'test_failure');
    assert.equal(value.data?.firstFailure?.firstUserFrame?.line, 7);
  });
});

test('a package filter that hides packages is reported as incomplete scope', goTest, async () => {
  await withFixture('basic-module', async (directory) => {
    const value = await invokeTool<TestData>(
      'go_test',
      { execute: true, extraArgs: ['-run', 'TestAdd'] },
      directory,
    );
    assertEnvelope(value, 'go_test(filtered)');
    assert.equal(value.ok, false, 'a filtered run must not look like full coverage');
    assert.equal(value.data?.counts.passed, 1);
    assert.ok(errorCodes(value).includes('PREVIEW_ONLY') === false);
    assert.ok(warningCodes(value).includes('SCOPE_INCOMPLETE'));
    assert.deepEqual([...(value.data?.missingPackages ?? [])].sort(), [
      'example.com/probe',
      'example.com/probe/pkg/calc',
    ]);

    const targeted = await invokeTool<TestData>(
      'go_test',
      { execute: true, targets: ['example.com/probe/pkg/util'] },
      directory,
    );
    assertEnvelope(targeted, 'go_test(targeted)');
    assert.equal(targeted.ok, true, targeted.summary);
    assert.deepEqual(targeted.data?.ranTargets, ['example.com/probe/pkg/util']);
    assert.deepEqual(targeted.data?.missingPackages, []);
    assert.equal(targeted.data?.counts.passed, 1);
  });
});

test('a compile error is diagnosed at the project frame, not a library one', goTest, async () => {
  await withFixture('broken', async (directory) => {
    const tested = await invokeTool<TestData>('go_test', { execute: true }, directory);
    assertEnvelope(tested, 'go_test(broken)');
    assert.equal(tested.ok, false);
    assert.equal(tested.data?.buildFailed, true);
    assert.equal(tested.data?.noTestsRan, false);
    assert.equal(tested.data?.incomplete, false);
    assert.ok(errorCodes(tested).includes('COMPILE_FAILED'));
    assert.equal(tested.data?.firstFailure?.kind, 'undefined_identifier');
    assert.match(tested.data?.firstFailure?.firstUserFrame?.path ?? '', /broken\.go$/);
    assert.equal(tested.data?.firstFailure?.firstUserFrame?.line, 4);

    const checked = await invokeTool<{ vetFindings: { file?: string; line?: number }[] }>(
      'go_check',
      { execute: true },
      directory,
    );
    assertEnvelope(checked, 'go_check(broken)');
    assert.equal(checked.ok, false);
    assert.ok(errorCodes(checked).includes('VET_FINDINGS'));
    assert.equal(checked.data?.vetFindings.length, 1);
    assert.match(checked.data?.vetFindings[0].file ?? '', /broken\.go$/);
    assert.equal(checked.data?.vetFindings[0].line, 4);

    const built = await invokeTool<{
      diagnosis?: { kind: string; firstUserFrame?: { path: string; line: number } };
    }>('go_build', { execute: true }, directory);
    assertEnvelope(built, 'go_build(broken)');
    assert.equal(built.ok, false);
    assert.ok(errorCodes(built).includes('BUILD_FAILED'));
    assert.equal(built.data?.diagnosis?.kind, 'undefined_identifier');
    assert.match(built.data?.diagnosis?.firstUserFrame?.path ?? '', /broken\.go$/);
  });
});

test(
  'the module model exposes packages, reverse dependencies, and directives',
  goTest,
  async () => {
    await withFixture('basic-module', async (directory) => {
      const value = await invokeTool<{
        packages: { importPath: string; testFiles: string[] }[];
        testablePackages: string[];
        goSumPresent: boolean;
        vendorPresent: boolean;
        directives: { go: string | null; toolchain: string | null };
        reverseDependencies: Record<string, string[]>;
        dependencies: { missing: unknown[]; unused: unknown[]; commands: unknown[] };
      }>('go_project_inspect', {}, directory);
      assertEnvelope(value, 'go_project_inspect');
      assert.equal(value.ok, true, value.summary);
      assert.equal(value.attention, false, 'an info-only go.sum note must not raise attention');
      assert.equal(value.data?.packages.length, 3);
      assert.deepEqual(
        value.data?.packages.map((entry) => entry.importPath),
        ['example.com/probe', 'example.com/probe/pkg/calc', 'example.com/probe/pkg/util'],
      );
      assert.deepEqual(value.data?.packages[0].testFiles, ['probe_test.go']);
      assert.equal(value.data?.testablePackages.length, 3);
      assert.equal(value.data?.goSumPresent, false);
      assert.equal(value.data?.vendorPresent, false);
      assert.equal(value.data?.directives.go, '1.21');
      assert.deepEqual(value.data?.reverseDependencies['example.com/probe/pkg/util'], [
        'example.com/probe',
        'example.com/probe/pkg/calc',
      ]);
      assert.deepEqual(value.data?.dependencies.missing, []);
      assert.deepEqual(value.data?.dependencies.unused, []);
      assert.deepEqual(value.data?.dependencies.commands, []);
    });
  },
);

test('changed Go files select their package and reverse dependents', goTest, async () => {
  await withFixture('basic-module', async (directory) => {
    // calc is a leaf package: only its own package needs retesting.
    const leaf = await invokeTool<{
      changedPackages: string[];
      affectedPackages: string[];
      narrowed: boolean;
    }>('go_test_select', { changedPaths: ['pkg/calc/calc.go'] }, directory);
    assertEnvelope(leaf, 'go_test_select(leaf)');
    assert.equal(leaf.ok, true, leaf.summary);
    assert.deepEqual(leaf.data?.changedPackages, ['example.com/probe/pkg/calc']);
    assert.deepEqual(leaf.data?.affectedPackages, ['example.com/probe/pkg/calc']);
    assert.equal(leaf.data?.narrowed, true);
    assert.ok(
      leaf.commands?.[0].args.includes('example.com/probe/pkg/calc'),
      'the preview command should target the affected package',
    );

    // util is imported by both other packages, so nothing is narrowed.
    const shared = await invokeTool<{
      changedPackages: string[];
      affectedPackages: string[];
      narrowed: boolean;
      goTestTargets: string[];
    }>('go_test_select', { changedPaths: ['pkg/util/util.go'] }, directory);
    assertEnvelope(shared, 'go_test_select(shared)');
    assert.equal(shared.ok, true, shared.summary);
    assert.deepEqual(shared.data?.changedPackages, ['example.com/probe/pkg/util']);
    assert.deepEqual(shared.data?.affectedPackages, [
      'example.com/probe',
      'example.com/probe/pkg/calc',
      'example.com/probe/pkg/util',
    ]);
    assert.equal(shared.data?.narrowed, false);
    assert.ok(warningCodes(shared).includes('NO_NARROWING'));

    const noChanges = await invokeTool('go_test_select', { changedPaths: [] }, directory);
    assertEnvelope(noChanges, 'go_test_select(empty)');
    assert.ok(warningCodes(noChanges).includes('NO_CHANGED_PATHS'));
  });
});

test('the validation bundle refuses to pass on a preview', goTest, async () => {
  await withFixture('basic-module', async (directory) => {
    const preview = await invokeTool('go_validation_bundle', {}, directory);
    assertEnvelope(preview, 'validation_bundle(preview)');
    assert.equal(preview.ok, false);
    assert.ok(warningCodes(preview).includes('PREVIEW_ONLY'));
  });
});

test(
  'the validation bundle passes only after conformance, build, test, and vet',
  goTest,
  async () => {
    await withFixture('basic-module', async (directory) => {
      const value = await invokeTool<{
        checks: {
          lock: boolean;
          preparation: boolean;
          test: boolean;
          quality: boolean;
          conformance: boolean;
        };
        lock: { conformance: string };
        test: {
          counts: { passed: number };
          ranTargets: string[];
          missingPackages: string[];
          noTestsRan: boolean;
        };
        quality: { name: string; ok: boolean }[];
        staleArtifacts: { applicable: boolean };
      }>('go_validation_bundle', { execute: true }, directory);
      assertEnvelope(value, 'validation_bundle');
      assert.equal(value.ok, true, value.summary);
      assert.equal(value.data?.lock.conformance, 'consistent');
      assert.deepEqual(value.data?.test.counts, { passed: 3, failed: 0, skipped: 0, errors: 0 });
      assert.deepEqual(value.data?.test.missingPackages, []);
      assert.equal(value.data?.test.ranTargets.length, 3);
      assert.equal(value.data?.test.noTestsRan, false);
      assert.equal(value.data?.checks.test, true);
      assert.equal(value.data?.checks.conformance, true);
      assert.equal(value.data?.checks.quality, true);
      assert.equal(value.data?.quality.length, 1);
      assert.equal(value.data?.quality[0].name, 'go vet');
      assert.equal(value.data?.quality[0].ok, true);
      assert.equal(value.data?.staleArtifacts.applicable, false);
    });
  },
);

test('the validation bundle treats a zero-test run as a failed gate', goTest, async () => {
  await withFixture('zero-tests', async (directory) => {
    const value = await invokeTool<{
      checks: { test: boolean };
      test: { noTestsRan: boolean };
    }>('go_validation_bundle', { execute: true }, directory);
    assertEnvelope(value, 'validation_bundle(zero)');
    assert.equal(value.ok, false);
    assert.ok(errorCodes(value).includes('VALIDATION_FAILED'));
    assert.equal(value.data?.checks.test, false);
    assert.equal(value.data?.test.noTestsRan, true);
    assert.match(value.summary, /without executing any test/);
  });
});

test('the validation bundle stops at a failed build and diagnoses it', goTest, async () => {
  await withFixture('broken', async (directory) => {
    const value = await invokeTool<{
      checks: { preparation: boolean; test: boolean };
      preparation: { diagnosis?: { kind: string } };
      test: { executed: boolean };
    }>('go_validation_bundle', { execute: true }, directory);
    assertEnvelope(value, 'validation_bundle(broken)');
    assert.equal(value.ok, false);
    assert.ok(errorCodes(value).includes('VALIDATION_FAILED'));
    assert.equal(value.data?.checks.preparation, false);
    assert.equal(value.data?.checks.test, false);
    assert.equal(value.data?.test.executed, false);
    assert.equal(value.data?.preparation.diagnosis?.kind, 'undefined_identifier');
  });
});

test(
  'a go.mod requiring a newer Go fails before download and names the mismatch',
  goTest,
  async () => {
    await withFixture('newer-toolchain', async (directory) => {
      const environment = await invokeTool<{
        go: { version: string } | null;
        directives: { go: string | null; toolchain: string | null };
      }>('go_environment', {}, directory);
      assertEnvelope(environment, 'go_environment(newer)');
      assert.equal(environment.ok, false);
      assert.ok(warningCodes(environment).includes('GO_VERSION_UNSATISFIED'));
      assert.ok(warningCodes(environment).includes('GO_TOOLCHAIN_DOWNLOAD_AVOIDED'));
      assert.equal(environment.data?.directives.go, '1.99.0');
      assert.ok(environment.data?.go?.version);

      const inspected = await invokeTool<{
        diagnosis?: { kind: string; summary: string };
      }>('go_project_inspect', {}, directory);
      assertEnvelope(inspected, 'go_project_inspect(newer)');
      assert.equal(inspected.ok, false);
      assert.ok(errorCodes(inspected).includes('MODULE_LIST_FAILED'));
      assert.equal(inspected.data?.diagnosis?.kind, 'toolchain_download_required');
      assert.match(inspected.data?.diagnosis?.summary ?? '', /requires go >= 1\.99\.0/);
      assert.ok(warningCodes(inspected).includes('GO_VERSION_UNSATISFIED'));

      const bundle = await invokeTool('go_validation_bundle', { execute: true }, directory);
      assertEnvelope(bundle, 'validation_bundle(newer)');
      assert.equal(bundle.ok, false);
      assert.ok(errorCodes(bundle).includes('GO_VERSION_UNSATISFIED'));
    });
  },
);

test(
  'a tool given a project path runs go in that project, not the session cwd',
  goTest,
  async () => {
    await withFixture('basic-module', async (directory) => {
      const session = await mkdtemp(join(tmpdir(), 'go-session-'));
      try {
        // `ctx.cwd` holds no go.mod; only `path` names the project, so a tool
        // that runs go in the session directory would fail here.
        const inspected = await invokeTool<{ packages: { importPath: string }[] }>(
          'go_project_inspect',
          { path: directory },
          session,
        );
        assertEnvelope(inspected, 'go_project_inspect');
        assert.equal(inspected.ok, true, inspected.summary);
        assert.deepEqual(
          inspected.data?.packages.map((entry) => entry.importPath),
          ['example.com/probe', 'example.com/probe/pkg/calc', 'example.com/probe/pkg/util'],
        );

        const tested = await invokeTool<TestData>(
          'go_test',
          { path: directory, execute: true },
          session,
        );
        assertEnvelope(tested, 'go_test');
        assert.equal(tested.ok, true, tested.summary);
        assert.equal(tested.data?.counts.passed, 3);
      } finally {
        await rm(session, { recursive: true, force: true });
      }
    });
  },
);
