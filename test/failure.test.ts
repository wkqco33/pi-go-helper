import assert from 'node:assert/strict';
import test from 'node:test';
import { diagnoseGoFailure, extractGoErrorLines, isLibraryFrame } from '../src/go/failure.ts';

test('an undefined identifier points at the first project frame', () => {
  const diagnosis = diagnoseGoFailure('./add.go:5:2: undefined: nope\n', { projectRoot: '/ws' });
  assert.equal(diagnosis.kind, 'undefined_identifier');
  assert.equal(diagnosis.firstUserFrame?.path, './add.go');
  assert.equal(diagnosis.firstUserFrame?.line, 5);
  assert.equal(diagnosis.firstUserFrame?.column, 2);
  assert.equal(diagnosis.frames[0].library, false);
  assert.ok(diagnosis.suggestions.length > 0);
});

test('unused imports, unused variables, and syntax errors are classified', () => {
  assert.equal(
    diagnoseGoFailure('./main.go:3:2: "fmt" imported and not used', {}).kind,
    'unused_import',
  );
  assert.equal(
    diagnoseGoFailure('./main.go:4:2: x declared and not used', {}).kind,
    'unused_variable',
  );
  const syntax = diagnoseGoFailure('./main.go:8:1: syntax error: unexpected EOF, expected }', {});
  assert.equal(syntax.kind, 'syntax_error');
  assert.equal(syntax.firstUserFrame?.line, 8);
});

test('a missing module names the import and previews go get', () => {
  const output = [
    './calc.go:3:8: no required module provides package example.com/not/here; to add it:',
    '\tgo get example.com/not/here',
  ].join('\n');
  const diagnosis = diagnoseGoFailure(output, { projectRoot: '/ws' });
  assert.equal(diagnosis.kind, 'missing_module');
  assert.equal(diagnosis.missingModule, 'example.com/not/here');
  assert.equal(diagnosis.firstUserFrame?.path, './calc.go');
  assert.equal(diagnosis.firstUserFrame?.line, 3);
  assert.ok(diagnosis.suggestions.some((entry) => entry.command === 'go get example.com/not/here'));
});

test('go.mod drift and missing go.sum entries suggest go mod tidy', () => {
  const drift = diagnoseGoFailure(
    'go: updates to go.mod needed; to update it:\n\tgo mod tidy\n',
    {},
  );
  assert.equal(drift.kind, 'updates_to_go_mod');
  assert.ok(drift.suggestions.some((entry) => entry.command === 'go mod tidy'));

  const sum = diagnoseGoFailure(
    'missing go.sum entry for module providing package example.com/ext/pkg (imported by example.com/probe); to add it:\n\tgo mod download example.com/ext\n',
    {},
  );
  assert.equal(sum.kind, 'go_sum_missing');
  assert.equal(sum.missingModule, 'example.com/ext/pkg');
  assert.ok(sum.suggestions.some((entry) => entry.command === 'go mod tidy'));
});

test('a toolchain mismatch is classified as toolchain_download_required', () => {
  const output = 'go: go.mod requires go >= 1.99.0 (running go 1.27.5; GOTOOLCHAIN=local)\n';
  const diagnosis = diagnoseGoFailure(output, {});
  assert.equal(diagnosis.kind, 'toolchain_download_required');
  assert.match(diagnosis.summary, /requires go >= 1\.99\.0/);
  assert.ok(diagnosis.suggestions.some((entry) => entry.message.includes('1.99.0')));
  assert.equal(diagnosis.suggestions[0].command, undefined);
});

test('a package that is not in the standard library is classified', () => {
  const output = 'package example.com/nope is not in std (/usr/local/go/src/example.com/nope)\n';
  const diagnosis = diagnoseGoFailure(output, {});
  assert.equal(diagnosis.kind, 'package_not_found');
  assert.equal(diagnosis.missingModule, 'example.com/nope');
  assert.ok(diagnosis.suggestions.some((entry) => entry.command === 'go get example.com/nope'));
});

test('go test -json build-output events are unwrapped before classification', () => {
  const output = [
    JSON.stringify({
      ImportPath: 'example.com/broken',
      Action: 'build-output',
      Output: '# example.com/broken\n',
    }),
    JSON.stringify({
      ImportPath: 'example.com/broken',
      Action: 'build-output',
      Output: './broken.go:3:28: undefined: undefinedName\n',
    }),
    JSON.stringify({ ImportPath: 'example.com/broken', Action: 'build-fail' }),
  ].join('\n');
  const diagnosis = diagnoseGoFailure(output, { projectRoot: '/ws' });
  assert.equal(diagnosis.kind, 'undefined_identifier');
  assert.equal(diagnosis.firstUserFrame?.path, './broken.go');
  assert.equal(diagnosis.firstUserFrame?.line, 3);
});

test('a failing test reports the failing test name and assertion location', () => {
  const output = [
    '=== RUN   TestAdd',
    '    fail_test.go:7: Add(1, 2) = 3, want 4',
    '--- FAIL: TestAdd (0.00s)',
    'FAIL',
    'FAIL\texample.com/failing\t0.001s',
  ].join('\n');
  const diagnosis = diagnoseGoFailure(output, { projectRoot: '/ws' });
  assert.equal(diagnosis.kind, 'test_failure');
  assert.match(diagnosis.summary, /TestAdd: Add\(1, 2\) = 3, want 4/);
  assert.equal(diagnosis.firstUserFrame?.path, 'fail_test.go');
  assert.equal(diagnosis.firstUserFrame?.line, 7);
});

test('a panic is classified as a test failure with its frame', () => {
  const output = [
    'panic: boom [recovered]',
    '',
    'goroutine 6 [running]:',
    'example.com/pkg.Add(...)',
    '\t/ws/pkg/add.go:5 +0x25',
  ].join('\n');
  const diagnosis = diagnoseGoFailure(output, { projectRoot: '/ws' });
  assert.equal(diagnosis.kind, 'test_failure');
  assert.match(diagnosis.summary, /panic: boom/);
  assert.equal(diagnosis.firstUserFrame?.path, '/ws/pkg/add.go');
  assert.equal(diagnosis.firstUserFrame?.line, 5);
});

test('the first actionable error in output order wins', () => {
  const output = ['./a.go:2:2: "fmt" imported and not used', './b.go:4:5: undefined: nope'].join(
    '\n',
  );
  assert.equal(diagnoseGoFailure(output, {}).kind, 'unused_import');
});

test('frames under GOROOT or GOMODCACHE are library frames', () => {
  assert.equal(isLibraryFrame('src/lib.go', {}), false);
  assert.equal(isLibraryFrame('/ws/src/lib.go', { projectRoot: '/ws' }), false);
  assert.equal(
    isLibraryFrame('/home/u/.go/versions/go1.27.5/src/fmt/print.go', {
      goroot: '/home/u/.go/versions/go1.27.5',
    }),
    true,
  );
  assert.equal(
    isLibraryFrame('/home/u/go/pkg/mod/example.com/ext@v1.0.0/lib.go', {
      gomodcache: '/home/u/go/pkg/mod',
    }),
    true,
  );
  assert.equal(isLibraryFrame('/home/u/go/pkg/mod/example.com/ext@v1.0.0/lib.go', {}), true);
  assert.equal(diagnosisFrameLibrary('/home/u/.go/versions/go1.27.5/src/fmt/print.go'), true);
});

function diagnosisFrameLibrary(path: string): boolean {
  const output = `${path}:10:2: undefined: nope`;
  const diagnosis = diagnoseGoFailure(output, { goroot: '/home/u/.go/versions/go1.27.5' });
  return diagnosis.frames[0].library;
}

test('a library-only location is not reported as the first user frame', () => {
  const output =
    '/home/u/go/pkg/mod/example.com/ext@v1.0.0/x.go:10:2: syntax error: unexpected EOF\n';
  const diagnosis = diagnoseGoFailure(output, {
    projectRoot: '/ws',
    gomodcache: '/home/u/go/pkg/mod',
  });
  assert.equal(diagnosis.frames[0].library, true);
  assert.equal(diagnosis.firstUserFrame, undefined);
});

test('unrecognized output is reported as unknown without inventing a cause', () => {
  const diagnosis = diagnoseGoFailure('everything is fine, nothing to see here', {});
  assert.equal(diagnosis.kind, 'unknown');
  assert.equal(diagnosis.firstUserFrame, undefined);
  assert.ok(diagnosis.suggestions.length > 0);
});

test('extractGoErrorLines unwraps test JSON and keeps plain lines', () => {
  const lines = extractGoErrorLines(
    [
      JSON.stringify({ Action: 'output', Package: 'p', Output: 'line one\nline two\n' }),
      'plain stderr line',
    ].join('\n'),
  );
  assert.deepEqual(
    lines.filter((line) => line.length > 0),
    ['line one', 'line two', 'plain stderr line'],
  );
});
