import type { Pi } from './shared.ts';
import { registerBundleTool } from './bundle.ts';
import { registerCompletionTool } from './completion.ts';

export function registerValidationTools(pi: Pi): void {
  registerBundleTool(pi);
  registerCompletionTool(pi);
}
