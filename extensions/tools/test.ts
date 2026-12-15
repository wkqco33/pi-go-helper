import { Type } from 'typebox';
import type { Diagnostic } from '../../src/core/result.ts';
import { failure, note, result, warn } from '../../src/core/result.ts';
import { goAdapter } from '../../src/go/adapter.ts';
import { diagnoseGoFailure } from '../../src/go/failure.ts';
import { readProjectModel } from '../../src/go/metadata.ts';
import { parseGoTestOutput, type GoTestReport } from '../../src/go/output.ts';
import { expectedPackages } from '../../src/go/selection.ts';
import { inspectToolchain } from '../../src/go/toolchain.ts';
import { diagnoseOptions, messageOf, resolveProject, text, type Pi } from './shared.ts';
import { GO_TEST_PARAMETERS, runGo } from './testing-helpers.ts';

export function registerTestTool(pi: Pi): void {
  pi.registerTool({
    name: 'go_test',
    label: 'Go Test',
    description:
      'Preview or run go test -json -count=1 and report what actually ran: ranTargets, per-package results, zero-test runs, all-skipped runs, truncated or unparseable streams, build failures, and failures with file:line. Read-only for sources; it writes to the Go build cache.',
    promptSnippet: 'Preview or run Go tests and report the execution scope',
    promptGuidelines: [
      'Use go_test with execute=false first; a preview is never a passing test run.',
      'A test run that executed zero tests or skipped every test is reported as not proven, not as a pass.',
      'Every requested package must report a terminal pass/fail/skip event; missing terminal events, truncation, or unparseable JSON make the run incomplete rather than passing.',
      'go_test always runs with GOTOOLCHAIN=local and -count=1, so nothing is downloaded and cached results are not replayed.',
    ],
    parameters: Type.Object(GO_TEST_PARAMETERS),
    async execute(_id, params, signal, _update, ctx) {
      const started = Date.now();
      try {
        const located = await resolveProject(ctx.cwd, params.path);
        if (!located.root || located.error) {
          return text(
            failure(
              ctx.cwd,
              started,
              located.error ?? 'No Go project was found.',
              'PROJECT_NOT_FOUND',
            ),
          );
        }
        const adapterCtx = { cwd: ctx.cwd, projectRoot: located.root, signal };
        const command = goAdapter.testCommand(
          { targets: params.targets, extraArgs: params.extraArgs },
          adapterCtx,
        );
        const scope: 'all' | 'targets' = params.targets?.length ? 'targets' : 'all';

        if (!params.execute) {
          return text(
            result(ctx.cwd, started, {
              ok: false,
              summary: 'go test command preview generated; no test was executed.',
              data: {
                executed: false,
                command,
                scope,
                expectedPackages: params.targets ?? [],
              },
              evidence: [{ kind: 'command_preview', ...command }],
              warnings: [
                warn(
                  'PREVIEW_ONLY',
                  'No test was executed, so this command preview is not evidence.',
                ),
              ],
              errors: [],
              suggestions: [
                {
                  message: 'Set execute=true to run the previewed go test command.',
                  confidence: 'high' as const,
                },
              ],
              commands: [command],
              projectRoot: located.root,
            }),
          );
        }

        const confirmed = await ctx.ui.confirm(
          'Run go test',
          `${command.executable} ${command.args.join(' ')}`,
        );
        if (!confirmed) {
          return text(
            result(ctx.cwd, started, {
              ok: false,
              summary: 'go test was cancelled or requires interactive confirmation.',
              data: { executed: false, command, scope },
              evidence: [{ kind: 'command_preview', ...command }],
              warnings: [
                warn(
                  'TEST_NOT_CONFIRMED',
                  'go test compiles and runs package test binaries, so it runs only after interactive confirmation.',
                ),
              ],
              errors: [],
              suggestions: [
                {
                  message: 'Re-run and confirm the prompt to test.',
                  confidence: 'medium' as const,
                },
              ],
              commands: [command],
              projectRoot: located.root,
            }),
          );
        }

        const modelRead = await readProjectModel(adapterCtx);
        const model = modelRead.ok ? modelRead.model : undefined;
        const modelWarning: Diagnostic[] = modelRead.ok
          ? modelRead.model.warnings
          : [note('WORKSPACE_UNREADABLE', modelRead.message)];
        // The comparison set is every testable package the request should
        // cover, so a narrower run is reported as missing coverage instead of
        // looking complete.
        const expected = model ? expectedPackages(model, params.targets) : [];

        const run = await runGo(
          command,
          ctx,
          signal,
          params.timeoutSeconds ?? 900,
          8 * 1024 * 1024,
        );
        if (run.spawnFailure) {
          return text(
            failure(ctx.cwd, started, 'go is not available on PATH.', 'GO_NOT_INSTALLED', {
              data: { executed: false, command },
              evidence: [{ kind: 'go_test_spawn_failure' }],
              commands: [command],
              projectRoot: located.root,
            }),
          );
        }

        const report: GoTestReport = {
          ...parseGoTestOutput(run.stdout, run.stderr),
          exitCode: run.code,
          timedOut: run.timedOut,
          truncated: run.truncated,
        };
        // Passing evidence requires a terminal event for every requested
        // package; a truncated or unparseable stream cannot prove coverage.
        const terminal = new Set(report.terminalPackages);
        const missingTerminal = expected
          .filter((pkg) => !terminal.has(pkg.importPath))
          .map((pkg) => pkg.importPath);
        const incompleteCauses: string[] = [];
        if (missingTerminal.length > 0) {
          incompleteCauses.push(`no terminal package event for ${missingTerminal.join(', ')}`);
        }
        if (report.unterminatedPackages.length > 0) {
          incompleteCauses.push(`unterminated packages ${report.unterminatedPackages.join(', ')}`);
        }
        if (report.parseErrors > 0) {
          incompleteCauses.push(`${report.parseErrors} unparseable JSON line(s)`);
        }
        if (run.truncated) incompleteCauses.push('output was truncated');
        if (report.incomplete && incompleteCauses.length === 0) {
          incompleteCauses.push('no go test JSON summary was found');
        }
        const incomplete = incompleteCauses.length > 0;
        const combined = `${run.stdout}\n${run.stderr}`;
        const needsDiagnosis =
          run.code !== 0 || report.buildFailed || report.failures.length > 0 || incomplete;
        let diagnosis: ReturnType<typeof diagnoseGoFailure> | undefined;
        if (needsDiagnosis) {
          const toolchain = await inspectToolchain(adapterCtx);
          diagnosis = diagnoseGoFailure(combined, diagnoseOptions(toolchain, located.root));
        }

        const tested = new Set(report.ranTargets);
        const missing = expected
          .filter((pkg) => !tested.has(pkg.importPath))
          .map((pkg) => pkg.importPath);
        const failedPackages = report.failedPackages;
        const warnings: Diagnostic[] = [...modelWarning];
        const errors: Diagnostic[] = [];

        if (missing.length > 0) {
          warnings.push(
            warn(
              'SCOPE_INCOMPLETE',
              `The run produced no test result for ${missing.join(', ')}; the result does not cover the requested packages.`,
              model?.goModPath ?? located.manifest,
            ),
          );
        }
        if (run.truncated) {
          warnings.push(
            warn('OUTPUT_TRUNCATED', 'Test output was truncated; only the tail is reported.'),
          );
        }

        if (!modelRead.ok) {
          errors.push({
            code: 'SCOPE_UNVERIFIED',
            message: `The package listing was unavailable (${modelRead.code}: ${modelRead.message}), so the run cannot be checked against the requested scope.`,
            severity: 'error',
          });
        }
        if (run.timedOut) {
          errors.push({
            code: 'TEST_TIMEOUT',
            message: 'go test was terminated after exceeding the time limit.',
            severity: 'error',
          });
        }
        if (report.buildFailed) {
          errors.push({
            code: 'COMPILE_FAILED',
            message: diagnosis?.summary ?? 'The test build failed before any test could run.',
            severity: 'error',
          });
        } else if (diagnosis?.kind === 'toolchain_download_required') {
          errors.push({
            code: 'TOOLCHAIN_DOWNLOAD_REQUIRED',
            message: diagnosis.summary,
            severity: 'error',
          });
        } else if (report.noTestsRan) {
          errors.push({
            code: 'ZERO_TESTS_RUN',
            message:
              'go test completed without executing a single test, so the result proves nothing.',
            severity: 'error',
          });
        } else if (report.allTestsSkipped) {
          errors.push({
            code: 'ALL_TESTS_SKIPPED',
            message: `${report.counts.skipped} test(s) ran but every one was skipped, so no passing evidence exists.`,
            severity: 'error',
          });
        } else if (report.counts.failed > 0 || failedPackages.length > 0) {
          errors.push({
            code: 'TESTS_FAILED',
            message:
              report.counts.failed > 0
                ? `${report.counts.failed} test(s) failed.`
                : `${failedPackages.join(', ')} failed.`,
            severity: 'error',
          });
        }
        if (incomplete) {
          errors.push({
            code: 'INCOMPLETE_TEST_OUTPUT',
            message: `The go test JSON stream is incomplete (${incompleteCauses.join('; ')}), so the run is not proven.`,
            severity: 'error',
          });
        } else if (run.code !== 0 && errors.length === 0) {
          errors.push({
            code: 'TEST_COMMAND_FAILED',
            message: `go test exited with code ${run.code ?? 'unknown'}.`,
            severity: 'error',
          });
        }

        const ok =
          run.code === 0 &&
          !run.timedOut &&
          !incomplete &&
          !report.noTestsRan &&
          !report.allTestsSkipped &&
          report.passingEvidence &&
          modelRead.ok &&
          !report.buildFailed &&
          report.counts.failed === 0 &&
          failedPackages.length === 0 &&
          missing.length === 0;

        const summary = run.timedOut
          ? 'go test exceeded the time limit and was terminated.'
          : report.buildFailed
            ? 'go test could not build the test binary; inspect the output before trusting any result.'
            : report.noTestsRan
              ? 'go test ran zero tests, so nothing was proven.'
              : report.allTestsSkipped
                ? `go test ran ${report.counts.skipped} test(s) but every one was skipped, so no passing evidence exists.`
                : incomplete
                  ? `go test evidence is incomplete (${incompleteCauses.join('; ')}), so nothing was proven.`
                  : `${report.counts.passed} passed, ${report.counts.failed} failed, ${report.counts.skipped} skipped across ${report.ranTargets.length} package(s)` +
                    `${missing.length > 0 ? `; ${missing.length} package(s) were not covered` : ''}.`;

        return text(
          result(ctx.cwd, started, {
            ok,
            summary,
            data: {
              executed: true,
              exitCode: run.code,
              timedOut: run.timedOut,
              truncated: run.truncated,
              scope,
              command,
              counts: report.counts,
              summaryLine: report.summaryLine ?? null,
              ranTargets: report.ranTargets,
              packages: report.packages,
              failedPackages,
              missingPackages: missing,
              missingTerminalPackages: missingTerminal,
              terminalPackages: report.terminalPackages,
              unterminatedPackages: report.unterminatedPackages,
              parseErrors: report.parseErrors,
              noTestsRan: report.noTestsRan,
              allTestsSkipped: report.allTestsSkipped,
              passingEvidence: report.passingEvidence,
              incomplete,
              buildFailed: report.buildFailed,
              failures: report.failures.slice(0, 20),
              failureCount: report.failures.length,
              firstFailure: diagnosis,
            },
            evidence: [
              {
                kind: 'go_test',
                exitCode: run.code,
                scope,
                ranTargets: report.ranTargets,
                missingPackages: missing,
                missingTerminalPackages: missingTerminal,
                counts: report.counts,
                noTestsRan: report.noTestsRan,
                allTestsSkipped: report.allTestsSkipped,
                passingEvidence: report.passingEvidence,
                buildFailed: report.buildFailed,
                incomplete,
                executed: true,
              },
            ],
            warnings,
            errors,
            suggestions: diagnosis?.suggestions ?? [],
            commands: [command],
            truncated: run.truncated,
            projectRoot: located.root,
          }),
        );
      } catch (error) {
        return text(failure(ctx.cwd, started, messageOf(error), 'INTERNAL_ERROR'));
      }
    },
  });
}
