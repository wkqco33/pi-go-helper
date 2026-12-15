import { Type } from 'typebox';
import type { Diagnostic } from '../../src/core/result.ts';
import { failure, note, result } from '../../src/core/result.ts';
import { compareDependencies, dependencyCommands } from '../../src/go/dependencies.ts';
import { diagnoseGoFailure } from '../../src/go/failure.ts';
import { readProjectModel } from '../../src/go/metadata.ts';
import { inspectToolchain } from '../../src/go/toolchain.ts';
import { diagnoseOptions, messageOf, resolveProject, text, type Pi } from './shared.ts';

export function registerProjectTools(pi: Pi): void {
  pi.registerTool({
    name: 'go_project_inspect',
    label: 'Go Project Inspect',
    description:
      'Read the Go module/workspace model (go.mod directives, requires, go.work, packages, test files, imports, vendor/ and go.sum presence, reverse dependencies) via go list, and compare imports against go.mod requirements. Read-only and offline; dependency fixes are preview-only and incomplete listings fail instead of returning a partial model.',
    promptSnippet: 'Inspect a Go module, workspace, and package layout',
    promptGuidelines: [
      'Use go_project_inspect before editing go.mod or when the module/workspace layout is unclear.',
      'Missing and unused go.mod requirements are informational: build tags and generated files can make the comparison incomplete, and the previewed go get/go mod tidy commands are never executed.',
      'Inspection runs offline with GOPROXY=off and GOFLAGS=-mod=readonly: an uncached dependency fails with DEPENDENCY_NOT_CACHED instead of downloading, and truncated or unparseable go list output fails as an incomplete listing.',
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
        if (!located.root || located.error) {
          return text(
            failure(
              ctx.cwd,
              started,
              located.error ??
                'No Go project root was found. Pass the module directory or a go.mod/go.work path.',
              'PROJECT_NOT_FOUND',
            ),
          );
        }
        const adapterCtx = { cwd: ctx.cwd, projectRoot: located.root, signal };
        const toolchain = await inspectToolchain(adapterCtx);
        const toolchainError = toolchain.errors[0];
        if (toolchainError) {
          return text(
            failure(
              ctx.cwd,
              started,
              toolchainError.message,
              toolchainError.code ?? 'GO_NOT_INSTALLED',
              {
                warnings: toolchain.warnings,
                errors: toolchain.errors,
                commands: toolchain.commands,
                toolchain: toolchain.toolchain,
                projectRoot: located.root,
              },
            ),
          );
        }

        const read = await readProjectModel(adapterCtx);
        if (!read.ok) {
          const diagnosis = diagnoseGoFailure(
            read.output,
            diagnoseOptions(toolchain, located.root),
          );
          return text(
            failure(ctx.cwd, started, read.message, read.code, {
              data: { output: read.output.slice(-4000), diagnosis },
              evidence: [{ kind: 'go_list_failure', code: read.code }],
              warnings: toolchain.warnings,
              suggestions: diagnosis.suggestions,
              toolchain: toolchain.toolchain,
              projectRoot: located.root,
            }),
          );
        }

        const model = read.model;
        const comparison = compareDependencies(model);
        const previews = dependencyCommands(model, comparison);
        const warnings: Diagnostic[] = [...model.warnings, ...toolchain.warnings];

        for (const entry of comparison.missing) {
          warnings.push(
            note(
              'MISSING_MODULE_REQUIREMENT',
              `${entry.packages.join(', ')} import "${entry.importPath}" but no go.mod require provides it. Informational: generated code or build tags can change the picture; preview "go get ${entry.importPath}" and review before running.`,
              model.goModPath,
            ),
          );
        }
        for (const entry of comparison.unused) {
          warnings.push(
            note(
              'UNUSED_GO_MOD_REQUIREMENT',
              `go.mod requires "${entry.path}" ${entry.version} but no package imports it directly. Informational: tools or generated files may use it; confirm before removing.`,
              model.goModPath,
            ),
          );
        }
        const actionable = warnings.filter((warning) => warning.severity !== 'info');

        const outsideRoot = model.workspace
          ? (model.goWork?.use ?? []).filter((entry) => entry !== '.' && entry !== './')
          : [];
        const suggestions = [
          ...actionable
            .filter(
              (warning) =>
                warning.code === 'GO_VERSION_UNSATISFIED' ||
                warning.code === 'GO_TOOLCHAIN_DOWNLOAD_AVOIDED',
            )
            .map((warning) => ({
              message: warning.message,
              confidence: 'high' as const,
            })),
          ...(previews.length > 0
            ? [
                {
                  message:
                    'If a reported requirement problem is real, review the previewed go get/go mod tidy commands and run them yourself; the helper never edits go.mod or go.sum.',
                  confidence: 'low' as const,
                },
              ]
            : []),
        ];

        const summary =
          `${model.packages.length} package(s) · ` +
          `${model.testablePackages.length} package(s) with tests · ` +
          `${model.requires.length} require(s) · ` +
          `${model.goSumPresent ? 'go.sum present' : 'no go.sum'} · ` +
          `${model.vendorPresent ? 'vendor/ present' : 'no vendor/'}` +
          (model.workspace ? ` · go.work with ${model.goWork?.use.length ?? 0} module(s)` : '');

        return text(
          result(ctx.cwd, started, {
            ok: actionable.length === 0,
            summary,
            data: {
              root: model.root,
              modulePath: model.modulePath,
              goModPath: model.goModPath,
              goWork: model.goWork ?? null,
              workspace: model.workspace,
              goSumPresent: model.goSumPresent,
              vendorPresent: model.vendorPresent,
              vendorModulesTxt: model.vendorModulesTxt,
              directives: {
                go: model.directives.go ?? null,
                toolchain: model.directives.toolchain ?? null,
              },
              packages: model.packages.map((pkg) => ({
                importPath: pkg.importPath,
                packageName: pkg.packageName,
                dir: pkg.dir,
                module: pkg.module,
                files: pkg.files,
                testFiles: pkg.testFiles,
                imports: pkg.imports,
                testImports: pkg.testImports,
                minimumToolchain: pkg.minimumToolchain ?? null,
                errors: pkg.errors,
              })),
              testablePackages: model.testablePackages.map((pkg) => pkg.importPath),
              requires: model.requires,
              modules: model.modules,
              dependencies: {
                missing: comparison.missing,
                unused: comparison.unused,
                importCount: comparison.importCount,
                externalImports: comparison.externalImports,
                standardImports: comparison.standardImports,
                internalImports: comparison.internalImports,
                declared: comparison.declared,
                commands: previews,
              },
              reverseDependencies: model.reverseDependencies,
              workspaceModulesOutsideRoot: outsideRoot,
            },
            evidence: [
              {
                kind: 'go_module_model',
                root: model.root,
                modulePath: model.modulePath,
                packages: model.packages.map((pkg) => pkg.importPath),
                testablePackages: model.testablePackages.map((pkg) => pkg.importPath),
                goSumPresent: model.goSumPresent,
                vendorPresent: model.vendorPresent,
                goWork: model.goWork?.path ?? null,
                source: 'go list -m -json all + go list -json ./...',
              },
              ...(previews.length > 0
                ? [
                    {
                      kind: 'dependency_commands_preview',
                      commands: previews.map(
                        (entry) => `${entry.executable} ${entry.args.join(' ')}`,
                      ),
                      executed: false,
                    },
                  ]
                : []),
            ],
            warnings,
            errors: [],
            suggestions,
            commands: previews,
            toolchain: toolchain.toolchain,
            projectRoot: model.root,
          }),
        );
      } catch (error) {
        return text(failure(ctx.cwd, started, messageOf(error), 'INTERNAL_ERROR'));
      }
    },
  });
}
