import type { Message } from '../components/chat/types.js';

function turnId(message: Message | undefined): string {
  return String(message?.runId || message?.invocationId || '').trim();
}

function isAssistantActivity(message: Message | undefined): boolean {
  return message?.role === 'model' || message?.historyContentKind === 'reasoning';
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
