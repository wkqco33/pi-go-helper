import { Type } from 'typebox';
import type { Diagnostic } from '../../src/core/result.ts';
import { failure, note, result } from '../../src/core/result.ts';
import { readProjectModel } from '../../src/go/metadata.ts';
import {
  GO_INSPECTION_ENV_DESCRIPTION,
  inspectToolchain,
  toolchainUsable,
} from '../../src/go/toolchain.ts';
import { messageOf, resolveProject, text, type Pi } from './shared.ts';

export function registerEnvironmentTools(pi: Pi): void {
  pi.registerTool({
    name: 'go_environment',
    label: 'Go Environment',
    description:
      'Inspect the Go toolchain that would actually run (go version, go env -json, GOROOT/GOMODCACHE, go.mod go/toolchain directives, go.work) and the module layout. Read-only and offline: inspection runs with GOTOOLCHAIN=local, GOPROXY=off, GOSUMDB=off, and GOFLAGS=-mod=readonly so nothing is downloaded and go.mod/go.sum are never rewritten.',
    promptSnippet: 'Inspect the current Go toolchain and module',
    promptGuidelines: [
      'Use go_environment before Go diagnostics when the toolchain that would run is unknown.',
      'go.mod can require a newer Go than the installed toolchain; go_environment reports GO_VERSION_UNSATISFIED before any build runs, because this helper never downloads a toolchain.',
      'A newer toolchain directive than the installed Go is only a recommendation and is reported as an informational note, not a blocker.',
    ],
    parameters: Type.Object({
      path: Type.Optional(
        Type.String({
          description: 'Project directory or go.mod/go.work path. Defaults to the cwd.',
        }),
      ),
    }),
    async execute(_id, params, signal, _update, ctx) {
      const started = Date.now();
      try {
        const located = await resolveProject(ctx.cwd, params.path);
        if (located.error) {
          return text(failure(ctx.cwd, started, located.error, 'PROJECT_NOT_FOUND'));
        }
        const adapterCtx = { cwd: ctx.cwd, projectRoot: located.root, signal };
        const report = await inspectToolchain(adapterCtx);
        const usable = toolchainUsable(report);
        // Only the `go` directive is a hard minimum. A newer `toolchain`
        // recommendation is informational and must not block execution.
        const versionMismatch = report.warnings.some(
          (warning) => warning.code === 'GO_VERSION_UNSATISFIED',
        );
        const ready = usable && !versionMismatch;
        const warnings: Diagnostic[] = [...report.warnings];
        const suggestions: {
          message: string;
          confidence: 'high' | 'medium' | 'low';
          command?: string;
        }[] = [];

        let workspace: {
          root: string;
          modulePath: string;
          packages: number;
          testablePackages: number;
          goWork: string | null;
        } | null = null;

        if (usable && located.root) {
          const model = await readProjectModel(adapterCtx);
          if (model.ok) {
            workspace = {
              root: model.model.root,
              modulePath: model.model.modulePath,
              packages: model.model.packages.length,
              testablePackages: model.model.testablePackages.length,
              goWork: model.model.goWork?.path ?? null,
            };
            warnings.push(...model.model.warnings);
          } else {
            warnings.push(note('WORKSPACE_UNREADABLE', model.message));
          }
        }

        const notInstalled = report.errors.some((error) => error.code === 'GO_NOT_INSTALLED');
        const declaredGo = report.directives?.go;
        if (notInstalled) {
          suggestions.push({
            message:
              'Install Go (https://go.dev/dl) and make sure the go binary is on PATH, then retry.',
            confidence: 'high',
          });
        } else if (declaredGo && versionMismatch) {
          suggestions.push({
            message: `Install Go ${declaredGo} or newer; the helper runs go with GOTOOLCHAIN=local, so the declared toolchain is never downloaded.`,
            confidence: 'high',
          });
        } else if (!usable) {
          suggestions.push({
            message: 'Install Go (https://go.dev/dl) and retry.',
            confidence: 'high',
          });
        }

        const go = report.go;
        const summary = ready
          ? `go ${go?.version ?? report.toolchain.version ?? 'unknown'}${report.toolchain.host ? ` (${report.toolchain.host})` : ''}` +
            `${workspace ? ` · module ${workspace.modulePath || '(workspace)'} · ${workspace.packages} package(s)` : ''}`
          : (report.warnings[0]?.message ??
            report.errors[0]?.message ??
            'No usable Go toolchain was found.');

        return text(
          result(ctx.cwd, started, {
            ok: ready,
            summary,
            data: {
              detected: usable,
              go: go ?? null,
              env: report.env ?? null,
              directives: report.directives ?? null,
              goWork: report.goWork ?? null,
              workspace,
            },
            evidence: [
              {
                kind: 'go_toolchain',
                goVersion: go?.raw ?? null,
                goHost: report.toolchain.host ?? null,
                goroot: report.env?.goroot ?? null,
                gomodcache: report.env?.gomodcache ?? null,
                declaredGo: report.directives?.go ?? null,
                declaredToolchain: report.directives?.toolchain ?? null,
                inspectionEnv: GO_INSPECTION_ENV_DESCRIPTION,
                detection: 'go version + go env -json',
              },
              ...(workspace
                ? [
                    {
                      kind: 'module_summary',
                      root: workspace.root,
                      modulePath: workspace.modulePath,
                      packages: workspace.packages,
                      testablePackages: workspace.testablePackages,
                      goWork: workspace.goWork,
                    },
                  ]
                : []),
            ],
            warnings,
            errors: report.errors,
            suggestions,
            commands: report.commands,
            toolchain: report.toolchain,
            projectRoot: located.root,
          }),
        );
      } catch (error) {
        return text(failure(ctx.cwd, started, messageOf(error), 'INTERNAL_ERROR'));
      }
    },
  });
}
