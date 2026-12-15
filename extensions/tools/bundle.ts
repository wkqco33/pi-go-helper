import { Type } from 'typebox';
import { summarizeValidation, type ValidationStep } from 'pi-helper-core';
import type { Diagnostic } from '../../src/core/result.ts';
import { failure, result, warn } from '../../src/core/result.ts';
import { goAdapter } from '../../src/go/adapter.ts';
import { goBuildCommand, goModTidyDiffCommand, goVetCommand } from '../../src/go/commands.ts';
import { diagnoseGoFailure, isLibraryFrame } from '../../src/go/failure.ts';
import { readProjectModel } from '../../src/go/metadata.ts';
import { parseGoTestOutput } from '../../src/go/output.ts';
import { expectedPackages } from '../../src/go/selection.ts';
import { GO_INSPECT_ENV, inspectToolchain, toolchainUsable } from '../../src/go/toolchain.ts';
import { diagnoseOptions, messageOf, resolveProject, text, type Pi } from './shared.ts';
import { runGo } from './testing-helpers.ts';

const LABELS = {
  lock: 'go mod tidy -diff',
  preparation: 'go build',
  stale: 'a stale artifact',
};

function stepFrom(run: { code: number | null; timedOut: boolean }): ValidationStep {
  return { executed: true, ok: run.code === 0 && !run.timedOut, exitCode: run.code };
}

function skippedStep(name: string, reason: string): ValidationStep {
  return { name, executed: false, ok: false, exitCode: null, skippedReason: reason };
}

/** Packages expected to produce a test result that did not appear in the run. */
export function missingTestPackages(
  expected: { importPath: string }[],
  ranTargets: string[],
): string[] {
  const ran = new Set(ranTargets);
  return expected.filter((entry) => !ran.has(entry.importPath)).map((entry) => entry.importPath);
}

function conformanceOf(
  output: string,
  code: number | null,
): 'consistent' | 'drifted' | 'unverifiable' {
  if (code === 0) return 'consistent';
  if (/^---\s+\S+/m.test(output) || /^diff\s+current\//m.test(output)) return 'drifted';
  return 'unverifiable';
}

export function registerBundleTool(pi: Pi): void {
  pi.registerTool({
    name: 'go_validation_bundle',
    label: 'Go Validation Bundle',
    description:
      'Preview or run one evidence-oriented sequence: go mod tidy -diff (read-only, offline conformance), go build, go test -json -count=1, execution-scope verification, and go vet. Execution is opt-in and confirmed; an incomplete or all-skipped test stream fails the gate.',
    promptSnippet: 'Run the Go build and test validation bundle',
    promptGuidelines: [
      'Use go_validation_bundle with execute=false first; a preview is never a passing validation.',
      'The bundle treats a package that produced no test result or no terminal test event, a zero-test or all-skipped run, a truncated or unparseable test stream, or a build failure as a failed gate rather than a pass.',
      'go mod tidy -diff runs offline with GOFLAGS=-mod=readonly, so it never downloads modules or rewrites go.mod/go.sum.',
    ],
    parameters: Type.Object({
      targets: Type.Optional(Type.Array(Type.String())),
      quality: Type.Optional(
        Type.Boolean({
          description: 'Run go vet as the quality gate. Defaults to true.',
        }),
      ),
      execute: Type.Optional(Type.Boolean()),
      timeoutSeconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 3600 })),
      path: Type.Optional(Type.String()),
    }),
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
        const scoped = { cwd: ctx.cwd, projectRoot: located.root, signal };
        const runQuality = params.quality ?? true;
        const lockCommand = goModTidyDiffCommand(scoped);
        const buildCommand = goBuildCommand({ targets: params.targets }, scoped);
        const testCommand = goAdapter.testCommand({ targets: params.targets }, scoped);
        const qualityPlan = runQuality
          ? [{ name: 'go vet', command: goVetCommand({ targets: params.targets }, scoped) }]
          : [];
        const qualityCommands = qualityPlan.map((entry) => entry.command);
        const allCommands = [lockCommand, buildCommand, testCommand, ...qualityCommands];
        const timeoutSeconds = params.timeoutSeconds ?? 1800;

        if (!params.execute) {
          const summary = summarizeValidation({
            lock: { executed: false, ok: true },
            preparation: { executed: false, ok: true },
            test: { executed: false, ok: true },
            quality: [],
            conformance: 'unverifiable',
            stale: false,
            preview: true,
            labels: LABELS,
          });
          return text(
            result(ctx.cwd, started, {
              ok: false,
              summary: summary.reason,
              data: {
                executed: false,
                qualityGates: { vet: runQuality },
                steps: allCommands,
                expectedPackages: params.targets ?? [],
              },
              evidence: [
                {
                  kind: 'validation_preview',
                  steps: allCommands.map((entry) => `${entry.executable} ${entry.args.join(' ')}`),
                },
              ],
              warnings: [warn('PREVIEW_ONLY', summary.reason)],
              errors: [],
              suggestions: [
                {
                  message:
                    'Set execute=true to run the sequence. This builds the packages and runs the tests.',
                  confidence: 'high' as const,
                },
              ],
              commands: allCommands,
              projectRoot: located.root,
            }),
          );
        }

        const confirmed = await ctx.ui.confirm(
          'Run Go validation bundle',
          allCommands.map((entry) => `${entry.executable} ${entry.args.join(' ')}`).join('\n'),
        );
        if (!confirmed) {
          return text(
            result(ctx.cwd, started, {
              ok: false,
              summary: 'Go validation bundle was cancelled or requires interactive confirmation.',
              data: { executed: false, steps: allCommands },
              evidence: [
                {
                  kind: 'validation_preview',
                  steps: allCommands.map((entry) => `${entry.executable} ${entry.args.join(' ')}`),
                },
              ],
              warnings: [
                warn(
                  'VALIDATION_NOT_CONFIRMED',
                  'The validation bundle builds packages and runs tests, so it runs only after interactive confirmation.',
                ),
              ],
              errors: [],
              suggestions: [
                {
                  message: 'Re-run and confirm the prompt to validate.',
                  confidence: 'medium' as const,
                },
              ],
              commands: allCommands,
              projectRoot: located.root,
            }),
          );
        }

        const toolchain = await inspectToolchain(scoped);
        if (!toolchainUsable(toolchain)) {
          return text(
            failure(
              ctx.cwd,
              started,
              toolchain.errors[0]?.message ?? 'No usable Go toolchain.',
              toolchain.errors[0]?.code ?? 'GO_NOT_INSTALLED',
              {
                warnings: toolchain.warnings,
                errors: toolchain.errors,
                commands: allCommands,
                toolchain: toolchain.toolchain,
                projectRoot: located.root,
              },
            ),
          );
        }
        // Only an unmet required `go` minimum blocks execution. A newer
        // `toolchain` recommendation is informational and stays in warnings.
        const mismatch = toolchain.warnings.find(
          (warning) => warning.code === 'GO_VERSION_UNSATISFIED',
        );
        if (mismatch) {
          return text(
            failure(ctx.cwd, started, mismatch.message, mismatch.code ?? 'GO_VERSION_UNSATISFIED', {
              warnings: toolchain.warnings,
              commands: allCommands,
              toolchain: toolchain.toolchain,
              projectRoot: located.root,
            }),
          );
        }
        const read = await readProjectModel(scoped);
        if (!read.ok) {
          return text(
            failure(ctx.cwd, started, read.message, read.code, {
              warnings: toolchain.warnings,
              commands: allCommands,
              toolchain: toolchain.toolchain,
              projectRoot: located.root,
            }),
          );
        }
        const model = read.model;
        const expected = expectedPackages(model, params.targets);
        const options = diagnoseOptions(toolchain, located.root);

        const lockRun = await runGo(
          lockCommand,
          ctx,
          signal,
          timeoutSeconds,
          512 * 1024,
          GO_INSPECT_ENV,
        );
        if (lockRun.spawnFailure) {
          return text(
            failure(ctx.cwd, started, 'go is not available on PATH.', 'GO_NOT_INSTALLED', {
              commands: allCommands,
              projectRoot: located.root,
            }),
          );
        }
        const lockStep = stepFrom(lockRun);
        const lockOutput = `${lockRun.stdout}\n${lockRun.stderr}`;
        const conformance = conformanceOf(lockOutput, lockRun.code);

        // A drifted go.mod/go.sum is not repaired by the gate: go would rewrite
        // it during build/test, which hides the drift instead of reporting it.
        const buildRun =
          lockStep.ok && !lockRun.timedOut
            ? await runGo(buildCommand, ctx, signal, timeoutSeconds, 4 * 1024 * 1024)
            : undefined;
        const buildStep = buildRun
          ? stepFrom(buildRun)
          : skippedStep('go build', 'go mod tidy -diff did not pass, so go build was not run.');
        const buildDiagnosis =
          buildRun && buildRun.code !== 0
            ? diagnoseGoFailure(`${buildRun.stdout}\n${buildRun.stderr}`, options)
            : undefined;

        const testRun =
          buildStep.ok && !buildRun?.timedOut
            ? await runGo(testCommand, ctx, signal, timeoutSeconds, 8 * 1024 * 1024)
            : undefined;
        const report = testRun ? parseGoTestOutput(testRun.stdout, testRun.stderr) : undefined;
        const missing = report ? missingTestPackages(expected, report.ranTargets) : [];
        const terminalPackages = new Set(report?.terminalPackages ?? []);
        const missingTerminal = report
          ? expected.map((entry) => entry.importPath).filter((path) => !terminalPackages.has(path))
          : [];
        const incompleteCauses: string[] = [];
        if (testRun?.truncated) incompleteCauses.push('output was truncated');
        if (report) {
          if (report.parseErrors > 0) {
            incompleteCauses.push(`${report.parseErrors} unparseable JSON line(s)`);
          }
          if (report.unterminatedPackages.length > 0) {
            incompleteCauses.push(
              `unterminated packages ${report.unterminatedPackages.join(', ')}`,
            );
          }
          if (missingTerminal.length > 0) {
            incompleteCauses.push(`no terminal package event for ${missingTerminal.join(', ')}`);
          }
          if (report.incomplete && incompleteCauses.length === 0) {
            incompleteCauses.push('no go test JSON summary was found');
          }
        }
        const testIncomplete = incompleteCauses.length > 0;
        const allTestsSkipped = report?.allTestsSkipped ?? false;
        const testStep: ValidationStep = testRun
          ? {
              ...stepFrom(testRun),
              failures: report?.counts.failed ?? 0,
              noTestsRan: report?.noTestsRan ?? false,
              ok:
                testRun.code === 0 &&
                !testRun.timedOut &&
                report !== undefined &&
                !testIncomplete &&
                !report.noTestsRan &&
                !allTestsSkipped &&
                report.passingEvidence &&
                !report.buildFailed &&
                report.counts.failed === 0 &&
                report.failedPackages.length === 0 &&
                missing.length === 0,
            }
          : skippedStep(
              'go test',
              buildRun
                ? 'go build did not pass, so go test was not run.'
                : 'go mod tidy -diff did not pass, so go test was not run.',
            );

        const qualitySteps: ValidationStep[] = [];
        const vetFindings: { message: string; file?: string; line?: number }[] = [];
        for (const entry of qualityPlan) {
          if (!testStep.ok) {
            qualitySteps.push(
              skippedStep(entry.name, 'Tests did not pass, so the quality gate was skipped.'),
            );
            continue;
          }
          const run = await runGo(entry.command, ctx, signal, timeoutSeconds, 4 * 1024 * 1024);
          const output = `${run.stdout}\n${run.stderr}`;
          if (entry.name === 'go vet') {
            for (const line of output.split(/\r?\n/)) {
              const match = line.match(
                /^\s*(?:vet:\s*)?((?:[A-Za-z]:)?[^\s:]+\.go):(\d+)(?::\d+)?:\s*(.+)$/,
              );
              if (!match || vetFindings.length >= 20) continue;
              if (isLibraryFrame(match[1], options)) continue;
              vetFindings.push({
                message: match[3].trim(),
                file: match[1],
                line: Number(match[2]),
              });
            }
          }
          qualitySteps.push({ name: entry.name, ...stepFrom(run) });
        }

        const summary = summarizeValidation({
          lock: lockStep,
          preparation: buildStep,
          test: testStep,
          quality: qualitySteps,
          conformance,
          stale: false,
          labels: LABELS,
        });

        const summaryReason = allTestsSkipped
          ? 'The test run skipped every test, so it produced no passing evidence.'
          : testIncomplete
            ? `The go test JSON stream was incomplete (${incompleteCauses.join('; ')}), so no test result can be trusted.`
            : summary.reason;
        const errors: Diagnostic[] = [];
        if (allTestsSkipped) {
          errors.push({
            code: 'ALL_TESTS_SKIPPED',
            message: `${report?.counts.skipped ?? 0} test(s) ran but every one was skipped, so no passing evidence exists.`,
            severity: 'error',
          });
        }
        if (testIncomplete) {
          errors.push({
            code: 'INCOMPLETE_TEST_OUTPUT',
            message: `The go test JSON stream is incomplete (${incompleteCauses.join('; ')}), so the run is not proven.`,
            severity: 'error',
          });
        }
        if (!summary.ok) {
          errors.push({
            code: 'VALIDATION_FAILED',
            message: summaryReason,
            severity: 'error',
          });
        }

        const warnings: Diagnostic[] = [...model.warnings, ...toolchain.warnings];
        if (!testRun) {
          warnings.push(
            warn(
              'TEST_NOT_RUN',
              'go test was not executed, so package test coverage was not verified.',
              located.manifest,
            ),
          );
        }
        if (report && missing.length > 0) {
          warnings.push(
            warn(
              'SCOPE_INCOMPLETE',
              `${missing.join(', ')} produced no test result, so the passing run does not cover the requested packages.`,
              located.manifest,
            ),
          );
        }
        if (testRun?.truncated) {
          warnings.push(warn('OUTPUT_TRUNCATED', 'Test output was truncated.'));
        }
        warnings.push(
          ...qualitySteps
            .filter((step) => step.executed && !step.ok)
            .map((step) => warn('QUALITY_CHECK_FAILED', `${step.name ?? 'quality gate'} failed.`)),
        );
        for (const finding of vetFindings) {
          warnings.push(warn('VET_FINDING', finding.message, finding.file, finding.line));
        }

        return text(
          result(ctx.cwd, started, {
            ok: summary.ok,
            summary: summaryReason,
            data: {
              executed: true,
              checks: summary.checks,
              lock: { ...lockStep, conformance },
              preparation: { ...buildStep, diagnosis: buildDiagnosis },
              test: {
                ...testStep,
                counts: report?.counts ?? null,
                ranTargets: report?.ranTargets ?? [],
                missingPackages: missing,
                missingTerminalPackages: missingTerminal,
                terminalPackages: report?.terminalPackages ?? [],
                unterminatedPackages: report?.unterminatedPackages ?? [],
                parseErrors: report?.parseErrors ?? 0,
                noTestsRan: report?.noTestsRan ?? false,
                allTestsSkipped,
                passingEvidence: report?.passingEvidence ?? false,
                incomplete: testIncomplete,
                truncated: testRun?.truncated ?? false,
                buildFailed: report?.buildFailed ?? false,
                failures: (report?.failures ?? []).slice(0, 20),
              },
              quality: qualitySteps,
              scope: {
                expectedPackages: expected.map((entry) => entry.importPath),
                ranTargets: report?.ranTargets ?? [],
                missingPackages: missing,
                missingTerminalPackages: missingTerminal,
              },
              staleArtifacts: {
                applicable: false,
                stale: false,
                reason: 'go build cache is content-addressed',
              },
              commands: allCommands,
            },
            evidence: [
              {
                kind: 'validation_bundle',
                checks: summary.checks,
                conformance,
                lockExitCode: lockStep.exitCode ?? null,
                buildExitCode: buildStep.exitCode ?? null,
                testExitCode: testStep.exitCode ?? null,
                testCounts: report?.counts ?? null,
                ranTargets: report?.ranTargets ?? [],
                missingPackages: missing,
                missingTerminalPackages: missingTerminal,
                allTestsSkipped,
                incomplete: testIncomplete,
                quality: qualitySteps.map((step) => ({ name: step.name, ok: step.ok })),
                executed: true,
              },
            ],
            warnings,
            errors,
            suggestions: summary.ok
              ? []
              : [
                  {
                    message:
                      'Fix the failing step before reporting completion; a partial run is not evidence.',
                    confidence: 'high' as const,
                  },
                  ...(buildDiagnosis?.suggestions ?? []),
                ],
            commands: allCommands,
            toolchain: toolchain.toolchain,
            projectRoot: located.root,
          }),
        );
      } catch (error) {
        return text(failure(ctx.cwd, started, messageOf(error), 'INTERNAL_ERROR'));
      }
    },
  });
}
