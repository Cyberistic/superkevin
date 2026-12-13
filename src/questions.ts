import type { LineEditDiff } from "./editBurst";
import { clipContext, type EditorContext } from "./prompt";

export interface InlineQuestion {
  readonly question: string;
  readonly restoredLine: string;
  readonly cleanup: "line" | "range" | "replaceLine" | "none";
  readonly deleteStart?: number;
  readonly deleteEnd?: number;
}

const COMMENT_PREFIXES = ["//", "--", "#", ";"] as const;

export function stripCommentPrefix(text: string): string {
  const trimmed = text.trim();
  for (const prefix of COMMENT_PREFIXES) {
    if (trimmed.startsWith(prefix)) {
      return trimmed.slice(prefix.length).trim();
    }
  }
  return trimmed;
}

export function isCommentOnlyLine(line: string): boolean {
  const trimmed = line.trim();
  return COMMENT_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

/**
 * Resolve the question text and cleanup edit using the exact edit-burst diff when available.
 * Never guesses arbitrary deletion ranges with keyword regexes.
 */
export function resolveInlineQuestion(
  line: string,
  replaceWholeLine: boolean,
  editDiff?: LineEditDiff,
): InlineQuestion {
  if (editDiff) {
    const question = stripCommentPrefix(editDiff.addedText) || editDiff.addedText;
    return {
      question,
      restoredLine: editDiff.restoredLine,
      cleanup: editDiff.cleanup,
      ...(editDiff.deleteStart !== undefined ? { deleteStart: editDiff.deleteStart } : {}),
      ...(editDiff.deleteEnd !== undefined ? { deleteEnd: editDiff.deleteEnd } : {}),
    };
  }

  if (replaceWholeLine || isCommentOnlyLine(line)) {
    const trimmed = line.trim();
    return {
      question: stripCommentPrefix(trimmed) || trimmed,
      restoredLine: "",
      cleanup: "line",
    };
  }

  return {
    question: line.trim(),
    restoredLine: line,
    cleanup: "none",
  };
}

export function buildChatQuery(
  context: EditorContext,
  inlineQuestion: InlineQuestion,
  contextChars: number,
): string {
  const clipped = clipContext(context.before, context.after, contextChars);
  return [
    "Answer the user's inline question about this file in Ask mode. Do not edit files or generate unrelated content.",
    "",
    `Question: ${inlineQuestion.question}`,
    `File: ${context.fileName} (${context.languageId})`,
    "",
    "Content before the current line:",
    clipped.before || "(none)",
    "",
    "Current line (with the inline question removed):",
    inlineQuestion.restoredLine || "(the question occupied the whole line)",
    "",
    "Content after the current line:",
    clipped.after || "(none)",
  ].join("\n");
}

export function buildAgentQuery(
  context: EditorContext,
  inlineTask: InlineQuestion,
  contextChars: number,
): string {
  const clipped = clipContext(context.before, context.after, contextChars);
  return [
    "Perform the user's editing/refactoring task on this file in Agent mode.",
    "",
    `Task: ${inlineTask.question}`,
    `File: ${context.fileName} (${context.languageId}), line ${context.line + 1}`,
    "",
    "Content before the current line:",
    clipped.before || "(none)",
    "",
    "Current line (with the inline task instruction removed):",
    inlineTask.restoredLine || "(the task instruction occupied the whole line)",
    "",
    "Content after the current line:",
    clipped.after || "(none)",
  ].join("\n");
}
