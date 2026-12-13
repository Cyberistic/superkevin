export interface TextChangeInput {
  readonly startLine: number;
  readonly startCharacter: number;
  readonly endLine: number;
  readonly endCharacter: number;
  readonly rangeLength: number;
  readonly text: string;
}

export interface LineEditDiff {
  /** Exact trimmed text the user added in the current edit burst. */
  readonly addedText: string;
  /** How to undo just the user's question text without touching pre-existing content. */
  readonly cleanup: "line" | "range" | "replaceLine" | "none";
  /** What the line will look like after cleanup (empty when cleanup === "line"). */
  readonly restoredLine: string;
  /** Inclusive start column on the line when cleanup === "range". */
  readonly deleteStart?: number;
  /** Exclusive end column on the line when cleanup === "range". */
  readonly deleteEnd?: number;
}

interface LineBaseline {
  readonly uri: string;
  readonly line: number;
  readonly text: string;
}

interface ActiveBurst {
  readonly uri: string;
  readonly line: number;
  readonly baselineText: string;
  readonly createdLine: boolean;
}

const MAX_REVERSIBLE_REMOVAL = 4;

function splitLines(text: string): string[] {
  const normalized = text.includes("\r\n") ? text.split("\r\n").join("\n") : text;
  return normalized.split("\n");
}

/**
 * Pure prefix/suffix diff between a line's pre-burst baseline and its current text.
 * Never guesses with keyword regexes: restores only the exact span typed in this burst.
 */
export function diffLineEdit(
  baseline: string,
  current: string,
  createdLine: boolean,
): LineEditDiff | undefined {
  if (createdLine || baseline.trim().length === 0) {
    const trimmed = current.trim();
    if (trimmed.length === 0) {
      return undefined;
    }
    return {
      addedText: trimmed,
      cleanup: "line",
      restoredLine: "",
    };
  }

  if (current === baseline) {
    return undefined;
  }

  let prefixLen = 0;
  const minLen = Math.min(baseline.length, current.length);
  while (prefixLen < minLen && baseline[prefixLen] === current[prefixLen]) {
    prefixLen += 1;
  }

  let suffixLen = 0;
  const maxSuffix = minLen - prefixLen;
  while (
    suffixLen < maxSuffix &&
    baseline[baseline.length - 1 - suffixLen] === current[current.length - 1 - suffixLen]
  ) {
    suffixLen += 1;
  }

  const removed = baseline.slice(prefixLen, baseline.length - suffixLen);
  const inserted = current.slice(prefixLen, current.length - suffixLen);
  const trimmedAdded = inserted.trim();
  if (trimmedAdded.length === 0) {
    return undefined;
  }

  if (removed.length === 0) {
    return {
      addedText: trimmedAdded,
      cleanup: "range",
      restoredLine: baseline,
      deleteStart: prefixLen,
      deleteEnd: current.length - suffixLen,
    };
  }

  if (removed.length <= MAX_REVERSIBLE_REMOVAL && trimmedAdded.length > removed.length) {
    return {
      addedText: trimmedAdded,
      cleanup: "replaceLine",
      restoredLine: baseline,
    };
  }

  return {
    addedText: trimmedAdded,
    cleanup: "none",
    restoredLine: current,
  };
}

/**
 * Tracks the pre-edit baseline of the active line across a typing burst so Superkevin knows
 * the exact text the user just typed—for both Kev context and lossless cleanup.
 */
export class EditBurstTracker {
  private cursorBaseline: LineBaseline | undefined;
  private activeBurst: ActiveBurst | undefined;

  public onCursorLine(uri: string, line: number, lineText: string): void {
    if (this.activeBurst && this.activeBurst.uri === uri && this.activeBurst.line === line) {
      return;
    }
    this.activeBurst = undefined;
    this.cursorBaseline = { uri, line, text: lineText };
  }

  public onDocumentChanged(
    uri: string,
    changes: readonly TextChangeInput[],
    getLineText: (line: number) => string | undefined,
  ): void {
    if (changes.length !== 1) {
      this.activeBurst = undefined;
      this.cursorBaseline = undefined;
      return;
    }

    const change = changes[0];
    if (!change) {
      return;
    }
    const parts = splitLines(change.text);

    if (parts.length > 2) {
      this.activeBurst = undefined;
      this.cursorBaseline = undefined;
      return;
    }

    if (parts.length === 2) {
      if (change.startLine !== change.endLine) {
        this.activeBurst = undefined;
        this.cursorBaseline = undefined;
        return;
      }
      const beforeNewline = parts[0] ?? "";
      const afterNewline = parts[1] ?? "";
      const nextLine = change.startLine + 1;
      if (getLineText(nextLine) === afterNewline) {
        this.activeBurst = { uri, line: nextLine, baselineText: "", createdLine: true };
        this.cursorBaseline = { uri, line: nextLine, text: "" };
        return;
      }
      if (
        change.startCharacter === 0 &&
        change.rangeLength === 0 &&
        getLineText(change.startLine) === beforeNewline
      ) {
        this.activeBurst = { uri, line: change.startLine, baselineText: "", createdLine: true };
        this.cursorBaseline = { uri, line: change.startLine, text: "" };
        return;
      }
      this.activeBurst = undefined;
      this.cursorBaseline = undefined;
      return;
    }

    if (change.startLine !== change.endLine) {
      this.activeBurst = undefined;
      this.cursorBaseline = undefined;
      return;
    }

    const line = change.startLine;
    const postLine = getLineText(line);
    if (postLine === undefined) {
      this.activeBurst = undefined;
      return;
    }

    if (this.activeBurst && this.activeBurst.uri === uri && this.activeBurst.line === line) {
      return;
    }

    let baselineText: string | undefined;
    if (
      this.cursorBaseline &&
      this.cursorBaseline.uri === uri &&
      this.cursorBaseline.line === line
    ) {
      baselineText = this.cursorBaseline.text;
    } else if (change.rangeLength === 0) {
      baselineText =
        postLine.slice(0, change.startCharacter) +
        postLine.slice(change.startCharacter + change.text.length);
    }

    if (baselineText === undefined) {
      this.activeBurst = undefined;
      return;
    }

    this.activeBurst = { uri, line, baselineText, createdLine: false };
  }

  public diff(uri: string, line: number, currentLine: string): LineEditDiff | undefined {
    if (!this.activeBurst || this.activeBurst.uri !== uri || this.activeBurst.line !== line) {
      return undefined;
    }
    return diffLineEdit(this.activeBurst.baselineText, currentLine, this.activeBurst.createdLine);
  }

  /**
   * When Kev says "none" on a brand-new line (e.g. finished prose or code), commit that text as the
   * new baseline so an immediately following inline question diffs cleanly against it.
   * When editing an existing line, keep the original baseline in case the user paused mid-phrase.
   */
  public onDecisionNone(uri: string, line: number, currentLine: string): void {
    if (!this.activeBurst || this.activeBurst.uri !== uri || this.activeBurst.line !== line) {
      return;
    }
    if (this.activeBurst.createdLine || this.activeBurst.baselineText.trim().length === 0) {
      this.commitLine(uri, line, currentLine);
    }
  }

  public commitLine(uri: string, line: number, lineText: string): void {
    this.activeBurst = undefined;
    this.cursorBaseline = { uri, line, text: lineText };
  }

  public clear(): void {
    this.activeBurst = undefined;
    this.cursorBaseline = undefined;
  }
}
