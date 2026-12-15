import { Type } from 'typebox';
import { failure, result, warn } from '../../src/core/result.ts';
import { dryRunFlags, goBuildCommand } from '../../src/go/commands.ts';
import { diagnoseGoFailure } from '../../src/go/failure.ts';
import { inspectToolchain } from '../../src/go/toolchain.ts';
import { diagnoseOptions, messageOf, resolveProject, text, type Pi } from './shared.ts';
import { runGo } from './testing-helpers.ts';

export function registerBuildTools(pi: Pi): void {
  pi.registerTool({
    name: 'go_build',
    label: 'Go Build',
    description:
      'Preview or run go build. Classified as a mutating command, so execution needs execute=true and interactive confirmation.',
    promptSnippet: 'Preview or confirm a go build',
    promptGuidelines: [
      'Use go_build with execute=false first to review the exact go invocation.',
      'go build writes build artifacts to the build cache and, for a single main package, an executable in the current directory; execute=true is required and the caller is asked to confirm.',
      'A dry-run flag (-n) in extraArgs is rejected: it exits 0 without building anything and is not evidence.',
    ],
    parameters: Type.Object({
      targets: Type.Optional(
        Type.Array(Type.String(), {
          description: 'Package patterns or import paths to build. Defaults to ./... .',
        }),
      ),
      extraArgs: Type.Optional(
        Type.Array(Type.String(), { description: 'Extra go build arguments, passed verbatim.' }),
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
        const adapterCtx = { cwd: ctx.cwd, projectRoot: located.root, signal };
        const command = goBuildCommand(
          { targets: params.targets, extraArgs: params.extraArgs },
          adapterCtx,
        );
        const dryRun = dryRunFlags(command.args);

        if (!params.execute) {
          return text(
            result(ctx.cwd, started, {
              ok: false,
              summary: `go build preview generated (risk: ${command.risk ?? 'unknown'}); nothing was executed.`,
              data: { executed: false, command, dryRunFlags: dryRun },
              evidence: [{ kind: 'command_preview', ...command }],
              warnings: [
                warn(
                  'PREVIEW_ONLY',
                  `go build was not executed, so nothing was built (risk: ${command.risk ?? 'unknown'}).`,
                ),
                ...(dryRun.length > 0
                  ? [
                      warn(
                        'DRY_RUN_NOT_EVIDENCE',
                        `extraArgs contains ${dryRun.join(', ')}; go build -n exits 0 without building anything and execution with it is rejected.`,
                      ),
                    ]
                  : []),
              ],
              errors: [],
              suggestions: [
                {
                  message:
                    'Set execute=true to build; go build writes to the Go build cache and may write an executable for a single main package.',
                  confidence: 'high' as const,
                },
              ],
              commands: [command],
              projectRoot: located.root,
            }),
          );
        }

        if (dryRun.length > 0) {
          const message = `go build was not run: extraArgs contains the dry-run flag ${dryRun.join(', ')}, which exits 0 without building anything.`;
          return text(
            result(ctx.cwd, started, {
              ok: false,
              summary: message,
              data: { executed: false, command, dryRunFlags: dryRun },
              evidence: [{ kind: 'go_build_rejected', dryRunFlags: dryRun, executed: false }],
              warnings: [warn('DRY_RUN_REJECTED', message)],
              errors: [{ code: 'DRY_RUN_FLAG_REJECTED', message, severity: 'error' as const }],
              suggestions: [
                {
                  message: 'Remove the -n flag from extraArgs so go build actually runs.',
                  confidence: 'high' as const,
                },
              ],
              commands: [command],
              projectRoot: located.root,
            }),
          );
        }

        const confirmed = await ctx.ui.confirm(
          'Run go build',
          `${command.executable} ${command.args.join(' ')}`,
        );
        if (!confirmed) {
          return text(
            result(ctx.cwd, started, {
              ok: false,
              summary: 'go build was cancelled or requires interactive confirmation.',
              data: { executed: false, command },
              evidence: [{ kind: 'command_preview', ...command }],
              warnings: [
                warn(
                  'BUILD_NOT_CONFIRMED',
                  'go build mutates the build cache and can write an executable, so it runs only after interactive confirmation.',
                ),
              ],
              errors: [],
              suggestions: [
                {
                  message: 'Re-run and confirm the prompt to build.',
                  confidence: 'medium' as const,
                },
              ],
              commands: [command],
              projectRoot: located.root,
            }),
          );
        }

        const run = await runGo(
          command,
          ctx,
          signal,
          params.timeoutSeconds ?? 1800,
          4 * 1024 * 1024,
        );
        if (run.spawnFailure) {
          return text(
            failure(ctx.cwd, started, 'go is not available on PATH.', 'GO_NOT_INSTALLED', {
              data: { executed: false, command },
              evidence: [{ kind: 'go_build_spawn_failure' }],
              commands: [command],
              projectRoot: located.root,
            }),
          );
        }
        const combined = `${run.stdout}\n${run.stderr}`;
        let diagnosis: ReturnType<typeof diagnoseGoFailure> | undefined;
        if (run.code !== 0 || run.timedOut) {
          const toolchain = await inspectToolchain(adapterCtx);
          diagnosis = diagnoseGoFailure(combined, diagnoseOptions(toolchain, located.root));
        }
        const ok = run.code === 0 && !run.timedOut;

        return text(
          result(ctx.cwd, started, {
            ok,
            summary: run.timedOut
              ? 'go build exceeded the time limit and was terminated.'
              : ok
                ? 'go build completed.'
                : `go build failed: ${diagnosis?.summary ?? 'see the captured output.'}`,
            data: {
              executed: true,
              exitCode: run.code,
              timedOut: run.timedOut,
              truncated: run.truncated,
              risk: command.risk,
              stdoutTail: run.stdout.slice(-4000),
              stderrTail: run.stderr.slice(-4000),
              diagnosis,
            },
            evidence: [
              {
                kind: 'go_build',
                exitCode: run.code,
                timedOut: run.timedOut,
                risk: command.risk ?? null,
                executed: true,
              },
            ],
            warnings: run.truncated
              ? [warn('OUTPUT_TRUNCATED', 'Build output was truncated; only the tail is reported.')]
              : [],
            errors: ok
              ? []
              : [
                  {
                    code: run.timedOut ? 'BUILD_TIMEOUT' : 'BUILD_FAILED',
                    message:
                      diagnosis?.summary ??
                      run.stderr.trim().slice(0, 500) ??
                      `go build exited with code ${run.code ?? 'unknown'}.`,
                    severity: 'error' as const,
                  },
                ],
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
