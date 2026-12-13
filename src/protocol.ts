export const PROTOCOL_PREFIX = "SUPERKEVIN ";

export interface ReadyMessage {
  readonly type: "ready";
  readonly model: string;
}

export interface ActionDecision {
  readonly choice: "none" | "autocomplete" | "chat";
  readonly confidence: number;
  readonly probabilities: {
    readonly none: number;
    readonly autocomplete: number;
    readonly chat: number;
  };
}

export interface ChatModeDecision {
  readonly choice: "ask" | "agent";
  readonly confidence: number;
  readonly probabilities: {
    readonly ask: number;
    readonly agent: number;
  };
}

export interface OverrideDecision {
  readonly choice: "reuse" | "override";
  readonly confidence: number;
  readonly overrideProbability: number;
}

export interface ResultMessage {
  readonly type: "result";
  readonly id: number;
  readonly action: ActionDecision;
  readonly autocomplete: number;
  readonly backgroundQuestion: number;
  readonly agentTask: number;
  readonly chatMode: ChatModeDecision;
  readonly replaceCurrentLine: number;
  readonly overridePreviousRequest?: OverrideDecision;
  readonly stateTokens: number;
}

export interface RouteResultMessage {
  readonly type: "routeResult";
  readonly id: number;
  readonly choice: string;
  readonly confidence: number;
  readonly probabilities: Readonly<Record<string, number>>;
  readonly stateTokens: number;
}

export interface ErrorMessage {
  readonly type: "error";
  readonly id?: number;
  readonly message: string;
}

export type ProtocolMessage = ReadyMessage | ResultMessage | RouteResultMessage | ErrorMessage;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isProbability(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

function parseNoul(value: unknown, name: string): number {
  if (!isRecord(value) || !isProbability(value.noul)) {
    throw new Error(`Result is missing Kev's ${name} noul probability`);
  }
  return value.noul;
}

function parseAction(value: unknown): ActionDecision {
  if (!isRecord(value) || !isRecord(value.probabilities)) {
    throw new Error("Result is missing the action choice");
  }
  const { choice, confidence } = value;
  const probabilities = value.probabilities;
  if (
    (choice !== "none" && choice !== "autocomplete" && choice !== "chat") ||
    !isProbability(confidence) ||
    !isProbability(probabilities.none) ||
    !isProbability(probabilities.autocomplete) ||
    !isProbability(probabilities.chat)
  ) {
    throw new Error("Result has an invalid action choice");
  }
  return {
    choice,
    confidence,
    probabilities: {
      none: probabilities.none,
      autocomplete: probabilities.autocomplete,
      chat: probabilities.chat,
    },
  };
}

function parseChatMode(value: unknown): ChatModeDecision {
  if (!isRecord(value) || !isRecord(value.probabilities)) {
    throw new Error("Result is missing the chatMode choice");
  }
  const { choice, confidence } = value;
  const probabilities = value.probabilities;
  if (
    (choice !== "ask" && choice !== "agent") ||
    !isProbability(confidence) ||
    !isProbability(probabilities.ask) ||
    !isProbability(probabilities.agent)
  ) {
    throw new Error("Result has an invalid chatMode choice");
  }
  return {
    choice,
    confidence,
    probabilities: {
      ask: probabilities.ask,
      agent: probabilities.agent,
    },
  };
}

function parseOverride(value: unknown): OverrideDecision {
  if (!isRecord(value) || !isRecord(value.probabilities)) {
    throw new Error("Result has an invalid previous-request override choice");
  }
  const { choice, confidence } = value;
  const overrideProbability = value.probabilities.override;
  if (
    (choice !== "reuse" && choice !== "override") ||
    !isProbability(confidence) ||
    !isProbability(overrideProbability)
  ) {
    throw new Error("Result has an invalid previous-request override choice");
  }
  return { choice, confidence, overrideProbability };
}

function parseRouteAnswer(value: unknown): Omit<RouteResultMessage, "type" | "id" | "stateTokens"> {
  if (!isRecord(value) || !isRecord(value.probabilities)) {
    throw new Error("Route result is missing the routing choice");
  }
  const { choice, confidence } = value;
  if (typeof choice !== "string" || !choice || !isProbability(confidence)) {
    throw new Error("Route result has an invalid choice or confidence");
  }
  const probabilities: Record<string, number> = {};
  for (const [key, prob] of Object.entries(value.probabilities)) {
    if (!isProbability(prob)) {
      throw new Error(`Route result has an invalid probability for ${key}`);
    }
    probabilities[key] = prob;
  }
  if (!("new" in probabilities)) {
    throw new Error("Route result is missing the 'new' conversation probability");
  }
  return { choice, confidence, probabilities };
}

/** Parse one bridge line. Unprefixed output belongs to tinygrad and is ignored by the client. */
export function parseProtocolLine(line: string): ProtocolMessage | undefined {
  if (!line.startsWith(PROTOCOL_PREFIX)) {
    return undefined;
  }

  const value: unknown = JSON.parse(line.slice(PROTOCOL_PREFIX.length));
  if (!isRecord(value) || typeof value.type !== "string") {
    throw new Error("Invalid tinykev bridge message");
  }

  if (value.type === "ready") {
    if (typeof value.model !== "string") {
      throw new Error("Invalid ready message");
    }
    return { type: "ready", model: value.model };
  }

  if (value.type === "fatal" || value.type === "error") {
    if (typeof value.message !== "string") {
      throw new Error("Invalid error message");
    }
    return {
      type: "error",
      ...(typeof value.id === "number" ? { id: value.id } : {}),
      message: value.message,
    };
  }

  if (value.type === "routeResult") {
    if (typeof value.id !== "number") {
      throw new Error("Invalid routeResult message");
    }
    const usage = isRecord(value.usage) ? value.usage : {};
    return {
      type: "routeResult",
      id: value.id,
      ...parseRouteAnswer(value.answer),
      stateTokens: typeof usage.stateTokens === "number" ? usage.stateTokens : 0,
    };
  }

  if (value.type !== "result" || typeof value.id !== "number" || !isRecord(value.answers)) {
    throw new Error("Invalid result message");
  }

  const usage = isRecord(value.usage) ? value.usage : {};
  return {
    type: "result",
    id: value.id,
    action: parseAction(value.answers.action),
    autocomplete: parseNoul(value.answers.autocomplete, "autocomplete"),
    backgroundQuestion: parseNoul(value.answers.backgroundQuestion, "backgroundQuestion"),
    agentTask: parseNoul(value.answers.agentTask, "agentTask"),
    chatMode: parseChatMode(value.answers.chatMode),
    replaceCurrentLine: parseNoul(value.answers.replaceCurrentLine, "replaceCurrentLine"),
    ...(value.answers.overridePreviousRequest === undefined
      ? {}
      : { overridePreviousRequest: parseOverride(value.answers.overridePreviousRequest) }),
    stateTokens: typeof usage.stateTokens === "number" ? usage.stateTokens : 0,
  };
}
