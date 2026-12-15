import { Type } from 'typebox';
import { failure, result, warn } from '../../src/core/result.ts';
import { diagnoseGoFailure } from '../../src/go/failure.ts';
import { inspectToolchain } from '../../src/go/toolchain.ts';
import { diagnoseOptions, messageOf, resolveProject, text, type Pi } from './shared.ts';

export function registerFailureDiagnoseTool(pi: Pi): void {
  pi.registerTool({
    name: 'go_failure_diagnose',
    label: 'Go Failure Diagnose',
    description:
      'Classify the first actionable go build/vet/test error (undefined identifier, unused import or variable, syntax error, missing module, go.mod updates needed, toolchain download required, package not found) and point at the first project frame, excluding GOROOT and GOMODCACHE frames. Read-only.',
    promptSnippet: 'Diagnose the first actionable Go failure',
    promptGuidelines: [
      'Use go_failure_diagnose on bounded go build/vet/test output instead of reading a full compiler report in context.',
      'Frames inside GOROOT or GOMODCACHE are library locations; the project frame is the cause.',
    ],
    parameters: Type.Object({
      output: Type.String({
        description:
          'Bounded stdout/stderr from a failing go build, go vet, or go test -json command.',
      }),
      path: Type.Optional(
        Type.String({
          description: 'Project directory used to classify project versus library frames.',
        }),
      ),
    }),
    async execute(_id, params, signal, _update, ctx) {
      const started = Date.now();
      try {
        const located = await resolveProject(ctx.cwd, params.path);
        const root = located.root && !located.error ? located.root : undefined;
        const toolchain = await inspectToolchain({ cwd: ctx.cwd, projectRoot: root, signal });
        const diagnosis = diagnoseGoFailure(params.output, diagnoseOptions(toolchain, root));
        const libraryFrames = diagnosis.frames.filter((frame) => frame.library).length;

        return text(
          result(ctx.cwd, started, {
            // A diagnostic tool that finds a problem reports `ok: false`: the
            // question it asks is "is this output a real, located failure?".
            ok: false,
            summary: `${diagnosis.kind}: ${diagnosis.summary}`,
            data: {
              ...diagnosis,
              parser: 'auto',
              libraryFrameCount: libraryFrames,
              totalFrameCount: diagnosis.frames.length,
            },
            evidence: [
              {
                kind: 'failure_diagnosis',
                failureKind: diagnosis.kind,
                exceptionType: diagnosis.exceptionType ?? null,
                firstUserFrame: diagnosis.firstUserFrame ?? null,
                libraryFrameCount: libraryFrames,
              },
              ...diagnosis.evidence.map((entry) => ({ kind: 'failure_evidence', ...entry })),
            ],
            warnings:
              diagnosis.kind === 'unknown'
                ? [
                    warn(
                      'UNCLASSIFIED_FAILURE',
                      'The output did not match a known Go build, vet, or test failure pattern.',
                    ),
                  ]
                : [],
            errors:
              diagnosis.kind === 'unknown'
                ? []
                : [
                    {
                      code: 'FAILURE_DIAGNOSED',
                      message: diagnosis.summary,
                      severity: 'error' as const,
                      path: diagnosis.firstUserFrame?.path,
                      line: diagnosis.firstUserFrame?.line,
                    },
                  ],
            suggestions: diagnosis.suggestions,
            projectRoot: root,
          }),
        );
      } catch (error) {
        return text(failure(ctx.cwd, started, messageOf(error), 'INTERNAL_ERROR'));
      }
    },
  });
}
