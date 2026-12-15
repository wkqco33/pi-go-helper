import { Type } from 'typebox';
import { isSpawnFailure, runCommand, type Diagnostic } from 'pi-helper-core';
import { warn } from '../../src/core/result.ts';
import { GO_COMMAND_ENV } from '../../src/go/toolchain.ts';
import type { Ctx } from './shared.ts';

export const GO_TEST_PARAMETERS = {
  targets: Type.Optional(
    Type.Array(Type.String(), {
      description:
        'Package patterns or import paths to test (for example ./pkg/util or ./...). Defaults to ./... (every package in the module).',
    }),
  ),
  extraArgs: Type.Optional(
    Type.Array(Type.String(), { description: 'Extra go test arguments, passed verbatim.' }),
  ),
  execute: Type.Optional(Type.Boolean()),
  timeoutSeconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 3600 })),
  path: Type.Optional(Type.String()),
} as const;

export interface ScopedRun {
  code: number | null;
  timedOut: boolean;
  truncated: boolean;
  stdout: string;
  stderr: string;
  spawnFailure: boolean;
}

export async function runGo(
  command: { executable: string; args: string[]; cwd?: string },
  ctx: Ctx,
  signal: AbortSignal | undefined,
  timeoutSeconds: number,
  maxBytes: number,
  env: NodeJS.ProcessEnv = GO_COMMAND_ENV,
): Promise<ScopedRun> {
  const run = await runCommand(command.executable, command.args, {
    cwd: command.cwd ?? ctx.cwd,
    env,
    signal,
    timeoutMs: timeoutSeconds * 1000,
    maxBytes,
  });
  return {
    code: run.code,
    stdout: run.stdout,
    stderr: run.stderr,
    timedOut: run.timedOut,
    truncated: run.truncated,
    spawnFailure: isSpawnFailure(run),
  };
}

export function warningList(truncated: boolean): Diagnostic[] {
  return truncated ? [warn('OUTPUT_TRUNCATED', 'Command output was truncated.')] : [];
}
