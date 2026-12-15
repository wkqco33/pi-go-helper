/**
 * Strip ANSI escape sequences from tool output.
 *
 * CI environments can force colour in test and vet output. Every line-oriented
 * parse has to run on the stripped text, otherwise results depend on the
 * environment instead of the code.
 */
const ANSI_PATTERN =
  /[\u001B\u009B][[\]()#;?]*(?:(?:(?:[a-zA-Z\d]*(?:;[-a-zA-Z\d/#&.:=?%@~_]*)*)?\u0007)|(?:(?:\d{1,4}(?:;\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]))/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, '');
}
