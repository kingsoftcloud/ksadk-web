import { groupThinking } from '../../utils/group-thinking.js';
import { DeferredHistoryContent, DeferredHistoryDetails } from './DeferredHistoryContent.js';
import { useA2uiCatalogRegistry } from '../../core/a2ui/provider.js';
import type { AgentBlockActions } from '../../core/conversation/agent.js';
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';

import {
  Bot,
  Check,
  ChevronDown,
  CircleHelp,
  Copy,
  ListChecks,
  Paperclip,
  RefreshCcw,
  ShieldCheck,
  StopCircle,
  ThumbsDown,
  ThumbsUp,
  Trash2,
  XCircle,
} from 'lucide-react';

import { cn } from '@/lib/utils';

import { MessageMarkdown } from '../MessageMarkdown';
import { AgentBlockView } from './AgentBlockView';
import { HistoryThinkingRow, ProcessingBlocksView, type ProcessingBlocksViewProps } from './ProcessingBlocksView';
import { StatusBanner } from './StatusBanner';
import { HistoryAnchoredRows } from './HistoryAnchoredRows.js';
import { RunProgressIndicator } from './RunProgressIndicator';
import { runProgressLabel } from '../../utils/run-progress.js';
import { shouldRenderFeedbackControls } from '../../utils/feedback.js';
import { formatToolPayload } from '../../utils/tool-display.js';
import { copyTextToClipboard } from '../../utils/clipboard.js';
import { formatDate } from '../../utils/session-helpers.js';
import { calculateVirtualMessageWindow, createVirtualMessageLayout } from '../../utils/message-virtualization.js';
import { distanceFromBottom, shouldShowScrollToBottom } from '../../utils/chat-scroll.js';
import { continuesAssistantTurnAt, isClearedTextReply } from '../../utils/chat-message-grouping.js';

import type { RunActivity } from '../../stores/streaming.js';
import type { SessionCheckpoint } from '../../stores/checkpoint.js';
import type { ComposerContextIndicator, Message, MessageAttachment } from './types';
import type { A2UIClientEventMessage } from '../../core/a2ui/catalog.js';
import { A2UIActivityMessage } from './A2UIActivityMessage';
import { InteractionHistoryAnchor } from './InteractionHistoryAnchor';
import type { Interaction } from '../../core/interaction/types.js';
import { interactionApprovalStatus, interactionInputOutcome } from './approval-status.js';
import { interactionForA2uiActivity, missingSubmittedInputHistory } from './submitted-interaction-history.js';

export type ChatMessageListProps = {
  agentName: string;
  /** Hosts that render their own turn heading may suppress the shared heading. */
  showAgentHeader?: boolean;
  renderProcessingBlock?: ProcessingBlocksViewProps['renderProcessingBlock'];
  /** Host-owned welcome surface; null suppresses it. */
  emptyState?: ReactNode;
  isMobile: boolean;
  isStreaming: boolean;
  activity: RunActivity | null;
  contextIndicator: ComposerContextIndicator;
  messages: Message[];
  /** Show the explicit waiting state until the current run has emitted output. */
  showWaitingIndicator?: boolean;
  isLoadingInitialHistory?: boolean;
  onOpenAttachmentPreview: (attachment: MessageAttachment) => void;
  onRespondToApproval: (options: {
    approvalRequestId: string;
    approve: boolean;
    previousResponseId?: string;
  }) => void;
  onRespondToAguiApproval?: (options: { interruptId: string; approve: boolean }) => void;
  onSubmitAguiAction?: (message: A2UIClientEventMessage) => void;
  onSubmitFeedback: (options: {
    message: Message;
    rating: 'up' | 'down';
    comment?: string;
  }) => void;
  onDeleteFeedback: (message: Message) => void;
  onStopGeneration?: () => void;
  onCancelRemote?: () => void;
  agentBlockActions?: AgentBlockActions;
  onScrollToBottom?: () => void;
  checkpoints?: SessionCheckpoint[];
  onResumeCheckpoint?: (params: { sessionId: string; runId: string; checkpointId: string }) => void;
  /** Interaction records for the current session, used for read-only status and anchors. */
  interactionRecords?: readonly Interaction[];
  scrollRef: RefObject<HTMLDivElement | null>;
  followLatest?: RefObject<boolean>;
  historyScrollPending?: RefObject<boolean>;
  historyRevealPending?: RefObject<boolean>;
  sessionId?: string | null;
  className?: string;
  /** Explicit navigation to a row that may be outside the virtual window. */
  revealMessage?: { id: string; request: number } | null;
};

const DEFAULT_MESSAGE_ROW_HEIGHT = 140;
const MESSAGE_VIRTUALIZATION_OVERSCAN = 4;

function approvalLevelLabel(level?: string) {
  const normalized = String(level || '').trim().toLowerCase();
  if (normalized === 'elevated') return '高风险';
  if (normalized === 'always') return '始终确认';
  if (normalized === 'confirm') return '需确认';
  return level || '';
}

function approvalLevelTone(level?: string) {
  const normalized = String(level || '').trim().toLowerCase();
  return normalized === 'elevated'
    ? 'border-[var(--ksadk-approval-elevated-border)] bg-[var(--ksadk-approval-elevated-background)] text-[var(--ksadk-approval-elevated-foreground)]'
    : 'border-[var(--ksadk-approval-border)] bg-[var(--ksadk-approval-background)] text-[var(--ksadk-approval-foreground)]';
}

function MeasuredMessageRow({
  messageId,
  role,
  run,
  onMeasure,
  children,
  highlighted,
}: {
  messageId: string;
  role: Message['role'];
  run?: string;
  onMeasure: (messageId: string, height: number) => void;
  children: ReactNode;
  highlighted?: boolean;
}) {
  const rowRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const node = rowRef.current;
    if (!node) return undefined;
    const measure = () => onMeasure(messageId, node.offsetHeight);
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [messageId, onMeasure]);

  return (
    <div
      ref={rowRef}
      data-message-id={messageId}
      data-history-role={role}
      data-history-run={run}
      data-search-target={highlighted || undefined}
      tabIndex={-1}
      className="relative flow-root"
    >
      {children}
    </div>
  );
}

function EmptyState({ agentName }: { agentName: string }) {
  return (
    <div className="flex flex-col items-center justify-center min-h-[50vh] px-4">
      <div className="mb-6 h-16 w-16 rounded-2xl bg-gradient-to-br from-blue-500 to-indigo-600
        flex items-center justify-center shadow-lg shadow-blue-500/20">
        <Bot className="h-8 w-8 text-white" />
      </div>
      <h2 className="text-xl font-semibold text-slate-900 dark:text-slate-50">
        有什么我可以帮您的吗？
      </h2>
      <p className="mt-2 text-sm text-slate-500">
        我是 {agentName}，由 Ksyun AgentEngine 驱动
      </p>
    </div>
  );
}

function InitialHistorySkeleton() {
  return (
    <div className="mx-auto flex w-full max-w-[44rem] flex-col gap-5 px-2 py-8" aria-label="正在加载会话历史">
      <div className="h-4 w-28 animate-pulse rounded bg-slate-200/80 dark:bg-slate-800" />
      <div className="h-20 w-4/5 animate-pulse rounded-lg bg-slate-100 dark:bg-slate-900" />
      <div className="ml-auto h-12 w-3/5 animate-pulse rounded-lg bg-slate-100 dark:bg-slate-900" />
      <div className="h-16 w-11/12 animate-pulse rounded-lg bg-slate-100 dark:bg-slate-900" />
    </div>
  );
}

function formatCheckpointPhase(phase?: string) {
  const normalized = String(phase || '').trim();
  if (!normalized) return '保存运行状态';

  const labels: Record<string, string> = {
    stream: '流式执行中',
    running: '运行中',
    interrupted: '已中断',
    cancelled: '已取消',
    completed: '已完成',
    before_tool: '工具执行前',
    after_tool: '工具执行后',
  };

  return labels[normalized] || normalized;
}

function checkpointStatusLabel(status?: string) {
  const normalized = String(status || '').trim().toLowerCase();
  const labels: Record<string, string> = {
    completed: '已完成',
    checkpointed: '已保存',
    running: '执行中',
    ready_to_resume: '可恢复',
    cancelled: '已取消',
    canceled: '已取消',
    failed: '失败',
    pending: '等待中',
  };
  return labels[normalized] || '';
}

function checkpointStepLabel(index: number, checkpoint: SessionCheckpoint) {
  if (checkpoint.stage) return checkpoint.stage;
  if (checkpoint.phase && !['stream', 'running', 'interrupted', 'cancelled', 'completed', 'before_tool', 'after_tool'].includes(checkpoint.phase)) {
    return checkpoint.phase;
  }
  return index === 0 ? '最新状态快照' : `状态快照 #${index + 1}`;
}

function checkpointStageBadge(index: number, total: number) {
  const current = Math.max(1, total - index);
  return `第 ${current}/${Math.max(1, total)} 阶段`;
}

function shortIdentifier(value?: string, prefix = 8, suffix = 4) {
  const text = String(value || '').trim();
  if (!text) return '';
  if (text.length <= prefix + suffix + 1) return text;
  return `${text.slice(0, prefix)}...${text.slice(-suffix)}`;
}

function CheckpointPanel({
  checkpoints,
  isStreaming,
  onResumeCheckpoint,
}: {
  checkpoints: SessionCheckpoint[];
  isStreaming: boolean;
  onResumeCheckpoint?: (params: { sessionId: string; runId: string; checkpointId: string }) => void;
}) {
  if (!checkpoints.length || !onResumeCheckpoint) {
    return null;
  }

  const completedCount = checkpoints.filter(checkpoint => {
    const status = String(checkpoint.status || '').trim().toLowerCase();
    return status === 'completed' || status === 'checkpointed' || status === 'ready_to_resume';
  }).length;

  return (
    <div className="mb-4 rounded-lg border border-slate-200 bg-white px-3 py-3 text-xs text-slate-600 shadow-sm shadow-slate-900/[0.04] dark:border-slate-700 dark:bg-slate-900/70 dark:text-slate-300">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="font-medium text-slate-800 dark:text-slate-100">会话恢复区</div>
          <div className="mt-0.5 text-[11px] text-slate-400">选择 LangGraph 状态快照，从对应图状态继续</div>
        </div>
        <div className="flex flex-shrink-0 items-center gap-1.5">
          {completedCount > 0 ? (
            <span className="rounded-full bg-emerald-50 px-2 py-1 text-[11px] font-medium text-emerald-700 ring-1 ring-emerald-100 dark:bg-emerald-950/25 dark:text-emerald-300 dark:ring-emerald-900/50">
              已捕获 {completedCount} 个快照
            </span>
          ) : null}
          <span className="rounded-full bg-white px-2 py-1 text-[11px] font-medium text-slate-500 ring-1 ring-slate-200 dark:bg-slate-950/40 dark:text-slate-300 dark:ring-slate-700">
            共 {checkpoints.length} 个
          </span>
        </div>
      </div>
      <div className="custom-scrollbar flex max-h-[24rem] flex-col gap-1.5 overflow-y-auto pr-1">
        {checkpoints.map((checkpoint, index) => {
          const disabled = isStreaming || !checkpoint.sessionId;
          const checkpointLabel = checkpointStageBadge(index, checkpoints.length);
          const stepLabel = checkpointStepLabel(index, checkpoint);
          const phaseLabel = formatCheckpointPhase(checkpoint.phase);
          const statusLabel = checkpointStatusLabel(checkpoint.status) || (index === 0 ? '推荐' : '');
          const checkpointShortId = shortIdentifier(checkpoint.checkpointId);
          const runShortId = shortIdentifier(checkpoint.runId, 10, 4);
          const debugTitle = [
            checkpoint.timestamp ? `时间：${formatDate(checkpoint.timestamp)}` : '',
            checkpointShortId ? `checkpoint：${checkpoint.checkpointId}` : '',
            runShortId ? `run：${checkpoint.runId}` : '',
          ].filter(Boolean).join('\n');
          return (
            <div
              key={checkpoint.checkpointId}
              className="grid min-h-[4.35rem] grid-cols-[1.75rem_minmax(0,1fr)_auto] items-center gap-2 rounded-md border border-slate-200/70 bg-slate-50/70 px-2.5 py-2 transition hover:border-blue-200 hover:bg-blue-50/40 dark:border-slate-700/70 dark:bg-slate-950/30 dark:hover:border-blue-800 dark:hover:bg-blue-950/20"
              title={debugTitle || undefined}
            >
              <div className="flex h-7 w-7 items-center justify-center rounded-full bg-white text-emerald-600 ring-1 ring-slate-200 dark:bg-slate-900 dark:text-emerald-300 dark:ring-slate-700">
                <Check className="h-3.5 w-3.5" />
              </div>
              <div className="min-w-0">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="flex-shrink-0 rounded-full bg-blue-50 px-2 py-0.5 text-[11px] font-medium text-blue-600 dark:bg-blue-950/40 dark:text-blue-300">
                    {checkpointLabel}
                  </span>
                  {index === 0 ? (
                    <span className="flex-shrink-0 rounded-full bg-white px-2 py-0.5 text-[11px] font-medium text-blue-600 ring-1 ring-blue-100 dark:bg-slate-950/40 dark:text-blue-300 dark:ring-blue-900/50">
                      最新
                    </span>
                  ) : null}
                  {statusLabel ? (
                    <span className="flex-shrink-0 rounded-full bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-600 dark:bg-emerald-950/30 dark:text-emerald-300">
                      {statusLabel}
                    </span>
                  ) : null}
                  <span className="truncate font-medium text-slate-800 dark:text-slate-100">{stepLabel}</span>
                </div>
                {checkpoint.summary ? (
                  <div className="mt-1 truncate text-[12px] leading-5 text-slate-600 dark:text-slate-300">
                    {checkpoint.summary}
                  </div>
                ) : (
                  <div className="mt-1 text-[12px] leading-5 text-slate-500 dark:text-slate-400">
                    {phaseLabel}
                  </div>
                )}
                <div className="mt-1 flex min-w-0 items-center gap-1.5 text-[11px] leading-4 text-slate-400">
                  {checkpoint.nextAction ? (
                    <span className="truncate text-blue-600 dark:text-blue-300">
                      恢复后阶段：{checkpoint.nextAction}
                    </span>
                  ) : (
                    <span className="truncate">{phaseLabel}</span>
                  )}
                  {checkpoint.timestamp ? <span className="hidden flex-shrink-0 sm:inline">{formatDate(checkpoint.timestamp)}</span> : null}
                </div>
              </div>
              <button
                type="button"
                aria-label={`恢复到${checkpointLabel}`}
                disabled={disabled}
                title={disabled ? '当前会话正在运行，暂不能恢复' : '从该 LangGraph checkpoint 恢复'}
                onClick={() => {
                  if (!checkpoint.sessionId) return;
                  onResumeCheckpoint({
                    sessionId: checkpoint.sessionId,
                    runId: checkpoint.runId,
                    checkpointId: checkpoint.checkpointId,
                  });
                }}
                className="inline-flex h-8 flex-shrink-0 items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 text-[11px] font-medium text-slate-600 transition hover:border-blue-300 hover:text-blue-600 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:border-blue-500 dark:hover:text-blue-300"
              >
                <RefreshCcw className="h-3 w-3" />
                恢复
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function MessageAttachments({
  attachments,
  isMobile,
  onOpenAttachmentPreview,
}: {
  attachments: MessageAttachment[];
  isMobile: boolean;
  onOpenAttachmentPreview: (attachment: MessageAttachment) => void;
}) {
  const formatSize = (value: number | null | undefined) => {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return '';
    if (value < 1024) return `${value} B`;
    if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
    return `${(value / (1024 * 1024)).toFixed(1)} MB`;
  };
  const provenance = (attachment: MessageAttachment) => {
    const state = attachment.status === 'pending' ? '生成中' : attachment.status === 'failed' ? '生成失败' : '';
    const bits = [attachment.type, formatSize(attachment.sizeBytes), state, attachment.runId && `run ${attachment.runId.slice(0, 12)}`].filter(Boolean);
    return bits.join(' · ');
  };
  const hasProvenance = (attachment: MessageAttachment) => Boolean(
    attachment.artifactId || attachment.itemId || attachment.runId || attachment.sizeBytes != null,
  );
  return (
    <div className="mb-3 flex flex-wrap gap-3">
      {attachments.map((attachment, attachmentIndex) =>
        attachment.type.startsWith('image/') ? (
          attachment.url ? (
            <div key={`${attachment.name}-${attachmentIndex}`} className="flex flex-col gap-1">
              <button
                type="button"
                onClick={() => onOpenAttachmentPreview(attachment)}
                className={cn(
                  'group relative overflow-hidden rounded-xl border border-slate-200 shadow-sm dark:border-slate-700',
                  isMobile ? 'w-full max-w-full' : 'max-w-[200px]',
                )}
              >
                <img
                  src={attachment.url}
                  alt={attachment.name}
                  className={cn(
                    'object-cover transition group-hover:scale-[1.02]',
                    isMobile ? 'max-h-[16rem] w-full max-w-full' : 'max-h-[200px] max-w-[200px]',
                  )}
                />
              </button>
              {hasProvenance(attachment) && (
                <span className="max-w-[200px] truncate text-[11px] text-slate-500 dark:text-slate-400" title={`来源 item ${attachment.itemId || '未知'} · run ${attachment.runId || '未知'}`}>
                  {provenance(attachment)}
                </span>
              )}
            </div>
          ) : (
            <div
              key={`${attachment.name}-${attachmentIndex}`}
              className={cn(
                'flex items-center justify-center rounded-xl border border-dashed border-slate-300 bg-slate-50 px-4 text-sm text-slate-500 dark:border-slate-700 dark:bg-slate-900/40 dark:text-slate-400',
                isMobile ? 'h-28 w-full' : 'h-[120px] w-[200px]',
              )}
            >
              {attachment.name}
            </div>
          )
        ) : (
          <div
            key={`${attachment.name}-${attachmentIndex}`}
            className={cn(
              'flex items-center gap-2 rounded-xl border border-slate-200 bg-slate-100 px-3 py-2 shadow-sm dark:border-slate-700 dark:bg-slate-800',
              isMobile ? 'w-full max-w-full' : 'w-max max-w-full',
            )}
          >
            <Paperclip className="h-4 w-4 flex-shrink-0 text-blue-500" />
            {attachment.url ? (
              <a
                href={attachment.url}
                target="_blank"
                rel="noreferrer"
                className="truncate text-sm text-slate-700 hover:underline dark:text-slate-300"
                title={attachment.name}
              >
                {attachment.name}
              </a>
            ) : (
              <span className="truncate text-sm text-slate-700 dark:text-slate-300" title={attachment.name}>
                {attachment.name}
              </span>
            )}
            {hasProvenance(attachment) && (
              <span className="text-[11px] text-slate-500 dark:text-slate-400" title={`来源 item ${attachment.itemId || '未知'} · run ${attachment.runId || '未知'}`}>
                {provenance(attachment)}
              </span>
            )}
          </div>
        ),
      )}
    </div>
  );
}

function SystemMessage({ message }: { message: Message }) {
  if (message.plan) {
    const { steps, runEnded } = message.plan;
    const completed = steps?.filter(step => step.status === 'completed').length;
    const historical = runEnded && steps && completed !== steps.length;
    const title = steps ? '执行计划' : '计划说明';
    return (
      <div className="w-full px-0 py-2 sm:px-4">
        <section aria-label={title} className="mx-auto max-w-3xl rounded-xl border border-neutral-200 px-4 py-3 text-sm dark:border-neutral-800">
          <div className="flex items-center gap-2 font-medium text-neutral-800 dark:text-neutral-200">
            <ListChecks aria-hidden="true" className="h-4 w-4" />
            {title}
            {steps && <span className="ml-auto text-xs tabular-nums text-neutral-500 dark:text-neutral-400">
              {completed} / {steps.length} 已完成
            </span>}
          </div>
          {historical && (
            <p className="mt-2 text-xs text-neutral-500 dark:text-neutral-400">运行结束前的最后进度</p>
          )}
          {steps ? (
            <ol className="mt-3 space-y-2">
              {steps.map(({ step, status }, index) => (
                <li key={index} className="flex items-baseline gap-2">
                  <span className={cn('shrink-0 text-xs font-medium',
                    status === 'completed' ? 'text-emerald-700 dark:text-emerald-400'
                      : !historical && status === 'inProgress' ? 'text-blue-700 dark:text-blue-400'
                        : 'text-neutral-500 dark:text-neutral-400')}>
                    {status === 'completed' ? '已完成' : historical ? '未确认完成'
                      : status === 'inProgress' ? '进行中' : '待执行'}
                  </span>
                  <span className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{step}</span>
                </li>
              ))}
            </ol>
          ) : (
            <p className="mt-2 whitespace-pre-wrap [overflow-wrap:anywhere]">{message.content}</p>
          )}
        </section>
      </div>
    );
  }
  return (
    <div className="w-full px-0 py-2 sm:px-4">
      <div className="mx-auto max-w-3xl rounded-xl border border-neutral-200/70 bg-neutral-50/60 px-4 py-3 text-sm text-neutral-600 dark:border-neutral-800 dark:bg-neutral-900/40 dark:text-neutral-300">
        <div className="flex items-center gap-2 font-medium">
          {message.status === 'running' ? (
            <RefreshCcw className="h-4 w-4 animate-spin text-neutral-600 dark:text-neutral-300" />
          ) : message.status === 'failed' ? (
            <StopCircle className="h-4 w-4 text-rose-600 dark:text-rose-400" />
          ) : message.status === 'cancelled' ? (
            <StopCircle className="h-4 w-4 text-neutral-500 dark:text-neutral-400" />
          ) : (
            <Check className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
          )}
          <span>{message.content}</span>
        </div>
        {message.compactedUntilSeqId ? (
          <div className="mt-1 text-xs text-neutral-700/80 dark:text-neutral-200/80">
            已折叠到会话事件 #{message.compactedUntilSeqId}
          </div>
        ) : null}
        {message.summary ? (
          <details className="mt-3 rounded-xl border border-neutral-200/80 bg-white/70 px-3 py-2 dark:border-neutral-900/60 dark:bg-slate-950/40">
            <summary className="cursor-pointer select-none text-xs font-medium text-neutral-800 dark:text-neutral-200">
              查看压缩摘要
            </summary>
            <div className="mt-2 text-[13px] leading-relaxed text-slate-700 dark:text-slate-200">
              <MessageMarkdown content={message.summary} />
            </div>
          </details>
        ) : null}
      </div>
    </div>
  );
}

function ToolPayloadBlock({
  label,
  tone,
  value,
}: {
  label: string;
  tone: 'input' | 'output' | 'error';
  value: string;
}) {
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const formatted = formatToolPayload(value);

  useEffect(() => {
    if (copyState === 'idle') {
      return undefined;
    }
    const timer = window.setTimeout(() => setCopyState('idle'), 1600);
    return () => window.clearTimeout(timer);
  }, [copyState]);

  const handleCopy = async () => {
    const ok = await copyTextToClipboard(formatted);
    setCopyState(ok ? 'copied' : 'failed');
  };

  return (
    <div>
      <div className="mb-1 flex items-center justify-between gap-2">
        <div
          className={cn(
            'text-xs font-semibold uppercase',
            tone === 'input'
              ? 'text-blue-500'
              : tone === 'error'
                ? 'text-rose-500'
                : 'text-emerald-500',
          )}
        >
          {label}
        </div>
        <button
          type="button"
          onClick={() => { void handleCopy(); }}
          className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-slate-500 transition hover:bg-white hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-900 dark:hover:text-slate-100"
        >
          {copyState === 'copied' ? <Check className="h-3.5 w-3.5 text-emerald-500" /> : <Copy className="h-3.5 w-3.5" />}
          {copyState === 'copied' ? '已复制' : copyState === 'failed' ? '复制失败' : '复制'}
        </button>
      </div>
      <div className="custom-scrollbar max-h-[220px] overflow-y-auto whitespace-pre-wrap break-words rounded-xl border border-slate-200/30 bg-white/70 p-3 text-slate-600 shadow-sm dark:border-slate-800 dark:bg-slate-950/40 dark:text-slate-300 sm:max-h-[300px]">
        {formatted}
      </div>
    </div>
  );
}

export function FeedbackControls({
  isLastMessage,
  isStreaming,
  message,
  onDeleteFeedback,
  onSubmitFeedback,
  alwaysVisible = false,
}: {
  isLastMessage: boolean;
  isStreaming: boolean;
  message: Message;
  onDeleteFeedback: (message: Message) => void;
  onSubmitFeedback: ChatMessageListProps['onSubmitFeedback'];
  /** Public demo and embedded review surfaces may keep the feedback controls visible. */
  alwaysVisible?: boolean;
}) {
  const [commentOpen, setCommentOpen] = useState(false);
  const [comment, setComment] = useState(message.feedback?.comment || '');
  const feedbackAvailable = shouldRenderFeedbackControls(message, isStreaming, isLastMessage);
  const copyAvailable = message.role === 'model' && Boolean(message.content?.trim()) && !(isStreaming && isLastMessage);
  // Intermediate text fragments still offer copy on hover/focus, but an
  // invisible copy-only toolbar must not create a blank row between tools.
  const floatingCopy = !alwaysVisible && !feedbackAvailable && !isLastMessage;
  const pending = Boolean(message.feedback?.pending);
  const rating = message.feedback?.rating;

  const copyMessageText = async () => {
    const text = message.content || '';
    if (text) void (copyTextToClipboard as (t: string) => Promise<boolean>)(text);
  };

  if (!feedbackAvailable && !copyAvailable) {
    return null;
  }

  const submitDownFeedback = () => {
    onSubmitFeedback({ message, rating: 'down', comment });
    setCommentOpen(false);
  };

  return (
    <div
      data-slot="message-actions"
      className={cn(
        'flex flex-col gap-2 transition-opacity duration-150 focus-within:opacity-100',
        floatingCopy ? 'absolute right-4 top-0 z-10 rounded-full bg-background/95' : 'mt-2',
        alwaysVisible ? 'opacity-100' : 'opacity-0 group-hover:opacity-100',
      )}
    >
      <div className="flex flex-wrap items-center gap-1.5 text-xs text-text-muted">
        {copyAvailable && (
          <button
            type="button"
            onClick={() => { void copyMessageText(); }}
            className="inline-flex items-center gap-1 rounded-full px-2 py-1 font-medium text-text-secondary transition hover:bg-muted hover:text-text-primary"
            title="复制"
          >
            <Copy className="h-3.5 w-3.5" />
          </button>
        )}
        {feedbackAvailable && (
          <>
            {copyAvailable && <span className="text-text-muted/60">·</span>}
            <span className="font-medium">本次回复有帮助吗？</span>
            <button
              type="button"
              disabled={pending}
              onClick={() => onSubmitFeedback({ message, rating: 'up', comment: '' })}
              className={cn(
                'inline-flex items-center gap-1 rounded-full border px-2.5 py-1 font-medium transition disabled:cursor-not-allowed disabled:opacity-60',
                rating === 'up'
                  ? 'border-primary/30 bg-primary/10 text-primary'
                  : 'border-border bg-background text-text-secondary hover:border-primary/30 hover:text-primary',
              )}
            >
              <ThumbsUp className="h-3.5 w-3.5" />
              有帮助
            </button>
            <button
              type="button"
              disabled={pending}
              onClick={() => {
                setComment(message.feedback?.comment || '');
                setCommentOpen((open) => !open);
              }}
              className={cn(
                'inline-flex items-center gap-1 rounded-full border px-2.5 py-1 font-medium transition disabled:cursor-not-allowed disabled:opacity-60',
                rating === 'down'
                  ? 'border-rose-300 bg-rose-50 text-rose-600 dark:border-rose-900/70 dark:bg-rose-950/30 dark:text-rose-300'
                  : 'border-border bg-background text-text-secondary hover:border-rose-300 hover:text-rose-600',
              )}
            >
              <ThumbsDown className="h-3.5 w-3.5" />
              需改进
            </button>
            {message.feedback ? (
              <button
                type="button"
                disabled={pending}
                onClick={() => onDeleteFeedback(message)}
                className="inline-flex items-center gap-1 rounded-full border border-transparent px-2 py-1 font-medium text-slate-400 transition hover:border-slate-200 hover:text-slate-700 disabled:cursor-not-allowed disabled:opacity-60 dark:hover:border-slate-800 dark:hover:text-slate-200"
              >
                <Trash2 className="h-3.5 w-3.5" />
                删除反馈
              </button>
            ) : null}
            {pending ? <span className="text-slate-400">提交中…</span> : null}
            {message.feedbackWaiting && <span role="status">回复正在同步，请稍后重试</span>}
            {message.feedbackRejected && <span role="status">反馈未保存，请稍后重试</span>}
          </>
        )}
      </div>
      {commentOpen ? (
        <div className="max-w-xl rounded-2xl border border-rose-100 bg-rose-50/60 p-3 shadow-sm dark:border-rose-900/60 dark:bg-rose-950/20">
          <textarea
            value={comment}
            onChange={(event) => setComment(event.target.value)}
            placeholder="可以补充哪里不准确、缺失或不符合预期。"
            className="min-h-[84px] w-full resize-y rounded-xl border border-rose-100 bg-white px-3 py-2 text-sm text-slate-700 outline-none transition placeholder:text-slate-400 focus:border-rose-300 focus:ring-2 focus:ring-rose-100 dark:border-rose-900/70 dark:bg-slate-950 dark:text-slate-100 dark:focus:border-rose-700 dark:focus:ring-rose-950"
          />
          <div className="mt-2 flex flex-wrap justify-end gap-2">
            <button
              type="button"
              onClick={() => setCommentOpen(false)}
              className="rounded-xl px-3 py-1.5 text-xs font-semibold text-slate-500 transition hover:bg-white hover:text-slate-800 dark:text-slate-400 dark:hover:bg-slate-950 dark:hover:text-slate-100"
            >
              取消
            </button>
            <button
              type="button"
              disabled={pending}
              onClick={submitDownFeedback}
              className="rounded-xl bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white shadow-sm transition hover:bg-rose-500 disabled:cursor-not-allowed disabled:opacity-60"
            >
              提交点踩
            </button>
          </div>
        </div>
      ) : rating === 'down' && message.feedback?.comment ? (
        <div className="max-w-xl rounded-xl border border-rose-100 bg-rose-50/50 px-3 py-2 text-xs text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/20 dark:text-rose-200">
          反馈：{message.feedback.comment}
        </div>
      ) : null}
      {message.feedback?.error ? (
        <div className="text-xs text-rose-600 dark:text-rose-300">{message.feedback.error}</div>
      ) : null}
    </div>
  );
}

function AssistantMessageFrame({ agentName, showAgentHeader, children }: {
  agentName: string;
  showAgentHeader: boolean;
  children: ReactNode;
}) {
  return (
    <div data-slot="assistant-message" className="group relative mx-auto mb-3 w-full max-w-[60rem] px-2 sm:px-4">
      {showAgentHeader && (
        <div data-slot="assistant-header" className="mb-1.5 flex items-center gap-2 text-xs text-text-muted">
          <Bot className="w-3.5 h-3.5" />
          <span>{agentName}</span>
        </div>
      )}
      {children}
    </div>
  );
}

const ChatMessage = memo(function ChatMessage({
  agentName,
  isMobile,
  isStreaming,
  isLastMessage,
  suppressWaitingIndicator = false,
  showAgentHeader,
  message,
  onDeleteFeedback,
  onOpenAttachmentPreview,
  onRespondToApproval,
  onRespondToAguiApproval,
  onSubmitFeedback,
  onSubmitAguiAction,
  interactionRecords,
  agentBlockActions,
  renderProcessingBlock,
}: {
  agentName: string;
  isMobile: boolean;
  isStreaming: boolean;
  isLastMessage: boolean;
  suppressWaitingIndicator?: boolean;
  showAgentHeader: boolean;
  message: Message;
  interactionRecords?: readonly Interaction[];
  agentBlockActions?: AgentBlockActions;
  onDeleteFeedback: (message: Message) => void;
  onOpenAttachmentPreview: (attachment: MessageAttachment) => void;
  onRespondToApproval: ChatMessageListProps['onRespondToApproval'];
  onRespondToAguiApproval?: ChatMessageListProps['onRespondToAguiApproval'];
  onSubmitFeedback: ChatMessageListProps['onSubmitFeedback'];
  onSubmitAguiAction?: ChatMessageListProps['onSubmitAguiAction'];
  renderProcessingBlock?: ChatMessageListProps['renderProcessingBlock'];
}) {
  if (message.role === 'user') {
    return (
      <div className="mb-3 flex justify-end">
        <div data-slot="user-message" className="max-w-[80%] rounded-2xl bg-muted px-3 py-2 text-[14px] leading-relaxed text-foreground">
          {message.attachments?.length ? (
            <MessageAttachments
              attachments={message.attachments}
              isMobile={isMobile}
              onOpenAttachmentPreview={onOpenAttachmentPreview}
            />
          ) : null}
          {message.content}
        </div>
      </div>
    );
  }

  if (message.role === 'a2ui' && message.aguiActivity) {
    const bound = interactionForA2uiActivity(message.aguiActivity, message, interactionRecords);
    return (
      <A2UIActivityMessage
        surfaceId={message.aguiActivity.surfaceId}
        messages={message.aguiActivity.messages}
        disabled={Boolean(message.a2ui || message.aguiActivity.interactionId || bound)}
        boundInteraction={bound}
        onAction={message.a2ui ? undefined : onSubmitAguiAction}
      />
    );
  }

  const reasoningStreaming = isStreaming && isLastMessage && !message.content && !Object.keys(message.tools || {}).length;

  return (
    <AssistantMessageFrame agentName={agentName} showAgentHeader={showAgentHeader}>
      {message.attachments?.length ? (
        <MessageAttachments
          attachments={message.attachments}
          isMobile={isMobile}
          onOpenAttachmentPreview={onOpenAttachmentPreview}
        />
      ) : null}

      {message.agentBlock ? <AgentBlockView key={message.agentBlock.item.itemId} block={message.agentBlock} actions={agentBlockActions} /> : message.blocks?.length ? (
        <ProcessingBlocksView
          message={message}
          isStreaming={isStreaming && isLastMessage}
          onRespondToApproval={onRespondToApproval}
          interactionRecords={interactionRecords}
          onRespondToAguiApproval={onRespondToAguiApproval}
          renderProcessingBlock={renderProcessingBlock}
        />
      ) : (
        <>
      {message.reasoning ? (
        <details className="group/details mb-3 overflow-hidden rounded-md border border-slate-200/80 bg-slate-50/60 text-sm text-slate-600 transition-colors open:bg-white dark:border-slate-700/80 dark:bg-slate-900/40 dark:text-slate-300 dark:open:bg-slate-950/30">
          <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-3 py-2 font-medium outline-none marker:hidden">
            <div className="flex min-w-0 items-center gap-2">
              {!reasoningStreaming ? (
                <Check className="h-4 w-4 text-slate-400" />
              ) : null}
              <span
                className={cn('truncate', reasoningStreaming && 'waiting-thinking-text')}
                data-testid={reasoningStreaming ? 'legacy-thinking-indicator' : undefined}
                role={reasoningStreaming ? 'status' : undefined}
              >
                {reasoningStreaming ? '正在思考…' : '思考过程'}
              </span>
              {!reasoningStreaming ? (
                <span className="rounded-full bg-slate-200/70 px-2 py-0.5 text-[11px] font-medium text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                  已完成
                </span>
              ) : null}
            </div>
            <ChevronDown className="h-4 w-4 flex-shrink-0 text-slate-400 transition-transform group-open/details:rotate-180" />
          </summary>
          <div className="border-t border-slate-200/70 bg-white/70 dark:border-slate-800 dark:bg-slate-950/20">
            <div className="custom-scrollbar max-h-[min(46vh,28rem)] overflow-y-auto px-4 py-3 text-[14px] leading-7 text-slate-600 dark:text-slate-300 [&_p]:my-2 [&_pre]:my-2">
              <MessageMarkdown content={message.reasoning} />
            </div>
          </div>
        </details>
      ) : null}

      {message.tools
        ? Object.values(message.tools).map((snapshot, toolIndex) => {
          const record = interactionRecords?.find(entry => entry.interactionId === snapshot.approvalRequestId);
          const inputOutcome = interactionInputOutcome(record);
          const inputRequest = record?.kind === 'structured_input';
          const tool = {
            ...snapshot,
            status: inputOutcome && snapshot.status === 'paused' ? 'completed' : snapshot.status,
            approvalStatus: inputOutcome === 'submitted' ? undefined
              : interactionApprovalStatus(record) || snapshot.approvalStatus,
          };
          return (
            <details
              key={`${tool.name}-${toolIndex}`}
              // Approval status is the user-facing source of truth. A tool
              // result can settle its execution status before the interrupt
              // is rendered, but a pending decision must remain actionable.
              open={tool.approvalStatus === 'pending' || tool.status === 'paused' ? true : undefined}
              className={cn(
                'group/details mb-2 overflow-hidden rounded-md border text-sm transition-colors',
                tool.status === 'paused'
                  ? 'border-neutral-200/80 bg-neutral-50/25 text-slate-700 dark:border-neutral-900/60 dark:bg-neutral-950/10 dark:text-slate-200'
                  : tool.status === 'error'
                    ? 'border-rose-200/80 bg-rose-50/25 text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/10 dark:text-rose-200'
                    : 'border-slate-200/80 bg-slate-50/40 text-slate-600 dark:border-slate-700/80 dark:bg-slate-900/30 dark:text-slate-300',
              )}
            >
              <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-3 py-2 font-medium">
                <div className="flex items-center gap-2">
                  {tool.status === 'running' ? (
                    <RefreshCcw className="h-4 w-4 animate-spin text-slate-500" />
                  ) : tool.status === 'paused' ? (
                    <ShieldCheck className="h-4 w-4 text-neutral-500" />
                  ) : tool.status === 'error' ? (
                    <XCircle className="h-4 w-4 text-rose-500" />
                  ) : tool.status === 'unknown' ? (
                    <CircleHelp className="h-4 w-4 text-slate-400" />
                  ) : (
                    <Check className="h-4 w-4 text-slate-400" />
                  )}
                  <span>
                    {tool.status === 'unknown'
                      ? '状态未知：'
                      : tool.status === 'error'
                        ? '工具调用失败：'
                        : inputOutcome === 'submitted'
                          ? '已提交：'
                          : tool.approvalStatus === 'pending'
                            ? inputRequest ? '等待填写：' : '等待审批：'
                            : tool.approvalStatus === 'approved'
                              ? '已批准：'
                              : tool.approvalStatus === 'rejected'
                                ? '已拒绝：'
                                : tool.approvalStatus === 'cancelled'
                                  ? '已取消：'
                                  : '工具调用：'}
                    {inputRequest ? record.title || '补充信息' : tool.name}
                  </span>
                </div>
              </summary>
              <div
                className={cn(
                  'flex flex-col gap-3 border-t px-3 py-3 font-mono text-[13px] leading-relaxed',
                  tool.status === 'paused'
                    ? 'border-neutral-200/70 dark:border-neutral-900/60'
                    : tool.status === 'error'
                      ? 'border-rose-200/70 dark:border-rose-900/60'
                      : 'border-slate-200/70 dark:border-slate-800',
                )}
              >
                {tool.approvalRequestId ? (
                  <div className="font-sans text-sm text-slate-700 dark:text-slate-200">
                    <div className="font-medium">
                      {inputOutcome === 'submitted'
                        ? '表单已提交，Agent 已接收。'
                        : tool.approvalStatus === 'approved'
                        ? '已批准该工具调用。'
                        : tool.approvalStatus === 'rejected'
                          ? '已拒绝该工具调用。'
                          : tool.approvalStatus === 'cancelled'
                            ? '已取消该工具调用。'
                          : tool.approvalMessage || '该工具调用需要人工确认后继续。'}
                    </div>
                    {tool.approvalLevel ? (
                      <div className={cn(
                        'mt-2 inline-flex items-center rounded border px-1.5 py-0.5 text-xs font-medium',
                        approvalLevelTone(tool.approvalLevel),
                      )}>
                        审批级别：{approvalLevelLabel(tool.approvalLevel)}
                      </div>
                    ) : null}
                    {tool.serverLabel ? (
                      <div className="mt-1 text-xs text-neutral-700/80 dark:text-neutral-200/80">
                        MCP Server: {tool.serverLabel}
                      </div>
                    ) : null}
                    {tool.approvalStatus === 'pending' ? (
                      <div data-slot="tool-approval-status" className="mt-2 text-xs text-slate-500 dark:text-slate-400">
                        {inputRequest ? '请在输入区填写后提交。' : '请在输入区确认面板中操作。'}
                      </div>
                    ) : tool.approvalStatus ? (
                      <div className="mt-2 inline-flex items-center gap-1.5 text-xs font-medium text-slate-500 dark:text-slate-400">
                        {tool.approvalStatus === 'approved' ? (
                          <Check className="h-3.5 w-3.5 text-emerald-500" />
                        ) : (
                          <XCircle className="h-3.5 w-3.5 text-rose-500" />
                        )}
                        {tool.approvalStatus === 'approved'
                          ? '已批准'
                          : tool.approvalStatus === 'cancelled'
                            ? '已取消'
                            : '已拒绝'}
                      </div>
                    ) : null}
                  </div>
                ) : null}
                {tool.deferredArgs && <DeferredHistoryContent label="完整入参" key={tool.deferredArgs.key} read={tool.deferredArgs.read} />}
                {tool.deferredOutput && <DeferredHistoryContent label="完整出参" key={tool.deferredOutput.key} read={tool.deferredOutput.read} />}
                {tool.args && !tool.deferredArgs ? (
                  <ToolPayloadBlock label="入参 (Args)" tone="input" value={tool.args} />
                ) : null}
                {tool.output && !tool.deferredOutput ? (
                  <ToolPayloadBlock
                    label="输出 (Output)"
                    tone={tool.status === 'error' ? 'error' : 'output'}
                    value={tool.output}
                  />
                ) : null}
              </div>
            </details>
          );
        })
        : null}

      {message.tools
        ? Object.values(message.tools)
            .filter((tool) =>
              interactionRecords?.some(
                (record) => record.interactionId === tool.approvalRequestId,
              ),
            )
            .map((tool) => (
              <InteractionHistoryAnchor
                key={`anchor-${tool.approvalRequestId}`}
                interaction={interactionRecords!.find(
                  (record) => record.interactionId === tool.approvalRequestId,
                )!}
              />
            ))
        : null}

      <div data-slot="assistant-content" className="w-full break-words">
        {message.content ? (
          <MessageMarkdown content={message.content} />
        ) : !suppressWaitingIndicator && ((isStreaming && isLastMessage && !message.reasoning && !message.tools)
          || message.eventType === 'optimistic_assistant_placeholder') ? (
          <span className="relative mt-1 inline-flex h-4 w-4 items-center justify-center" role="status" aria-label="正在生成">
            <span className="waiting-generation-breathe h-2.5 w-2.5 rounded-full" />
          </span>
        ) : null}
      </div>
        </>
      )}

      {message.aguiActivities?.map((activity) => {
        const bound = interactionForA2uiActivity(activity, message, interactionRecords);
        return (
        <A2UIActivityMessage
          key={JSON.stringify([activity.runId || message.runId || message.invocationId || message.id, activity.interactionId, activity.surfaceId])}
          surfaceId={activity.surfaceId}
          messages={activity.messages}
          disabled={Boolean(activity.interactionId || bound)}
          boundInteraction={bound}
          onAction={onSubmitAguiAction}
        />
      ); })}

      <FeedbackControls
        isLastMessage={isLastMessage}
        isStreaming={isStreaming}
        message={message}
        onDeleteFeedback={onDeleteFeedback}
        onSubmitFeedback={onSubmitFeedback}
      />
    </AssistantMessageFrame>
  );
});

export function ChatMessageList({
  agentName,
  showAgentHeader = true,
  renderProcessingBlock,
  emptyState,
  isMobile,
  isStreaming,
  activity,
  contextIndicator,
  messages: sourceMessages,
  showWaitingIndicator = false,
  isLoadingInitialHistory = false,
  onDeleteFeedback,
  onOpenAttachmentPreview,
  onRespondToApproval,
  onRespondToAguiApproval,
  onSubmitFeedback,
  onSubmitAguiAction,
  onStopGeneration,
  onCancelRemote,
  agentBlockActions,
  onScrollToBottom,
  checkpoints = [],
  onResumeCheckpoint,
  interactionRecords,
  scrollRef,
  followLatest,
  historyScrollPending,
  historyRevealPending,
  sessionId,
  className,
  revealMessage,
}: ChatMessageListProps) {
  // CheckpointPanel(会话恢复区)已下线,保留 props 不破坏接口,显式 void 消除未用告警。
  void checkpoints;
  void onResumeCheckpoint;
  void CheckpointPanel;
  // Token usage and stop controls remain in ChatComposer. The passive footer
  // supplements existing reasoning/tool rows without changing their renderers.
  void contextIndicator;
  void onStopGeneration;
  void onCancelRemote;
  // Prepending can replace the first row and the reader. Remember only the
  // disclosure choice for this session, never the body or a pagination cursor.
  const [expandedThoughts, setExpandedThoughts] = useState<string[]>([]);
  useLayoutEffect(() => { setExpandedThoughts([]); }, [sessionId]);
  const historyDisclosure = (key?: string) => key ? {
    open: expandedThoughts.includes(key),
    toggle: () => setExpandedThoughts(previous => previous.includes(key)
      ? previous.filter(value => value !== key) : [...previous, key]),
  } : undefined;
  // Keep grouping, row measurement and reveal indices on the same list.
  const messages = useMemo(() => renderProcessingBlock ? sourceMessages : groupThinking(sourceMessages.filter((message, index) =>
    (isStreaming && index === sourceMessages.length - 1) || !isClearedTextReply(message),
  )), [sourceMessages, isStreaming, renderProcessingBlock]);
  const catalogRegistry = useA2uiCatalogRegistry();
  const progressLabel = useMemo(
    () => runProgressLabel({ isStreaming, activity, messages, interactions: interactionRecords }),
    [activity, interactionRecords, isStreaming, messages],
  );
  const [viewport, setViewport] = useState({ scrollTop: 0, scrollHeight: 0, clientHeight: 0 });
  const { scrollTop, clientHeight } = viewport;
  const [measuredHeights, setMeasuredHeights] = useState<Map<string, number>>(new Map());
  const measuredHeightsRef = useRef(measuredHeights);
  const pendingHeightsRef = useRef(new Map<string, number>());
  const measurementsFrameRef = useRef(0);
  const viewportFrameRef = useRef(0);
  const historyReserveRef = useRef<HTMLDivElement>(null);

  const positionHistoryAnchor = useCallback((scroller: HTMLDivElement, target: number) => {
    const reserve = historyReserveRef.current;
    if (reserve) {
      let reserved = reserve.offsetHeight;
      let range = scroller.scrollHeight - scroller.clientHeight;
      if (target > 0 && range === 0) {
        // scrollHeight is clamped to the viewport when the transcript fits.
        // Temporarily measure it with extra space to find the exact shortfall.
        reserved += scroller.clientHeight + Math.ceil(target);
        reserve.style.height = `${reserved}px`;
        range = scroller.scrollHeight - scroller.clientHeight;
      }
      const needed = target > 0 ? Math.max(0, Math.ceil(target - range + reserved)) : 0;
      reserve.style.height = `${needed}px`;
    }
    scroller.scrollTop = target;
  }, []);

  const syncViewport = useCallback(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    const { scrollTop, scrollHeight, clientHeight } = scroller;
    setViewport(previous => previous.scrollTop === scrollTop
      && previous.scrollHeight === scrollHeight
      && previous.clientHeight === clientHeight
      ? previous : { scrollTop, scrollHeight, clientHeight });
  }, [scrollRef]);

  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return undefined;

    syncViewport();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(syncViewport);
    observer?.observe(scroller);
    if (scroller.firstElementChild instanceof HTMLElement) observer?.observe(scroller.firstElementChild);
    return () => {
      observer?.disconnect();
      cancelAnimationFrame(viewportFrameRef.current);
      cancelAnimationFrame(measurementsFrameRef.current);
    };
  }, [scrollRef, syncViewport]);

  const layout = useMemo(() => createVirtualMessageLayout({
    items: messages, defaultItemHeight: DEFAULT_MESSAGE_ROW_HEIGHT, measuredHeights,
  }), [measuredHeights, messages]);
  const committedLayoutRef = useRef(layout);
  const virtualWindow = useMemo(() => calculateVirtualMessageWindow({
    layout, scrollTop, viewportHeight: clientHeight, overscan: MESSAGE_VIRTUALIZATION_OVERSCAN,
  }), [layout, scrollTop, clientHeight]);

  useLayoutEffect(() => {
    committedLayoutRef.current = layout;
  }, [layout]);

  const applyReadingAnchor = useCallback((scroller: HTMLDivElement, delta: number, historyChanged: boolean) => {
    if (historyChanged) positionHistoryAnchor(scroller, scroller.scrollTop + delta);
    else scroller.scrollTop += delta;
    syncViewport();
  }, [positionHistoryAnchor, syncViewport]);

  const resetHistoryReserve = useCallback(() => {
    if (historyReserveRef.current) historyReserveRef.current.style.height = '0px';
  }, []);

  const flushMeasurements = useCallback(() => {
    cancelAnimationFrame(measurementsFrameRef.current);
    measurementsFrameRef.current = 0;
    const pending = pendingHeightsRef.current;
    if (!pending.size) return;
    const next = new Map(measuredHeightsRef.current);
    for (const [key, height] of pending) next.set(key, height);
    pending.clear();
    measuredHeightsRef.current = next;
    setMeasuredHeights(next);
  }, []);
  // New rows report their sizes in child layout effects. Apply the batch
  // before paint so a page appears with its rows and scroll position together.
  useLayoutEffect(flushMeasurements);

  const updateMeasuredHeight = useCallback((messageId: string, height: number) => {
    const pending = pendingHeightsRef.current;
    if (height === (measuredHeightsRef.current.get(messageId) ?? DEFAULT_MESSAGE_ROW_HEIGHT)) {
      pending.delete(messageId);
      return;
    }
    pending.set(messageId, height);
    if (!measurementsFrameRef.current) measurementsFrameRef.current = requestAnimationFrame(flushMeasurements);
  }, [flushMeasurements]);

  const scheduleViewportSync = useCallback(() => {
    if (viewportFrameRef.current) return;
    viewportFrameRef.current = requestAnimationFrame(() => {
      viewportFrameRef.current = 0;
      const scroller = scrollRef.current;
      const reserve = historyReserveRef.current;
      if (scroller && reserve?.offsetHeight
        && scroller.scrollTop <= Math.max(0, scroller.scrollHeight - reserve.offsetHeight - scroller.clientHeight)) {
        reserve.style.height = '0px';
      }
      syncViewport();
    });
  }, [scrollRef, syncViewport]);

  const unprojectedInputHistory = useMemo(
    () => missingSubmittedInputHistory(messages, interactionRecords, catalogRegistry),
    [messages, interactionRecords, catalogRegistry],
  );

  useEffect(() => {
    if (!revealMessage) return;
    const scroller = scrollRef.current;
    const index = messages.findIndex(message => message.id === revealMessage.id);
    if (!scroller || index < 0) return;
    const behavior = scroller.style.scrollBehavior;
    scroller.style.scrollBehavior = 'auto';
    let frame = 0;
    let attempts = 0;
    let stableFrames = 0;
    let previousTop = -1;
    // Measuring a new virtual window can replace several estimated heights
    // before the requested row mounts. Recompute that row's offset until the
    // window settles, rather than assuming one animation frame is sufficient.
    const reveal = () => {
      const current = committedLayoutRef.current;
      const currentIndex = current.keyIndex.get(revealMessage.id) ?? index;
      const top = current.offsets[currentIndex] ?? 0;
      scroller.scrollTop = Math.max(0, top - 24);
      syncViewport();
      const row = Array.from(scroller.querySelectorAll<HTMLElement>('[data-message-id]'))
        .find(element => element.dataset.messageId === revealMessage.id);
      stableFrames = row && Math.abs(previousTop - top) < 1 ? stableFrames + 1 : 0;
      previousTop = top;
      if (row && (stableFrames >= 3 || attempts >= 30)) {
        scroller.scrollTop += row.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 24;
        row.focus({ preventScroll: true });
        scroller.dispatchEvent(new Event('scroll'));
        scroller.style.scrollBehavior = behavior;
        return;
      }
      if (++attempts < 30) frame = requestAnimationFrame(reveal);
      else scroller.style.scrollBehavior = behavior;
    };
    frame = requestAnimationFrame(reveal);
    return () => { cancelAnimationFrame(frame); scroller.style.scrollBehavior = behavior; };
    // A reveal request is explicit navigation, not an instruction to re-center
    // the reader on every subsequent streaming or history update.
  }, [revealMessage, scrollRef, syncViewport]); // eslint-disable-line react-hooks/exhaustive-deps

  const remainingDistance = distanceFromBottom(viewport);
  const showScrollToBottom = shouldShowScrollToBottom(viewport);
  const showAssistantHeaderAt = (index: number) =>
    showAgentHeader && !continuesAssistantTurnAt(messages, index);

  return (
    <div
      ref={scrollRef}
      onScroll={scheduleViewportSync}
      className={cn(
        'custom-scrollbar relative min-h-0 flex-1 overflow-y-auto',
        isMobile ? 'px-3 py-3' : 'px-4 py-5',
        className,
      )}
      data-slot="message-list"
      style={{ overflowAnchor: 'none' }}
    >
      <div data-slot="message-list-content" className="mx-auto flex w-full max-w-[64rem] flex-col pb-6 sm:pb-8">
        {messages.length === 0 && isLoadingInitialHistory ? (
        <InitialHistorySkeleton />
        ) : messages.length === 0 && !showWaitingIndicator && !progressLabel ? (
        emptyState === undefined ? <EmptyState agentName={agentName} /> : emptyState
        ) : (
          <>
            {messages.length > 0 && <HistoryAnchoredRows
              layout={layout}
              window={virtualWindow}
              scrollRef={scrollRef}
              followLatest={followLatest}
              historyScrollPending={historyScrollPending}
              historyRevealPending={historyRevealPending}
              sessionId={sessionId}
              onAnchor={applyReadingAnchor}
              onReset={resetHistoryReserve}
              renderRow={(entry) => (
              <MeasuredMessageRow
                key={entry.item.id || entry.index}
                messageId={entry.item.id || String(entry.index)}
                role={entry.item.role}
                run={entry.item.runId || entry.item.invocationId}
                highlighted={entry.item.id === revealMessage?.id}
                onMeasure={updateMeasuredHeight}
              >
                {entry.item.historyDetails ? (
                  <DeferredHistoryDetails key={entry.item.id} entries={entry.item.historyDetails} />
                ) : entry.item.readHistoryContent ? (
                  entry.item.historyContentKind === 'reasoning'
                    ? (
                      <AssistantMessageFrame agentName={agentName} showAgentHeader={showAssistantHeaderAt(entry.index)}>
                        <HistoryThinkingRow
                          key={entry.item.historyContentKey || entry.item.id}
                          read={entry.item.readHistoryContent}
                          disclosure={historyDisclosure(entry.item.historyThinkingTailKey || entry.item.historyContentKey)}
                        />
                      </AssistantMessageFrame>
                    )
                    : <DeferredHistoryContent key={entry.item.historyContentKey || entry.item.id} label={entry.item.content} read={entry.item.readHistoryContent} />
                ) : entry.item.role === 'system' ? (
                  <SystemMessage message={entry.item} />
                ) : (
                  <ChatMessage
                    agentName={agentName}
                    isMobile={isMobile}
                    isStreaming={isStreaming}
                    suppressWaitingIndicator={showWaitingIndicator || Boolean(progressLabel)}
                    isLastMessage={entry.index === messages.length - 1}
                    showAgentHeader={showAssistantHeaderAt(entry.index)}
                    renderProcessingBlock={renderProcessingBlock}
                    message={entry.item}
                    agentBlockActions={agentBlockActions}
                    onDeleteFeedback={onDeleteFeedback}
                    onOpenAttachmentPreview={onOpenAttachmentPreview}
                    onRespondToApproval={onRespondToApproval}
                    interactionRecords={interactionRecords}
                    onRespondToAguiApproval={onRespondToAguiApproval}
                    onSubmitFeedback={onSubmitFeedback}
                    onSubmitAguiAction={onSubmitAguiAction}
                  />
                )}
                {unprojectedInputHistory.get(entry.item.id)?.map(({ interaction, anchor, surfaceIds }) => (
                  <div key={`submitted-input-${interaction.interactionId}`} className="mx-auto mb-3 w-full max-w-[60rem] px-2 sm:px-4">
                    {anchor ? <InteractionHistoryAnchor interaction={interaction} standalone /> : null}
                    {surfaceIds.map(surfaceId => <A2UIActivityMessage
                      key={surfaceId} surfaceId={surfaceId} messages={interaction.presentation!.a2ui!.messages}
                      boundInteraction={interaction} disabled />)}
                  </div>
                ))}
              </MeasuredMessageRow>
              )}
            />}
          </>
        )}
        {progressLabel && <div data-testid={showWaitingIndicator ? 'waiting-first-token' : undefined}>
          <RunProgressIndicator label={progressLabel} />
        </div>}
        <div ref={historyReserveRef} aria-hidden="true" className="shrink-0" />
      </div>
      <StatusBanner />
      {showScrollToBottom ? (
        // Keep the button out of the scroll range. Removing it must not
        // clamp the scroll position while a history anchor is being held.
        <div className="pointer-events-none sticky bottom-0 z-20 h-0">
          <button
            type="button"
            aria-label="回到底部"
            data-distance-from-bottom={Math.round(remainingDistance)}
            onClick={() => {
              resetHistoryReserve();
              if (onScrollToBottom) {
                onScrollToBottom();
                return;
              }
              const scroller = scrollRef.current;
              if (scroller) scroller.scrollTo({ top: scroller.scrollHeight, behavior: 'auto' });
            }}
            className="pointer-events-auto absolute bottom-4 left-1/2 flex h-9 w-9 -translate-x-1/2 items-center justify-center rounded-full border border-border bg-surface text-text-secondary shadow-[0_8px_24px_rgba(15,23,42,0.12)] transition hover:text-text-primary"
            title="回到底部"
          >
            {isStreaming ? (
              <span aria-hidden="true" className="flex items-center gap-0.5" data-scroll-indicator="streaming">
                {[0, 1, 2].map((index) => (
                  <span
                    key={index}
                    className="h-1 w-1 animate-bounce rounded-full bg-current motion-reduce:animate-none"
                    style={{ animationDelay: `${index * 120}ms` }}
                  />
                ))}
              </span>
            ) : (
              <ChevronDown aria-hidden="true" className="h-5 w-5" data-scroll-indicator="idle" />
            )}
          </button>
        </div>
      ) : null}
    </div>
  );
}
