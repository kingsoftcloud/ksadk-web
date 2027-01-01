import { publicRunFailure } from '../../utils/error.js';
import { restoreResponsesRow } from '../../utils/transcript-order.js';
import type { RunEvent } from './types.js';
import { mergeA2uiActivity } from '../a2ui/history.js';
import { surfaceOperations } from '../a2ui/legacy-surface.js';
import { findA2uiActivityOwner } from '../a2ui/transcript.js';
import {
  appendThinkingBlock,
  appendTextBlock,
  finalizeTextBlock,
  replaceTextBlocks,
  updateTextItem,
  replaceThinkingItem,
  finalizeThinkingBlocks,
  stripMirroredTerminalAnswerFromThinking,
  upsertToolBlock,
} from './blocks.js';
import {
  ingestQuestionRequestedEvent,
  ingestQuestionResolvedEvent,
} from '../interaction/index.js';
import { useMessageStore } from '../../stores/message.js';
import {
  ingestApprovalRequestedEvent,
  ingestApprovalResolvedEvent,
  ingestInteractionSubmitRejected,
  ingestSessionEventRecord,
} from '../interaction/index.js';
import { useStreamingStore } from '../../stores/streaming.js';
import { useSessionStore } from '../../stores/session.js';
import { useCheckpointStore } from '../../stores/checkpoint.js';
import {
  buildCompactionMessage,
  eventHasTerminalRunStatus,
  mergeSessionEventRecords,
  sessionEventRunStatus,
} from '../../utils/session-events.js';
import { mergeRecoveredRunMessages } from '../../utils/recovered-run.js';
import { isFailedToolOutput, toolEntryKey } from '../../utils/tool-display.js';
import type { Message } from '../../components/chat/types.js';
import {
  mergeConversationRunMessages,
  projectConversationStreamForHostedUi,
  settlesLangGraphReply,
} from '../conversation/hosted.js';
import { sharedInteractionStore } from '../interaction/index.js';

const DEFAULT_RUN_ERROR_MESSAGE = '连接断开或生成出错，请重试';

function userFacingRunError(error: Error): string {
  const message = publicRunFailure(String(error.message || '').trim());
  if (/runtime agent kernel is not ready/i.test(message)) {
    return '云端运行时尚未就绪，请检查部署状态后重试';
  }
  if (!message || /failed to fetch|networkerror/i.test(message)) {
    return DEFAULT_RUN_ERROR_MESSAGE;
  }
  return message.length <= 240 ? message : DEFAULT_RUN_ERROR_MESSAGE;
}

const TERMINAL_COMPLETE_STATUSES = new Set(['completed']);
const TERMINAL_ERROR_STATUSES = new Set(['failed', 'error', 'cancelled', 'canceled', 'aborted', 'incomplete']);

const recoveredEventsByRun = new Map<string, import('../../types/session-events.js').SessionEventRecord[]>();

type MessageSink = Pick<ReturnType<typeof useMessageStore.getState>, 'patchMessages'>;

function ensureAssistantMessage(store: MessageSink, id: string, invocationId?: string) {
  store.patchMessages((prev) => {
    if (prev.some((message) => message.id === id)) {
      return invocationId
        ? prev.map((message) => message.id === id ? { ...message, invocationId } : message)
        : prev;
    }
    let optimisticIndex = -1;
    for (let index = prev.length - 1; index >= 0; index -= 1) {
      const candidate = prev[index];
      if (candidate?.eventType === 'optimistic_assistant_placeholder'
        || (invocationId && candidate?.invocationId === invocationId && candidate.eventType === 'run_status'
          && candidate.role === 'model' && candidate.status === 'running' && !candidate.content)) {
        optimisticIndex = index;
        break;
      }
    }
    if (optimisticIndex >= 0) {
      return prev.map((message, index) => index === optimisticIndex
        ? {
            ...message,
            id,
            eventType: undefined,
            status: undefined,
            invocationId,
          }
        : message);
    }
    return [
      ...prev,
      { id, role: 'model', content: '', timestamp: Date.now(), reasoning: '', invocationId },
    ];
  });
}

function removeOptimisticAssistantMessages(messages: Message[]): Message[] {
  return messages.filter((message) => message.eventType !== 'optimistic_assistant_placeholder');
}

function settleRunningToolsForTerminalStatus(
  store: MessageSink, event: Extract<RunEvent, { type: 'terminal' | 'error' }>,
) {
  const messageId = event.type === 'terminal' && event.messageId;
  if (event.type === 'error' && !event.runId) return;
  const status = event.type === 'error' ? 'failed' : event.status.trim().toLowerCase();
  const nextStatus = event.outcomeUnknown ? 'unknown'
    : TERMINAL_COMPLETE_STATUSES.has(status) ? 'completed'
      : TERMINAL_ERROR_STATUSES.has(status) ? 'error' : null;
  if (!nextStatus) return;
  const change = { status: nextStatus } as const;

  // A new turn never supplies receipts for an older one. A suspended approval
  // and an explicit tool result also take precedence over the enclosing run.
  const pending = (value: string, approval: unknown) =>
    value === 'running' && approval !== 'pending';
  store.patchMessages(rows => rows.map(msg => {
    if (messageId ? msg.id !== messageId : (msg.runId || msg.invocationId) !== event.runId) return msg;
    if (!msg.tools && !msg.blocks) return msg;
    const tools = msg.tools && Object.fromEntries(Object.entries(msg.tools).map(([name, tool]) =>
      [name, pending(tool.status, tool.approvalStatus) ? { ...tool, ...change } : tool]));
    const blocks = msg.blocks?.map(block => block.type === 'tool'
      && pending(block.status, block.extra?.approvalStatus)
      ? { ...block, ...change } : block);
    return { ...msg, tools, blocks };
  }));
}

export function dispatchRunEventToStores(event: RunEvent, projection?: { visible: boolean; draftId?: string; wire?: import('./engine.js').ActiveResponsesStream }) {
  if (!event.sessionId && projection?.draftId) event = { ...event, sessionId: projection.draftId };
  const sessionIsOffscreen = projection ? !projection.visible : Boolean(
    event.sessionId && useSessionStore.getState().currentSessionId !== event.sessionId,
  );
  const wire = projection?.wire;
  const owned = wire && 'messageId' in event && event.messageId === wire.messageId
    && ['assistant_message_created', 'text_delta', 'text_replace', 'text_final', 'reasoning_delta',
      'reasoning_snapshot', 'tool_upsert', 'tool_result', 'terminal'].includes(event.type) ? wire : undefined;
  // Text blocks belong to the visible transcript and must not leak across a
  // session switch. Lifecycle events are different: a Responses stream can
  // complete while its session is offscreen, and dropping that terminal event
  // leaves the session permanently marked as "generating" when the user
  // returns.
  if (
    sessionIsOffscreen && !owned
    && !['activity', 'stage_changed', 'stream_ended', 'error', 'rate_limited', 'terminal', 'approval_requested', 'approval_resolved', 'interaction_submit_rejected', 'stream_event', 'conversation_snapshot', 'run_identity_bound'].includes(event.type)
  ) {
    return;
  }

  const visibleStore = useMessageStore.getState();
  // Keep this wire's own row up to date while a different session is on
  // screen. The exact same text/tool reducer handles foreground and background.
  const ms: MessageSink = owned ? { patchMessages(update) {
    if (sessionIsOffscreen) {
      owned.message = update(owned.message ? [owned.message] : [])[0];
    } else {
      visibleStore.patchMessages(rows => {
        const current = rows.find(row => row.id === owned.messageId);
        const next = update(owned.message && current !== owned.message
          ? restoreResponsesRow(rows, rows, owned.message) : rows);
        owned.message = next.find(row => row.id === owned.messageId);
        return next;
      });
    }
  } } : visibleStore;

  // 真正的流式事件(text/tool/reasoning delta)也计入 ev 计数 + 更新 lastEventAt。
  // 以前这些事件走 activity 通道会自然累加;改走 blocks 后不再触发 updateActivity,
  // 导致 ev 一直 0。这里显式 bump,保持"运行中"心跳 + 事件计数准确。
  const bumpEventCount = (sessionId?: string | null) => {
    if (!sessionId) return;
    useStreamingStore.getState().updateActivity({ sessionId, visible: !sessionIsOffscreen });
  };

  switch (event.type) {
    case 'run_identity_bound': {
      // Identity comes from this stream's scoped durable wait, never text or
      // arrival order. Keep message IDs/tool/card state and all other turns.
      if (!sessionIsOffscreen) ms.patchMessages(rows => rows.map(message => (
        (message.runId || message.invocationId) === event.previousInvocationId
          ? { ...message, invocationId: event.invocationId,
            ...(message.runId ? { runId: event.invocationId } : {}) }
          : message
      )));
      const activity = useStreamingStore.getState().getSessionActivity(event.sessionId);
      if (activity?.runId === event.previousInvocationId) useStreamingStore.getState().updateActivity({
        sessionId: event.sessionId, visible: !sessionIsOffscreen,
        runId: event.invocationId, countEvent: false,
      });
      break;
    }
    case 'activity':
      useStreamingStore.getState().updateActivity({
        sessionId: event.sessionId,
        visible: !sessionIsOffscreen,
        source: event.source,
        status: event.status,
        phase: event.phase,
        detail: event.detail,
        countEvent: event.countEvent,
      });
      break;

    case 'user_message_added':
      useStreamingStore.getState().setBanner(null);
      ms.patchMessages((prev) => [
        ...prev,
        { id: event.messageId, role: 'user', content: '', timestamp: Date.now() },
      ]);
      break;

    case 'feedback_target':
      ms.patchMessages(rows => rows.map(row => {
        if (row.role !== 'model' || !row.content.trim() || row.responseId
          || (row.runId || row.invocationId) !== event.invocationId) return row;
        const matches = event.eventId ? row.eventId === event.eventId : row.id === event.messageId;
        return matches ? { ...row, responseId: event.responseId } : row;
      }));
      break;

    case 'assistant_message_created':
      ensureAssistantMessage(ms, event.messageId, event.invocationId);
      break;

    case 'text_delta':
      ensureAssistantMessage(ms, event.messageId);
      bumpEventCount(event.sessionId);
      ms.patchMessages((prev) =>
        prev.map((msg) =>
          msg.id === event.messageId
            ? event.itemId != null
              ? { ...msg, ...updateTextItem(msg.blocks, event.itemId, event.delta, event.type) }
              : {
                ...msg,
                content: msg.content + event.delta,
                blocks: appendTextBlock(msg.blocks, event.delta),
              }
            : msg,
        ),
      );
      break;

    case 'text_replace':
      if (!owned && event.sessionId && useSessionStore.getState().currentSessionId
        && event.sessionId !== useSessionStore.getState().currentSessionId
        && event.sessionId !== projection?.draftId) break;
      // This is an authoritative edit of one known message, not a transcript
      // snapshot or a terminal answer (which has separate legacy semantics).
      if (event.itemId != null) ensureAssistantMessage(ms, event.messageId);
      ms.patchMessages(prev => prev.map(message => message.id === event.messageId && message.role === 'model'
        ? event.itemId != null
          ? { ...message, ...updateTextItem(message.blocks, event.itemId, event.text, event.type) }
          : { ...message, content: event.text, blocks: replaceTextBlocks(message.blocks, event.text) }
        : message));
      bumpEventCount(event.sessionId);
      break;

    case 'text_final':
      ensureAssistantMessage(ms, event.messageId);
      bumpEventCount(event.sessionId);
      ms.patchMessages((prev) =>
        prev.map((msg) =>
          msg.id === event.messageId
            ? (() => {
                const mirroredLegacyAnswer = Boolean(
                  event.text
                  && !msg.content
                  && msg.reasoning?.endsWith(event.text),
                );
                const reasoning = mirroredLegacyAnswer
                  ? msg.reasoning!.slice(0, -event.text.length)
                  : msg.reasoning;
                const blocks = mirroredLegacyAnswer
                  ? stripMirroredTerminalAnswerFromThinking(msg.blocks, event.text)
                  : msg.blocks;
                return {
                  ...msg,
                  reasoning,
                  ...(event.itemId != null
                    ? updateTextItem(blocks, event.itemId, event.text, event.type)
                    : { content: event.text, blocks: finalizeTextBlock(blocks, event.text) }),
                };
              })()
            : msg,
        ),
      );
      break;

    case 'reasoning_delta':
      ensureAssistantMessage(ms, event.messageId);
      bumpEventCount(event.sessionId);
      ms.patchMessages((prev) =>
        prev.map((msg) =>
          msg.id === event.messageId
            ? {
                ...msg,
                reasoning: (msg.reasoning || '') + event.delta,
                blocks: appendThinkingBlock(msg.blocks, event.delta, event.itemId),
              }
            : msg,
        ),
      );
      break;

    case 'reasoning_snapshot':
      ms.patchMessages(prev => prev.map(msg => {
        if (msg.id !== event.messageId || !msg.blocks) return msg;
        const blocks = replaceThinkingItem(msg.blocks, event.itemId, event.text);
        return { ...msg, blocks, reasoning: blocks.flatMap(block => block.type === 'thinking' ? [block.content] : []).join('') };
      }));
      break;

    case 'tool_upsert': {
      ensureAssistantMessage(ms, event.messageId);
      bumpEventCount(event.sessionId);
      ms.patchMessages((prev) =>
        prev.map((msg) => {
          if (msg.id !== event.messageId) return msg;
          const toolKey = toolEntryKey(msg.tools, event.name, event.callId);
          const pending = event.extra?.approvalRequestId;
          const prior = msg.tools?.[toolKey]?.approvalRequestId;
          const key = typeof pending === 'string' && prior && prior !== pending ? pending : toolKey;
          const current = msg.tools?.[key];
          const extra = event.callId ? { ...event.extra, callId: event.callId } : event.extra;
          const currentApprovalResolved = current?.approvalStatus === 'approved'
            || current?.approvalStatus === 'rejected'
            || current?.approvalStatus === 'cancelled';
          const requestedStatus = event.status as NonNullable<Message['tools']>[string]['status'];
          // Approval is an audit state, not the tool outcome. A granted tool
          // still needs to enter running and may subsequently fail.
          const status = current?.approvalStatus === 'rejected'
            || current?.approvalStatus === 'cancelled'
            ? 'completed'
            : current?.status === 'error' && requestedStatus !== 'error'
              ? 'error'
              : requestedStatus;
          return {
            ...msg,
            blocks: upsertToolBlock(msg.blocks, event.name, {
              args: event.args,
              status,
              extra,
            }),
            tools: {
              ...(msg.tools || {}),
              [key]: {
                ...(current || { name: event.name, args: '' }),
                name: event.name,
                args: event.args,
                status,
                ...extra,
                ...(event.extra?.approvalRequestId && !currentApprovalResolved
                  ? { approvalStatus: 'pending' as const }
                  : {}),
              },
            },
          };
        }),
      );
      break;
    }

    case 'tool_result':
      ensureAssistantMessage(ms, event.messageId);
      bumpEventCount(event.sessionId);
      ms.patchMessages((prev) =>
        prev.map((msg) => {
          if (msg.id !== event.messageId) return msg;
          const status = event.failed || isFailedToolOutput(event.output) ? 'error' : 'completed';
          const key = toolEntryKey(msg.tools, event.name, event.callId);
          return {
            ...msg,
            blocks: upsertToolBlock(msg.blocks, event.name, {
              output: event.output,
              status,
              ...(event.callId && { extra: { callId: event.callId } }),
            }),
            tools: {
              ...(msg.tools || {}),
              [key]: {
                ...(msg.tools?.[key] || { name: event.name, args: '' }),
                ...(event.callId && { callId: event.callId }),
                output: event.output,
                status,
              },
            },
          };
        }),
      );
      break;

    case 'approval_requested': {
      ingestApprovalRequestedEvent({
        approvalRequestId: event.approvalRequestId,
        protocol: event.protocol,
        requestSchema: event.requestSchema,
        runId: event.runId,
        name: event.name,
        message: event.message,
        args: event.args,
        approvalLevel: event.approvalLevel,
        previousResponseId: event.previousResponseId,
        sessionId: event.sessionId,
      });
      if (sessionIsOffscreen) break;
      ensureAssistantMessage(ms, event.messageId);
      ms.patchMessages((prev) =>
        prev.map((msg) => {
          if (msg.id !== event.messageId) return msg;
          // Responses publishes a paused tool followed by its decision card.
          // Reuse that row even when several requests share the same name.
          const key = Object.entries(msg.tools || {}).find(([, tool]) =>
            tool.approvalRequestId === event.approvalRequestId)?.[0] ?? event.approvalRequestId;
          const existing = msg.tools?.[key];
          const alreadyResolved = existing?.approvalStatus === 'approved'
            || existing?.approvalStatus === 'rejected'
            || existing?.approvalStatus === 'cancelled';
          const approvalExtra = {
            approvalRequestId: event.approvalRequestId,
            approvalProtocol: event.protocol,
            ...(event.previousResponseId ? { previousResponseId: event.previousResponseId } : {}),
            approvalStatus: alreadyResolved ? existing.approvalStatus : 'pending' as const,
            ...(event.message ? { approvalMessage: event.message } : {}),
            ...(event.approvalLevel ? { approvalLevel: event.approvalLevel } : {}),
          };
          const status = alreadyResolved ? existing.status : 'paused';
          return {
            ...msg,
            // 同步审批状态到 blocks，正文只显示只读状态。
            blocks: upsertToolBlock(msg.blocks, event.name, {
              args: event.args,
              status,
              extra: approvalExtra,
            }),
            tools: {
              ...(msg.tools || {}),
              [key]: {
                ...(existing || {}),
                name: event.name,
                args: event.args,
                status,
                ...approvalExtra,
              },
            },
          };
        }),
      );
      break;
    }

    case 'interaction_submit_rejected':
      ingestInteractionSubmitRejected(event);
      break;

    case 'question_requested': {
      ingestQuestionRequestedEvent({
        questionId: event.questionId,
        questions: event.questions,
        runId: event.runId,
        sessionId: event.sessionId,
      });
      break;
    }

    case 'question_resolved': {
      ingestQuestionResolvedEvent({
        questionId: event.questionId,
        answers: event.answers,
        revision: event.revision,
        sessionId: event.sessionId,
      });
      break;
    }

    case 'approval_resolved':
      ingestApprovalResolvedEvent({
        approvalRequestId: event.approvalRequestId,
        decision: event.decision,
        revision: event.revision,
        sessionId: event.sessionId,
      });
      if (sessionIsOffscreen) break;
      ms.patchMessages((prev) =>
        prev.map((msg) => {
          if (!msg.tools) return msg;
          let changed = false;
          const tools = Object.fromEntries(
            Object.entries(msg.tools).map(([key, tool]) => {
              if (tool.approvalRequestId !== event.approvalRequestId) return [key, tool];
              changed = true;
              const status = event.decision === 'rejected' || event.decision === 'cancelled'
                ? 'completed' as const
                : tool.status === 'paused'
                  ? 'running' as const
                  : tool.status;
              return [key, {
                ...tool,
                status,
                approvalStatus: event.decision,
              }];
            }),
          ) as NonNullable<Message['tools']>;
          if (!changed) return msg;
          return {
            ...msg,
            tools,
            blocks: msg.blocks?.map((block) => {
              if (block.type !== 'tool' || block.extra?.approvalRequestId !== event.approvalRequestId) {
                return block;
              }
              const status = event.decision === 'rejected' || event.decision === 'cancelled'
                ? 'completed' as const
                : block.status === 'paused'
                  ? 'running' as const
                  : block.status;
              return {
                ...block,
                status,
                extra: { ...block.extra, approvalStatus: event.decision },
              };
            }),
          };
        }),
      );
      break;

    case 'system_message':
      ms.patchMessages((prev) => [
        ...prev,
        {
          id: String(Date.now() + Math.random()),
          role: 'system',
          content: event.content,
          timestamp: Date.now(),
        },
      ]);
      break;

    case 'compaction': {
      const compactionId = `compaction-${Date.now()}`;
      const status: Message['status'] =
        event.phase === 'start' ? 'running'
          : event.phase === 'failed' ? 'failed'
          : 'completed';
      const compactionMsg = buildCompactionMessage({
        id: compactionId,
        timestamp: Date.now(),
        status,
        trigger: event.trigger,
        compactedUntilSeqId: event.compactedUntilSeqId,
      });
      ms.patchMessages((prev) => {
        const existingIndex = prev.findIndex((m) => m.id === compactionId);
        if (existingIndex < 0) return [...prev, compactionMsg as Message];
        return prev.map((m) => (m.id === compactionId ? { ...m, ...compactionMsg } : m));
      });
      break;
    }

    case 'stage_changed':
      if (event.stage === 'streaming' || event.stage === 'connecting') {
        const streaming = useStreamingStore.getState();
        if (!sessionIsOffscreen && streaming.banner?.kind === 'error'
          && streaming.banner.sessionId === event.sessionId) {
          streaming.setBanner(null);
        }
        streaming.setSessionStreaming(event.sessionId, true);
      } else if (event.stage === 'completing' || event.stage === 'error' || event.stage === 'cancelled') {
        useStreamingStore.getState().setSessionStreaming(event.sessionId, false);
      }
      break;

    case 'stream_ended':
      useStreamingStore.getState().setSessionStreaming(event.sessionId, false);
      if (event.notice && !sessionIsOffscreen) {
        useStreamingStore.getState().setBanner({ kind: 'error', sessionId: event.sessionId, message: event.notice });
      }
      // 流式结束:把该 session 所有 assistant 消息里仍 streaming 的
      // thinking/text 块置 done。否则纯思考结束(后面无工具/正文打断)时
      // thinking 块一直卡在 streaming,显示"思考中"不完成,要刷新才好。
      if (!sessionIsOffscreen) {
        useMessageStore.getState().patchMessages((prev) =>
          removeOptimisticAssistantMessages(prev).map((msg) => {
            const belongsToEndedRun = !event.runId
              || msg.runId === event.runId
              || msg.invocationId === event.runId;
            if (
              !belongsToEndedRun
              || msg.role !== 'model'
              || !msg.blocks?.some((b) => b.status === 'streaming')
            ) {
              return msg;
            }
            return {
              ...msg,
              blocks: finalizeThinkingBlocks(
                msg.blocks.map((b) =>
                  b.type === 'text' && b.status === 'streaming'
                    ? { ...b, status: 'done' as const }
                    : b,
                ),
              ),
            };
          }),
        );
      }
      globalThis.setTimeout(() => {
        const state = useStreamingStore.getState();
        const activity = state.getSessionActivity(event.sessionId);
        if (activity?.status === 'completed') {
          state.clearSessionActivity(event.sessionId);
        }
      }, 2400);
      break;

    case 'error': {
      const errorMessage = userFacingRunError(event.error);
      useStreamingStore.getState().setSessionStreaming(event.sessionId, false);
      useStreamingStore.getState().updateActivity({
        sessionId: event.sessionId,
        visible: !sessionIsOffscreen,
        status: 'failed',
        phase: '运行失败',
        detail: errorMessage,
        countEvent: false,
      });
      if (!sessionIsOffscreen) {
        // An unconfirmed MCP call already has a transcript warning. Keep
        // the separate banner for rejected submissions and unsent files.
        if (!event.outcomeUnknown || event.unsentAttachments) {
          useStreamingStore.getState().setBanner({
            kind: 'error',
            message: errorMessage,
            sessionId: event.sessionId,
            ...(event.unsentAttachments && { unsentAttachments: true }),
          });
        }
        settleRunningToolsForTerminalStatus(ms, event);
        if (event.unsentAttachments || event.transcriptOwned) break;
        ms.patchMessages((prev) => [
          ...removeOptimisticAssistantMessages(prev),
          {
            id: String(Date.now()),
            role: 'model',
            content: `运行失败：${errorMessage}`,
            timestamp: Date.now(),
          },
        ]);
      }
      break;
    }

    case 'rate_limited':
      useStreamingStore.getState().setSessionStreaming(event.sessionId, false);
      useStreamingStore.getState().updateActivity({
        sessionId: event.sessionId,
        visible: !sessionIsOffscreen,
        status: 'failed',
        phase: '请求被限流',
        countEvent: false,
      });
      if (!sessionIsOffscreen) {
        useStreamingStore.getState().setBanner({
          kind: 'rate_limited',
          message: event.message || '请求过于频繁，请稍后重试',
          retryAfterSec: event.retryAfterSec,
          sessionId: event.sessionId,
        });
        ms.patchMessages(removeOptimisticAssistantMessages);
      }
      break;

    case 'terminal':
      // Responses uses `response.incomplete` as the expected transport stop
      // while an approval remains actionable. Expiring the session here makes
      // the composer card disappear before the user can answer it. Durable
      // run terminal facts still flow through `ingestSessionEventRecord` and
      // close the matching interaction by run id.
      if (
        event.sessionId
        && String(event.status || '').trim().toLowerCase() !== 'incomplete'
      ) {
        if (event.runId) sharedInteractionStore.markRunTerminal(event.sessionId, event.runId);
        else if (!event.outcomeUnknown) sharedInteractionStore.markSessionTerminal(event.sessionId);
      }
      if (!sessionIsOffscreen || owned) settleRunningToolsForTerminalStatus(ms, event);
      break;

    case 'stream_event': {
      const streamSessionId = event.sessionId || event.event.SessionId;
      ingestSessionEventRecord(event.event, streamSessionId || undefined);
      // 记录最后事件 seq,供网络断线后 afterSeqId 续订重连。
      const evtSeq = (event.event as { SeqId?: number }).SeqId;
      if (!sessionIsOffscreen && typeof evtSeq === 'number' && evtSeq > 0) {
        useStreamingStore.getState().setLastSeqId(evtSeq);
      }
      if (streamSessionId) {
        useStreamingStore.getState().updateActivity({ sessionId: streamSessionId, visible: !sessionIsOffscreen });
      }
      const invocationId = String(event.event.InvocationId || '').trim();
      if (!event.transcriptOwned && !sessionIsOffscreen && streamSessionId && invocationId) {
        const runKey = `${streamSessionId}:${invocationId}`;
        const recoveredEvents = mergeSessionEventRecords(
          recoveredEventsByRun.get(runKey) || [],
          [event.event],
        );
        recoveredEventsByRun.set(runKey, recoveredEvents);
        useMessageStore.getState().patchMessages((prev) => {
          // ConversationItem/v1 is the single presentation owner for a
          // canonical run. SubscribeSessionEvents remains useful for durable
          // interactions, checkpoints and lifecycle, but projecting the same
          // output through the legacy read model creates a second live answer.
          const canonicalOwnsRun = prev.some((message) => (
            message.eventType === 'conversation_item_v1'
            && message.runId === invocationId
          ));
          return canonicalOwnsRun
            ? prev
            : mergeRecoveredRunMessages(prev, recoveredEvents, invocationId);
        });
      }
      if (streamSessionId && invocationId && eventHasTerminalRunStatus(event.event)) {
        recoveredEventsByRun.delete(`${streamSessionId}:${invocationId}`);
      }
      if (event.event.EventType === 'run_checkpoint' && streamSessionId) {
        useCheckpointStore.getState().upsertSessionCheckpoint(streamSessionId, event.event);
      }
      {
        const status = sessionEventRunStatus(event.event);
        if (status === 'completed') {
          useStreamingStore.getState().updateActivity({
            sessionId: streamSessionId,
            visible: !sessionIsOffscreen,
            status: 'completed',
            phase: '后台长任务已完成',
            countEvent: false,
          });
        } else if (status === 'cancelled' || status === 'canceled' || status === 'aborted') {
          useStreamingStore.getState().updateActivity({
            sessionId: streamSessionId,
            visible: !sessionIsOffscreen,
            status: 'stopped',
            phase: '后台长任务已取消',
            countEvent: false,
          });
        } else if (status === 'failed' || status === 'error') {
          useStreamingStore.getState().updateActivity({
            sessionId: streamSessionId,
            visible: !sessionIsOffscreen,
            status: 'failed',
            phase: '后台长任务失败',
            countEvent: false,
          });
        }
      }
      break;
    }

    case 'conversation_snapshot': {
      // The durable AG-UI reader and its command replay use the same
      // session sequence. A reconnect may start before the visible answer.
      if (event.replacesInvocationId && wire?.replay?.runId === event.result.runId
        && event.result.cursor < wire.replay.cursor) break;
      const projected = projectConversationStreamForHostedUi(event.result);
      for (const interaction of projected.interactions) {
        sharedInteractionStore.upsert(interaction);
      }
      if (wire && (wire.runId === event.result.runId || wire.runId === event.replacesInvocationId)) {
        // A replay starts before the outage. Keep the visible wire prefix until
        // the replay reaches it, including while the owner is in the background.
        const prefix = wire.message?.content || '';
        const settled = settlesLangGraphReply(event.result);
        if (!wire.replay && prefix && !settled) {
          const text = projected.messages.filter(row => row.role === 'model').map(row => row.content).join('');
          if (text.length < prefix.length && prefix.startsWith(text)) break;
        }
        if (projected.messages.length || settled) wire.replay = event.result;
      }
      if (sessionIsOffscreen) break;
      ms.patchMessages((previous) => mergeConversationRunMessages(
        previous,
        event.result,
        event.optimisticMessageId,
        event.replacesInvocationId,
      ));
      if (event.countEvent !== false) bumpEventCount(event.sessionId);
      break;
    }

    case 'a2ui_surface_begin':
    case 'a2ui_surface_update':
    case 'a2ui_surface_end':
    case 'a2ui_interaction': {
      if (!event.surfaceId) break;
      const { runId, surfaceId } = event;
      const id = runId ? `a2ui-${JSON.stringify([runId, surfaceId])}` : `a2ui-${surfaceId}`;
      useMessageStore.getState().patchMessages(prev => {
        const old = prev.find(row => row.id === id);
        if (event.type === 'a2ui_interaction') {
          if (!old?.a2ui) return prev;
          const pendingInteraction = { interactionId: event.interactionId, kind: event.kind, inputSchema: event.inputSchema };
          return prev.map(row => row === old ? { ...row, a2ui: { ...old.a2ui!, pendingInteraction } } : row);
        }
        if (event.type === 'a2ui_surface_end') return prev.filter(row => row !== old);
        const begin = event.type === 'a2ui_surface_begin';
        if (!begin && !old) return prev;
        const messages = surfaceOperations(begin ? 'begin' : 'update', surfaceId, event.surface);
        const next: Message = {
          ...old, id, role: 'a2ui', content: '', timestamp: old?.timestamp ?? Date.now(),
          ...(runId ? { invocationId: runId } : {}),
          a2ui: { ...old?.a2ui, surfaceId, surface: event.surface },
          aguiActivity: mergeA2uiActivity(begin ? undefined : old?.aguiActivity, { surfaceId, runId, messages }),
        };
        return old ? prev.map(row => row === old ? next : row) : [...prev, next];
      });
      break;
    }

    case 'agui_activity': {
      useMessageStore.getState().patchMessages((prev) => {
        const target = prev.find(message => message.id === event.messageId);
        const runId = event.runId || target?.runId || target?.invocationId;
        const msgId = `agui-a2ui-${JSON.stringify([runId || event.messageId, event.interactionId || '', event.surfaceId])}`;
        const incoming = { surfaceId: event.surfaceId, messages: event.messages,
          originMessageId: event.messageId,
          ...(runId ? { runId } : {}),
          ...(event.interactionId ? { interactionId: event.interactionId } : {}) };
        // A resumed wire attempt may have a new assistant message ID. The
        // surface still belongs to its original logical interaction/history.
        const owners = prev.flatMap(message => [
          ...(message.aguiActivity ? [{ message, activity: message.aguiActivity }] : []),
          ...(message.aguiActivities || []).map(activity => ({ message, activity })),
        ]);
        const owner = findA2uiActivityOwner(owners, { message: target || { id: event.messageId }, activity: incoming });
        if (owner) return prev.map(message => message !== owner.message ? message : {
          ...message,
          ...(message.aguiActivity === owner.activity ? {
            aguiActivity: mergeA2uiActivity(owner.activity, incoming, event.batchId),
          } : { aguiActivities: message.aguiActivities?.map(activity => activity === owner.activity
            ? mergeA2uiActivity(activity, incoming, event.batchId) : activity) }),
        });
        let attached = false;
        const withAttachedActivity = prev.map((message) => {
          if (message.id !== event.messageId) return message;
          attached = true;
          const prior = message.aguiActivities || [];
          const next = [...prior, mergeA2uiActivity(undefined, incoming, event.batchId)];
          return { ...message, aguiActivities: next };
        });
        if (attached) return withAttachedActivity;

        // An activity can legally arrive before the assistant message. Keep
        // the existing standalone fallback for that edge case and for replay.
        const current = prev.find((message) => message.id === msgId);
        const nextMessage: Message = {
          id: msgId,
          role: 'a2ui',
          content: '',
          timestamp: current?.timestamp || Date.now(),
          ...(runId ? { invocationId: runId } : {}),
          aguiActivity: mergeA2uiActivity(current?.aguiActivity, incoming, event.batchId),
        };
        return current
          ? prev.map((message) => message.id === msgId ? nextMessage : message)
          : [...prev, nextMessage];
      });
      break;
    }
  }
}

export function resetDispatcherState() {
  recoveredEventsByRun.clear();
  // Kept for test and session lifecycle callers. Message existence is now the
  // source of truth, so switching sessions cannot drop a live AG-UI event.
}
