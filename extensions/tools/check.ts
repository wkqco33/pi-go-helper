import { Type } from 'typebox';
import { failure, result, warn } from '../../src/core/result.ts';
import { goAdapter } from '../../src/go/adapter.ts';
import { dryRunFlags } from '../../src/go/commands.ts';
import { diagnoseGoFailure, extractGoErrorLines, isLibraryFrame } from '../../src/go/failure.ts';
import { inspectToolchain } from '../../src/go/toolchain.ts';
import { diagnoseOptions, messageOf, resolveProject, text, type Pi } from './shared.ts';
import { runGo, warningList } from './testing-helpers.ts';

export interface VetFinding {
  file?: string;
  line?: number;
  column?: number;
  message: string;
  library: boolean;
}

const VET_LINE = /^\s*(?:vet:\s*)?((?:[A-Za-z]:)?[^\s:]+\.go):(\d+)(?::(\d+))?:\s*(.+)$/;

export function parseVetFindings(
  output: string,
  options: { projectRoot?: string; goroot?: string; gomodcache?: string } = {},
): VetFinding[] {
  const findings: VetFinding[] = [];
  for (const line of extractGoErrorLines(output)) {
    const match = line.match(VET_LINE);
    if (!match) continue;
    findings.push({
      file: match[1],
      line: Number(match[2]),
      column: match[3] ? Number(match[3]) : undefined,
      message: match[4].trim(),
      library: isLibraryFrame(match[1], options),
    });
  }
  return findings;
}

export function registerCheckTool(pi: Pi): void {
  pi.registerTool({
    name: 'go_check',
    label: 'Go Check',
    description:
      'Run go vet and summarize located findings without building final artifacts. Read-only for sources; it writes to the Go build cache.',
    promptSnippet: 'Run go vet and summarize located findings',
    promptGuidelines: [
      'Use go_check to get located go vet findings for packages before reporting work as complete.',
      'Findings whose only frame is under GOROOT or GOMODCACHE are classified as library locations, not project causes.',
      'A dry-run flag (-n) in extraArgs is rejected: go vet -n exits 0 without vetting anything and is not evidence.',
    ],
    parameters: Type.Object({
      targets: Type.Optional(
        Type.Array(Type.String(), {
          description: 'Package patterns or import paths to vet. Defaults to ./... .',
        }),
      ),
      extraArgs: Type.Optional(
        Type.Array(Type.String(), { description: 'Extra go vet arguments, passed verbatim.' }),
      ),
      execute: Type.Optional(Type.Boolean()),
      timeoutSeconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 1800 })),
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
        const command = goAdapter.checkCommand(
          { targets: params.targets, extraArgs: params.extraArgs },
          adapterCtx,
        );
        const dryRun = dryRunFlags(command.args);
        if (!params.execute) {
          return text(
            result(ctx.cwd, started, {
              ok: false,
              summary: 'go vet command preview generated; nothing was executed.',
              data: { executed: false, command, dryRunFlags: dryRun },
              evidence: [{ kind: 'command_preview', ...command }],
              warnings: [
                warn('PREVIEW_ONLY', 'go vet was not executed, so nothing was proven.'),
                ...(dryRun.length > 0
                  ? [
                      warn(
                        'DRY_RUN_NOT_EVIDENCE',
                        `extraArgs contains ${dryRun.join(', ')}; go vet -n exits 0 without vetting anything and execution with it is rejected.`,
                      ),
                    ]
                  : []),
              ],
              errors: [],
              suggestions: [
                { message: 'Set execute=true to run go vet.', confidence: 'high' as const },
              ],
              commands: [command],
              projectRoot: located.root,
            }),
          );
        }

        if (dryRun.length > 0) {
          const message = `go vet was not run: extraArgs contains the dry-run flag ${dryRun.join(', ')}, which exits 0 without vetting anything.`;
          return text(
            result(ctx.cwd, started, {
              ok: false,
              summary: message,
              data: { executed: false, command, dryRunFlags: dryRun },
              evidence: [{ kind: 'go_vet_rejected', dryRunFlags: dryRun, executed: false }],
              warnings: [warn('DRY_RUN_REJECTED', message)],
              errors: [{ code: 'DRY_RUN_FLAG_REJECTED', message, severity: 'error' as const }],
              suggestions: [
                {
                  message: 'Remove the -n flag from extraArgs so go vet actually runs.',
                  confidence: 'high' as const,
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
          params.timeoutSeconds ?? 600,
          4 * 1024 * 1024,
        );
        if (run.spawnFailure) {
          return text(
            failure(ctx.cwd, started, 'go is not available on PATH.', 'GO_NOT_INSTALLED', {
              data: { executed: false, command },
              evidence: [{ kind: 'go_vet_spawn_failure' }],
              commands: [command],
              projectRoot: located.root,
            }),
          );
        }
        const combined = `${run.stdout}\n${run.stderr}`;
        const toolchain = await inspectToolchain(adapterCtx);
        const options = diagnoseOptions(toolchain, located.root);
        const findings = parseVetFindings(combined, options);
        const projectFindings = findings.filter((finding) => !finding.library);
        const libraryFindingCount = findings.length - projectFindings.length;
        const firstFailure =
          projectFindings.length > 0 || run.code !== 0
            ? diagnoseGoFailure(combined, options)
            : undefined;
        const ok = run.code === 0 && projectFindings.length === 0 && !run.timedOut;

        return text(
          result(ctx.cwd, started, {
            ok,
            summary: run.timedOut
              ? 'go vet exceeded the time limit and was terminated.'
              : ok
                ? `go vet passed with ${libraryFindingCount} library finding(s).`
                : `go vet reported ${projectFindings.length} project finding(s).`,
            data: {
              executed: true,
              exitCode: run.code,
              timedOut: run.timedOut,
              truncated: run.truncated,
              findingCount: projectFindings.length,
              libraryFindingCount,
              vetFindings: projectFindings.slice(0, 20),
              firstFailure,
            },
            evidence: [
              {
                kind: 'go_vet',
                exitCode: run.code,
                findingCount: projectFindings.length,
                libraryFindingCount,
                executed: true,
              },
            ],
            warnings: warningList(run.truncated),
            errors: ok
              ? []
              : projectFindings.length > 0
                ? [
                    {
                      code: 'VET_FINDINGS',
                      message: `${projectFindings.length} go vet finding(s) were reported.`,
                      severity: 'error' as const,
                    },
                  ]
                : [
                    {
                      code: run.timedOut ? 'CHECK_TIMEOUT' : 'CHECK_FAILED',
                      message: run.timedOut
                        ? 'go vet exceeded the time limit.'
                        : `go vet exited with code ${run.code ?? 'unknown'}.`,
                      severity: 'error' as const,
                    },
                  ],
            suggestions: firstFailure?.suggestions ?? [],
            commands: [command],
            truncated: run.truncated,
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
