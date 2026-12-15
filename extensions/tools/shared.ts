import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { stat } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { messageOf, readTextIfExists, toolText } from 'pi-helper-core';
import { findProjectRoot } from '../../src/go/metadata.ts';
import type { GoEnv } from '../../src/go/toolchain.ts';

export type Pi = ExtensionAPI;
export type Ctx = ExtensionContext;

export { messageOf, readTextIfExists, toolText as text };

export async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

export interface LocatedProject {
  root?: string;
  manifest?: string;
  error?: string;
}

/**
 * Accept a project directory, a `go.mod` path, a `go.work` path, or nothing
 * (the current directory). Never assume the caller passed a directory.
 */
export async function resolveProject(cwd: string, requested?: string): Promise<LocatedProject> {
  if (!requested) {
    const root = await findProjectRoot(cwd);
    return root ? { root, manifest: await manifestAt(root) } : { root: cwd };
  }
  const candidate = resolve(cwd, requested);
  const name = basename(candidate);
  if (name === 'go.mod' || name === 'go.work') {
    if ((await readTextIfExists(candidate)) === undefined) {
      return { error: `No ${name} exists at ${candidate}.` };
    }
    return { root: dirname(candidate), manifest: candidate };
  }
  if (await isDirectory(candidate)) {
    const root = (await findProjectRoot(candidate)) ?? candidate;
    return { root, manifest: await manifestAt(root) };
  }
  return {
    error: `No Go project was found at ${candidate}. Pass a directory, go.mod, or go.work path.`,
  };
}

async function manifestAt(root: string): Promise<string | undefined> {
  for (const name of ['go.mod', 'go.work']) {
    const path = `${root}/${name}`;
    if ((await readTextIfExists(path)) !== undefined) return path;
  }
  return undefined;
}

export function diagnoseOptions(
  report: { env?: GoEnv } | undefined,
  projectRoot?: string,
): { projectRoot?: string; goroot?: string; gomodcache?: string } {
  return {
    projectRoot,
    goroot: report?.env?.goroot,
    gomodcache: report?.env?.gomodcache,
  };
}

export function posix(path: string): string {
  return path.replace(/\\/g, '/');
}
