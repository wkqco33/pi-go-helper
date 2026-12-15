import type { TestCounts, TestFailure, TestReport } from 'pi-helper-core';
import { stripAnsi } from './ansi.ts';

/**
 * Parser for `go test -json`.
 *
 * Go emits one JSON event per line (`start`, `run`, `output`, `pass`, `fail`,
 * `skip`, and on Go 1.24+ `build-output`/`build-fail`). Every test and package
 * result is therefore attributed by field instead of by scraping human output.
 *
 * Counts are top-level tests only: a subtest emits its own pass/fail event plus
 * a parent event, and counting both would report one failing test as two.
 * Failures keep the leaf test that carries the error output, so `file:line` is
 * the location of the failing assertion rather than the parent's header.
 */

export interface GoPackageTestResult {
  importPath: string;
  action: 'pass' | 'fail' | 'skip' | 'none';
  ranTests: number;
  passed: number;
  failed: number;
  skipped: number;
  buildFailed: boolean;
  cached: boolean;
  noTestFiles: boolean;
}

export interface GoTestFailure extends TestFailure {
  package: string;
}

export interface GoTestReport extends TestReport {
  packages: GoPackageTestResult[];
  failedPackages: string[];
  buildFailed: boolean;
  compileErrorCount: number;
  nonJsonLines: string[];
  parsedEventCount: number;
  /** Lines that could not be parsed as a `go test -json` event. */
  parseErrors: number;
  /** Packages that emitted a terminal pass/fail/skip event. */
  terminalPackages: string[];
  /** Packages that were started but never reported a terminal event. */
  unterminatedPackages: string[];
  /** True when at least one top-level test passed, i.e. passing evidence exists. */
  passingEvidence: boolean;
  /** True when tests produced results but every one of them was skipped. */
  allTestsSkipped: boolean;
  failures: GoTestFailure[];
}

interface GoTestEvent {
  Time?: string;
  Action?: string;
  Package?: string;
  Test?: string;
  Output?: string;
  Elapsed?: number;
  ImportPath?: string;
  FailedBuild?: string;
}

interface PackageState {
  importPath: string;
  action: 'pass' | 'fail' | 'skip' | 'none';
  passed: number;
  failed: number;
  skipped: number;
  buildFailed: boolean;
  cached: boolean;
  noTestFiles: boolean;
  sawTestActivity: boolean;
}

function failureLocation(output: string): { file?: string; line?: number } {
  const logLine = output.match(/^\s*([^\s:]+\.go):(\d+)(?::\d+)?:/m);
  if (logLine) return { file: logLine[1], line: Number(logLine[2]) };
  const stackLine = output.match(/[ \t]+([^\s:]+\.go):(\d+)/);
  if (stackLine) return { file: stackLine[1], line: Number(stackLine[2]) };
  return {};
}

export function parseGoTestOutput(stdout: string, stderr: string): GoTestReport {
  const cleanStdout = stripAnsi(stdout);
  const cleanStderr = stripAnsi(stderr);
  const packages = new Map<string, PackageState>();
  const packageOutputs = new Map<string, string[]>();
  const testOutputs = new Map<string, string[]>();
  const failedTests = new Map<string, { pkg: string; test: string }>();
  const nonJsonLines: string[] = [];
  const buildLines: string[] = [];
  const terminalPackages = new Set<string>();

  let sawPackageTerminal = false;
  let testResultCount = 0;
  let buildFailed = false;
  let parsedEventCount = 0;
  let parseErrors = 0;

  const recordUnparseable = (rawLine: string): void => {
    parseErrors += 1;
    if (nonJsonLines.length < 200) nonJsonLines.push(rawLine);
  };

  const ensure = (importPath: string): PackageState => {
    let state = packages.get(importPath);
    if (!state) {
      state = {
        importPath,
        action: 'none',
        passed: 0,
        failed: 0,
        skipped: 0,
        buildFailed: false,
        cached: false,
        noTestFiles: false,
        sawTestActivity: false,
      };
      packages.set(importPath, state);
    }
    return state;
  };

  const testKey = (pkg: string, test: string): string => `${pkg}\u0000${test}`;

  const handleLine = (rawLine: string, fromStdout: boolean): void => {
    const line = rawLine.trim();
    if (!line) return;
    if (line.startsWith('{')) {
      let event: GoTestEvent;
      try {
        event = JSON.parse(line) as GoTestEvent;
      } catch {
        // A go test -json line cut off by truncation or corrupted is evidence
        // that the stream is incomplete, not a line to silently drop.
        recordUnparseable(rawLine);
        return;
      }
      if (typeof event !== 'object' || event === null || typeof event.Action !== 'string') {
        recordUnparseable(rawLine);
        return;
      }
      if (
        (event.Action === 'output' || event.Action === 'build-output') &&
        typeof event.Output === 'string'
      ) {
        // JSON strings carry \u001b escapes that survive the raw-text pass, so
        // the decoded output has to be stripped again.
        event.Output = stripAnsi(event.Output);
      }
      parsedEventCount += 1;
      const { Action: action, Package: pkg, Test: test, Output: output } = event;
      if (action === 'start' && pkg && !test) {
        ensure(pkg);
        return;
      }
      if (action === 'build-output') {
        if (typeof output === 'string') buildLines.push(...output.split(/\r?\n/));
        return;
      }
      if (action === 'build-fail') {
        buildFailed = true;
        return;
      }
      if (action === 'output' && typeof output === 'string') {
        if (pkg && test) {
          const state = ensure(pkg);
          state.sawTestActivity = true;
          const key = testKey(pkg, test);
          const lines = testOutputs.get(key) ?? [];
          lines.push(output);
          testOutputs.set(key, lines);
        } else if (pkg) {
          const lines = packageOutputs.get(pkg) ?? [];
          lines.push(output);
          packageOutputs.set(pkg, lines);
        }
        return;
      }
      if (action === 'run' && pkg && test) {
        ensure(pkg).sawTestActivity = true;
        return;
      }
      if ((action === 'pass' || action === 'fail' || action === 'skip') && test && pkg) {
        const state = ensure(pkg);
        state.sawTestActivity = true;
        testResultCount += 1;
        const topLevel = !test.includes('/');
        if (action === 'pass') {
          if (topLevel) state.passed += 1;
        } else if (action === 'fail') {
          if (topLevel) state.failed += 1;
          failedTests.set(testKey(pkg, test), { pkg, test });
        } else if (topLevel) {
          state.skipped += 1;
        }
        return;
      }
      if ((action === 'pass' || action === 'fail' || action === 'skip') && pkg && !test) {
        const state = ensure(pkg);
        if (action === 'fail') state.action = 'fail';
        else if (state.action === 'none') state.action = action;
        if (action === 'fail' && typeof event.FailedBuild === 'string') {
          state.buildFailed = true;
          buildFailed = true;
        }
        if (action === 'skip' && !state.sawTestActivity) state.noTestFiles = true;
        terminalPackages.add(pkg);
        sawPackageTerminal = true;
        return;
      }
      return;
    }
    // `go test -json` writes only JSON objects to stdout, so anything else on
    // stdout means the stream is not the complete event log.
    if (fromStdout) {
      recordUnparseable(rawLine);
      return;
    }
    if (nonJsonLines.length < 200) nonJsonLines.push(rawLine);
  };

  for (const line of cleanStdout.split(/\r?\n/)) handleLine(line, true);
  for (const line of cleanStderr.split(/\r?\n/)) handleLine(line, false);

  for (const [importPath, state] of packages) {
    const output = (packageOutputs.get(importPath) ?? []).join('');
    if (/\(cached\)/.test(output)) state.cached = true;
    if (/\[no test files\]/.test(output)) state.noTestFiles = true;
    if (/\[build failed\]/.test(output)) state.buildFailed = true;
  }

  const packageResults: GoPackageTestResult[] = [...packages.values()]
    .map((state) => ({
      importPath: state.importPath,
      action: state.action,
      ranTests: state.passed + state.failed + state.skipped,
      passed: state.passed,
      failed: state.failed,
      skipped: state.skipped,
      buildFailed: state.buildFailed,
      cached: state.cached,
      noTestFiles: state.noTestFiles,
    }))
    .sort((left, right) => left.importPath.localeCompare(right.importPath));

  const counts: TestCounts = {
    passed: packageResults.reduce((total, entry) => total + entry.passed, 0),
    failed: packageResults.reduce((total, entry) => total + entry.failed, 0),
    errors: 0,
    skipped: packageResults.reduce((total, entry) => total + entry.skipped, 0),
  };

  const failures: GoTestFailure[] = [];
  for (const [key, failed] of failedTests) {
    // A failing subtest fails its parent too; the child carries the assertion.
    const hasFailedChild = [...failedTests.values()].some(
      (other) => other.pkg === failed.pkg && other.test.startsWith(`${failed.test}/`),
    );
    if (hasFailedChild) continue;
    const output = (testOutputs.get(key) ?? []).join('').trim();
    failures.push({
      test: failed.test,
      package: failed.pkg,
      message: output.slice(0, 2000),
      ...failureLocation(output),
    });
  }

  const ranTargets = [...packages.values()]
    .filter((state) => state.sawTestActivity)
    .map((state) => state.importPath)
    .sort();
  const terminalPackageList = [...terminalPackages].sort();
  const unterminatedPackages = [...packages.values()]
    .filter((state) => state.action === 'none')
    .map((state) => state.importPath)
    .sort();
  const failedPackages = packageResults
    .filter((entry) => entry.action === 'fail' || entry.buildFailed)
    .map((entry) => entry.importPath);
  const sawSummary = sawPackageTerminal || testResultCount > 0;
  const ranAnyTest = ranTargets.length > 0;
  const noTestsRan = sawSummary && !ranAnyTest && !buildFailed;
  const passingEvidence = counts.passed > 0;
  const allTestsSkipped = counts.passed === 0 && counts.failed === 0 && counts.skipped > 0;
  // A truncated or unparseable stream, or a started package without a terminal
  // event, means the report cannot prove what happened to that package.
  const incomplete = !sawSummary || parseErrors > 0 || unterminatedPackages.length > 0;

  const compileErrorLines = [...buildLines, ...nonJsonLines].filter((line) =>
    /\.go:\d+(?::\d+)?:/.test(line),
  );
  const compileErrorCount = buildFailed
    ? Math.max(1, compileErrorLines.length)
    : compileErrorLines.length;
  counts.errors = compileErrorCount;

  const summaryLines = [...packageOutputs.values()]
    .flat()
    .map((line) => line.trim())
    .filter((line) => /^(?:ok|FAIL|\?)\s+/.test(line));
  const summaryLine = summaryLines.length > 0 ? summaryLines[summaryLines.length - 1] : undefined;

  return {
    executed: true,
    exitCode: null,
    timedOut: false,
    truncated: false,
    counts,
    ranTargets,
    noTestsRan,
    incomplete,
    summaryLine,
    failures,
    packages: packageResults,
    failedPackages,
    buildFailed,
    compileErrorCount,
    nonJsonLines,
    parsedEventCount,
    parseErrors,
    terminalPackages: terminalPackageList,
    unterminatedPackages,
    passingEvidence,
    allTestsSkipped,
  };
}
