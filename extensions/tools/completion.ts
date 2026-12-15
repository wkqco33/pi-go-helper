import { Type } from 'typebox';
import { buildCompletionEvidence } from 'pi-helper-core';
import { result, warn } from '../../src/core/result.ts';
import { text, type Pi } from './shared.ts';

export function registerCompletionTool(pi: Pi): void {
  pi.registerTool({
    name: 'go_completion_evidence',
    label: 'Go Completion Evidence',
    description:
      'Build a conservative completion report from go build and go test execution results. Read-only.',
    promptSnippet: 'Create evidence for a Go completion report',
    promptGuidelines: [
      'Use go_completion_evidence before claiming Go work is complete; a partial run is not evidence.',
    ],
    parameters: Type.Object({
      preparationExecuted: Type.Boolean({
        description: 'Whether go build (or go vet) actually ran.',
      }),
      preparationOk: Type.Boolean(),
      testExecuted: Type.Boolean({ description: 'Whether go test actually ran.' }),
      testOk: Type.Boolean(),
      changedPaths: Type.Array(Type.String(), { maxItems: 500 }),
    }),
    async execute(_id, params, _signal, _update, ctx) {
      const started = Date.now();
      const evidence = buildCompletionEvidence({
        preparation: {
          name: 'go build',
          label: 'go build',
          executed: params.preparationExecuted,
          ok: params.preparationOk,
        },
        testExecuted: params.testExecuted,
        testOk: params.testOk,
        // Go's build cache is content-addressed: there is no mtime-derived
        // artifact whose staleness could invalidate the run.
        stale: false,
        changedPaths: params.changedPaths,
      });
      return text(
        result(ctx.cwd, started, {
          ok: evidence.ok,
          summary: evidence.ok
            ? 'Completion evidence is sufficient for the supplied checks.'
            : 'Completion evidence is incomplete or contains failing checks.',
          data: evidence,
          evidence: evidence.blockers.map((message) => ({ kind: 'completion_blocker', message })),
          warnings: evidence.blockers.map((message) => warn('INCOMPLETE_EVIDENCE', message)),
          errors: evidence.ok
            ? []
            : [
                {
                  code: 'COMPLETION_NOT_PROVEN',
                  message: 'The supplied evidence does not prove completion.',
                  severity: 'error' as const,
                },
              ],
          suggestions: evidence.ok
            ? []
            : [
                {
                  message:
                    'Run go_validation_bundle and address every blocker before reporting completion.',
                  confidence: 'high' as const,
                },
              ],
        }),
      );
    },
  });
}
