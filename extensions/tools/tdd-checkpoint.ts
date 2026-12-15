import { Type } from 'typebox';
import { collectGitChanges } from '../../src/core/git.ts';
import { failure, result, warn } from '../../src/core/result.ts';
import { checkGoTdd } from '../../src/go/selection.ts';
import { messageOf, resolveProject, text, type Pi } from './shared.ts';

export function registerTddCheckpointTool(pi: Pi): void {
  pi.registerTool({
    name: 'go_tdd_checkpoint',
    label: 'Go TDD Checkpoint',
    description:
      'Check whether production Go changes have a related *_test.go change in the same package before implementation is considered complete. Read-only.',
    promptSnippet: 'Check the Go TDD checkpoint for changed files',
    promptGuidelines: [
      'Use go_tdd_checkpoint before reporting Go implementation work as complete.',
      'Go tests live in the package directory, so a test change in another directory never satisfies the checkpoint; a same-package association with no shared name tokens is disclosed as weak.',
    ],
    parameters: Type.Object({
      changedPaths: Type.Optional(Type.Array(Type.String(), { maxItems: 500 })),
      testChangedPaths: Type.Optional(Type.Array(Type.String(), { maxItems: 500 })),
      path: Type.Optional(Type.String()),
    }),
    async execute(_id, params, signal, _update, ctx) {
      const started = Date.now();
      try {
        // Git discovery must read the project the caller named, not the session
        // directory, or an uncommitted change in the project is invisible.
        const located = await resolveProject(ctx.cwd, params.path);
        if (located.error) {
          return text(failure(ctx.cwd, started, located.error, 'PROJECT_NOT_FOUND'));
        }
        let changed = params.changedPaths ?? [];
        let source = 'argument';
        if (params.changedPaths === undefined) {
          const discovered = await collectGitChanges(located.root ?? ctx.cwd, signal);
          if (!discovered.ok) {
            return text(
              failure(
                ctx.cwd,
                started,
                `Unable to collect Git changes (${discovered.reason}). Supply changedPaths explicitly or retry.`,
                'GIT_CHANGES_UNAVAILABLE',
              ),
            );
          }
          changed = discovered.paths;
          source = 'git';
        }
        const checkpoint = checkGoTdd(
          changed,
          params.testChangedPaths ?? [],
          located.root ?? ctx.cwd,
        );
        return text(
          result(ctx.cwd, started, {
            ok: checkpoint.ok,
            summary: checkpoint.ok
              ? `TDD checkpoint passed across ${changed.length} changed path(s) from ${source}.`
              : 'TDD checkpoint found production changes without a related test change.',
            data: { ...checkpoint, changedPaths: changed, changedSource: source },
            evidence: [
              ...checkpoint.reasons.map((message) => ({ kind: 'tdd_blocker', message })),
              ...checkpoint.associations.map((entry) => ({
                kind: 'tdd_association',
                source: entry.source,
                test: entry.test,
                sharedTokens: entry.sharedTokens,
                strength: entry.strength,
              })),
            ],
            warnings: checkpoint.reasons.map((message) => warn('TDD_CHECKPOINT', message)),
            errors: [],
            suggestions: checkpoint.ok
              ? []
              : [
                  {
                    message:
                      'Add the smallest focused test for the changed behaviour, or explain why the change needs no test.',
                    confidence: 'high' as const,
                  },
                ],
          }),
        );
      } catch (error) {
        return text(failure(ctx.cwd, started, messageOf(error), 'INTERNAL_ERROR'));
      }
    },
  });
}
