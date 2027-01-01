import { mcpUnknownMessage } from './error.ts';

// Identity-aware (schema v2) item operations live in the canonical core reducer.
// Re-exported here so the Responses ingress and its tests share one source of truth.
export {
  RuntimeItemReducer,
  responsesEventToItemOperations,
  projectRuntimeItems,
} from '../core/stream/runtime-items.ts';

export function createResponsesStreamState({ includeTextItemIds = false } = {}) {
  return {
    includeTextItemIds,
    messageKeysByIndex: new Map(),
    messageKeysById: new Map(),
    toolNames: new Map(),
    toolArguments: new Map(),
    callIds: new Map(),
    currentResponseId: '',
    seenEventIds: new Set(),
    approvalIds: new Set(),
    resolvedApprovals: new Map(),
    settledCalls: new Set(),
    finalMessages: new Map(),
    terminal: false,
    messageTextByItem: new Map(),
    reasoningByItem: new Map(),
    reasoningByIndex: new Map(),
  };
}

export function textFromUnknown(value) {
  if (typeof value === 'string') {
    return value;
  }
  if (Array.isArray(value)) {
    return value
      .map((item) => {
        if (typeof item === 'string') return item;
        if (item && typeof item === 'object' && typeof item.text === 'string') {
          return item.text;
        }
        return '';
      })
      .join('');
  }
  if (value && typeof value === 'object' && typeof value.text === 'string') {
    return value.text;
  }
  return '';
}

function stringifyPayload(value) {
  if (value === undefined || value === null) {
    return '';
  }
  if (typeof value === 'string') {
    return value;
  }
  if (typeof value === 'object') {
    return JSON.stringify(value, null, 2);
  }
  return String(value);
}

function firstString(...values) {
  for (const value of values) {
    const text = textFromUnknown(value);
    if (text) return text;
  }
  return '';
}

function itemKey(item, data) {
  return String(
    item?.id ||
      item?.item_id ||
      item?.call_id ||
      data?.item_id ||
      data?.call_id ||
      (data?.output_index ?? ''),
  );
}

function rememberTool(state, key, item, name, args) {
  if (key) {
    state.toolNames.set(key, name);
    state.toolArguments.set(key, args);
  }
  const callId = String(item?.call_id || '');
  if (callId) {
    state.callIds.set(key, callId);
    state.callIds.set(callId, callId);
    state.toolNames.set(callId, name);
    state.toolArguments.set(callId, args);
  }
}

// A provider can announce an ID on output_item.added and send only an
// output_index on the deltas (or first supply the ID in the final snapshot).
// Keep the first key stable. Numeric indices never collide with opaque IDs.
function messageKey(state, item, data) {
  const id = itemKey(item, { item_id: data?.item_id });
  const index = data?.output_index;
  if (!Number.isInteger(index)) return state.messageKeysById.get(id) ?? id;
  const known = state.messageKeysByIndex.get(index);
  if (!id) return known ?? index;
  const key = state.messageKeysById.get(id)
    ?? (known === undefined && state.messageTextByItem.has(index) ? index : id);
  state.messageKeysByIndex.set(index, key);
  state.messageKeysById.set(id, key);
  return key;
}

function textAction(state, type, key, text) {
  return state.includeTextItemIds && key !== '' ? { type, itemId: key, text } : { type, text };
}

function rememberMessageText(state, key, text, snapshot) {
  const content = snapshot ? text : (state.messageTextByItem.get(key) || '') + text;
  // The empty key tracks legacy deltas with no item ID or index.
  state.messageTextByItem.set(key, content);
}

function alreadyDisplayed(state, text, id) {
  const messages = state.messageTextByItem;
  if (messages.get(id) === text) return true;
  if (id !== '') return messages.get('') === text;
  // An unkeyed terminal snapshot can be the concatenation of several
  // streamed items.
  const parts = [...messages.values()];
  return parts.includes(text) || parts.join('') === text || parts.join('\n\n') === text;
}

function toolNameFor(state, key, item, fallback = 'tool') {
  const callId = String(item?.call_id || '');
  return String(
    item?.name ||
      item?.tool_name ||
      (key ? state.toolNames.get(key) : '') ||
      (callId ? state.toolNames.get(callId) : '') ||
      fallback,
  );
}

function extractItemText(item) {
  if (!item || typeof item !== 'object') {
    return '';
  }
  const contentText = textFromUnknown(item.content);
  return firstString(item.output_text, item.text, item.summary_text, item.summary, item.delta, contentText);
}

function finalMessage(state, key, text) {
  if (!text || (key !== '' && state.finalMessages.get(key) === text)) return [];
  if (key !== '') state.finalMessages.set(key, text);
  rememberMessageText(state, key, text, true);
  return [textAction(state, 'text_final', key, text)];
}

function completedOutputItems(data) {
  const payload = data?.response && typeof data.response === 'object' ? data.response : data;
  return Array.isArray(payload?.output) ? payload.output : [];
}

function unwrapInterruptInfo(value) {
  let current = value;
  if (typeof current === 'string') {
    try {
      current = JSON.parse(current);
    } catch {
      return {};
    }
  }
  if (Array.isArray(current)) {
    current = current[0] || {};
  }
  if (!current || typeof current !== 'object') return {};
  if (current.value && typeof current.value === 'object' && !Array.isArray(current.value)) {
    return {
      ...current.value,
      approval_request_id: current.value.approval_request_id || current.value.id || current.id,
    };
  }
  return current;
}

// The same reasoning item can arrive as deltas, an item snapshot and again
// in response.completed. A repeated snapshot must not open a new row.
function reasoningActions(state, key, text, outputIndex, snapshot = false) {
  if (!text) return [];
  // Bridges may switch from local to upstream item IDs in a terminal snapshot.
  const entry = state.reasoningByItem.get(key)
    ?? (snapshot ? state.reasoningByIndex.get(outputIndex) : undefined)
    ?? { itemId: key, text: '' };
  const previous = entry.text;
  entry.text = snapshot ? text : previous + text;
  state.reasoningByItem.set(key, entry);
  if (Number.isInteger(outputIndex)) state.reasoningByIndex.set(outputIndex, entry);
  if (snapshot && previous) {
    if (text === previous) return [];
    if (entry.itemId) return [{ type: 'reasoning_snapshot', itemId: entry.itemId, text }];
  }
  const delta = snapshot && text.startsWith(previous) ? text.slice(previous.length) : text;
  return [{ type: 'reasoning_delta', text: delta, ...(entry.itemId && { itemId: entry.itemId }) }];
}

function toolResult(state, name, callId, output, failed) {
  if (callId && state.settledCalls.has(callId)) return [];
  if (callId) state.settledCalls.add(callId);
  return [{ type: 'tool_result', name, output: stringifyPayload(output),
    ...(callId && { callId }), ...(failed && { failed: true }) }];
}

function approvalMessage(item, args) {
  const risk = ['low', 'medium', 'high', 'critical'].includes(item.risk) ? item.risk : undefined;
  if (!risk && item.previewTruncated !== true) return {};
  let parsed;
  try { parsed = JSON.parse(args); } catch { parsed = null; }
  const fields = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : { value: args };
  return { message: JSON.stringify({ arguments: fields, risk,
    ...(item.previewTruncated === true && { previewTruncated: true }) }) };
}

function pendingApprovalId(item, data, state) {
  if (item?.type !== 'mcp_approval_request') return '';
  const id = String(item.id || item.approval_request_id || '');
  const runId = String(item.run_id || item.runId || data?.run_id || data?.runId || '');
  if (!id || state.resolvedApprovals.has(id) || state.isApprovalClosed?.(id, runId)) return '';
  return id;
}

function normalizeOutputItem({ data, state, status }) {
  const item = data?.item || data?.output_item || data || {};
  const type = String(item.type || '').trim();
  const key = itemKey(item, data);

  if (type === 'function_call') {
    const name = toolNameFor(state, key, item);
    const args = stringifyPayload(item.arguments ?? item.args ?? item.input ?? state.toolArguments.get(key));
    const callId = item.call_id || state.callIds.get(key);
    if (callId && state.settledCalls.has(callId)) return [];
    rememberTool(state, key, item, name, args);
    const failed = item.status === 'failed' || item.status === 'error';
    const action = { type: 'tool_upsert', name, args, status: failed ? 'error' : status, ...(callId && { callId }) };
    // The local host carries the receipt on function_call itself. A standard
    // function_call without output must still accept a later function_call_output.
    if (status !== 'completed' || item.output == null || item.output === '' || item.status === 'in_progress') return [action];
    return [action, ...toolResult(state, name, callId, item.output, failed)];
  }

  if (type === 'function_call_output') {
    const output = item.output ?? item.result ?? item.content;
    if (status === 'running' && (item.status === 'in_progress' || output == null || output === '')) return [];
    const name = toolNameFor(state, key, item);
    return toolResult(state, name, item.call_id, output, ['failed', 'error'].includes(item.status));
  }

  if (type === 'mcp_user_question') {
    const questionId = String(item.id || item.question_id || '');
    const questions = Array.isArray(item.questions) ? item.questions : [];
    const runId = String(item.run_id || item.runId || data?.run_id || data?.runId || '');
    return [{
      type: 'question_request',
      questionId,
      questions,
      previousResponseId: String(data?.response_id || state.currentResponseId || ''),
      ...(runId ? { runId } : {}),
    }];
  }

  if (type === 'mcp_approval_request') {
    const name = String(item.name || 'approval');
    const args = stringifyPayload(item.arguments ?? item.args);
    const approvalRequestId = pendingApprovalId(item, data, state);
    if (!approvalRequestId || state.approvalIds.has(approvalRequestId)) return [];
    state.approvalIds.add(approvalRequestId);
    const runId = String(item.run_id || item.runId || data?.run_id || data?.runId || '');
    return [
      {
        type: 'tool_upsert',
        name,
        args,
        status: 'paused',
        approvalRequestId,
        previousResponseId: String(data?.response_id || state.currentResponseId || ''),
        serverLabel: String(item.server_label || ''),
      },
      // The transcript retains its immutable tool row, while the same
      // pending decision is normalized into the composer-adjacent
      // Interaction queue. This is essential for 0.3.1 Responses servers
      // which have not yet enabled durable Interaction/v1 events.
      {
        type: 'approval_request',
        approvalRequestId,
        previousResponseId: String(data?.response_id || state.currentResponseId || ''),
        ...(runId ? { runId } : {}),
        name,
        args,
        ...approvalMessage(item, args),
      },
    ];
  }

  if (type === 'reasoning' || type === 'reasoning_summary' || type === 'reasoning_summary_text') {
    const text = extractItemText(item);
    return reasoningActions(state, key, text, data?.output_index, true);
  }

  if (type === 'message') {
    const text = extractItemText(item);
    const messageId = messageKey(state, item, data);
    if (status === 'completed') return finalMessage(state, messageId, text);
    if (state.finalMessages.has(messageId)) return [];
    if (text) rememberMessageText(state, messageId, text, true);
    return text ? [textAction(state, 'text_delta', messageId, text)] : [];
  }

  return [];
}

/** A resumed connection may see only the closing snapshot of a response. */
function closingOutput(data, state, status) {
  const items = completedOutputItems(data);
  const payload = data?.response ?? data;
  const direct = firstString(payload?.output_text, payload?.text);
  // RunAgent can generate a fresh message ID for its response-wide summary.
  // Only collapse the sole, exact echo of an already sealed output. Distinct
  // messages in a multi-item response may legitimately have identical text.
  const sealedSummary = items.length === 1 && items[0]?.type === 'message'
    && direct && state.messageTextByItem.size === 1 && state.finalMessages.size === 1
    && state.finalMessages.values().next().value === direct && extractItemText(items[0]) === direct;
  if (sealedSummary) return [];
  const actions = items.flatMap((item, output_index) => {
    if (status !== 'completed' && !['message', 'function_call', 'function_call_output'].includes(item?.type)
      && !(status === 'incomplete' && item?.type === 'mcp_approval_request')) return [];
    if (item?.type === 'message') {
      const id = messageKey(state, item, { output_index });
      const content = extractItemText(item);
      if (alreadyDisplayed(state, content, id)
        || (!itemKey(item, {}) && items.length === 1 && alreadyDisplayed(state, content, ''))) return [];
    }
    return normalizeOutputItem({ data: { ...data, output_index, item }, state, status: 'completed' });
  });
  if (direct && !items.some(item => item?.type === 'message' && extractItemText(item))
    && !alreadyDisplayed(state, direct, '')) actions.push({ type: 'text_final', text: direct });
  return actions;
}

export function normalizeResponsesStreamEvent({ eventName, data, state }) {
  const eventType = String(data?.type || eventName || '').trim();
  // One state belongs to one HTTP response. IDs are opaque (local hosts
  // also use run_*). A delta's own id is not the parent response id.
  const responseId = String(data?.response?.id || data?.response_id
    || (eventType === 'response.created' ? data?.id : '') || '');
  if (state.terminal || (responseId && state.currentResponseId && responseId !== state.currentResponseId)) return [];
  if (responseId) state.currentResponseId = responseId;
  if (data?.event_id) {
    if (state.seenEventIds.has(data.event_id)) return [];
    state.seenEventIds.add(data.event_id);
  }
  if (state.currentResponseId && ['response.completed', 'response.failed', 'response.incomplete', 'response.cancelled', 'response.canceled'].includes(eventType)) {
    state.terminal = true;
  }

  if (eventType === 'response.tool_call') {
    const name = String(data?.name || data?.tool_name || 'tool');
    const args = stringifyPayload(data?.args ?? data?.arguments);
    const callId = data?.call_id;
    if (callId && state.settledCalls.has(callId)) return [];
    if (callId) rememberTool(state, callId, data, name, args);
    return [{ type: 'tool_upsert', name, args, status: 'running', ...(callId && { callId }) }];
  }

  if (eventType === 'response.tool_result' || eventType === 'response.ksadk.tool_result') {
    const name = String(data?.name || data?.tool_name || 'tool');
    const callId = data?.call_id || state.callIds.get(data?.run_id);
    return toolResult(state, name, callId, data?.output ?? data?.result, ['failed', 'error'].includes(data?.status));
  }

  if (eventType === 'response.output_item.added') {
    return normalizeOutputItem({ data, state, status: 'running' });
  }

  if (eventType === 'response.output_item.done') {
    return normalizeOutputItem({ data, state, status: 'completed' });
  }

  if (eventType === 'response.function_call_arguments.delta') {
    const key = String(data?.item_id || data?.call_id || '');
    if (state.settledCalls.has(state.callIds.get(key) || key)) return [];
    const name = toolNameFor(state, key, data);
    const args = `${state.toolArguments.get(key) || ''}${String(data?.delta || '')}`;
    state.toolArguments.set(key, args);
    const callId = state.callIds.get(key);
    return [{ type: 'tool_upsert', name, args, status: 'running', ...(callId && { callId }) }];
  }

  if (eventType === 'response.function_call_arguments.done') {
    const key = String(data?.item_id || data?.call_id || '');
    if (state.settledCalls.has(state.callIds.get(key) || key)) return [];
    const name = toolNameFor(state, key, data);
    const args = stringifyPayload(data?.arguments ?? state.toolArguments.get(key));
    state.toolArguments.set(key, args);
    const callId = state.callIds.get(key);
    return [{ type: 'tool_upsert', name, args, status: 'running', ...(callId && { callId }) }];
  }

  if (
    eventType === 'response.reasoning.delta' ||
    eventType === 'response.reasoning_text.delta' ||
    eventType === 'response.reasoning_summary.delta' ||
    eventType === 'response.reasoning_summary_text.delta'
  ) {
    const text = firstString(data?.delta, data?.text);
    return reasoningActions(state, itemKey(null, data), text, data?.output_index);
  }

  if (eventType === 'response.output_text.delta') {
    const key = messageKey(state, null, data);
    if (state.finalMessages.has(key)) return [];
    if (data?.replace === true && (typeof data.delta === 'string' || typeof data.text === 'string')) {
      const text = typeof data.delta === 'string' ? data.delta : data.text;
      rememberMessageText(state, key, text, true);
      return [textAction(state, 'text_replace', key, text)];
    }
    const text = firstString(data?.delta, data?.text);
    if (text) {
      rememberMessageText(state, key, text, false);
    }
    return text ? [textAction(state, 'text_delta', key, text)] : [];
  }

  if (eventType === 'response.output_text.done') {
    const text = firstString(data?.text, data?.delta);
    return finalMessage(state, messageKey(state, null, data), text);
  }

  if (eventType === 'response.content_part.delta') {
    const partType = String(data?.part?.type || data?.delta?.type || data?.content_type || '');
    const text = firstString(data?.delta?.text, data?.delta, data?.text);
    if (!text) return [];
    if (partType.includes('reasoning')) {
      return reasoningActions(state, itemKey(null, data), text, data?.output_index);
    }
    const key = messageKey(state, null, data);
    if (state.finalMessages.has(key)) return [];
    rememberMessageText(state, key, text, false);
    return [textAction(state, 'text_delta', key, text)];
  }

  if (eventType === 'response.completed') {
    const output = closingOutput(data, state, 'completed');
    // A completed Response can ask for a decision in the next Response.
    // Check the actual snapshot: an item sent earlier may be deduplicated
    // above, or absent from the final output because it is no longer open.
    const awaitingInput = completedOutputItems(data).some(item => pendingApprovalId(item, data, state));
    return [
      ...output,
      { type: 'terminal', status: 'completed', ...(awaitingInput && { awaitingInput: true }) },
    ];
  }

  if (eventType === 'response.failed') {
    const error = data?.error ?? data?.response?.error;
    const hint = mcpUnknownMessage(error);
    return [
      { type: 'failed', message: hint || data?.error?.message || 'Agent 运行失败' },
      { type: 'terminal', status: 'failed', ...(hint && { outcomeUnknown: true }) },
    ];
  }

  if (eventType === 'response.incomplete') {
    return [
      ...closingOutput(data, state, 'incomplete'),
      { type: 'incomplete' },
      { type: 'terminal', status: 'incomplete' },
    ];
  }

  if (eventType === 'response.cancelled' || eventType === 'response.canceled') {
    return [
      ...closingOutput(data, state, 'cancelled'),
      { type: 'terminal', status: 'cancelled' },
    ];
  }

  if (eventType === 'response.approval_request' || eventType === 'response.ksadk.approval_request') {
    const interruptInfo = unwrapInterruptInfo(data?.interrupt_info);
    const approvalRequestId = String(interruptInfo.approval_request_id || interruptInfo.id || '');
    if (!approvalRequestId || state.approvalIds.has(approvalRequestId)) return [];
    state.approvalIds.add(approvalRequestId);
    const previousResponseId = String(data?.response_id || state.currentResponseId || '');
    const runId = String(data?.run_id || data?.runId || '');
    // 把审批详情(工具名/参数/允许决定)转成可交互 tool_upsert(status=paused),
    // 让 ChatMessageList 渲染 ApprovalBar(批准/拒绝按钮),而不是只出一句系统消息。
    // 兼容两种嵌套:interrupt_info.approval_requests.action_requests(外层包装)
    // 与 interrupt_info.action_requests(runner 直出)。
    const ar = (interruptInfo.approval_requests && typeof interruptInfo.approval_requests === 'object')
      ? interruptInfo.approval_requests
      : interruptInfo;
    const actionRequests = Array.isArray(ar.action_requests) ? ar.action_requests : [];
    if (actionRequests.length > 0) {
      const tools = actionRequests.map((req) => ({
        type: 'tool_upsert',
        name: String(req?.name || 'tool'),
        args: JSON.stringify(req?.args ?? {}),
        status: 'paused',
        approvalRequestId,
        previousResponseId,
      }));
      const first = actionRequests[0] || {};
      return [
        ...tools,
        {
          type: 'approval_request',
          approvalRequestId,
          previousResponseId,
          ...(runId ? { runId } : {}),
          name: String(first?.name || '人工确认'),
          args: JSON.stringify(first?.args ?? {}),
        },
      ];
    }
    return [
      {
        type: 'approval_request',
        approvalRequestId,
        previousResponseId,
        ...(runId ? { runId } : {}),
      },
    ];
  }

  if (eventType === 'response.question_resolved' || eventType === 'response.ksadk.question_resolved') {
    return [{
      type: 'question_resolved',
      questionId: String(data?.question_id || data?.questionId || ''),
      answers: data?.answers && typeof data.answers === 'object' ? data.answers : {},
      revision: Number(data?.revision || 2),
    }];
  }

  if (eventType === 'response.approval_resolved' || eventType === 'response.ksadk.approval_resolved') {
    const rawDecision = String(data?.decision || data?.outcome || '').toLowerCase();
    const decision = ['reject', 'rejected', 'deny', 'denied', 'decline'].includes(rawDecision)
      ? 'rejected'
      : ['cancel', 'cancelled', 'canceled'].includes(rawDecision)
        ? 'cancelled'
        : ['approve', 'approved', 'approve_session', 'approved_session', 'allow', 'accept', 'accepted'].includes(rawDecision)
          ? 'approved' : null;
    const approvalRequestId = String(
      data?.approval_request_id || data?.approvalRequestId || data?.approval_id || data?.approvalId || '',
    );
    const revision = Number(data?.revision ?? 2);
    if (!approvalRequestId || !decision || !Number.isSafeInteger(revision)
      || revision <= (state.resolvedApprovals.get(approvalRequestId) ?? 0)) return [];
    state.resolvedApprovals.set(approvalRequestId, revision);
    state.approvalIds.add(approvalRequestId);
    return [{
      type: 'approval_resolved',
      approvalRequestId,
      decision,
      revision,
    }];
  }

  // A2UI surface 生命周期。兼容两种命名:
  //  - ksadk 冻结命名(G0.2):a2ui.surface.begin / .update / .end
  //  - a2ui.org v1.0 官方协议:createSurface / updateComponents / deleteSurface
  // 前端统一归一成内部 StreamAction,后续若后端切官方协议,前端零改。
  const surfaceBeginTypes = new Set([
    'response.ksadk.a2ui_surface_begin', 'a2ui.surface.begin',
    'response.a2ui.createSurface', 'a2ui.createSurface', 'createSurface',
  ]);
  if (surfaceBeginTypes.has(eventType)) {
    const surface = data?.surface && typeof data.surface === 'object' ? data.surface : data || {};
    return [{
      type: 'a2ui_surface_begin',
      surfaceId: String(data?.surface_id || data?.surfaceId || surface.surface_id || surface.surfaceId || ''),
      surface,
    }];
  }

  const surfaceUpdateTypes = new Set([
    'response.ksadk.a2ui_surface_update', 'a2ui.surface.update',
    'response.a2ui.updateComponents', 'a2ui.updateComponents', 'updateComponents',
  ]);
  if (surfaceUpdateTypes.has(eventType)) {
    const surface = data?.surface && typeof data.surface === 'object' ? data.surface : data || {};
    return [{
      type: 'a2ui_surface_update',
      surfaceId: String(data?.surface_id || data?.surfaceId || surface.surface_id || surface.surfaceId || ''),
      surface,
    }];
  }

  const surfaceEndTypes = new Set([
    'response.ksadk.a2ui_surface_end', 'a2ui.surface.end',
    'response.a2ui.deleteSurface', 'a2ui.deleteSurface', 'deleteSurface',
  ]);
  if (surfaceEndTypes.has(eventType)) {
    return [{ type: 'a2ui_surface_end', surfaceId: String(data?.surface_id || data?.surfaceId || '') }];
  }

  // A2UI 交互(input_required)。官方 v1.0 经 actionResponse 承载同步回包;
  // 此处归一 interaction(input_required 登记),兼容 ksadk 冻结命名 a2ui.interaction。
  const interactionTypes = new Set([
    'response.ksadk.a2ui_interaction', 'a2ui.interaction',
  ]);
  if (interactionTypes.has(eventType)) {
    return [{
      type: 'a2ui_interaction',
      surfaceId: String(data?.surface_id || data?.surfaceId || ''),
      interactionId: String(data?.interaction_id || data?.interactionId || ''),
      kind: String(data?.kind || 'input'),
      inputSchema: data?.input_schema && typeof data.input_schema === 'object' ? data.input_schema : {},
    }];
  }

  const fallbackText = data?.content?.parts?.[0]?.text;
  if (fallbackText && !data?.actions?.finishReason) {
    return [{ type: 'text_delta', text: String(fallbackText) }];
  }

  return [];
}
