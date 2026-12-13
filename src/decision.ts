import type { ResultMessage } from "./protocol";

export type RequestKind = "none" | "autocomplete" | "question" | "agent";
export type TriggerKind = Exclude<RequestKind, "none">;

export interface ClassifyOptions {
  readonly isComment?: boolean;
}

// Calibrated on eval/cases.json against jaredpalmer/kev-0.8b.
const NONE_AUTOCOMPLETE_OFFSET = 0.035;
const NONE_CHAT_OFFSET = 0.05;
const AGENT_TASK_THRESHOLD = 0.5;
const SOFT_AGENT_TASK_THRESHOLD = 0.43;
const SOFT_AGENT_MODE_THRESHOLD = 0.49;
const BACKGROUND_QUESTION_THRESHOLD = 0.5;
const FOLLOWUP_CHAT_PROBABILITY = 0.34;
const FOLLOWUP_QUESTION_TIE_MARGIN = 0.03;

// Code comments are heavily disfavored: an action must beat "none" by a large margin (or hit a
// very high direct probability) so normal notes, TODOs, section headers, and inline comments stay quiet.
const COMMENT_NONE_PENALTY = 0.14;
const COMMENT_DIRECT_THRESHOLD = 0.72;

const CODE_COMMENT_PREFIXES = ["//", "/*", "*", "#", "--", ";", "<!--"] as const;
const INLINE_COMMENT_DELIMITERS = ["//", "/*", "#", "--"] as const;
const PROSE_LANGUAGES = new Set([
  "markdown",
  "plaintext",
  "restructuredtext",
  "asciidoc",
  "latex",
]);

function startsWithCommentDelimiter(text: string): boolean {
  const trimmed = text.trim();
  return CODE_COMMENT_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

function hasInlineCommentDelimiter(line: string): boolean {
  for (const delim of INLINE_COMMENT_DELIMITERS) {
    let idx = line.indexOf(delim);
    while (idx > 0) {
      const prev = line[idx - 1];
      if (prev === " " || prev === "\t") {
        return true;
      }
      idx = line.indexOf(delim, idx + delim.length);
    }
  }
  return false;
}

/**
 * Pure syntax check (no natural-language regexes) for whether the current line or recently added
 * text in a code file is a code comment. Prose/Markdown files are excluded so `# Heading` isn't
 * treated as a code comment.
 */
export function isCodeComment(
  languageId: string,
  currentLine: string,
  addedText?: string,
): boolean {
  if (PROSE_LANGUAGES.has(languageId)) {
    return false;
  }
  if (startsWithCommentDelimiter(currentLine)) {
    return true;
  }
  if (addedText !== undefined) {
    return startsWithCommentDelimiter(addedText);
  }
  return hasInlineCommentDelimiter(currentLine);
}

export function classifyRequest(
  result: ResultMessage,
  previousKind: TriggerKind | undefined,
  options?: ClassifyOptions,
): RequestKind {
  const { none, autocomplete, chat } = result.action.probabilities;

  if (options?.isComment) {
    const commentBar = none + COMMENT_NONE_PENALTY;
    if (result.agentTask >= COMMENT_DIRECT_THRESHOLD) {
      return "agent";
    }
    if (chat >= autocomplete && chat > commentBar) {
      return result.chatMode.choice === "agent" ? "agent" : "question";
    }
    if (autocomplete > chat && autocomplete > commentBar) {
      return "autocomplete";
    }
    if (result.backgroundQuestion >= COMMENT_DIRECT_THRESHOLD) {
      return "question";
    }
    return "none";
  }

  const isOverriding = result.overridePreviousRequest?.choice === "override";

  if (result.agentTask >= AGENT_TASK_THRESHOLD) {
    return "agent";
  }
  if (
    previousKind === "agent" &&
    isOverriding &&
    result.chatMode.choice === "agent" &&
    (result.agentTask >= SOFT_AGENT_TASK_THRESHOLD ||
      (chat >= FOLLOWUP_CHAT_PROBABILITY && chat > autocomplete))
  ) {
    return "agent";
  }
  if (
    previousKind === "question" &&
    isOverriding &&
    result.chatMode.choice === "ask" &&
    chat > none - NONE_CHAT_OFFSET &&
    chat >= autocomplete - FOLLOWUP_QUESTION_TIE_MARGIN
  ) {
    return "question";
  }

  if (chat >= autocomplete && chat > none - NONE_CHAT_OFFSET) {
    return result.chatMode.choice === "agent" ? "agent" : "question";
  }
  if (autocomplete > chat && autocomplete > none - NONE_AUTOCOMPLETE_OFFSET) {
    return "autocomplete";
  }
  if (
    result.agentTask >= SOFT_AGENT_TASK_THRESHOLD &&
    result.chatMode.probabilities.agent >= SOFT_AGENT_MODE_THRESHOLD &&
    chat >= autocomplete &&
    none < 0.48
  ) {
    return "agent";
  }
  if (result.backgroundQuestion >= BACKGROUND_QUESTION_THRESHOLD) {
    return "question";
  }
  if (
    previousKind === "question" &&
    isOverriding &&
    chat >= FOLLOWUP_CHAT_PROBABILITY &&
    chat > autocomplete
  ) {
    return "question";
  }
  return "none";
}

export function shouldReusePrevious(
  result: ResultMessage,
  previousKind: TriggerKind,
  currentKind: TriggerKind,
): boolean {
  return previousKind === currentKind && result.overridePreviousRequest?.choice === "reuse";
}
