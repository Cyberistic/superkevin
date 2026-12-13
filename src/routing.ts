import { formatRelativeAge, type ConversationEntry } from "./conversations";
import { clipContext, type EditorContext } from "./prompt";
import type { RouteResultMessage } from "./protocol";

export interface RouteCandidatePayload {
  readonly id: string;
  readonly description: string;
}

export interface RouteRequestPayload {
  readonly state: Record<string, unknown>;
  readonly candidates: readonly RouteCandidatePayload[];
  readonly optionMap: ReadonlyMap<string, ConversationEntry>;
}

export type ConversationRouteDecision =
  | {
      readonly target: "new";
      readonly confidence: number;
      readonly probability: number;
    }
  | {
      readonly target: "existing";
      readonly conversation: ConversationEntry;
      readonly confidence: number;
      readonly probability: number;
    };

// Kev's dynamic choice head carries a baseline prior toward the catch-all "new" option when
// choosing among multiple opaque conversation IDs; calibrated on eval/routing_cases.json.
const NEW_CONVERSATION_PRIOR_OFFSET = 0.18;
const MIN_EXISTING_PROBABILITY = 0.3;

export function buildRouteRequest(
  context: EditorContext,
  kind: "question" | "agent",
  promptText: string,
  conversations: readonly ConversationEntry[],
  contextChars: number,
  nowMs = Date.now(),
): RouteRequestPayload {
  const clipped = clipContext(context.before, context.after, Math.min(contextChars, 2000));
  const candidates: RouteCandidatePayload[] = [];
  const optionMap = new Map<string, ConversationEntry>();
  const stateConversations: Record<string, unknown>[] = [];

  for (let i = 0; i < conversations.length; i += 1) {
    const conv = conversations[i];
    if (!conv) {
      continue;
    }
    const optionId = `c${i}`;
    const lastActive = formatRelativeAge(conv.lastActiveMs, nowMs);
    optionMap.set(optionId, conv);
    candidates.push({
      id: optionId,
      description: `Continue or steer existing conversation '${conv.title}' (${conv.mode}, ${conv.status}, ${lastActive}): ${conv.summary}.`,
    });
    stateConversations.push({
      id: optionId,
      title: conv.title,
      mode: conv.mode,
      status: conv.status,
      lastActive,
      summary: conv.summary,
    });
  }

  return {
    state: {
      request: {
        kind,
        prompt: promptText,
        file: { name: context.fileName, language: context.languageId },
        beforeCurrentLine: clipped.before,
        currentLine: context.currentLine,
        afterCurrentLine: clipped.after,
      },
      conversations: stateConversations,
    },
    candidates,
    optionMap,
  };
}

export function chooseConversation(
  result: RouteResultMessage,
  optionMap: ReadonlyMap<string, ConversationEntry>,
): ConversationRouteDecision {
  const newProb = result.probabilities.new ?? 0;
  let bestEntry: ConversationEntry | undefined;
  let bestProb = -1;

  for (const [optionId, conv] of optionMap.entries()) {
    const prob = result.probabilities[optionId] ?? 0;
    if (prob > bestProb) {
      bestProb = prob;
      bestEntry = conv;
    }
  }

  if (
    bestEntry &&
    bestProb >= MIN_EXISTING_PROBABILITY &&
    bestProb > newProb - NEW_CONVERSATION_PRIOR_OFFSET
  ) {
    return {
      target: "existing",
      conversation: bestEntry,
      confidence: result.confidence,
      probability: bestProb,
    };
  }

  return {
    target: "new",
    confidence: result.confidence,
    probability: newProb,
  };
}
