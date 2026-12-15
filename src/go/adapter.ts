import { defineAdapter } from 'pi-helper-core';
import { goTestCommand, goVetCommand, type GoTestInput, type GoVetInput } from './commands.ts';
import { diagnoseGoFailure } from './failure.ts';
import { readProjectModel, type GoProjectModel } from './metadata.ts';
import { parseGoTestOutput } from './output.ts';
import { GO_RISK_RULES } from './risk.ts';
import { GO_SELECTION_SIGNALS, GO_TDD_SIGNALS, goTestDirectories } from './selection.ts';
import { inspectToolchain } from './toolchain.ts';

/**
 * The Go side of the shared `EcosystemAdapter` seam.
 *
 * The tools call the richer Go functions directly when they need detail (the
 * module model, package results). The adapter exists so the core's generic
 * pieces — test selection, validation summary, risk classification — can be
 * driven without knowing about the go command.
 */
export const goAdapter = defineAdapter({
  id: 'go',
  riskRules: GO_RISK_RULES,
  selectionSignals: GO_SELECTION_SIGNALS,
  tddSignals: GO_TDD_SIGNALS,

  async resolveToolchain(ctx) {
    return (await inspectToolchain(ctx)).toolchain;
  },

  async readProjectModel(ctx) {
    const result = await readProjectModel(ctx);
    if (!result.ok) throw new Error(`${result.code}: ${result.message}`);
    return result.model;
  },

  testCommand(input: GoTestInput, ctx) {
    return goTestCommand(input, ctx);
  },

  checkCommand(input: GoVetInput, ctx) {
    return goVetCommand(input, ctx);
  },

  parseTestOutput(stdout, stderr) {
    return parseGoTestOutput(stdout, stderr);
  },

  diagnoseFailure(output, model) {
    return diagnoseGoFailure(output, { projectRoot: model?.root });
  },

  /**
   * Go's build cache is content-addressed and invalidates itself, so there is
   * no mtime-based derived artifact to compare. The execution-scope check
   * (`ranTargets`, uncovered packages) is what plays that role instead.
   */
  derivedArtifacts() {
    return [];
  },

  testDirectories(model) {
    return goTestDirectories(model as GoProjectModel);
  },
});
