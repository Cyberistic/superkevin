import { basename, dirname, isAbsolute, resolve } from "node:path";
import * as vscode from "vscode";
import {
  ConversationStore,
  localChatSessionUriString,
  type ConversationEntry,
} from "./conversations";
import { classifyRequest, isCodeComment, shouldReusePrevious } from "./decision";
import { EditBurstTracker, type LineEditDiff, type TextChangeInput } from "./editBurst";
import { buildState, type EditorContext, type RequestHistory } from "./prompt";
import {
  buildAgentQuery,
  buildChatQuery,
  resolveInlineQuestion,
  type InlineQuestion,
} from "./questions";
import {
  buildRouteRequest,
  chooseConversation,
  type ConversationRouteDecision,
} from "./routing";
import { findInstructionLine, indentationOf } from "./text";
import { TinykevClient } from "./tinykevClient";
import { expandTracePath, TraceLogger } from "./traceLog";

const ACCEPT_INLINE_SUGGESTION = "editor.action.inlineSuggest.accept";
const HIDE_INLINE_SUGGESTION = "editor.action.inlineSuggest.hide";
const TRIGGER_INLINE_SUGGESTION = "editor.action.inlineSuggest.trigger";
const OPEN_CHAT = "workbench.action.chat.open";
const NEW_CHAT = "workbench.action.chat.newChat";
const STEER_WITH_MESSAGE = "workbench.action.chat.steerWithMessage";
const FOCUS_ACTIVE_EDITOR = "workbench.action.focusActiveEditorGroup";
const UNDO_FEEDBACK_WINDOW_MS = 15000;

type DecisionTrigger = "auto" | "manual";

interface EditorSnapshot {
  readonly editor: vscode.TextEditor;
  readonly uri: string;
  readonly version: number;
  readonly position: vscode.Position;
  readonly line: number;
  readonly lineText: string;
  readonly editDiff: LineEditDiff | undefined;
  readonly context: EditorContext;
}

interface PendingReplacement {
  readonly uri: string;
  readonly instructionLine: number;
  readonly instructionText: string;
  readonly cursor: vscode.Position;
}

interface PreviousRequest extends RequestHistory {
  readonly uri: string;
}

interface RecentPromptCleanup {
  readonly uri: string;
  readonly line: number;
  readonly kind: "question" | "agent";
  readonly prompt: string;
  readonly timestamp: number;
}

interface ChatDispatchResult {
  readonly cleanup: InlineQuestion["cleanup"];
  readonly route: ConversationRouteDecision;
  readonly steered: boolean;
}

function toTextChangeInputs(changes: readonly vscode.TextDocumentContentChangeEvent[]): TextChangeInput[] {
  return changes.map((change) => ({
    startLine: change.range.start.line,
    startCharacter: change.range.start.character,
    endLine: change.range.end.line,
    endCharacter: change.range.end.character,
    rangeLength: change.rangeLength,
    text: change.text,
  }));
}

class SuperkevinController implements vscode.Disposable {
  private readonly output = vscode.window.createOutputChannel("Superkevin");
  private readonly status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  private readonly bursts = new EditBurstTracker();
  private client: TinykevClient;
  private traces: TraceLogger;
  private conversations: ConversationStore;
  private timer: NodeJS.Timeout | undefined;
  private sequence = 0;
  private pendingReplacement: PendingReplacement | undefined;
  private previousRequest: PreviousRequest | undefined;
  private recentPromptCleanup: RecentPromptCleanup | undefined;
  private activeEditorUri: string | undefined;
  private activeChatId: string | undefined;
  private internalEdits = 0;
  private accepting = false;
  private deciding = false;
  private queuedTrigger: DecisionTrigger | undefined;
  private disposed = false;
  private readonly ignoredVersions = new Map<string, number>();

  public constructor(private readonly extension: vscode.ExtensionContext) {
    const active = vscode.window.activeTextEditor;
    if (active) {
      this.activeEditorUri = active.document.uri.toString();
      this.recordCursorBaseline(active);
    }
    this.status.command = "superkevin.decide";
    this.status.show();
    this.setStatus("$(sparkle) tinykev: idle", "Click to ask tinykev what action to take now.");
    this.traces = this.createTraceLogger();
    this.conversations = this.createConversationStore();
    this.client = this.createClient();
  }

  public dispose(): void {
    this.disposed = true;
    this.queuedTrigger = undefined;
    this.sequence += 1;
    if (this.timer) {
      clearTimeout(this.timer);
    }
    this.bursts.clear();
    this.conversations.dispose();
    this.client.dispose();
    this.status.dispose();
    this.output.dispose();
    void vscode.commands.executeCommand("setContext", "superkevin.replacing", false);
  }

  public onConfigurationChanged(): void {
    this.sequence += 1;
    this.clearTimer();
    this.clearReplacement();
    this.previousRequest = undefined;
    this.bursts.clear();
    if (vscode.window.activeTextEditor) {
      this.recordCursorBaseline(vscode.window.activeTextEditor);
    }
    this.traces = this.createTraceLogger();
    this.conversations.dispose();
    this.conversations = this.createConversationStore();
    this.client.dispose();
    this.client = this.createClient();
    this.setStatus("$(sparkle) tinykev: idle", "Settings applied. tinykev will start on the next decision.");
  }

  public restart(): void {
    this.onConfigurationChanged();
    void vscode.window.showInformationMessage("tinykev will restart on the next Superkevin decision.");
  }

  public onActiveEditorChanged(editor: vscode.TextEditor | undefined): void {
    this.clearTimer();
    this.clearReplacement();
    if (!editor) {
      return;
    }
    const uri = editor.document.uri.toString();
    this.recordCursorBaseline(editor);
    if (uri === this.activeEditorUri) {
      return;
    }
    this.activeEditorUri = uri;
    this.sequence += 1;
    this.previousRequest = undefined;
    this.setStatus("$(sparkle) tinykev: idle", "Click to ask tinykev what action to take now.");
  }

  public onDocumentChanged(event: vscode.TextDocumentChangeEvent): void {
    if (this.internalEdits > 0 || this.accepting || event.contentChanges.length === 0) {
      return;
    }
    const uri = event.document.uri.toString();
    if (this.ignoredVersions.has(uri)) {
      const ignored = this.ignoredVersions.get(uri);
      this.ignoredVersions.delete(uri);
      if (ignored === event.document.version) {
        return;
      }
    }
    if (vscode.window.activeTextEditor?.document !== event.document) {
      return;
    }

    this.clearReplacement();
    this.clearTimer();

    // Never re-trigger on Undo/Redo (prevents an infinite loop when undoing a Kev cleanup).
    if (
      event.reason === vscode.TextDocumentChangeReason.Undo ||
      event.reason === vscode.TextDocumentChangeReason.Redo
    ) {
      this.bursts.clear();
      const recent = this.recentPromptCleanup;
      if (
        event.reason === vscode.TextDocumentChangeReason.Undo &&
        recent &&
        recent.uri === uri &&
        Date.now() - recent.timestamp <= UNDO_FEEDBACK_WINDOW_MS
      ) {
        this.traces.record({
          event: "outcome",
          outcome: "undone",
          uri,
          line: recent.line,
          kind: recent.kind,
          prompt: recent.prompt,
        });
        this.recentPromptCleanup = undefined;
      }
      if (vscode.window.activeTextEditor) {
        this.recordCursorBaseline(vscode.window.activeTextEditor);
      }
      return;
    }

    this.bursts.onDocumentChanged(uri, toTextChangeInputs(event.contentChanges), (line) =>
      line >= 0 && line < event.document.lineCount ? event.document.lineAt(line).text : undefined,
    );

    if (!this.isEnabled(event.document.uri) || !this.isAutomatic(event.document.uri)) {
      return;
    }
    const delay = vscode.workspace
      .getConfiguration("superkevin", event.document.uri)
      .get<number>("debounceMs", 450);
    this.timer = setTimeout(() => {
      void this.decide("auto");
    }, delay);
  }

  public onSelectionChanged(event: vscode.TextEditorSelectionChangeEvent): void {
    if (this.internalEdits === 0 && !this.accepting && event.textEditor === vscode.window.activeTextEditor) {
      this.recordCursorBaseline(event.textEditor);
    }

    const pending = this.pendingReplacement;
    if (
      !pending ||
      this.internalEdits > 0 ||
      this.accepting ||
      event.textEditor.document.uri.toString() !== pending.uri
    ) {
      return;
    }
    if (!event.selections.some((selection) => selection.active.isEqual(pending.cursor))) {
      this.clearReplacement();
    }
  }

  public async decide(trigger: DecisionTrigger = "manual"): Promise<void> {
    if (this.disposed) {
      return;
    }
    if (this.deciding) {
      // Coalesce keystrokes that arrived during inference into one fresh decision afterwards.
      this.queuedTrigger = this.queuedTrigger === "manual" || trigger === "manual" ? "manual" : "auto";
      return;
    }

    this.deciding = true;
    try {
      await this.performDecision(trigger);
    } finally {
      this.deciding = false;
      if (this.queuedTrigger && !this.disposed) {
        const nextTrigger = this.queuedTrigger;
        this.queuedTrigger = undefined;
        void this.decide(nextTrigger);
      }
    }
  }

  private async performDecision(trigger: DecisionTrigger): Promise<void> {
    this.clearTimer();
    const editor = vscode.window.activeTextEditor;
    if (!editor || !this.isSupportedEditor(editor) || !this.isEnabled(editor.document.uri)) {
      this.setStatus("$(circle-slash) tinykev: off", "Open a writable file and enable Superkevin to make a decision.");
      return;
    }

    const snapshot = this.capture(editor);
    this.activeEditorUri = snapshot.uri;
    const previousRequest =
      this.previousRequest?.uri === snapshot.uri ? this.previousRequest : undefined;
    const requestSequence = ++this.sequence;
    const config = vscode.workspace.getConfiguration("superkevin", editor.document.uri);
    const keepWarm = config.get<boolean>("keepWarm", true);
    const routeConversations = config.get<boolean>("routeConversations", true);
    const client = this.client;
    this.clearReplacement();
    if (client.isReady()) {
      this.setStatus("$(sync~spin) tinykev: thinking", "tinykev is reading the local editor context…");
    } else {
      this.setStatus("$(sync~spin) tinykev: loading", "Loading the local tinykev model (first run takes ~20s)…");
    }

    let settled = false;
    try {
      const contextChars = config.get<number>("contextChars", 4000);
      const state = buildState(snapshot.context, contextChars, previousRequest);
      const result = await client.decide(state);
      if (requestSequence !== this.sequence || !this.isCurrent(snapshot)) {
        this.traces.record({
          event: "stale",
          trigger,
          reason: requestSequence !== this.sequence ? "superseded" : "editorChanged",
          uri: snapshot.uri,
          line: snapshot.line,
        });
        return;
      }

      const threshold = config.get<number>("threshold", 0.38);
      const commentLine = isCodeComment(
        snapshot.context.languageId,
        snapshot.lineText,
        snapshot.editDiff?.addedText,
      );
      const kind = classifyRequest(result, previousRequest?.kind, { isComment: commentLine });
      const reused =
        kind !== "none" && previousRequest !== undefined
          ? shouldReusePrevious(result, previousRequest.kind, kind)
          : false;
      const details = [
        `Action: ${result.action.choice} (${Math.round(result.action.confidence * 100)}% confidence).`,
        `Chat mode: ${result.chatMode.choice} (${Math.round(result.chatMode.probabilities.agent * 100)}% agent).`,
        `Direct autocomplete probability: ${Math.round(result.autocomplete * 100)}%.`,
        `Background-question probability: ${Math.round(result.backgroundQuestion * 100)}%.`,
        `Agent-task probability: ${Math.round(result.agentTask * 100)}%.`,
        `Replace-line probability: ${Math.round(result.replaceCurrentLine * 100)}%.`,
        ...(commentLine ? ["Code comment detected (higher trigger confidence bar applied)."] : []),
        ...(result.overridePreviousRequest === undefined
          ? []
          : [
              `Previous request: ${result.overridePreviousRequest.choice} (${Math.round(result.overridePreviousRequest.overrideProbability * 100)}% override probability).`,
            ]),
        ...(snapshot.editDiff ? [`Edit burst added: ${snapshot.editDiff.addedText}`] : []),
        `Context: ${result.stateTokens} tokens.`,
        `Model process: ${keepWarm ? "kept warm" : "unloaded after this decision"}.`,
        "Click to decide again.",
      ].join("\n");

      if (kind === "none") {
        this.previousRequest = undefined;
        this.bursts.onDecisionNone(snapshot.uri, snapshot.line, snapshot.lineText);
        this.setStatus("$(circle-slash) tinykev: no", details);
        settled = true;
        this.traces.record({
          event: "decision",
          trigger,
          state,
          result,
          kind,
          reused: false,
          editDiff: snapshot.editDiff,
        });
        return;
      }
      if (reused && previousRequest) {
        this.setStatus(
          "$(history) tinykev: previous",
          `tinykev decided the previous ${previousRequest.kind} request is still good enough; no new trigger was sent.\n\n${details}`,
        );
        settled = true;
        this.traces.record({
          event: "decision",
          trigger,
          state,
          result,
          kind,
          reused: true,
          editDiff: snapshot.editDiff,
        });
        return;
      }

      let dispatch: ChatDispatchResult | undefined;
      if (kind === "question" || kind === "agent") {
        const icon = kind === "agent" ? "$(hubot)" : "$(comment-discussion)";
        this.setStatus(`${icon} tinykev: ${kind === "agent" ? "routing agent" : "asking"}`, details);
        dispatch = await this.triggerChatAction(
          client,
          snapshot,
          kind,
          result.replaceCurrentLine >= threshold,
          contextChars,
          routeConversations,
          requestSequence,
        );
        if (!dispatch) {
          return;
        }
        const routeLabel =
          dispatch.route.target === "new"
            ? "new"
            : dispatch.steered
              ? "steered"
              : "continued";
        const routeNote =
          dispatch.route.target === "new"
            ? "Started a new VS Code Chat conversation."
            : `${dispatch.steered ? "Steered" : "Continued"} conversation: "${dispatch.route.conversation.title}".`;
        const cleanupNote =
          dispatch.cleanup === "none"
            ? "Line was kept intact because no safe removal span was known."
            : "Removed the inline prompt text.";
        this.setStatus(
          `${icon} tinykev: ${kind === "agent" ? "agent" : "asked"} (${routeLabel})`,
          `${routeNote} ${cleanupNote}\n\n${details}`,
        );
        settled = true;
      } else {
        this.setStatus("$(sparkle) tinykev: yes", details);
        settled = true;
        if (result.replaceCurrentLine >= threshold && this.canReplace(snapshot)) {
          await this.triggerReplacement(snapshot);
        } else {
          await vscode.commands.executeCommand(TRIGGER_INLINE_SUGGESTION);
        }
      }

      this.previousRequest = { uri: snapshot.uri, kind, context: snapshot.context };
      this.traces.record({
        event: "decision",
        trigger,
        state,
        result,
        kind,
        reused: false,
        cleanup: dispatch?.cleanup,
        route: dispatch?.route
          ? dispatch.route.target === "new"
            ? { target: "new", probability: dispatch.route.probability }
            : {
                target: "existing",
                conversationId: dispatch.route.conversation.id,
                title: dispatch.route.conversation.title,
                steered: dispatch.steered,
                probability: dispatch.route.probability,
              }
          : undefined,
        editDiff: snapshot.editDiff,
      });
    } catch (error) {
      this.traces.record({
        event: "error",
        trigger,
        message: error instanceof Error ? error.message : String(error),
        uri: snapshot.uri,
        line: snapshot.line,
      });
      if (requestSequence === this.sequence) {
        this.showError(error);
        settled = true;
      }
    } finally {
      if (!settled && !this.disposed && requestSequence === this.sequence && !this.queuedTrigger) {
        this.setStatus("$(sparkle) tinykev: idle", "Editor changed during inference. Click to decide again.");
      }
      if (!keepWarm && this.client === client) {
        client.dispose();
        if (!this.disposed) {
          this.client = this.createClient();
        }
      }
    }
  }

  public async accept(): Promise<void> {
    const pending = this.pendingReplacement;
    if (!pending) {
      await vscode.commands.executeCommand(ACCEPT_INLINE_SUGGESTION);
      return;
    }
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.uri.toString() !== pending.uri) {
      this.clearReplacement();
      return;
    }

    const versionBeforeAccept = editor.document.version;
    this.accepting = true;
    try {
      await vscode.commands.executeCommand(ACCEPT_INLINE_SUGGESTION);
      if (editor.document.version !== versionBeforeAccept) {
        await this.deleteInstruction(editor, pending);
        this.setStatus("$(check) tinykev: inserted", "Copilot's suggestion was accepted and the instruction line was removed.");
        this.traces.record({
          event: "outcome",
          outcome: "accepted",
          uri: pending.uri,
          line: pending.instructionLine,
          instruction: pending.instructionText,
        });
      }
    } catch (error) {
      this.showError(error);
    } finally {
      this.accepting = false;
      this.previousRequest = undefined;
      this.bursts.clear();
      this.recordCursorBaseline(editor);
      this.clearReplacement();
    }
  }

  public async cancel(): Promise<void> {
    const pending = this.pendingReplacement;
    await vscode.commands.executeCommand(HIDE_INLINE_SUGGESTION);
    this.previousRequest = undefined;
    this.clearReplacement();
    this.setStatus("$(circle-slash) tinykev: kept", "Suggestion dismissed. The instruction line was kept.");
    if (pending) {
      this.traces.record({
        event: "outcome",
        outcome: "cancelled",
        uri: pending.uri,
        line: pending.instructionLine,
        instruction: pending.instructionText,
      });
    }
  }

  private createClient(): TinykevClient {
    const config = vscode.workspace.getConfiguration("superkevin");
    const configuredPath = config.get<string>("tinykevPath", "../tinykev");
    const tinykevPath = isAbsolute(configuredPath)
      ? configuredPath
      : resolve(this.extension.extensionPath, configuredPath);
    return new TinykevClient(
      {
        pythonPath: config.get<string>("pythonPath", "python3"),
        bridgePath: this.extension.asAbsolutePath("bridge/tinykev_bridge.py"),
        tinykevPath,
        model: config.get<string>("model", "jaredpalmer/kev-0.8b"),
        maxContext: config.get<number>("maxContext", 2048),
        requestTimeoutMs: config.get<number>("requestTimeoutMs", 30000),
      },
      {
        log: (message) => {
          if (message) {
            this.output.appendLine(message);
          }
        },
        ready: () => {
          if (this.deciding) {
            this.setStatus("$(sync~spin) tinykev: thinking", "tinykev is reading the local editor context…");
          }
        },
        fatal: (message) => this.showError(new Error(message)),
      },
    );
  }

  private createTraceLogger(): TraceLogger {
    const config = vscode.workspace.getConfiguration("superkevin");
    const configured = config.get<string>("tracePath", "");
    const baseDir = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? this.extension.extensionPath;
    const resolvedPath = expandTracePath(configured, baseDir);
    return new TraceLogger(resolvedPath, (message) => this.output.appendLine(message));
  }

  private createConversationStore(): ConversationStore {
    const config = vscode.workspace.getConfiguration("superkevin");
    const maxConversations = config.get<number>("maxConversations", 8);
    // extension.storageUri points to workspaceStorage/<hash>/<ext-id>; its parent holds state.vscdb.
    const workspaceStorageDir = this.extension.storageUri
      ? dirname(this.extension.storageUri.fsPath)
      : undefined;
    return new ConversationStore({
      workspaceStorageDir,
      maxConversations,
      onLog: (message) => this.output.appendLine(message),
    });
  }

  private recordCursorBaseline(editor: vscode.TextEditor): void {
    const line = editor.selection.active.line;
    if (line >= 0 && line < editor.document.lineCount) {
      this.bursts.onCursorLine(
        editor.document.uri.toString(),
        line,
        editor.document.lineAt(line).text,
      );
    }
  }

  private capture(editor: vscode.TextEditor): EditorSnapshot {
    const document = editor.document;
    const position = editor.selection.active;
    const line = document.lineAt(position.line);
    const lastLine = document.lineAt(document.lineCount - 1);
    const uri = document.uri.toString();
    return {
      editor,
      uri,
      version: document.version,
      position,
      line: position.line,
      lineText: line.text,
      editDiff: this.bursts.diff(uri, position.line, line.text),
      context: {
        fileName: basename(document.fileName),
        languageId: document.languageId,
        line: position.line,
        column: position.character,
        before: document.getText(new vscode.Range(0, 0, position.line, 0)),
        currentLine: line.text,
        after: document.getText(new vscode.Range(line.range.end, lastLine.range.end)),
      },
    };
  }

  private isCurrent(snapshot: EditorSnapshot): boolean {
    return (
      vscode.window.activeTextEditor === snapshot.editor &&
      snapshot.editor.document.uri.toString() === snapshot.uri &&
      snapshot.editor.document.version === snapshot.version &&
      snapshot.editor.selection.active.isEqual(snapshot.position)
    );
  }

  private canReplace(snapshot: EditorSnapshot): boolean {
    return (
      snapshot.editor.selection.isEmpty &&
      snapshot.position.character >= snapshot.lineText.trimEnd().length &&
      snapshot.lineText.trim().length > 0
    );
  }

  private async selectRoute(
    client: TinykevClient,
    snapshot: EditorSnapshot,
    kind: "question" | "agent",
    promptText: string,
    contextChars: number,
    routeEnabled: boolean,
  ): Promise<ConversationRouteDecision> {
    if (!routeEnabled) {
      return { target: "new", confidence: 1, probability: 1 };
    }
    const candidates = this.conversations.getConversations();
    if (candidates.length === 0) {
      return { target: "new", confidence: 1, probability: 1 };
    }
    const routeReq = buildRouteRequest(
      snapshot.context,
      kind,
      promptText,
      candidates,
      contextChars,
    );
    const routeResult = await client.route(routeReq.state, routeReq.candidates);
    return chooseConversation(routeResult, routeReq.optionMap);
  }

  private async openTargetConversation(
    decision: ConversationRouteDecision,
    mode: "ask" | "agent",
    query: string,
    attachFiles: readonly vscode.Uri[] | undefined,
  ): Promise<boolean> {
    const commonArgs = {
      query,
      mode,
      blockOnResponse: false,
      ...(attachFiles && attachFiles.length > 0 ? { attachFiles } : {}),
    };

    if (decision.target === "new") {
      try {
        await vscode.commands.executeCommand(NEW_CHAT);
      } catch {
        // Chat panel may not be open yet; OPEN_CHAT will open a fresh chat view.
      }
      await vscode.commands.executeCommand(OPEN_CHAT, {
        ...commonArgs,
        isPartialQuery: false,
        preserveInput: true,
      });
      return false;
    }

    const conv: ConversationEntry = decision.conversation;
    if (conv.sessionId && conv.sessionId !== this.activeChatId) {
      try {
        await vscode.commands.executeCommand(
          "vscode.open",
          vscode.Uri.parse(localChatSessionUriString(conv.sessionId)),
        );
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        this.output.appendLine(`Could not focus session ${conv.sessionId}; sending to active chat: ${detail}`);
      }
    }

    if (conv.status === "running") {
      await vscode.commands.executeCommand(OPEN_CHAT, {
        ...commonArgs,
        isPartialQuery: true,
      });
      await vscode.commands.executeCommand(STEER_WITH_MESSAGE);
      return true;
    }

    await vscode.commands.executeCommand(OPEN_CHAT, {
      ...commonArgs,
      isPartialQuery: false,
      preserveInput: true,
    });
    return false;
  }

  private async triggerChatAction(
    client: TinykevClient,
    snapshot: EditorSnapshot,
    kind: "question" | "agent",
    replaceWholeLine: boolean,
    contextChars: number,
    routeEnabled: boolean,
    requestSequence: number,
  ): Promise<ChatDispatchResult | undefined> {
    const inlinePrompt = resolveInlineQuestion(
      snapshot.lineText,
      replaceWholeLine,
      snapshot.editDiff,
    );
    const mode: "ask" | "agent" = kind === "agent" ? "agent" : "ask";
    const route = await this.selectRoute(
      client,
      snapshot,
      kind,
      inlinePrompt.question,
      contextChars,
      routeEnabled,
    );
    if (requestSequence !== this.sequence || !this.isCurrent(snapshot)) {
      return undefined;
    }

    const query =
      kind === "agent"
        ? buildAgentQuery(snapshot.context, inlinePrompt, contextChars)
        : buildChatQuery(snapshot.context, inlinePrompt, contextChars);
    const attachFiles =
      kind === "agent" && snapshot.editor.document.uri.scheme === "file"
        ? [snapshot.editor.document.uri]
        : undefined;

    const steered = await this.openTargetConversation(route, mode, query, attachFiles);
    const targetSessionId =
      route.target === "existing" ? route.conversation.sessionId : undefined;
    const targetLocalId =
      route.target === "existing" && !route.conversation.sessionId
        ? route.conversation.id
        : undefined;
    const localId = this.conversations.recordTurn({
      targetSessionId,
      targetLocalId,
      mode,
      title: `${inlinePrompt.question} (${snapshot.context.fileName})`,
      prompt: inlinePrompt.question,
      fileName: snapshot.context.fileName,
    });
    this.activeChatId = targetSessionId ?? localId;

    const removed = await this.removeQuestion(snapshot, inlinePrompt);
    if (removed) {
      this.recentPromptCleanup = {
        uri: snapshot.uri,
        line: snapshot.line,
        kind,
        prompt: inlinePrompt.question,
        timestamp: Date.now(),
      };
    }
    // Return keyboard focus to the editor so the chat answer streams in the background while the user keeps working.
    if (vscode.window.visibleTextEditors.includes(snapshot.editor)) {
      await vscode.window.showTextDocument(snapshot.editor.document, {
        viewColumn: snapshot.editor.viewColumn,
        preserveFocus: false,
        selection: snapshot.editor.selection,
      });
      await vscode.commands.executeCommand(FOCUS_ACTIVE_EDITOR);
    }
    return {
      cleanup: removed ? inlinePrompt.cleanup : "none",
      route,
      steered,
    };
  }

  private async removeQuestion(
    snapshot: EditorSnapshot,
    inlineQuestion: InlineQuestion,
  ): Promise<boolean> {
    if (inlineQuestion.cleanup === "none") {
      this.output.appendLine(
        "Sent request to Chat, but left the line intact because no safe removal span was known.",
      );
      return false;
    }

    const { editor } = snapshot;
    const document = editor.document;
    if (document.version !== snapshot.version) {
      this.output.appendLine(
        "Sent request to Chat, but the document changed before cleanup; nothing was deleted.",
      );
      return false;
    }

    const lines = document.getText().split(/\r?\n/);
    const lineNumber = findInstructionLine(lines, snapshot.line, snapshot.lineText);
    if (lineNumber === undefined) {
      this.output.appendLine(
        "Sent request to Chat, but the original line was not found; nothing was deleted.",
      );
      return false;
    }

    if (inlineQuestion.cleanup === "line") {
      const deleted = await this.deleteLineAt(editor, lineNumber);
      if (deleted) {
        this.bursts.clear();
        this.recordCursorBaseline(editor);
      }
      return deleted;
    }

    const current = document.lineAt(lineNumber);
    if (current.text !== snapshot.lineText) {
      return false;
    }

    if (inlineQuestion.cleanup === "range") {
      const start = inlineQuestion.deleteStart;
      const end = inlineQuestion.deleteEnd;
      if (start === undefined || end === undefined || start < 0 || end > current.text.length || start >= end) {
        return false;
      }
      const range = new vscode.Range(lineNumber, start, lineNumber, end);
      const applied = await this.runInternalEdit(editor, (edit) => edit.delete(range));
      if (applied) {
        const cursor = new vscode.Position(lineNumber, start);
        editor.selection = new vscode.Selection(cursor, cursor);
        this.bursts.commitLine(snapshot.uri, lineNumber, inlineQuestion.restoredLine);
      }
      return applied;
    }

    const applied = await this.runInternalEdit(editor, (edit) =>
      edit.replace(current.range, inlineQuestion.restoredLine),
    );
    if (applied) {
      const end = new vscode.Position(lineNumber, inlineQuestion.restoredLine.length);
      editor.selection = new vscode.Selection(end, end);
      this.bursts.commitLine(snapshot.uri, lineNumber, inlineQuestion.restoredLine);
    }
    return applied;
  }

  private async triggerReplacement(snapshot: EditorSnapshot): Promise<void> {
    const { editor } = snapshot;
    const indentation = indentationOf(snapshot.lineText);
    const eol = editor.document.eol === vscode.EndOfLine.CRLF ? "\r\n" : "\n";
    let cursor: vscode.Position;

    const nextLine =
      snapshot.line + 1 < editor.document.lineCount ? editor.document.lineAt(snapshot.line + 1) : undefined;
    if (nextLine && nextLine.text.trim().length === 0) {
      cursor = new vscode.Position(snapshot.line + 1, nextLine.text.length);
    } else {
      const applied = await this.runInternalEdit(editor, (edit) => {
        edit.insert(new vscode.Position(snapshot.line, snapshot.lineText.length), `${eol}${indentation}`);
      });
      if (!applied) {
        throw new Error("VS Code refused to prepare the instruction line for completion");
      }
      cursor = new vscode.Position(snapshot.line + 1, indentation.length);
    }

    editor.selection = new vscode.Selection(cursor, cursor);
    this.pendingReplacement = {
      uri: snapshot.uri,
      instructionLine: snapshot.line,
      instructionText: snapshot.lineText,
      cursor,
    };
    await vscode.commands.executeCommand("setContext", "superkevin.replacing", true);
    try {
      await vscode.commands.executeCommand(TRIGGER_INLINE_SUGGESTION);
    } catch (error) {
      this.clearReplacement();
      throw error;
    }
  }

  private async deleteInstruction(
    editor: vscode.TextEditor,
    pending: PendingReplacement,
  ): Promise<void> {
    const document = editor.document;
    const lines = document.getText().split(/\r?\n/);
    const lineNumber = findInstructionLine(lines, pending.instructionLine, pending.instructionText);
    if (lineNumber === undefined) {
      this.output.appendLine("Accepted suggestion, but the original instruction was not found; nothing was deleted.");
      return;
    }

    await this.deleteLineAt(editor, lineNumber);
  }

  private async deleteLineAt(editor: vscode.TextEditor, lineNumber: number): Promise<boolean> {
    const document = editor.document;
    const current = document.lineAt(lineNumber);
    const range =
      lineNumber + 1 < document.lineCount
        ? new vscode.Range(current.range.start, document.lineAt(lineNumber + 1).range.start)
        : lineNumber > 0
          ? new vscode.Range(document.lineAt(lineNumber - 1).range.end, current.range.end)
          : current.range;
    return this.runInternalEdit(editor, (edit) => edit.delete(range));
  }

  private async runInternalEdit(
    editor: vscode.TextEditor,
    apply: (edit: vscode.TextEditorEdit) => void,
  ): Promise<boolean> {
    this.internalEdits += 1;
    try {
      const applied = await editor.edit(apply, { undoStopBefore: true, undoStopAfter: true });
      if (applied) {
        this.ignoredVersions.set(editor.document.uri.toString(), editor.document.version);
      }
      return applied;
    } finally {
      this.internalEdits -= 1;
    }
  }

  private clearReplacement(): void {
    this.pendingReplacement = undefined;
    void vscode.commands.executeCommand("setContext", "superkevin.replacing", false);
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private isEnabled(resource: vscode.Uri): boolean {
    return vscode.workspace.getConfiguration("superkevin", resource).get<boolean>("enabled", true);
  }

  private isAutomatic(resource: vscode.Uri): boolean {
    return vscode.workspace.getConfiguration("superkevin", resource).get<boolean>("automatic", true);
  }

  private isSupportedEditor(editor: vscode.TextEditor): boolean {
    return editor.document.uri.scheme === "file" || editor.document.uri.scheme === "untitled";
  }

  private setStatus(text: string, tooltip: string): void {
    this.status.text = text;
    this.status.tooltip = tooltip;
    this.status.backgroundColor = undefined;
  }

  private showError(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    this.output.appendLine(message);
    this.status.text = "$(error) tinykev: error";
    this.status.tooltip = `${message}\n\nClick to retry. See the Superkevin output for details.`;
    this.status.backgroundColor = new vscode.ThemeColor("statusBarItem.errorBackground");
  }
}

export function activate(context: vscode.ExtensionContext): void {
  const controller = new SuperkevinController(context);
  context.subscriptions.push(
    controller,
    vscode.commands.registerCommand("superkevin.decide", () => controller.decide("manual")),
    vscode.commands.registerCommand("superkevin.restart", () => controller.restart()),
    vscode.commands.registerCommand("superkevin.accept", () => controller.accept()),
    vscode.commands.registerCommand("superkevin.cancel", () => controller.cancel()),
    vscode.workspace.onDidChangeTextDocument((event) => controller.onDocumentChanged(event)),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("superkevin")) {
        controller.onConfigurationChanged();
      }
    }),
    vscode.window.onDidChangeActiveTextEditor((editor) => controller.onActiveEditorChanged(editor)),
    vscode.window.onDidChangeTextEditorSelection((event) => controller.onSelectionChanged(event)),
  );
}

export function deactivate(): void {
  // VS Code disposes the controller and its tinykev child through extension subscriptions.
}
