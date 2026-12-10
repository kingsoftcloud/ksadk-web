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
