import assert from 'node:assert/strict';
import test from 'node:test';
import { parseGoTestOutput } from '../src/go/output.ts';

const event = (fields: Record<string, unknown>): string => JSON.stringify(fields);

const PACKAGE = 'example.com/probe/pkg/util';

function passingRun(): string {
  return [
    event({ Action: 'start', Package: PACKAGE }),
    event({ Action: 'run', Package: PACKAGE, Test: 'TestAdd' }),
    event({ Action: 'output', Package: PACKAGE, Test: 'TestAdd', Output: '=== RUN   TestAdd\n' }),
    event({
      Action: 'output',
      Package: PACKAGE,
      Test: 'TestAdd',
      Output: '--- PASS: TestAdd (0.00s)\n',
    }),
    event({ Action: 'pass', Package: PACKAGE, Test: 'TestAdd' }),
    event({ Action: 'output', Package: PACKAGE, Output: 'PASS\n' }),
    event({ Action: 'output', Package: PACKAGE, Output: `ok  \t${PACKAGE}\t0.001s\n` }),
    event({ Action: 'pass', Package: PACKAGE }),
  ].join('\n');
}

test('passing events report counts, ranTargets, and package results', () => {
  const report = parseGoTestOutput(passingRun(), '');
  assert.equal(report.executed, true);
  assert.deepEqual(report.counts, { passed: 1, failed: 0, errors: 0, skipped: 0 });
  assert.deepEqual(report.ranTargets, [PACKAGE]);
  assert.equal(report.noTestsRan, false);
  assert.equal(report.incomplete, false);
  assert.equal(report.buildFailed, false);
  assert.deepEqual(report.packages, [
    {
      importPath: PACKAGE,
      action: 'pass',
      ranTests: 1,
      passed: 1,
      failed: 0,
      skipped: 0,
      buildFailed: false,
      cached: false,
      noTestFiles: false,
    },
  ]);
});

test('a package with no test files is a zero-test run, not a pass', () => {
  const output = [
    event({ Action: 'start', Package: PACKAGE }),
    event({ Action: 'output', Package: PACKAGE, Output: `?   \t${PACKAGE}\t[no test files]\n` }),
    event({ Action: 'skip', Package: PACKAGE }),
  ].join('\n');
  const report = parseGoTestOutput(output, '');
  assert.equal(report.noTestsRan, true);
  assert.equal(report.incomplete, false);
  assert.deepEqual(report.ranTargets, []);
  assert.equal(report.packages[0].noTestFiles, true);
  assert.equal(report.packages[0].action, 'skip');
});

test('a filtered run with a passing package and no tests is zero tests', () => {
  const output = [
    event({ Action: 'start', Package: PACKAGE }),
    event({
      Action: 'output',
      Package: PACKAGE,
      Output: `ok  \t${PACKAGE}\t0.001s [no tests to run]\n`,
    }),
    event({ Action: 'pass', Package: PACKAGE }),
  ].join('\n');
  const report = parseGoTestOutput(output, '');
  assert.equal(report.noTestsRan, true);
  assert.equal(report.incomplete, false);
  assert.deepEqual(report.ranTargets, []);
});

test('a failing test carries its name, package, message, and file:line', () => {
  const output = [
    event({ Action: 'start', Package: PACKAGE }),
    event({ Action: 'run', Package: PACKAGE, Test: 'TestAdd' }),
    event({
      Action: 'output',
      Package: PACKAGE,
      Test: 'TestAdd',
      Output: '    util_test.go:7: Add(1, 2) = 3, want 4\n',
    }),
    event({
      Action: 'output',
      Package: PACKAGE,
      Test: 'TestAdd',
      Output: '--- FAIL: TestAdd (0.00s)\n',
    }),
    event({ Action: 'fail', Package: PACKAGE, Test: 'TestAdd' }),
    event({ Action: 'output', Package: PACKAGE, Output: 'FAIL\n' }),
    event({ Action: 'output', Package: PACKAGE, Output: `FAIL\t${PACKAGE}\t0.001s\n` }),
    event({ Action: 'fail', Package: PACKAGE }),
  ].join('\n');
  const report = parseGoTestOutput(output, '');
  assert.equal(report.counts.failed, 1);
  assert.equal(report.failures.length, 1);
  assert.equal(report.failures[0].test, 'TestAdd');
  assert.equal(report.failures[0].package, PACKAGE);
  assert.equal(report.failures[0].file, 'util_test.go');
  assert.equal(report.failures[0].line, 7);
  assert.match(report.failures[0].message, /want 4/);
  assert.deepEqual(report.failedPackages, [PACKAGE]);
  assert.equal(report.noTestsRan, false);
});

test('subtests count once at the top level and report the failing leaf', () => {
  const output = [
    event({ Action: 'start', Package: PACKAGE }),
    event({ Action: 'run', Package: PACKAGE, Test: 'TestSub' }),
    event({ Action: 'run', Package: PACKAGE, Test: 'TestSub/a' }),
    event({ Action: 'pass', Package: PACKAGE, Test: 'TestSub/a' }),
    event({ Action: 'run', Package: PACKAGE, Test: 'TestSub/b' }),
    event({
      Action: 'output',
      Package: PACKAGE,
      Test: 'TestSub/b',
      Output: '    sub_test.go:7: boom\n',
    }),
    event({ Action: 'fail', Package: PACKAGE, Test: 'TestSub/b' }),
    event({ Action: 'fail', Package: PACKAGE, Test: 'TestSub' }),
    event({ Action: 'fail', Package: PACKAGE }),
  ].join('\n');
  const report = parseGoTestOutput(output, '');
  assert.deepEqual(report.counts, { passed: 0, failed: 1, errors: 0, skipped: 0 });
  assert.equal(report.failures.length, 1);
  assert.equal(report.failures[0].test, 'TestSub/b');
  assert.equal(report.failures[0].file, 'sub_test.go');
  assert.equal(report.failures[0].line, 7);
});

test('passing subtests do not inflate the top-level pass count', () => {
  const output = [
    event({ Action: 'start', Package: PACKAGE }),
    event({ Action: 'run', Package: PACKAGE, Test: 'TestSub' }),
    event({ Action: 'run', Package: PACKAGE, Test: 'TestSub/a' }),
    event({ Action: 'pass', Package: PACKAGE, Test: 'TestSub/a' }),
    event({ Action: 'run', Package: PACKAGE, Test: 'TestSub/b' }),
    event({ Action: 'pass', Package: PACKAGE, Test: 'TestSub/b' }),
    event({ Action: 'pass', Package: PACKAGE, Test: 'TestSub' }),
    event({ Action: 'pass', Package: PACKAGE }),
  ].join('\n');
  const report = parseGoTestOutput(output, '');
  assert.equal(report.counts.passed, 1);
  assert.deepEqual(report.failures, []);
});

test('a skipped test is counted as skipped', () => {
  const output = [
    event({ Action: 'start', Package: PACKAGE }),
    event({ Action: 'run', Package: PACKAGE, Test: 'TestSkip' }),
    event({ Action: 'skip', Package: PACKAGE, Test: 'TestSkip' }),
    event({ Action: 'pass', Package: PACKAGE }),
  ].join('\n');
  const report = parseGoTestOutput(output, '');
  assert.equal(report.counts.skipped, 1);
  assert.deepEqual(report.ranTargets, [PACKAGE]);
  assert.equal(report.noTestsRan, false);
});

test('a JSON build failure is reported as buildFailed with located error count', () => {
  const output = [
    event({
      ImportPath: 'example.com/broken',
      Action: 'build-output',
      Output: '# example.com/broken\n',
    }),
    event({
      ImportPath: 'example.com/broken',
      Action: 'build-output',
      Output: './broken.go:3:28: undefined: undefinedName\n',
    }),
    event({ ImportPath: 'example.com/broken', Action: 'build-fail' }),
    event({ Action: 'start', Package: 'example.com/broken' }),
    event({
      Action: 'output',
      Package: 'example.com/broken',
      Output: 'FAIL\texample.com/broken [build failed]\n',
    }),
    event({ Action: 'fail', Package: 'example.com/broken', FailedBuild: 'example.com/broken' }),
  ].join('\n');
  const report = parseGoTestOutput(output, '');
  assert.equal(report.buildFailed, true);
  assert.equal(report.incomplete, false);
  assert.equal(report.noTestsRan, false);
  assert.equal(report.counts.errors, 1);
  assert.deepEqual(report.ranTargets, []);
  assert.deepEqual(report.failedPackages, ['example.com/broken']);
});

test('non-JSON build errors on stderr leave the report incomplete', () => {
  const stderr = ['# example.com/broken', './broken.go:3:28: undefined: undefinedName'].join('\n');
  const report = parseGoTestOutput('', stderr);
  assert.equal(report.incomplete, true);
  assert.equal(report.noTestsRan, false);
  assert.ok(report.compileErrorCount >= 1);
  assert.ok(report.nonJsonLines.some((line) => line.includes('undefinedName')));
});

test('empty output is incomplete, not zero tests', () => {
  const report = parseGoTestOutput('', '');
  assert.equal(report.incomplete, true);
  assert.equal(report.noTestsRan, false);
  assert.equal(report.parsedEventCount, 0);
});

test('cached package output is flagged per package', () => {
  const output = [
    event({ Action: 'start', Package: PACKAGE }),
    event({ Action: 'run', Package: PACKAGE, Test: 'TestAdd' }),
    event({ Action: 'pass', Package: PACKAGE, Test: 'TestAdd' }),
    event({ Action: 'output', Package: PACKAGE, Output: `ok  \t${PACKAGE}\t(cached)\n` }),
    event({ Action: 'pass', Package: PACKAGE }),
  ].join('\n');
  const report = parseGoTestOutput(output, '');
  assert.equal(report.packages[0].cached, true);
});

test('ANSI colour in test output does not hide the failure location', () => {
  const output = [
    event({ Action: 'start', Package: PACKAGE }),
    event({ Action: 'run', Package: PACKAGE, Test: 'TestAdd' }),
    event({
      Action: 'output',
      Package: PACKAGE,
      Test: 'TestAdd',
      Output: '    util_test.go:7: \u001b[31mAdd(1, 2) = 3\u001b[0m\n',
    }),
    event({ Action: 'fail', Package: PACKAGE, Test: 'TestAdd' }),
    event({ Action: 'fail', Package: PACKAGE }),
  ].join('\n');
  const report = parseGoTestOutput(output, '');
  assert.equal(report.failures[0].file, 'util_test.go');
  assert.match(report.failures[0].message, /Add\(1, 2\) = 3/);
  assert.equal(report.failures[0].message.includes('\u001b'), false);
});

test('an all-skipped run reports skipped activity without passing evidence', () => {
  const output = [
    event({ Action: 'start', Package: PACKAGE }),
    event({ Action: 'run', Package: PACKAGE, Test: 'TestSkip' }),
    event({ Action: 'skip', Package: PACKAGE, Test: 'TestSkip' }),
    event({ Action: 'output', Package: PACKAGE, Output: `ok  \t${PACKAGE}\t0.001s\n` }),
    event({ Action: 'pass', Package: PACKAGE }),
  ].join('\n');
  const report = parseGoTestOutput(output, '');
  assert.equal(report.counts.skipped, 1);
  assert.equal(report.counts.passed, 0);
  assert.deepEqual(report.ranTargets, [PACKAGE]);
  assert.equal(report.noTestsRan, false);
  assert.equal(report.passingEvidence, false);
  assert.equal(report.allTestsSkipped, true);
  assert.deepEqual(report.terminalPackages, [PACKAGE]);
  assert.equal(report.incomplete, false);
});

test('a truncated JSON line is a parse error that makes the report incomplete', () => {
  const output = `${passingRun()}\n{"Time":"2026-01-01T00:00:00Z","Action":"output"`;
  const report = parseGoTestOutput(output, '');
  assert.equal(report.parseErrors, 1);
  assert.equal(report.passingEvidence, true);
  assert.equal(report.incomplete, true);
});

test('a started package without a terminal event is unterminated and incomplete', () => {
  const output = [
    event({ Action: 'start', Package: PACKAGE }),
    event({ Action: 'run', Package: PACKAGE, Test: 'TestAdd' }),
    event({ Action: 'pass', Package: PACKAGE, Test: 'TestAdd' }),
  ].join('\n');
  const report = parseGoTestOutput(output, '');
  assert.deepEqual(report.terminalPackages, []);
  assert.deepEqual(report.unterminatedPackages, [PACKAGE]);
  assert.equal(report.passingEvidence, true);
  assert.equal(report.incomplete, true);
});
