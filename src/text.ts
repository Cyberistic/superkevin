export function indentationOf(line: string): string {
  return /^[\t ]*/.exec(line)?.[0] ?? "";
}

/** Find the unchanged instruction near its original position; never delete an uncertain match. */
export function findInstructionLine(
  lines: readonly string[],
  originalLine: number,
  instruction: string,
  radius = 2,
): number | undefined {
  const start = Math.max(0, originalLine - radius);
  const end = Math.min(lines.length - 1, originalLine + radius);
  for (let line = start; line <= end; line += 1) {
    if (lines[line] === instruction) {
      return line;
    }
  }
  return undefined;
}
