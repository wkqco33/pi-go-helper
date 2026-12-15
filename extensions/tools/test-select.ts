import { Type } from 'typebox';
import { selectTests, type Diagnostic } from 'pi-helper-core';
import { collectGitChanges } from '../../src/core/git.ts';
import { failure, result, warn } from '../../src/core/result.ts';
import { goAdapter } from '../../src/go/adapter.ts';
import { readProjectModel } from '../../src/go/metadata.ts';
import {
  GO_SELECTION_SIGNALS,
  listGoTestFiles,
  packagesForChangedFiles,
} from '../../src/go/selection.ts';
import { messageOf, resolveProject, text, type Pi } from './shared.ts';

export function registerTestSelectTool(pi: Pi): void {
  pi.registerTool({
    name: 'go_test_select',
    label: 'Go Test Select',
    description:
      'Map changed files to Go packages through the package directory and reverse-dependency graph, and select the packages to retest. Read-only.',
    promptSnippet: 'Select focused Go packages to test from changed files',
    promptGuidelines: [
      'Use go_test_select after changing Go source to narrow go test to the affected packages instead of the whole module.',
      'Go tests live in the package directory, so the selection is a set of package import paths rather than individual test files.',
    ],
    parameters: Type.Object({
      changedPaths: Type.Optional(Type.Array(Type.String(), { maxItems: 500 })),
      testFiles: Type.Optional(Type.Array(Type.String(), { maxItems: 1000 })),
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
        const read = await readProjectModel(adapterCtx);
        if (!read.ok) {
          return text(
            failure(ctx.cwd, started, read.message, read.code, { projectRoot: located.root }),
          );
        }
        const model = read.model;

        let changed = params.changedPaths ?? [];
        let source = 'argument';
        if (params.changedPaths === undefined) {
          const discovered = await collectGitChanges(located.root, signal);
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

        const selection = packagesForChangedFiles(model, changed);
        const testFiles = params.testFiles ?? listGoTestFiles(model);
        const fileSelection = selectTests(changed, testFiles, GO_SELECTION_SIGNALS);
        const narrowed = selection.affectedPackages.length < model.packages.length;
        const command =
          selection.affectedPackages.length > 0
            ? goAdapter.testCommand({ targets: selection.affectedPackages }, adapterCtx)
            : undefined;

        const warnings: Diagnostic[] = [];
        if (changed.length === 0) {
          warnings.push(
            warn(
              'NO_CHANGED_PATHS',
              'No changed file was found, so nothing could be selected. Pass changedPaths explicitly when the change is not visible to git.',
            ),
          );
        }
        if (selection.unmatched.length > 0) {
          warnings.push(
            warn(
              'UNMATCHED_CHANGED_PATHS',
              `${selection.unmatched.length} changed file(s) did not map to a package: ${selection.unmatched.slice(0, 5).join(', ')}`,
            ),
          );
        }
        if (selection.changedPackages.length > 0 && !narrowed) {
          warnings.push(
            warn(
              'NO_NARROWING',
              'The affected packages cover every package in the model, so this is the full module rather than a focused target.',
            ),
          );
        }

        return text(
          result(ctx.cwd, started, {
            ok: selection.changedPackages.length > 0 || changed.length === 0,
            summary:
              `${selection.changedPackages.length} changed package(s), ${selection.affectedPackages.length} affected package(s) ` +
              `from ${changed.length} changed path(s) (${source}).` +
              (selection.affectedPackages.length > 0
                ? narrowed
                  ? ''
                  : ' Every package is affected, so nothing was narrowed.'
                : ' No Go source change was matched.'),
            data: {
              changedPaths: changed,
              changedSource: source,
              changedPackages: selection.changedPackages,
              affectedPackages: selection.affectedPackages,
              unmatched: selection.unmatched,
              narrowed,
              goTestTargets: selection.affectedPackages,
              fileSelection,
              reverseDependencies: model.reverseDependencies,
              command: command ?? null,
            },
            evidence: [
              {
                kind: 'package_selection',
                changedPaths: changed,
                changedPackages: selection.changedPackages,
                affectedPackages: selection.affectedPackages,
                narrowed,
              },
            ],
            warnings,
            errors: [],
            suggestions: command
              ? [
                  {
                    message:
                      'Run go test with these package targets, or use go_test with these targets.',
                    confidence: 'high' as const,
                    command: `${command.executable} ${command.args.join(' ')}`,
                  },
                ]
              : [],
            commands: command ? [command] : [],
            projectRoot: located.root,
          }),
        );
      } catch (error) {
        return text(failure(ctx.cwd, started, messageOf(error), 'INTERNAL_ERROR'));
      }
    },
  });
}
