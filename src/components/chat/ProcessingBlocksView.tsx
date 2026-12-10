import { DeferredHistoryContent } from './DeferredHistoryContent.js';
/**
 * 交错 "思考-行动-思考-输出" 渲染,照抄 Wegent/wework 的视觉节奏:
 * - 思考块:默认折叠；流式时只显示"思考中"动效，点击后才显示实时内容
 * - 工具块:单行活动行(图标+状态文案+duration),展开才出详情
 * - 正文块:平铺 markdown
 * 核心是"活动行优先、详情按需",不占大块视觉,保留时间线交错节奏。
 */

import { ChevronDown, FileDiff, Globe2, LoaderCircle, Sparkles, Wrench } from 'lucide-react';
import { Fragment, useId, useState, type ReactNode } from 'react';
import { cn } from '@/lib/utils';
import { MessageMarkdown } from '../MessageMarkdown';
import { splitWorkspaceFilePaths } from '../../utils/workspace-file-paths.js';
import { openWorkspaceFilePreview } from '../../utils/workspace-file-preview-bus.js';
import { parseUnifiedDiff, summarizeDiffSection, isUnifiedDiff } from '../../utils/parse-unified-diff';
import type { Message } from './types';
import type { ProcessingBlock, ThinkingBlock, ToolBlock, TextBlock } from '../../core/run/blocks';
import { InteractionHistoryAnchor } from './InteractionHistoryAnchor';
import type { Interaction } from '../../core/interaction/types';
import { interactionApprovalStatus, interactionInputOutcome } from './approval-status.js';
import { useDeferredHistoryContent } from '../../hooks/useDeferredHistoryContent.js';
import type { ReadHistoryContent } from '../../utils/history-content.js';

type ToolData = NonNullable<Message['tools']>[string];

export interface ProcessingBlocksViewProps {
  message: Message;
  isStreaming: boolean;
  onRespondToApproval?: (p: { approvalRequestId: string; approve: boolean; previousResponseId?: string }) => void;
  onRespondToAguiApproval?: (p: { interruptId: string; approve: boolean }) => void;
  /** Interaction/v1 records enrich the read-only approval status. */
  interactionRecords?: readonly Interaction[];
  /** undefined uses the shared renderer; null deliberately suppresses a block. */
  renderProcessingBlock?: (block: ProcessingBlock, message: Message) => ReactNode | undefined;
  className?: string;
}

/** 折叠容器:单行 summary + 可展开详情,260ms 高度动画。 */
function Collapsible({
  summary,
  children,
  defaultOpen = false,
  streaming = false,
}: {
  summary: ReactNode;
  children: ReactNode;
  defaultOpen?: boolean;
  streaming?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className="mb-1.5">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-1.5 rounded px-1 py-1 text-left text-[13px] text-slate-500 transition-colors hover:bg-slate-100/70 dark:text-slate-400 dark:hover:bg-slate-800/40"
      >
        {streaming ? (
          <LoaderCircle className="h-3.5 w-3.5 animate-spin text-slate-400" />
        ) : (
          <ChevronDown className={cn('h-3.5 w-3.5 text-slate-400 transition-transform', open && 'rotate-90')} />
        )}
        <span className="min-w-0 flex-1 truncate">{summary}</span>
      </button>
      {open && (
        <div className="mt-1.5 border-l border-slate-200 pl-3.5 dark:border-slate-700/60">
          {children}
        </div>
      )}
    </div>
  );
}

function ThinkingDisclosure({ detailId, open, onToggle, generating = false, length, children }: {
  detailId: string;
  open: boolean;
  onToggle: () => void;
  generating?: boolean;
  length?: number;
  children: ReactNode;
}) {
  return (
    <div className="mb-1.5 min-w-0">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={detailId}
        onClick={onToggle}
        className="inline-flex max-w-full items-center gap-1.5 rounded px-1 py-1 text-left text-[13px] leading-5 text-slate-400 transition-colors hover:text-slate-600 dark:text-slate-500 dark:hover:text-slate-300"
      >
        {!generating && <Sparkles className="h-3.5 w-3.5 shrink-0" />}
        <span
          className={cn('min-w-0 truncate', generating && 'waiting-thinking-text')}
          data-testid={generating ? 'thinking-indicator' : undefined}
          role={generating ? 'status' : undefined}
        >
          {generating ? '正在思考…' : '已思考'}
        </span>
        {!generating && length !== undefined && (
          <>
            <span className="text-slate-300 dark:text-slate-600">·</span>
            <span className="font-mono text-xs text-slate-400 dark:text-slate-500">{length} 字</span>
          </>
        )}
        <ChevronDown className={cn('h-3.5 w-3.5 shrink-0 transition-transform', open && 'rotate-180')} />
      </button>
      {open && children}
    </div>
  );
}

function ThinkingRow({ block, generating }: { block: ThinkingBlock; generating: boolean }) {
  const [open, setOpen] = useState(false);
  const detailId = `${block.id}-thinking-detail`;

  // 默认折叠时不挂载正文，避免状态行变成不断闪动的预览。
  return (
    <ThinkingDisclosure detailId={detailId} open={open} onToggle={() => setOpen(!open)}
      generating={generating} length={block.content.length}>
      {block.content && (
        <div
          id={detailId}
          className="custom-scrollbar mt-1.5 max-h-[min(46vh,28rem)] overflow-y-auto border-l border-slate-200/80 pl-3.5 text-[12px] leading-5 text-slate-500 dark:border-slate-700/60 dark:text-slate-400 [&_h1]:!mb-2 [&_h1]:!mt-3 [&_h1]:!text-[13px] [&_h2]:!mb-1.5 [&_h2]:!mt-3 [&_h2]:!text-[12px] [&_h3]:!mb-1 [&_h3]:!mt-2.5 [&_h3]:!text-[12px] [&_li]:!text-[12px] [&_li]:!leading-5 [&_p]:!my-1.5 [&_p]:!text-[12px] [&_p]:!leading-5 [&_p]:!text-slate-500 dark:[&_p]:!text-slate-400 [&_pre]:!my-1.5"
        >
          <MessageMarkdown content={block.content} />
        </div>
      )}
    </ThinkingDisclosure>
  );
}

export function HistoryThinkingRow({ read }: { read: ReadHistoryContent }) {
  const detailId = useId();
  const [open, setOpen] = useState(false);
  const { body, error, loading, load } = useDeferredHistoryContent(read);

  return (
    <div className="mx-auto w-full max-w-[60rem] px-2 sm:px-4">
      <ThinkingDisclosure detailId={detailId} open={open} onToggle={() => {
        if (!open && body === undefined && !error) void load();
        setOpen(!open);
      }}>
        <div id={detailId} role="region" aria-label="思考正文" tabIndex={0}
          className="custom-scrollbar mt-1 max-h-[min(28dvh,11rem)] max-w-xl overflow-auto overscroll-contain rounded-md border border-slate-200/80 bg-slate-50/60 px-3 py-2 text-xs leading-5 text-slate-600 dark:border-slate-700/60 dark:bg-slate-800/40 dark:text-slate-400"
        >
          {loading && <p role="status">正在读取思考正文…</p>}
          {error && (
            <p role="alert">
              {error} <button type="button" onClick={() => void load()} className="text-primary underline">重试</button>
            </p>
          )}
          {body !== undefined && <pre className="whitespace-pre-wrap break-words font-sans">{body}</pre>}
        </div>
      </ThinkingDisclosure>
    </div>
  );
}

function ToolRow({
  block,
  tool,
  interactionRecord,
}: {
  block: ToolBlock;
  tool?: ToolData;
  /** The composer tray owns all interaction decisions once normalized. */
  interactionRecord?: Interaction;
}) {
  const inputOutcome = interactionInputOutcome(interactionRecord);
  const snapshotStatus = tool?.status ?? block.status;
  const status = inputOutcome && snapshotStatus === 'paused' ? 'completed' : snapshotStatus;
  const args = tool?.args ?? block.args;
  const output = tool?.output ?? block.output;
  // 审批字段优先从 block.extra 读(approval_requested 同步写进 blocks,key=toolName 一致);
  // fallback 从 tool 读(旧路径,msg.tools 用 approvalRequestId 做 key 可能和 toolName 不一致。
  const extra = (block.extra || {}) as Record<string, unknown>;
  const approvalStatus = inputOutcome === 'submitted' ? undefined
    : interactionApprovalStatus(interactionRecord)
      || (extra.approvalStatus as string)
      || tool?.approvalStatus;
  const approvalRequestId = (extra.approvalRequestId as string) || tool?.approvalRequestId;
  const running = status === 'running';
  const summary = String(extra.summary ?? tool?.summary ?? '').trim();
  const durationMs = Number(extra.durationMs ?? tool?.durationMs);
  // Codex reports a cancelled command as item.failed after the authoritative
  // interaction cancellation. Present that expected terminal state as
  // cancelled instead of turning the user's feedback into an execution error.
  const cancelledByInteraction = approvalStatus === 'cancelled' || approvalStatus === 'rejected';
  const errored = status === 'error' && !cancelledByInteraction;
  const paused = status === 'paused';

  // Approval is an audit trail. The execution result is the primary state,
  // otherwise an earlier “approved” label can hide a later tool failure.
  const prefix = status === 'unknown'
    ? '状态未知'
    : errored
    ? '执行失败'
    : inputOutcome === 'submitted' && !running
      ? '已提交'
      : inputOutcome === 'expired'
        ? '已过期'
    : approvalStatus === 'pending'
      ? interactionRecord?.kind === 'structured_input' ? '等待填写' : '等待确认'
      : approvalStatus === 'rejected'
        ? '已拒绝'
        : approvalStatus === 'cancelled'
          ? '已取消'
        : running
          ? approvalStatus === 'approved' ? '已授权 · 执行中' : '正在运行'
          : approvalStatus === 'approved'
            ? '已授权'
            : paused
              ? '已暂停'
              : '已完成';

  const tone = errored
    ? 'text-rose-500 dark:text-rose-400'
    : paused
      ? 'text-amber-500 dark:text-amber-400'
      : running
        ? 'text-slate-500 dark:text-slate-400'
        : 'text-slate-400 dark:text-slate-500';

  return (
    <Collapsible
      streaming={running && !args /* 还没拿到参数时折叠头转圈 */}
      defaultOpen={approvalStatus === 'pending' || paused}
      summary={
        <span className="flex items-center gap-1.5">
          <Wrench className={cn('h-3.5 w-3.5 shrink-0', tone)} />
          <span className={tone}>{prefix}</span>
          <span className="truncate font-medium text-slate-600 dark:text-slate-300">{interactionRecord?.kind === 'structured_input' ? interactionRecord.title || '补充信息' : block.toolName}</span>
          {summary ? <span className="truncate text-slate-400 dark:text-slate-500">· {summary}</span> : null}
          {Number.isFinite(durationMs) && durationMs >= 0 ? <span className="shrink-0 font-mono text-[11px] text-slate-400 dark:text-slate-500">· {formatToolDuration(durationMs)}</span> : null}
          {running && args && <span className="ml-0.5 animate-pulse text-slate-400">…</span>}
        </span>
      }
    >
      <div className="flex flex-col gap-2.5 py-1 text-[13px]">
        {inputOutcome === 'submitted' ? <div className="font-sans text-xs text-slate-500 dark:text-slate-400">表单已提交，Agent 已接收。</div> : null}
        {approvalRequestId && approvalStatus === 'pending' ? (
          <div data-slot="tool-approval-status" className="flex items-center gap-1.5 font-sans text-xs text-slate-500 dark:text-slate-400">
            <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-400" aria-hidden="true" />
            {interactionRecord?.kind === 'structured_input' ? '请在输入区填写后提交。' : '请在输入区确认面板中操作。'}
          </div>
        ) : null}
        {approvalRequestId && approvalStatus && approvalStatus !== 'pending' && (
          <div className="flex items-center gap-1.5 font-sans text-xs text-slate-500 dark:text-slate-400">
            <span>
              {approvalStatus === 'approved'
                ? '已授权'
                : approvalStatus === 'cancelled'
                  ? '已取消'
                  : '已拒绝'}
            </span>
            {approvalStatus === 'approved' && running ? <span>· 工具执行中</span> : null}
            {approvalStatus === 'approved' && errored ? <span>· 工具执行失败</span> : null}
          </div>
        )}
        {tool?.deferredArgs && <DeferredHistoryContent label="完整入参" key={tool.deferredArgs.key} read={tool.deferredArgs.read} />}
        {tool?.deferredOutput && !cancelledByInteraction && <DeferredHistoryContent label="完整出参" key={tool.deferredOutput.key} read={tool.deferredOutput.read} />}
        {args && !tool?.deferredArgs ? <PayloadBlock label="入参" value={args} tone="input" /> : null}
        {output && !cancelledByInteraction && !tool?.deferredOutput ? renderToolOutput(block.toolName, output, errored) : null}
      </div>
    </Collapsible>
  );
}

/** 按 tool name + output 内容识别渲染:diff→文件改动卡,web search→来源 chip,否则通用 PayloadBlock。 */
function renderToolOutput(toolName: string, output: string, errored: boolean): ReactNode {
  if (isUnifiedDiff(output)) {
    return <FileChangesCard output={output} />;
  }
  const name = toolName.toLowerCase();
  if (name.includes('web_search') || name.includes('search')) {
    const sources = parseWebSearchSources(output);
    if (sources.length > 0) return <WebSearchSourcesChip sources={sources} />;
  }
  return <PayloadBlock label="输出" value={output} tone={errored ? 'error' : 'output'} />;
}

/** 轻量文件改动卡:解析 unified diff 成文件行,显示路径 + +/− 统计(wework FileChangesCard 简化版)。 */
function FileChangesCard({ output }: { output: string }) {
  const sections = parseUnifiedDiff(output);
  const [expanded, setExpanded] = useState(false);
  const visible = expanded ? sections : sections.slice(0, 3);
  return (
    <div className="my-2 overflow-hidden rounded-xl border border-border bg-background">
      <div className="flex items-center gap-1.5 border-b border-border px-3 py-2 text-xs font-medium text-text-secondary">
        <FileDiff className="h-3.5 w-3.5 text-primary" />
        <span>改动 {sections.length} 个文件</span>
      </div>
      <div className="flex flex-col">
        {visible.map((section) => {
          const { added, removed } = summarizeDiffSection(section);
          return (
            <div
              key={section.path}
              className="group/file-change-row flex min-w-0 items-center gap-2 px-3 py-2 text-sm transition-colors hover:bg-muted"
            >
              <span className="min-w-0 flex-1 truncate font-mono text-[13px] text-text-primary">{section.path}</span>
              <span className="flex-shrink-0 text-[11px] font-mono">
                <span className="text-emerald-600">+{added}</span>{' '}
                <span className="text-rose-500">−{removed}</span>
              </span>
            </div>
          );
        })}
      </div>
      {sections.length > 3 ? (
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          className="flex w-full items-center justify-center gap-1 border-t border-border py-1.5 text-xs text-text-muted transition hover:bg-muted hover:text-text-primary"
        >
          {expanded ? '收起' : `展开剩余 ${sections.length - 3} 个文件`}
        </button>
      ) : null}
    </div>
  );
}

/** 尝试从 tool output 解析 web search 来源(JSON 含 url/title 数组,否则空)。 */
function parseWebSearchSources(output: string): { url: string; title: string }[] {
  try {
    const parsed = JSON.parse(output);
    const arr = Array.isArray(parsed) ? parsed : parsed?.results ?? parsed?.sources ?? [];
    if (!Array.isArray(arr)) return [];
    return arr
      .map((item: unknown) => {
        const obj = item as Record<string, unknown>;
        const candidate = String(obj?.url ?? obj?.link ?? obj?.href ?? '');
        let url = '';
        try {
          const protocol = new URL(candidate, typeof window === 'undefined' ? 'http://localhost/' : window.location.href).protocol.toLowerCase();
          if (['http:', 'https:'].includes(protocol)) url = candidate;
        } catch {
          url = '';
        }
        const title = String(obj?.title ?? obj?.name ?? url);
        return url ? { url, title } : null;
      })
      .filter((s): s is { url: string; title: string } => s !== null);
  } catch {
    return [];
  }
}

/** 轻量搜索来源 chip:wework WebSearchSourcesChip 简化版,hover 弹来源列表。 */
function WebSearchSourcesChip({ sources }: { sources: { url: string; title: string }[] }) {
  return (
    <div className="mt-2 flex min-w-0">
      <span className="group/web-search-sources relative inline-flex min-w-0">
        <button
          type="button"
          className="inline-flex h-7 min-w-0 items-center gap-1.5 rounded-md border border-border bg-surface px-2 text-xs text-text-secondary transition-colors hover:bg-muted hover:text-text-primary"
        >
          <Globe2 className="h-3.5 w-3.5 shrink-0" strokeWidth={1.7} />
          <span>来源 · {sources.length}</span>
        </button>
        <span className="absolute bottom-full left-0 z-30 hidden max-w-[calc(100vw-3rem)] pb-1 group-hover/web-search-sources:block">
          <span className="block w-[min(26rem,calc(100vw-3rem))] rounded-xl border border-border bg-popover p-2 text-left text-text-primary shadow-2xl">
            <span className="flex min-w-0 flex-col gap-1">
              {sources.map((source, index) => (
                <a
                  key={`${source.url}-${index}`}
                  href={source.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex min-w-0 items-center gap-2 rounded-lg px-2 py-1.5 text-sm leading-5 text-text-secondary transition-colors hover:bg-muted hover:text-text-primary"
                >
                  <Globe2 className="h-3.5 w-3.5 shrink-0" strokeWidth={1.7} />
                  <span className="min-w-0 flex-1 truncate">{source.title}</span>
                </a>
              ))}
            </span>
          </span>
        </span>
      </span>
    </div>
  );
}

const MAX_TOOL_LOG_PREVIEW_CHARS = 12_000;

function formatToolDuration(durationMs: number): string {
  return durationMs < 1000 ? `${Math.round(durationMs)}ms` : `${(durationMs / 1000).toFixed(1)}s`;
}

function PayloadBlock({ label, tone, value }: { label: string; tone: 'input' | 'output' | 'error'; value: string }) {
  const [expanded, setExpanded] = useState(false);
  const truncated = value.length > MAX_TOOL_LOG_PREVIEW_CHARS;
  const displayValue = truncated && !expanded ? value.slice(0, MAX_TOOL_LOG_PREVIEW_CHARS) : value;
  return (
    <div>
      <div className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-slate-400">{label}</div>
      <pre
        className={cn(
          'custom-scrollbar max-h-60 overflow-auto rounded-lg px-3 py-2 text-[12.5px] leading-relaxed whitespace-pre-wrap break-all',
          tone === 'error'
            ? 'bg-rose-50/60 text-rose-700 dark:bg-rose-950/20 dark:text-rose-200'
            : tone === 'output'
              ? 'bg-emerald-50/40 text-emerald-800 dark:bg-emerald-950/20 dark:text-emerald-200'
              : 'bg-slate-50 text-slate-700 dark:bg-slate-900/40 dark:text-slate-200',
        )}
      >
        {splitWorkspaceFilePaths(displayValue).map((segment, index) =>
          segment.type === 'text' ? (
            <span key={index}>{segment.value}</span>
          ) : (
            <a
              key={index}
              href="#"
              style={{ textDecoration: 'underline', textUnderlineOffset: 2, textDecorationColor: 'rgba(0,0,0,0.35)' }}
              title={`预览 ${segment.value}`}
              onClick={(event) => { event.preventDefault(); openWorkspaceFilePreview(segment.value); }}
            >
              {segment.value}
            </a>
          ),
        )}
      </pre>
      {truncated ? (
        <button
          type="button"
          onClick={() => setExpanded((previous) => !previous)}
          className="mt-1 text-xs text-primary hover:underline"
          aria-expanded={expanded}
        >
          {expanded ? '收起完整日志' : `查看完整日志（已显示前 ${MAX_TOOL_LOG_PREVIEW_CHARS.toLocaleString()} 字符）`}
        </button>
      ) : null}
    </div>
  );
}

function TextRow({ block }: { block: TextBlock }) {
  if (!block.content) return null;
  // 正文块走 MessageMarkdown:流式时标题/列表/粗体/代码块即时渲染。
  return (
    <div className="w-full break-words py-0.5 text-[14px] leading-[1.65]">
      <MessageMarkdown content={block.content} />
    </div>
  );
}

export function ProcessingBlocksView({
  message,
  isStreaming,
  interactionRecords,
  renderProcessingBlock,
  className,
}: ProcessingBlocksViewProps) {
  const blocks: ProcessingBlock[] = message.blocks ?? [];
  return (
    <div className={cn('mb-3 min-w-0', className)} data-slot="processing-blocks">
      {blocks.map((block) => {
        const rendered = renderProcessingBlock?.(block, message);
        if (rendered !== undefined) return <Fragment key={block.id}>{rendered}</Fragment>;
        if (block.type === 'thinking') {
          return <ThinkingRow key={block.id} block={block} generating={isStreaming && block === blocks.at(-1) && block.status === 'streaming'} />;
        }
        if (block.type === 'tool') {
          const blockExtra = (block.extra || {}) as Record<string, unknown>;
          const callId = String(blockExtra.callId || blockExtra.call_id || '');
          const named = message.tools?.[block.toolName];
          const tool = (callId && message.tools?.[callId])
            || Object.values(message.tools || {}).find(entry =>
              (blockExtra.approvalRequestId && entry.approvalRequestId === blockExtra.approvalRequestId)
              || (callId && entry.callId === callId))
            || (!callId || !named?.callId || named.callId === callId ? named : undefined);
          const approvalId = String(blockExtra.approvalRequestId || tool?.approvalRequestId || '');
          const record = approvalId
            ? interactionRecords?.find((entry) => entry.interactionId === approvalId)
            : callId
              ? interactionRecords?.find((entry) => String(entry.extensions.call_id || '') === callId)
              : undefined;
          return (
            <div key={block.id}>
              <ToolRow
                block={block}
                tool={tool}
                interactionRecord={record}
              />
              {record ? <InteractionHistoryAnchor interaction={record} /> : null}
            </div>
          );
        }
        return <TextRow key={block.id} block={block} />;
      })}
    </div>
  );
}
