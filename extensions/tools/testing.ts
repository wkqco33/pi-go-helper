import type { Pi } from './shared.ts';
import { registerCheckTool } from './check.ts';
import { registerFailureDiagnoseTool } from './failure-diagnose.ts';
import { registerTddCheckpointTool } from './tdd-checkpoint.ts';
import { registerTestSelectTool } from './test-select.ts';
import { registerTestTool } from './test.ts';

export function registerTestingTools(pi: Pi): void {
  registerTestTool(pi);
  registerTestSelectTool(pi);
  registerCheckTool(pi);
  registerFailureDiagnoseTool(pi);
  registerTddCheckpointTool(pi);
}
