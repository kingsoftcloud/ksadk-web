import { parseSseChunk, splitSseBuffer } from '../core/transport/sse-parser.js';

export interface GuestVisit {
  ShareToken: string;
  AgentName: string;
  VisitToken: string;
  ServerTime: string;
  ExpiresAt: string;
}

const notices = {
  invalid: '此分享链接无效。',
  expired: '此分享链接已过期。',
  revoked: '此分享链接已撤销。',
  unavailable: '服务暂不可用，请稍后重试。',
};

export class GuestPageError extends Error {
  AgentName: string;

  constructor(status: keyof typeof notices, agentName = '') {
    super(notices[status]);
    this.AgentName = agentName;
  }
}

async function guestRequest(action: 'open' | 'status' | 'send', body: Record<string, string>, signal: AbortSignal) {
  const response = await fetch(`/s/guest/${action}`, {
    method: 'POST',
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
  if (response.status === 410) {
    const { Status, AgentName } = await response.json();
    throw new GuestPageError(Status, AgentName);
  }
  if (response.status === 404) throw new GuestPageError('invalid');
  if (!response.ok && !(action === 'send' && response.status === 401)) {
    throw new Error('Guest request failed');
  }
  return response;
}

export async function openGuest(shareToken: string, signal: AbortSignal): Promise<GuestVisit> {
  if (!shareToken) throw new GuestPageError('invalid');
  const response = await guestRequest('open', { ShareToken: shareToken }, signal);
  return { ...await response.json(), ShareToken: shareToken };
}

export async function guestStatus(shareToken: string, signal: AbortSignal): Promise<{ ServerTime: string }> {
  const response = await guestRequest('status', { ShareToken: shareToken }, signal);
  return response.json();
}

export async function sendGuest(
  visit: GuestVisit,
  text: string,
  signal: AbortSignal,
  onDelta: (text: string) => void,
) {
  const response = await guestRequest('send', { VisitToken: visit.VisitToken, Text: text }, signal);
  if (response.status === 401) {
    await guestStatus(visit.ShareToken, signal);
    return 'reopen';
  }
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) throw new Error('Guest response interrupted');
      const { chunks, remainder } = splitSseBuffer(buffer + value);
      buffer = remainder;
      for (const { eventName, data } of chunks.flatMap(parseSseChunk)) {
        if (eventName === 'done') return 'done';
        if (eventName === 'error') {
          const { code } = data as { code: string };
          if (code === 'revoked' || code === 'expired') throw new GuestPageError(code, visit.AgentName);
          throw new Error('Guest response failed');
        }
        if (eventName === 'delta') onDelta((data as { text: string }).text);
      }
    }
  } finally {
    if (!signal.aborted) await reader.cancel();
  }
}
