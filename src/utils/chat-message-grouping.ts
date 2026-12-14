import type { Message } from '../components/chat/types.js';

function turnId(message: Message | undefined): string {
  return String(message?.runId || message?.invocationId || '').trim();
}

function isAssistantActivity(message: Message | undefined): boolean {
  return message?.role === 'model' || message?.historyContentKind === 'reasoning';
}

/** A correction may retract all streamed text while leaving the row identity
 * available for a later delta. Only suppress rows made entirely of empty text. */
export function isClearedTextReply(message: Message): boolean {
  return message.role === 'model' && !message.content && !message.reasoning
    && !!message.blocks?.length && message.blocks.every(block => block.type === 'text' && !block.content)
    && !message.attachments?.length && !message.agentBlock && !message.aguiActivities?.length
    && !message.aguiActivity && !message.contextActivity && !message.historyDetails?.length
    && !message.readHistoryContent && !Object.keys(message.tools ?? {}).length
    && message.eventType !== 'optimistic_assistant_placeholder';
}

/** Whether a row belongs to the preceding assistant turn. */
export function continuesAssistantTurn(
  previous: Message | undefined,
  current: Message,
): boolean {
  if (!isAssistantActivity(previous) || !isAssistantActivity(current)) return false;
  const previousTurnId = turnId(previous);
  return Boolean(previousTurnId && previousTurnId === turnId(current));
}

/** A submitted UI surface belongs to its run; it does not start a user turn. */
export function continuesAssistantTurnAt(messages: readonly Message[], index: number): boolean {
  const current = messages[index];
  if (!current || !isAssistantActivity(current) || !turnId(current)) return false;
  let previous = index - 1;
  while (previous >= 0 && messages[previous].role === 'a2ui'
    && turnId(messages[previous]) === turnId(current)) previous -= 1;
  return continuesAssistantTurn(messages[previous], current);
}
