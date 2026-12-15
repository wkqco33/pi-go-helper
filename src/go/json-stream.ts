/**
 * Parser for the concatenated JSON objects `go list -json` prints.
 *
 * `JSON.parse` alone only accepts one document, and `go list -json` prints one
 * object per package with no surrounding array. The scanner tracks string and
 * brace nesting so an object cut off by a truncated read is reported instead of
 * being mistaken for a complete listing.
 */
export interface JsonStreamParse {
  objects: unknown[];
  /** Complete objects whose JSON body could not be parsed. */
  parseErrors: number;
  /** True when the stream ended inside a JSON object or string. */
  unclosed: boolean;
}

export function parseJsonStreamDetailed(text: string): JsonStreamParse {
  const objects: unknown[] = [];
  let parseErrors = 0;
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') {
      inString = true;
      continue;
    }
    if (character === '{') {
      if (depth === 0) start = index;
      depth += 1;
    } else if (character === '}' && depth > 0) {
      depth -= 1;
      if (depth === 0 && start !== -1) {
        try {
          objects.push(JSON.parse(text.slice(start, index + 1)));
        } catch {
          parseErrors += 1;
        }
        start = -1;
      }
    }
  }
  const unclosed = depth > 0 || inString;
  return { objects, parseErrors, unclosed };
}

/** Convenience wrapper for callers that only need the parsed objects. */
export function parseJsonStream(text: string): unknown[] {
  return parseJsonStreamDetailed(text).objects;
}
