export interface EditorContext {
  readonly fileName: string;
  readonly languageId: string;
  readonly line: number;
  readonly column: number;
  readonly before: string;
  readonly currentLine: string;
  readonly after: string;
}

export interface ClippedContext {
  readonly before: string;
  readonly after: string;
}

export interface RequestHistory {
  readonly kind: "autocomplete" | "question" | "agent";
  readonly context: EditorContext;
}

/** Keep most of the budget before the cursor while retaining a little following code. */
export function clipContext(before: string, after: string, limit: number): ClippedContext {
  if (before.length + after.length <= limit) {
    return { before, after };
  }

  const afterLength = Math.min(after.length, Math.floor(limit / 4));
  const beforeLength = limit - afterLength;
  return {
    before: before.slice(-beforeLength),
    after: after.slice(0, afterLength),
  };
}

function renderContext(context: EditorContext, contextChars: number): Record<string, unknown> {
  const clipped = clipContext(context.before, context.after, contextChars);
  return {
    file: { name: context.fileName, language: context.languageId },
    codeBeforeCurrentLine: clipped.before,
    currentLine: context.currentLine,
    codeAfterCurrentLine: clipped.after,
  };
}

export function buildState(
  context: EditorContext,
  contextChars: number,
  previousRequest?: RequestHistory,
): Record<string, unknown> {
  // When comparing requests, split the same total editor-character budget between them.
  const budget = previousRequest ? Math.floor(contextChars / 2) : contextChars;
  return {
    ...renderContext(context, budget),
    ...(previousRequest
      ? {
          previousRequest: {
            kind: previousRequest.kind,
            ...renderContext(previousRequest.context, contextChars - budget),
          },
        }
      : {}),
  };
}
