import { homedir } from 'node:os';
import { join } from 'node:path';
import type { FailureDiagnosis, FailureFrame, Suggestion } from 'pi-helper-core';
import { stripAnsi } from './ansi.ts';
import { isSafeImportPath } from './dependencies.ts';

/**
 * Go build, vet, and test failure diagnosis.
 *
 * Go writes compiler and vet errors as `file.go:line:col: message` on stderr
 * (or inside `go test -json` build-output events), so the first project frame
 * is found by scanning lines in order rather than by reading a traceback. A
 * frame under GOROOT or GOMODCACHE is a library frame, not the cause.
 */

export interface GoDiagnoseOptions {
  projectRoot?: string;
  goroot?: string;
  gomodcache?: string;
}

const LOCATION_RE = /^\s*(?:vet:\s*)?((?:[A-Za-z]:)?[^\s:]+\.go):(\d+)(?::(\d+))?:\s*(.*)$/;

function normalizeSlashes(path: string): string {
  return path.replace(/\\/g, '/');
}

function stripTrailingSlash(path: string): string {
  return path.replace(/\/+$/, '');
}

/** True when a path belongs to the Go standard library or the module cache. */
export function isLibraryFrame(path: string, options: GoDiagnoseOptions = {}): boolean {
  const normalized = normalizeSlashes(path);
  const root = options.projectRoot ? stripTrailingSlash(normalizeSlashes(options.projectRoot)) : '';
  if (root && (normalized === root || normalized.startsWith(`${root}/`))) return false;
  if (!normalized.startsWith('/') && !/^[A-Za-z]:\//.test(normalized)) return false;

  const goroot = stripTrailingSlash(
    normalizeSlashes(options.goroot ?? process.env.GOROOT ?? '/usr/local/go'),
  );
  if (goroot && normalized.startsWith(`${goroot}/`)) return true;
  if (/(?:^|\/)(?:usr\/local|usr\/lib)\/go[^/]*\/src\//.test(normalized)) return true;
  // A downloaded toolchain lives under ~/.go/versions or ~/sdk and is still
  // toolchain internals rather than project code.
  if (/(?:^|\/)go\/versions\/go[^/]+\/src\//.test(normalized)) return true;

  const gomodcache = stripTrailingSlash(
    normalizeSlashes(
      options.gomodcache ?? process.env.GOMODCACHE ?? join(homedir(), 'go', 'pkg', 'mod'),
    ),
  );
  if (gomodcache && normalized.startsWith(`${gomodcache}/`)) return true;
  if (/(?:^|\/)pkg\/mod\//.test(normalized)) return true;
  return false;
}

interface Candidate {
  kind: string;
  message: string;
  file?: string;
  line?: number;
  column?: number;
  missingModule?: string;
  missingVersion?: string;
  testName?: string;
}

/** Unwrap `go test -json` output and return the human-readable lines it carries. */
export function extractGoErrorLines(output: string): string[] {
  const lines: string[] = [];
  for (const rawLine of stripAnsi(output).split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        lines.push(rawLine);
        continue;
      }
      const action = parsed.Action;
      if ((action === 'output' || action === 'build-output') && typeof parsed.Output === 'string') {
        lines.push(...stripAnsi(parsed.Output).split(/\r?\n/));
      }
      continue;
    }
    lines.push(rawLine);
  }
  return lines;
}

function parseLocation(
  line: string,
): { file: string; line: number; column?: number; message: string } | undefined {
  const match = line.match(LOCATION_RE);
  if (match) {
    return {
      file: match[1],
      line: Number(match[2]),
      column: match[3] ? Number(match[3]) : undefined,
      message: match[4].trim(),
    };
  }
  // Panic stack frames are indented and carry " +0xNN" instead of a message.
  const stack = line.match(/^\s+((?:[A-Za-z]:)?[^\s:]+\.go):(\d+)(?:\s+\+0x[0-9a-f]+)?\s*$/);
  if (stack) {
    return { file: stack[1], line: Number(stack[2]), message: 'panic stack frame' };
  }
  return undefined;
}

/** Specific, actionable Go error patterns. Returns undefined for a generic line. */
function classifyMessage(message: string): Candidate | undefined {
  const missingModule = message.match(/no required module provides package\s+([^\s;]+)/);
  if (missingModule) {
    return {
      kind: 'missing_module',
      message,
      missingModule: missingModule[1].replace(/;$/, ''),
    };
  }
  const cannotFindModule = message.match(/cannot find module providing package\s+([^\s;]+)/);
  if (cannotFindModule) {
    return {
      kind: 'missing_module',
      message,
      missingModule: cannotFindModule[1].replace(/;$/, ''),
    };
  }
  if (/missing go\.sum entry/i.test(message)) {
    const imported = message.match(/package\s+([^\s;]+)/)?.[1];
    return { kind: 'go_sum_missing', message, missingModule: imported };
  }
  if (/updates? to go\.mod needed/i.test(message)) {
    return { kind: 'updates_to_go_mod', message };
  }
  const requiresGo = message.match(/go\.mod requires go >=?\s*([0-9][^\s)]*)/i);
  if (
    requiresGo ||
    /GOTOOLCHAIN=local/i.test(message) ||
    /failed to download toolchain|toolchain\s+\S+\s+not available|downloading go\d/i.test(message)
  ) {
    return { kind: 'toolchain_download_required', message, missingVersion: requiresGo?.[1] };
  }
  const notInStd = message.match(/package\s+([^\s]+)\s+is not in (?:std|GOROOT)/i);
  if (notInStd) {
    return { kind: 'package_not_found', message, missingModule: notInStd[1] };
  }
  const cannotFindPackage = message.match(/cannot find package\s+"?([^"\s]+)/);
  if (cannotFindPackage) {
    return { kind: 'package_not_found', message, missingModule: cannotFindPackage[1] };
  }
  if (/undefined:\s*(\S+)/.test(message)) {
    return { kind: 'undefined_identifier', message };
  }
  if (/"([^"]+)" imported and not used|imported and not used/.test(message)) {
    return { kind: 'unused_import', message };
  }
  if (/declared and not used/.test(message)) {
    return { kind: 'unused_variable', message };
  }
  if (/syntax error|expected .* found|unexpected (?:EOF|newline)/i.test(message)) {
    return { kind: 'syntax_error', message };
  }
  return undefined;
}

function suggestionsFor(candidate: Candidate, frame: FailureFrame | undefined): Suggestion[] {
  const suggestions: Suggestion[] = [];
  const location = frame ? ` at ${frame.path}:${frame.line}` : '';
  switch (candidate.kind) {
    case 'missing_module':
    case 'package_not_found':
      suggestions.push({
        message: candidate.missingModule
          ? `Add the module that provides ${candidate.missingModule} to go.mod (preview: go get ${candidate.missingModule}), or fix the import path.`
          : 'Add the missing module requirement to go.mod, or fix the import path.',
        confidence: 'high',
        command:
          candidate.missingModule && isSafeImportPath(candidate.missingModule)
            ? `go get ${candidate.missingModule}`
            : undefined,
      });
      break;
    case 'updates_to_go_mod':
      suggestions.push({
        message:
          'go.mod does not describe the current imports. Review the diff and update it with `go mod tidy`.',
        confidence: 'high',
        command: 'go mod tidy',
      });
      break;
    case 'go_sum_missing':
      suggestions.push({
        message:
          'go.sum does not record the checksum for an imported module. Run `go mod tidy` (or `go mod download`) and commit go.sum.',
        confidence: 'high',
        command: 'go mod tidy',
      });
      break;
    case 'toolchain_download_required':
      suggestions.push({
        message: candidate.missingVersion
          ? `go.mod requires Go ${candidate.missingVersion} or newer, but the installed toolchain is older. This helper runs go with GOTOOLCHAIN=local, so nothing is downloaded; install Go ${candidate.missingVersion} or newer.`
          : 'The module requires a newer Go toolchain than the installed one. The helper runs go with GOTOOLCHAIN=local, so install the required Go version instead of relying on a download.',
        confidence: 'high',
      });
      break;
    case 'undefined_identifier':
      suggestions.push({
        message: `An identifier is not declared in this scope${location}. Check the spelling, or add the missing declaration or import.`,
        confidence: 'high',
      });
      break;
    case 'unused_import':
      suggestions.push({
        message: `An import is not used${location}. Remove it or use it.`,
        confidence: 'high',
      });
      break;
    case 'unused_variable':
      suggestions.push({
        message: `A variable is declared but never used${location}. Use it, or replace it with \`_\`.`,
        confidence: 'high',
      });
      break;
    case 'syntax_error':
      suggestions.push({
        message: `A syntax error is reported${location}. Check for an unclosed brace, parenthesis, or string literal.`,
        confidence: 'high',
      });
      break;
    case 'test_failure':
      suggestions.push({
        message: frame
          ? `A test failed${location}; inspect the assertion at that location.`
          : 'A test failed; re-run with the failing test name to see its output.',
        confidence: 'high',
      });
      break;
    case 'build_failed':
      suggestions.push({
        message:
          'The Go build failed before running tests. Re-run go build or go test with -json to get located errors.',
        confidence: 'medium',
      });
      break;
    case 'compile_error':
      suggestions.push({
        message: frame
          ? `Start at the first project error${location}.`
          : 'No project frame was found; inspect the raw output.',
        confidence: 'low',
      });
      break;
    default:
      suggestions.push({
        message:
          'The output did not match a known Go error pattern. Re-run go test -json or go vet and pass the bounded output.',
        confidence: 'low',
      });
  }
  return suggestions;
}

function kindForTestFailure(lines: string[]): Candidate | undefined {
  let failTestName: string | undefined;
  let failLine: string | undefined;
  for (const line of lines) {
    const match = line.match(/^\s*--- FAIL:\s*(\S+)/);
    if (match) {
      failTestName = match[1];
      failLine = line.trim();
      break;
    }
  }
  const panicMatch = lines
    .map((line) => line.match(/^\s*panic:\s*(.+)$/))
    .find((match): match is RegExpMatchArray => match !== null);
  if (!failTestName && !panicMatch) return undefined;

  const located = lines
    .map((line) => parseLocation(line))
    .filter((entry): entry is NonNullable<typeof entry> => entry !== undefined)
    .find(
      (entry) => !/^--- (?:FAIL|PASS|SKIP):/.test(entry.message) && !entry.file.startsWith('---'),
    );

  if (failTestName) {
    const message = located?.message ?? failLine ?? `Test ${failTestName} failed`;
    return {
      kind: 'test_failure',
      message,
      testName: failTestName,
      file: located?.file,
      line: located?.line,
      column: located?.column,
    };
  }
  const message = panicMatch ? `panic: ${panicMatch[1].trim()}` : 'panic';
  return {
    kind: 'test_failure',
    message,
    file: located?.file,
    line: located?.line,
    column: located?.column,
  };
}

export function diagnoseGoFailure(
  output: string,
  options: GoDiagnoseOptions = {},
): FailureDiagnosis {
  const lines = extractGoErrorLines(output);
  const frames: FailureFrame[] = [];
  for (const line of lines) {
    const located = parseLocation(line);
    if (!located) continue;
    frames.push({
      path: located.file,
      line: located.line,
      column: located.column,
      library: isLibraryFrame(located.file, options),
    });
  }

  let selected: Candidate | undefined;
  let selectedIndex = -1;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const located = parseLocation(line);
    const message = located ? located.message : line.trim();
    if (!message) continue;
    if (/^#\s/.test(message)) continue;
    const classified = classifyMessage(message);
    if (!classified) continue;
    selected = {
      ...classified,
      file: located?.file,
      line: located?.line,
      column: located?.column,
    };
    selectedIndex = index;
    break;
  }

  if (!selected) {
    selected = kindForTestFailure(lines);
  }
  if (!selected) {
    const firstLocated = lines
      .map((line) => parseLocation(line))
      .find((entry): entry is NonNullable<typeof entry> => entry !== undefined);
    if (firstLocated) {
      selected = {
        kind: 'compile_error',
        message: firstLocated.message,
        file: firstLocated.file,
        line: firstLocated.line,
        column: firstLocated.column,
      };
    }
  }
  if (!selected && /\[(?:build|setup) failed\]|^FAIL\s+\S+/m.test(output)) {
    selected = { kind: 'build_failed', message: 'The Go build failed before tests could run.' };
  }

  if (!selected) {
    return {
      kind: 'unknown',
      summary: 'The output did not contain a recognizable Go error.',
      frames,
      evidence: [],
      suggestions: suggestionsFor({ kind: 'unknown', message: '' }, undefined),
    };
  }

  const selectedFrame = selected.file
    ? {
        path: selected.file,
        line: selected.line ?? 0,
        column: selected.column,
        library: isLibraryFrame(selected.file, options),
      }
    : undefined;
  const firstUserFrame =
    selectedFrame && !selectedFrame.library
      ? selectedFrame
      : (frames.find((frame) => !frame.library) ?? undefined);
  const frame = selectedFrame ?? firstUserFrame;
  const summary =
    selected.kind === 'test_failure' && selected.testName
      ? `${selected.testName}: ${selected.message}`
      : selected.message;

  const evidence: { message: string; file?: string; line?: number }[] = [
    {
      message: selected.message,
      file: selected.file,
      line: selected.line,
    },
  ];
  if (selected.kind === 'test_failure' && selected.testName) {
    evidence.push({ message: `--- FAIL: ${selected.testName}` });
  }
  if (selectedIndex !== -1) {
    // Continuation lines such as "to add it: go get …" carry the actionable hint.
    for (let offset = 1; offset <= 2 && selectedIndex + offset < lines.length; offset += 1) {
      const next = lines[selectedIndex + offset];
      if (/^\s+\S/.test(next) && !parseLocation(next)) evidence.push({ message: next.trim() });
    }
  }

  return {
    kind: selected.kind,
    summary,
    missingModule: selected.missingModule,
    frames,
    firstUserFrame,
    evidence,
    suggestions: suggestionsFor(selected, frame),
  };
}
