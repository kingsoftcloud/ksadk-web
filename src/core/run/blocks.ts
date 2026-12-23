/**
 * 交错 "思考-行动-思考-输出" 的有序 block 模型(照抄 Wegent wework 的
 * workbench ProcessingBlock 方案,见 packages/chat-core/workbench-message-reducer.ts)。
 *
 * 核心思想:一条 assistant message 不是 "reasoning 单串 + tools map + content",
 * 而是一个**有序的 ProcessingBlock 数组**。思考块会被工具调用"切断"成多段,
 * 从而自然形成 [思考1][工具][思考2][正文] 的时间线交错布局。
 */

export type BlockStatus = 'streaming' | 'done' | 'error';

export interface ThinkingBlock {
  /** View-only aggregation. Source blocks stay in their original positions. */
  grouped?: boolean;
  read?: import('../../utils/history-content.js').ReadHistoryContent;
  id: string;
  type: 'thinking';
  itemId?: string;
  content: string;
  status: BlockStatus;
  /** Explicit public provenance retained for host presentation policies. */
  source?: 'public_summary' | 'provider_reasoning' | 'runtime_progress' | 'reasoning';
}

export interface ToolBlock {
  id: string;
  type: 'tool';
  toolName: string;
  args: string;
  output?: string;
  summary?: string;
  durationMs?: number;
  status: 'running' | 'completed' | 'error' | 'paused' | 'unknown';
  /** 透传现有 Message.tools 的附加字段(approval 等),渲染层按需取。 */
  extra?: Record<string, unknown>;
}

export interface TextBlock {
  id: string;
  type: 'text';
  /** Responses output item ID, or its numeric index when streamed before the ID. */
  itemId?: string | number;
  content: string;
  status: BlockStatus;
}

export type ProcessingBlock = ThinkingBlock | ToolBlock | TextBlock;

let blockSeq = 0;
function nextId(prefix: string): string {
  blockSeq += 1;
  return `${prefix}-${blockSeq}`;
}

/** 关闭所有仍处于 streaming 的 thinking 块(不动 text 块)。
 *  text 块的开关由 appendTextBlock/finalizeTextBlock 自管,这里不干预,
 *  否则会把流式 text 错误置 done,导致后续 delta 新建第二个 text 块(正文重复)。 */
function finalizeOpenThinkingBlocks(blocks: ProcessingBlock[]): ProcessingBlock[] {
  return blocks.map((block) =>
    block.type === 'thinking' && block.status === 'streaming'
      ? { ...block, status: 'done' as const }
      : block,
  );
}

/** 追加思考 delta(对应 wework appendThinkingChunk):
 *  最后一个块是流式 thinking 则追加,否则新建一个 thinking 块。 */
export function appendThinkingBlock(
  blocks: ProcessingBlock[] | undefined,
  delta: string,
  itemId?: string,
): ProcessingBlock[] {
  const next = [...(blocks ?? [])];
  const last = next[next.length - 1];
  if (last?.type === 'thinking' && last.status === 'streaming' && last.itemId === itemId) {
    next[next.length - 1] = { ...last, content: last.content + delta };
    return next;
  }
  return [
    ...finalizeOpenThinkingBlocks(next),
    { id: nextId('thinking'), type: 'thinking', content: delta, status: 'streaming', ...(itemId && { itemId }) },
  ];
}

export function replaceThinkingItem(blocks: ProcessingBlock[], itemId: string, text: string): ProcessingBlock[] {
  const matches = (block: ProcessingBlock): block is ThinkingBlock => block.type === 'thinking' && block.itemId === itemId;
  const last = blocks.findLastIndex(matches);
  let offset = 0;
  return blocks.flatMap<ProcessingBlock>((block, index) => {
    if (!matches(block)) return [block];
    const end = index === last ? text.length : offset + block.content.length;
    const content = text.slice(offset, end);
    offset = end;
    return content ? [{ ...block, content }] : [];
  });
}

/** 追加正文 delta:先关闭打开的 thinking,再追加到最后一个流式 text 块(或新建)。 */
export function appendTextBlock(
  blocks: ProcessingBlock[] | undefined,
  delta: string,
): ProcessingBlock[] {
  const base = finalizeOpenThinkingBlocks(blocks ?? []);
  const next = [...base];
  const last = next[next.length - 1];
  if (last?.type === 'text' && last.status === 'streaming') {
    next[next.length - 1] = { ...last, content: last.content + delta };
    return next;
  }
  return [...next, { id: nextId('text'), type: 'text', content: delta, status: 'streaming' }];
}

/** A Responses snapshot seals one output item. Other text and tools keep their positions. */
export function updateTextItem(
  current: ProcessingBlock[] | undefined,
  itemId: string | number,
  text: string,
  operation: 'text_delta' | 'text_replace' | 'text_final',
): { blocks: ProcessingBlock[]; content: string } {
  const blocks = finalizeOpenThinkingBlocks(current ?? []);
  const matches = (block: ProcessingBlock): block is TextBlock =>
    block.type === 'text' && block.itemId === itemId;
  const last = blocks.at(-1);
  let index = blocks.findLastIndex(matches);
  if (operation === 'text_delta' && index >= 0 && index < blocks.length - 1
    && blocks.slice(index + 1).some(block => block.type !== 'text')) {
    // The bridge can keep a single message ID across multiple tool calls.
    // A new delta belongs after the intervening tool or reasoning block.
    index = -1;
  }
  if (operation !== 'text_delta' && index >= 0 && blocks.findIndex(matches) !== index) {
    // Reconcile the snapshot against this item's fragments only. Do not
    // move their text across tools or edit messages with a different ID.
    const fragments = replaceTextBlocks(blocks.filter(matches), text).filter(matches);
    let offset = 0;
    const next = blocks.map(block => {
      if (!matches(block)) return block;
      const fragment = fragments[offset++];
      return { ...block, content: fragment.content,
        status: operation === 'text_final' ? 'done' as const : 'streaming' as const };
    });
    return { blocks: next, content: next.filter(b => b.type === 'text').map(b => b.content).join('') };
  }
  // Some bridges omit identity on a partial delta, then seal the item by ID.
  if (index < 0 && operation !== 'text_delta' && last?.type === 'text'
    && last.itemId == null && last.status === 'streaming' && text.startsWith(last.content)) {
    index = blocks.length - 1;
  }
  const prior = blocks[index];
  const block: TextBlock = {
    id: prior?.id ?? nextId('text'),
    type: 'text',
    itemId,
    content: operation === 'text_delta' && prior?.type === 'text' ? prior.content + text : text,
    status: operation === 'text_final' ? 'done' : 'streaming',
  };
  blocks[index < 0 ? blocks.length : index] = block;
  return { blocks, content: blocks.filter(b => b.type === 'text').map(b => b.content).join('') };
}

/** Replace only the changed aggregate text range; retain non-text blocks and ids. */
export function replaceTextBlocks(blocks: ProcessingBlock[] | undefined, text: string): ProcessingBlock[] {
  const base = blocks ?? [];
  const current = base.filter((block): block is TextBlock => block.type === 'text').map(block => block.content).join('');
  if (current === text) return base;
  if (text.startsWith(current) && base.at(-1)?.type !== 'text') {
    return appendTextBlock(base, text.slice(current.length));
  }
  const textIndexes = base.flatMap((block, index) => block.type === 'text' ? [index] : []);
  let prefix = 0;
  while (prefix < current.length && prefix < text.length && current[prefix] === text[prefix]) prefix++;
  let suffix = 0;
  while (suffix < current.length - prefix && suffix < text.length - prefix
    && current[current.length - suffix - 1] === text[text.length - suffix - 1]) suffix++;
  const end = current.length - suffix;
  const replacement = text.slice(prefix, text.length - suffix);
  let offset = 0;
  const target = textIndexes.find(index => {
    const block = base[index] as TextBlock;
    offset += block.content.length;
    return offset > prefix;
  }) ?? textIndexes[textIndexes.length - 1];
  offset = 0;
  return base.map((block, index) => {
    if (block.type !== 'text') return block;
    const start = offset;
    offset += block.content.length;
    const left = block.content.slice(0, Math.max(0, Math.min(block.content.length, prefix - start)));
    const right = block.content.slice(Math.max(0, Math.min(block.content.length, end - start)));
    const content = left + (index === target ? replacement : '') + right;
    return content === block.content ? block : { ...block, content };
  });
}

/** 正文收尾(text_final):把最后一个流式 text 块设为终值并关闭。 */
export function finalizeTextBlock(
  blocks: ProcessingBlock[] | undefined,
  text: string,
): ProcessingBlock[] {
  const base = finalizeOpenThinkingBlocks(blocks ?? []);
  const streamedText = base.flatMap(block => block.type === 'text' ? [block.content] : []).join('');
  const last = base.at(-1);
  let next = base;
  if (text !== streamedText && last?.type !== 'text') {
    // A tool or thought separates the earlier commentary from a final-only
    // answer. Some transports seal the aggregate, others just the answer.
    const tail = text.startsWith(streamedText) ? text.slice(streamedText.length) : text;
    if (tail) next = [...base, { id: nextId('text'), type: 'text', content: tail, status: 'done' }];
  } else if (last?.type === 'text' && text !== streamedText && text !== last.content) {
    const prefix = streamedText.slice(0, streamedText.length - last.content.length);
    const content = text.startsWith(prefix) ? text.slice(prefix.length) : text;
    next = [...base.slice(0, -1), { ...last, content }];
  }
  return next.map(block => block.type === 'text' && block.status === 'streaming'
    ? { ...block, status: 'done' } : block);
}

/**
 * Compatibility for runtimes that mislabeled a streamed final answer as the
 * tail of reasoning and only emitted the answer's authoritative snapshot at
 * completion. This is deliberately narrow: it touches only the last thinking
 * block and only when that block ends with the exact terminal answer.
 */
export function stripMirroredTerminalAnswerFromThinking(
  blocks: ProcessingBlock[] | undefined,
  terminalAnswer: string,
): ProcessingBlock[] {
  if (!terminalAnswer) return [...(blocks ?? [])];
  const next = [...(blocks ?? [])];
  const last = next[next.length - 1];
  if (last?.type !== 'thinking' || !last.content.endsWith(terminalAnswer)) {
    return next;
  }
  const content = last.content.slice(0, -terminalAnswer.length);
  if (!content) {
    next.pop();
    return next;
  }
  next[next.length - 1] = { ...last, content };
  return next;
}

/** upsert 工具块(对应 wework mergeProcessingBlock + finalize):
 *  有调用 ID 时只更新本次调用，旧事件按工具名匹配。 */
export function upsertToolBlock(
  blocks: ProcessingBlock[] | undefined,
  toolName: string,
  patch: Partial<Omit<ToolBlock, 'id' | 'type' | 'toolName'>>,
): ProcessingBlock[] {
  const next = [...(blocks ?? [])];
  const callId = patch.extra?.callId;
  const approvalId = patch.extra?.approvalRequestId;
  let existingIndex = callId
    ? next.findIndex(b => b.type === 'tool' && b.extra?.callId === callId && b.toolName === toolName)
    : -1;
  if (existingIndex < 0) {
    existingIndex = next.findLastIndex(b => b.type === 'tool' && b.toolName === toolName
      && (!approvalId || !b.extra?.approvalRequestId || b.extra.approvalRequestId === approvalId)
      && (!callId || (!b.extra?.callId && (b.status === 'running' || b.status === 'paused'))));
  }
  if (existingIndex >= 0 && next[existingIndex].type === 'tool') {
    const existing = next[existingIndex] as ToolBlock;
    // 已是 error/completed 终态时,不被后续 running/completed 覆盖:
    // 避免 tool_result(error) 后 output_item.done(completed) 把 error 一闪而过。
    // 只有新的 output 或 approval 事件可以更新已有终态块。
    const isTerminal = existing.status === 'error' || existing.status === 'completed';
    const patchHasOutput = patch.output !== undefined;
    const patchIsApproval = patch.extra && (patch.extra.approvalRequestId || patch.extra.approvalStatus);
    if (isTerminal && !patchHasOutput && !patchIsApproval) {
      return next;
    }
    // 合并时保留 existing.extra:tool_upsert 的 extra 通常是 undefined(不传审批),
    // 不能用它覆盖 approval_requested 写的 extra(否则审批卡流式时不显示,刷新才出)。
    const mergedExtra = patch.extra ? { ...existing.extra, ...patch.extra } : existing.extra;
    next[existingIndex] = { ...existing, ...patch, extra: mergedExtra };
    return next;
  }
  return [
    ...finalizeOpenThinkingBlocks(next),
    {
      id: nextId('tool'),
      type: 'tool',
      toolName,
      args: patch.args ?? '',
      output: patch.output,
      status: patch.status ?? 'running',
      extra: patch.extra,
    },
  ];
}

/** 关闭最后一个 thinking 块(turn 结束/被工具打断后调用)。 */
export function finalizeThinkingBlocks(blocks: ProcessingBlock[] | undefined): ProcessingBlock[] {
  return finalizeOpenThinkingBlocks(blocks ?? []);
}

/** 取某 message 的有序 blocks(无则空数组,便于渲染层判空回退)。 */
export function getProcessingBlocks(blocks: ProcessingBlock[] | undefined): ProcessingBlock[] {
  return blocks ?? [];
}

/**
 * 从旧版历史字段(reasoning/tools/content)重建交错 blocks。
 * 新版 KsADK 会提供有序 Blocks 时间线；只有旧服务或旧会话缺少该时间线时
 * 才走这里的兼容回退，让历史消息仍走 ProcessingBlocksView。
 *
 * 顺序原因:ksadk 流式时思考在工具前、正文在工具后(appendTextBlock 先关 thinking)。
 * 旧记录无法还原多段思考被工具切断的真实交错,只能近似单段思考+工具+正文。
 */
export function buildBlocksFromHistory(input: {
  reasoning?: string;
  reasoningSource?: ThinkingBlock['source'];
  tools?: Record<string, {
    name: string;
    callId?: string;
    approvalRequestId?: string;
    args?: string;
    output?: string;
    status?: string;
  }>;
  content?: string;
}): ProcessingBlock[] {
  const blocks: ProcessingBlock[] = [];
  if (input.reasoning && input.reasoning.trim()) {
    blocks.push({ id: nextId('thinking'), type: 'thinking', content: input.reasoning, status: 'done',
      ...(input.reasoningSource ? { source: input.reasoningSource } : {}) });
  }
  if (input.tools) {
    for (const tool of Object.values(input.tools)) {
      blocks.push({
        id: nextId('tool'),
        type: 'tool',
        toolName: tool.name,
        args: tool.args ?? '',
        output: tool.output,
        status: (tool.status as ToolBlock['status']) ?? 'completed',
        ...((tool.callId || tool.approvalRequestId) ? { extra: {
          ...(tool.callId ? { callId: tool.callId } : {}),
          ...(tool.approvalRequestId ? { approvalRequestId: tool.approvalRequestId } : {}),
        } } : {}),
      });
    }
  }
  if (input.content && input.content.trim()) {
    blocks.push({ id: nextId('text'), type: 'text', content: input.content, status: 'done' });
  }
  return blocks;
}
