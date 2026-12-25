import type { Message } from '../components/chat/types.js';
import type { ThinkingBlock } from '../core/run/blocks.js';
import type { ReadHistoryContent } from './history-content.js';

type Segment = { row: number; key: string; block?: ThinkingBlock; read?: ReadHistoryContent };

/** A ChatMessageList contains exactly one session. Work on the joined pages,
 * never mutate the stored transcript or move non-reasoning blocks. */
export function groupThinking(rows: Message[]): Message[] {
  const groups = new Map<string, Segment[]>();
  let turn = 0;
  rows.forEach((message, row) => {
    if (message.role === 'user') turn++;
    const run = message.runId || message.invocationId;
    if (!run) return;
    const key = JSON.stringify([turn, run]);
    const add = (part: Segment) => {
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(part);
    };
    if (message.historyContentKind === 'reasoning' && message.readHistoryContent) {
      add({ row, key: message.eventId || message.id, read: message.readHistoryContent });
    } else if (message.role === 'model' && !message.agentBlock) {
      for (const block of message.blocks || []) {
        if (block.type !== 'thinking' || (!block.content.trim() && block.status !== 'streaming')) continue;
        add({ row, key: message.eventId && message.blocks?.length === 1
          ? message.eventId : JSON.stringify([message.id, block.id]), block });
      }
    }
  });
  const result = [...rows];
  const removed = new Set<number>();
  for (const segments of groups.values()) {
    if (segments.length < 2) continue;
    const first = segments[0];
    const parts = [...new Map(segments.map(part => [part.key, part])).values()];
    const deferred = parts.some(part => part.read);
    const read: ReadHistoryContent = async signal => {
      const texts: string[] = [];
      for (const part of parts) {
        signal.throwIfAborted();
        texts.push(part.read ? await part.read(signal) : part.block!.content);
      }
      return texts.join('\n\n');
    };
    const anchor = result[first.row];
    const last = parts.at(-1)?.block;
    if (!first.block) {
      result[first.row] = { ...anchor, readHistoryContent: read,
        historyThinkingTailKey: rows[parts[parts.length - 1].row].historyContentKey,
        historyContentKey: JSON.stringify(parts.map(part => [part.key, rows[part.row].historyContentKey])) };
    } else {
      result[first.row] = { ...anchor, blocks: anchor.blocks!.map(block => block !== first.block ? block : {
        ...first.block, status: last?.status || 'done', grouped: true,
        ...(deferred ? { read } : { content: parts.map(part => part.block!.content).join('\n\n') }),
      } as ThinkingBlock) };
    }
    for (const part of segments.slice(1)) {
      if (part.read) {
        removed.add(part.row);
        continue;
      }
      const row = result[part.row];
      const blocks = row.blocks!.filter(block => block !== part.block);
      if (!blocks.length && !row.content && !Object.keys(row.tools || {}).length && !row.a2ui && !row.aguiActivity
        && !row.attachments?.length && !row.responseId && !row.plan) removed.add(part.row);
      else result[part.row] = { ...row, blocks, reasoning: undefined };
    }
  }
  return result.filter((_, index) => !removed.has(index));
}
