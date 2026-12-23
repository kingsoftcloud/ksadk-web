import { McpAuthorizationCard } from './McpAuthorizationCard.js';
import { approvalRiskLabels, batchApproval } from './batch-approval.js';
import type { McpAuthorizationRequest, McpAuthorizationSnapshot } from '../../core/mcp-authorization/types.js';
import { useA2uiCatalogRegistry } from '../../core/a2ui/provider.js';
import { jsonValue, type JsonValue } from '../../types/json-value.js';
import { useState } from 'react';
import {
  ArrowRight,
  ChevronLeft,
  ChevronRight,
  MessageCircleQuestion,
  LoaderCircle,
  Pencil,
  X,
} from 'lucide-react';
import { cn } from '../../lib/utils';
import { useImeComposition } from '../../hooks/useImeComposition.js';
import type {
  Interaction,
  InteractionAction,
} from '../../core/interaction/types.js';
import {
  validateA2uiPresentation,
  validatedApprovalA2ui,
  type A2uiRenderMode,
} from '../../core/interaction/a2ui-validate.js';
import { interactionIdempotencyKey } from '../../core/interaction/types.js';
import { JsonSchemaInputForm } from './JsonSchemaInputForm';
import { InteractionA2uiSurface } from './InteractionA2uiSurface';
import { a2uiApprovalBindings } from '../../core/interaction/a2ui-approval.js';
import { isLegacyA2uiInput } from '../../core/interaction/legacy-a2ui.js';

export type InteractionTrayRespondInput = {
  interactionId: string;
  expectedRevision: number;
  action: InteractionAction;
  response: JsonValue;
  idempotencyKey: string;
};

export type InteractionTrayProps = {
  /** Pending (and in-flight) interactions for the current session. */
  interactions: readonly Interaction[];
  activeIndex: number;
  onSelectIndex: (index: number) => void;
  onRespond: (input: InteractionTrayRespondInput) => void | Promise<unknown>;
  onCheckStatus?: (sessionId: string) => void;
  /** Local pinned A2UI catalog used for digest validation. */
  localCatalog?: unknown;
  mcpAuthorization?: McpAuthorizationRequest;
  className?: string;
};

function isExpired(interaction: Interaction): boolean {
  if (!interaction.expiresAt) return false;
  const expiry = Date.parse(interaction.expiresAt);
  return Number.isFinite(expiry) && expiry <= Date.now();
}

/**
 * A definitive submit rejection (e.g. first-wins interaction_already_resolved
 * from another tab). The receipt never carries a terminal Interaction fact —
 * only the SessionEvent does — so this is shown as a failed submit, never
 * as resolved/cancelled.
 */
function readSubmitError(
  interaction: Interaction,
): { code: string; message: string; retryable: boolean } | null {
  const error = interaction.extensions.submit_error;
  if (
    typeof error === 'object'
    && error !== null
    && 'code' in error
    && 'message' in error
  ) {
    return {
      code: String(error.code),
      message: String(error.message),
      retryable: Boolean('retryable' in error && error.retryable),
    };
  }
  return null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseRecord(value: unknown): Record<string, unknown> | null {
  const direct = asRecord(value);
  if (direct) return direct;
  if (typeof value !== 'string') return null;
  try {
    return asRecord(JSON.parse(value));
  } catch {
    return null;
  }
}

function shortText(value: unknown): string {
  if (Array.isArray(value)) return value.map(String).join(' ');
  return typeof value === 'string' ? value : '';
}

function approvalSummary(interaction: Interaction): {
  operation: string;
  command: string;
  reason: string;
  cwd: string;
} {
  const detail = parseRecord(interaction.extensions.detail);
  const args = asRecord(parseRecord(interaction.message)?.arguments)
    ? null : parseRecord(interaction.extensions.arguments);
  const source = detail || args || {};
  const rawOperation = interaction.title.replace(/^审批[：:]\s*/, '').trim();
  const operation = ({
    command_execution: '命令执行',
    file_change: '文件修改',
    mcp_tool_call: 'MCP 工具调用',
  } as Record<string, string>)[rawOperation] || "";
  return {
    operation,
    command: shortText(source.command ?? source.cmd),
    reason: shortText(source.reason ?? source.justification),
    cwd: shortText(source.cwd ?? source.workdir),
  };
}

function BatchReview({ batch }: { batch: NonNullable<ReturnType<typeof batchApproval>> }) {
  return (
    <div className="space-y-1.5 text-xs">
      <p>{batch.risk && <strong>{batch.risk} · </strong>}本次决定适用于以下全部操作</p>
      <ol data-testid="approval-action-list" aria-label="待确认的操作" tabIndex={0}
        className="max-h-48 space-y-1 overflow-y-auto rounded-xl bg-[var(--ksadk-interaction-muted-background)] px-3 py-2">
        {batch.actions.map((action, index) => (
          <li key={index} className="flex min-w-0 gap-2 py-0.5 leading-5">
            <span aria-hidden="true" className="tabular-nums text-[var(--ksadk-interaction-muted)]">{index + 1}.</span>
            <div className="min-w-0 break-all">
              <strong>{action.name}</strong>
              <dl className="flex flex-wrap gap-x-4 font-normal">
                {Object.entries(action.args).map(([key, value]) => (
                  <div key={key} className="flex min-w-0 gap-1.5">
                    <dt className="text-[var(--ksadk-interaction-muted)]">{key}</dt>
                    <dd className="min-w-0 whitespace-pre-wrap font-mono">{JSON.stringify(value)}</dd>
                  </div>
                ))}
              </dl>
            </div>
          </li>
        ))}
      </ol>
    </div>
  );
}

function ApprovalMessage({ message }: { message: string }) {
  // Render only the public preview. Unknown fields may be important safety
  // information, so keep the original text for any unrecognized shape.
  const preview = parseRecord(message);
  const args = asRecord(preview?.arguments);
  const risk = typeof preview?.risk === 'string' ? approvalRiskLabels.get(preview.risk) : undefined;
  if (!preview || !args || ('risk' in preview && !risk)
    || ('previewTruncated' in preview && typeof preview.previewTruncated !== 'boolean')
    || Object.keys(preview).some(key => !['arguments', 'risk', 'previewTruncated'].includes(key))) {
    return <p className="whitespace-pre-wrap break-words">{message}</p>;
  }
  return (
    <div className="space-y-1 text-xs">
      {risk && <p className="font-semibold">{risk}</p>}
      {preview.previewTruncated === true && <p className="font-semibold">预览已截断，请核对完整操作后再决定。</p>}
      {Object.keys(args).length > 0 && (
        <dl className="max-h-36 space-y-1 overflow-auto rounded-xl bg-[var(--ksadk-interaction-muted-background)] px-2.5 py-2">
          {Object.entries(args).map(([key, value]) => (
            <div className="flex items-baseline gap-3 leading-5" key={key}>
              <dt className="max-w-[40%] shrink-0 break-all text-[var(--ksadk-interaction-muted)]">{key}</dt>
              <dd className="min-w-0 whitespace-pre-wrap break-all font-mono">{JSON.stringify(value, null, 2)}</dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  );
}

const OUTCOME_LABEL: Record<string, string> = {
  approved: '已同意',
  rejected: '已拒绝',
  submitted: '已提交',
  cancelled: '已取消',
  expired: '已过期',
};

export function InteractionTray({
  interactions,
  activeIndex,
  onSelectIndex,
  onRespond,
  onCheckStatus,
  localCatalog,
  mcpAuthorization,
  className,
}: InteractionTrayProps) {
  const registry = useA2uiCatalogRegistry();
  const [feedback, setFeedback] = useState({ key: '', text: '' });
  const [localError, setLocalError] = useState<{ id: string; message: string } | null>(null);
  const [schemaFormKey, setSchemaFormKey] = useState('');
  const [approvalRenderFailure, setApprovalRenderFailure] = useState('');
  const isImeComposing = useImeComposition();

  const active = interactions[Math.min(activeIndex, Math.max(interactions.length - 1, 0))];
  if (!active) return null;
  const oauth = active.extensions.mcpAuthorization as McpAuthorizationSnapshot | undefined;

  const expired = isExpired(active);
  const accepted = active.status === 'resolving' && Boolean(active.extensions.submit_command_id);
  const submitError = readSubmitError(active);
  const summary = approvalSummary(active);
  const batch = batchApproval(active);
  const approvalPreview = validatedApprovalA2ui(active, registry);
  const approvalKey = JSON.stringify([active.sessionId, active.interactionId, active.revision]);
  const comment = feedback.key === approvalKey ? feedback.text : '';
  const setComment = (text: string) => setFeedback({ key: approvalKey, text });
  const approvalBindings = approvalPreview && approvalRenderFailure !== approvalKey
    ? a2uiApprovalBindings(approvalPreview, registry) : [];
  const customApproval = approvalBindings.length > 0;
  const customApprove = approvalBindings.some(binding => binding.action === 'approve');
  const customReject = approvalBindings.some(binding => binding.action === 'reject');
  const disabled = expired || active.status === 'resolving' || ['resolved', 'cancelled', 'expired'].includes(active.status);
  const presentationMode = validateA2uiPresentation(
    active.presentation?.a2ui,
    localCatalog || registry,
    active.kind === 'structured_input' && Boolean(active.requestSchema),
  );
  // The canonical JSON schema form is also the safe fallback whenever the
  // A2UI presentation cannot be validated: the schema comes from the
  // Runtime-saved request_schema; presentation messages cannot replace it.
  const fallbackSchema = active.requestSchema;
  // A valid layout can still omit a required input. Only offer a fresh form
  // for local validation failures, never for an uncertain server receipt.
  const canUseSchemaForm = active.kind === 'structured_input' && fallbackSchema && !disabled
    && submitError?.code === 'input_response_invalid' && submitError.retryable;
  const mode: A2uiRenderMode =
    active.kind === 'approval'
      ? 'basic-controls'
      : presentationMode === 'a2ui' && schemaFormKey !== approvalKey
        ? 'a2ui'
      : fallbackSchema
        ? 'json-schema-form'
        : 'basic-controls';
  const schemaForForm =
    mode === 'json-schema-form'
      ? fallbackSchema || active.requestSchema
      : active.requestSchema;

  const respond = (action: InteractionAction, response: unknown) => {
    if (disabled) return;
    let answer: JsonValue;
    try { answer = jsonValue(response); } catch {
      setLocalError({ id: approvalKey, message: '答案必须是合法 JSON 值。' }); return;
    }
    setLocalError(null);
    void Promise.resolve(
      onRespond({
        interactionId: active.interactionId,
        expectedRevision: active.revision,
        action,
        response: answer,
        idempotencyKey: interactionIdempotencyKey(active.interactionId, active.revision),
      }),
    ).catch(() => {
      // InteractionClient already records a retryable submit error in the
      // shared store. Avoid an unhandled rejection from a click handler.
    });
  };

  return (
    <div
      data-testid="interaction-tray"
      data-slot="interaction-tray"
      data-ui="interaction-tray"
      data-interaction-status={active.status}
      data-interaction-count={interactions.length}
      role="region"
      aria-label="待确认内容"
      tabIndex={0}
      className={cn('custom-scrollbar mx-auto mb-2 min-h-0 max-h-[min(60dvh,36rem)] w-full max-w-[64rem] overflow-y-auto overscroll-contain px-3 sm:px-4', className)}
    >
      <div
        data-slot="interaction-card"
        className={oauth ? undefined : "rounded-2xl border border-[var(--ksadk-interaction-border)] bg-[var(--ksadk-interaction-background)] px-3 py-3 text-[var(--ksadk-interaction-foreground)] shadow-sm"}
      >
        {(!oauth || interactions.length > 1) && <div className="flex items-center justify-between gap-2 text-xs text-[var(--ksadk-interaction-muted)]">
          <div className="flex min-w-0 items-center gap-1.5">
            <MessageCircleQuestion className="h-3.5 w-3.5 shrink-0" strokeWidth={1.7} aria-hidden="true" />
            <span data-testid="interaction-tray-title">
              {active.title}
            </span>
            {summary.operation && summary.operation !== active.title.trim() ? (
              <span className="truncate text-[11px] text-[var(--ksadk-interaction-muted)]">
                {summary.operation}
              </span>
            ) : null}
          </div>
          <div className="flex items-center gap-1">
            {interactions.length > 1 ? (
              <>
              <button
                type="button"
                data-testid="interaction-tray-prev"
                disabled={activeIndex <= 0}
                onClick={() => onSelectIndex(Math.max(activeIndex - 1, 0))}
                className="rounded p-1 transition hover:bg-[var(--ksadk-interaction-muted-background)] disabled:opacity-30"
                aria-label="上一条待确认"
              >
                <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
              <span data-testid="interaction-tray-count" className="min-w-10 text-center">
                {activeIndex + 1} of {interactions.length}
              </span>
              <button
                type="button"
                data-testid="interaction-tray-next"
                disabled={activeIndex >= interactions.length - 1}
                onClick={() => onSelectIndex(Math.min(activeIndex + 1, interactions.length - 1))}
                className="rounded p-1 transition hover:bg-[var(--ksadk-interaction-muted-background)] disabled:opacity-30"
                aria-label="下一条待确认"
              >
                <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
              </>
            ) : null}
            {!oauth && <button
              type="button"
              data-testid="interaction-cancel"
              disabled={disabled}
              onClick={() => respond('cancel', {})}
              className="rounded p-1 transition hover:bg-[var(--ksadk-interaction-muted-background)] hover:text-[var(--ksadk-interaction-foreground)] disabled:opacity-30"
              aria-label="取消本次确认"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>}
          </div>
        </div>}

        {oauth ? <McpAuthorizationCard key={active.interactionId} sessionId={active.sessionId}
          snapshot={oauth} request={mcpAuthorization} /> : <>
        {active.message && active.message !== summary.command ? (
          <div className="mt-2 whitespace-pre-wrap break-words text-sm font-medium leading-5 text-[var(--ksadk-interaction-foreground)]" data-testid="interaction-tray-message">
            {batch ? <BatchReview batch={batch} />
              : active.kind === 'approval' ? <ApprovalMessage message={active.message} /> : active.message}
          </div>
        ) : null}

        {summary.command || summary.reason || summary.cwd ? (
          <div
            data-slot="interaction-summary"
            className="mt-1.5 space-y-1 rounded-xl bg-[var(--ksadk-interaction-muted-background)] px-2.5 py-2 text-xs leading-5"
          >
            {summary.command ? (
              <code className="block max-h-12 overflow-auto whitespace-pre-wrap break-all font-mono text-[var(--ksadk-interaction-foreground)]">
                {summary.command}
              </code>
            ) : null}
            {summary.reason ? (
              <p className="text-[var(--ksadk-interaction-muted)]">{summary.reason}</p>
            ) : null}
            {summary.cwd ? (
              <p className="truncate font-mono text-[11px] text-[var(--ksadk-interaction-muted)]" title={summary.cwd}>
                {summary.cwd}
              </p>
            ) : null}
          </div>
        ) : null}

        {expired ? (
          <p className="mt-2 text-xs font-medium text-rose-600 dark:text-rose-400" data-testid="interaction-tray-expired">
            该确认已过期（{OUTCOME_LABEL.expired}），等待运行时继续处理。
          </p>
        ) : null}

        {localError?.id === approvalKey ? <p role="alert">{localError.message}</p> : null}
        {submitError ? (
          <p className="mt-2 text-xs font-medium text-rose-600 dark:text-rose-400" data-testid="interaction-tray-error">
            提交失败（{submitError.code}）：{submitError.message}
            {submitError.retryable ? '，可重试。' : ''}
          </p>
        ) : null}

        {!accepted && <>
        {approvalPreview ? (
          <div data-testid={customApproval ? 'interaction-approval-a2ui' : 'interaction-approval-preview'}
            className={customApproval ? undefined : '[&_button]:hidden [&_[role=button]]:hidden'}>
            <InteractionA2uiSurface
              key={JSON.stringify([active.sessionId, active.interactionId, active.revision])}
              a2ui={approvalPreview}
              disabled={disabled || !customApproval}
              onSubmit={() => {}}
              onCancel={() => {}}
              approvalBindings={customApproval ? approvalBindings : undefined}
              onDecision={action => respond(action, { decision: action })}
              onRenderError={customApproval ? () => setApprovalRenderFailure(approvalKey) : undefined}
            />
          </div>
        ) : null}

        {mode === 'a2ui' && canUseSchemaForm ? (
          <button
            type="button"
            className="mt-1 min-h-8 text-xs font-medium underline"
            onClick={() => setSchemaFormKey(approvalKey)}
          >
            用标准表单重新填写
          </button>
        ) : null}
        {mode === 'a2ui' && active.presentation?.a2ui ? (
          <InteractionA2uiSurface
            key={JSON.stringify([active.sessionId, active.interactionId, active.revision])}
            a2ui={active.presentation.a2ui}
            legacyInput={isLegacyA2uiInput(active.requestSchema)}
            disabled={disabled}
            onSubmit={(payload) => respond('submit', payload)}
            onCancel={() => respond('cancel', {})}
          />
        ) : mode === 'json-schema-form' && schemaForForm ? (
          <JsonSchemaInputForm
            key={JSON.stringify([active.sessionId, active.interactionId, active.revision])}
            schema={schemaForForm}
            disabled={disabled}
            onSubmit={value => respond('submit', value)}
            onCancel={() => respond('cancel', {})}
          />
        ) : active.kind === 'approval' ? (!customApprove || !customReject ? (
          <div className="mt-2 flex flex-col gap-1" data-testid="interaction-tray-basic">
            {!customApprove ? <button
              type="button"
              data-testid="interaction-approve"
              disabled={disabled}
              onClick={() => respond('approve', { decision: 'approve' })}
              className="group flex min-h-9 w-full items-center gap-2.5 rounded-xl px-2.5 py-1.5 text-left text-sm font-medium text-[var(--ksadk-interaction-foreground)] transition hover:bg-[var(--ksadk-interaction-muted-background)] disabled:cursor-not-allowed disabled:opacity-55"
            >
              <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[var(--ksadk-interaction-muted-background)] text-xs text-[var(--ksadk-interaction-muted)]">1</span>
              <span className="min-w-0 flex-1">{batch ? '批准全部并继续' : '批准并继续'}</span>
              <ArrowRight className="h-3.5 w-3.5 text-[var(--ksadk-interaction-muted)] opacity-0 transition group-hover:opacity-100" aria-hidden="true" />
            </button> : null}
            {!customReject ? <button
              type="button"
              data-testid="interaction-reject"
              disabled={disabled}
              onClick={() => respond('reject', { decision: 'reject' })}
              className="group flex min-h-9 w-full items-center gap-2.5 rounded-xl px-2.5 py-1.5 text-left text-sm font-medium text-[var(--ksadk-interaction-foreground)] transition hover:bg-[var(--ksadk-interaction-muted-background)] disabled:cursor-not-allowed disabled:opacity-55"
            >
              <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[var(--ksadk-interaction-muted-background)] text-xs text-[var(--ksadk-interaction-muted)]">2</span>
              <span className="min-w-0 flex-1">{batch ? '拒绝全部' : '拒绝'}</span>
              <ArrowRight className="h-3.5 w-3.5 text-[var(--ksadk-interaction-muted)] opacity-0 transition group-hover:opacity-100" aria-hidden="true" />
            </button> : null}
            <label className="mt-0.5 flex min-w-0 items-center gap-2.5 rounded-xl bg-[var(--ksadk-interaction-muted-background)]/60 px-2.5 py-1.5">
              <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-[var(--ksadk-interaction-border)] bg-[var(--ksadk-interaction-control-background)] text-[var(--ksadk-interaction-muted)]">
                <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
              </span>
              <input
                type="text"
                value={comment}
                onChange={(event) => setComment(event.target.value)}
                onKeyDown={(event) => {
                  if (
                    event.key !== 'Enter'
                    || isImeComposing(event)
                    || !comment.trim()
                  ) return;
                  event.preventDefault();
                  respond('cancel', { feedback: comment.trim() });
                }}
                placeholder="告诉 Agent 要如何修改"
                disabled={disabled}
                data-testid="interaction-tray-comment"
                className="h-8 min-w-0 flex-1 border-0 bg-transparent px-0 text-sm font-medium text-[var(--ksadk-interaction-foreground)] outline-none placeholder:text-[var(--ksadk-interaction-muted)] disabled:cursor-not-allowed disabled:opacity-55"
              />
              <button
                type="button"
                data-testid="interaction-feedback-submit"
                aria-label="提交修改意见"
                disabled={disabled || !comment.trim()}
                onClick={() => respond('cancel', { feedback: comment.trim() })}
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[var(--ksadk-interaction-muted)] transition hover:bg-[var(--ksadk-interaction-control-background)] hover:text-[var(--ksadk-interaction-foreground)] disabled:opacity-30"
              >
                <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </label>
          </div>
        ) : null
        ) : (
          <div className="mt-2.5" data-testid="interaction-tray-basic">
            <input
              type="text"
              value={comment}
              onChange={(event) => setComment(event.target.value)}
              onKeyDown={(event) => {
                if (
                  event.key !== 'Enter'
                  || isImeComposing(event)
                  || !comment.trim()
                ) return;
                event.preventDefault();
                respond('submit', { value: comment.trim() });
              }}
              placeholder="输入回复"
              disabled={disabled}
              data-testid="interaction-tray-comment"
              className="mb-2 h-8 w-full rounded-lg border border-[var(--ksadk-interaction-border)] bg-[var(--ksadk-interaction-control-background)] px-2.5 text-sm text-[var(--ksadk-interaction-foreground)] outline-none placeholder:text-[var(--ksadk-interaction-muted)] focus:ring-1 focus:ring-[var(--ksadk-interaction-focus-ring)]"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                data-testid="interaction-submit"
                disabled={disabled}
                onClick={() => respond('submit', { value: comment })}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-[var(--ksadk-interaction-primary-background)] px-3 text-xs font-medium text-[var(--ksadk-interaction-primary-foreground)] shadow-sm transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-55"
              >
                提交
              </button>
            </div>
          </div>
        )}

        </>}
        {active.status === 'resolving' ? (
          <div className="mt-2 flex items-center gap-1.5 text-xs text-[var(--ksadk-interaction-muted)]">
            <p role="status" data-testid="interaction-submit-progress" className="flex items-center gap-1.5">
              <LoaderCircle className="h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden="true" />
              {!accepted ? '正在发送，请稍候…' : active.extensions.submit_processing
                ? 'Agent 正在处理，结果将显示在对话中。'
                : '已提交，等待 Agent 处理。处理结果将显示在对话中。'}
            </p>
            {accepted && onCheckStatus ? (
              <button type="button" className="ml-auto shrink-0 underline underline-offset-2"
                onClick={() => onCheckStatus(active.sessionId)}>检查进度</button>
            ) : null}
          </div>
        ) : null}
        </>}
      </div>
    </div>
  );
}

export function InteractionOutcomeLabel({ outcome }: { outcome: string }) {
  return (
    <span
      className={cn(
        'rounded border px-1.5 py-0.5 text-xs font-medium',
        outcome === 'approved'
          ? 'border-emerald-300 text-emerald-700 dark:border-emerald-900 dark:text-emerald-300'
          : outcome === 'rejected'
            ? 'border-rose-300 text-rose-700 dark:border-rose-900 dark:text-rose-300'
            : 'border-slate-300 text-slate-600 dark:border-slate-700 dark:text-slate-300',
      )}
    >
      {OUTCOME_LABEL[outcome] || outcome}
    </span>
  );
}
