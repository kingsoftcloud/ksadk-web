import { InteractionOutcomeLabel } from './InteractionTray';
import { batchApproval } from './batch-approval.js';
import { hasRecordedDecision } from './submitted-interaction-history.js';
import type { Interaction } from '../../core/interaction/types.js';
import { submittedResponse } from '../../core/interaction/response-snapshot.js';
import { validatedApprovalA2ui } from '../../core/interaction/a2ui-validate.js';
import { InteractionA2uiSurface } from './InteractionA2uiSurface';
import { JsonSchemaInputSnapshot } from './JsonSchemaInputForm';
import { useA2uiCatalogRegistry } from '../../core/a2ui/provider.js';

function formatTime(value: string | null): string {
  if (!value) return '';
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return value;
  return new Date(parsed).toLocaleString();
}

/**
 * Top-level keys of the interaction's request_schema, shown as a short
 * read-only summary of what was asked. Never renders raw values.
 */
function requestSchemaKeys(
  schema: Record<string, unknown> | null,
): string[] {
  const props = schema?.properties;
  if (typeof props !== 'object' || props === null) return [];
  return Object.keys(props as Record<string, unknown>);
}

/**
 * Read-only anchor for a resolved interaction in chat history.
 * Replaces historical interactive buttons: it retains the actor,
 * decision time, outcome, and a redacted response summary, and expands
 * into a fixed read-only snapshot (native details/summary — no buttons,
 * no inputs, nothing editable).
 */
export function InteractionHistoryAnchor({ interaction, standalone = false }: {
  interaction: Interaction;
  standalone?: boolean;
}) {
  const registry = useA2uiCatalogRegistry();
  // Bound tool rows show their own cancellation. A standalone review may
  // have no corresponding tool row, even after the full run has loaded.
  if (interaction.outcome === 'cancelled' || interaction.status === 'cancelled') {
    if (!standalone || interaction.kind !== 'approval') return null;
    return (
      <div
        data-testid="interaction-history-anchor"
        data-interaction-id={interaction.interactionId}
        data-interaction-status="cancelled"
        className="mt-2 flex flex-wrap items-center gap-2 text-xs text-text-secondary"
      >
        <span className="min-w-0 break-all font-medium">{interaction.title}</span>
        <InteractionOutcomeLabel outcome="cancelled" />
      </div>
    );
  }
  const terminal =
    interaction.status === 'resolved'
    || interaction.status === 'expired';
  const schemaKeys = requestSchemaKeys(interaction.requestSchema);
  const submitted = submittedResponse(interaction);
  const approvalPreview = validatedApprovalA2ui(interaction, registry);
  const batch = terminal && batchApproval(interaction);
  const decisionOnly = schemaKeys.length === 1 && hasRecordedDecision(interaction);

  return (
    <div
      data-testid="interaction-history-anchor"
      data-interaction-id={interaction.interactionId}
      data-interaction-status={interaction.status}
      className="mt-2 rounded-lg border border-border bg-muted/55 px-3 py-2 text-xs text-text-secondary"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 break-all font-medium text-text-primary">{interaction.title}</span>
        <InteractionOutcomeLabel outcome={interaction.outcome || interaction.status} />
      </div>
      {terminal ? (
        <>
          <div className="mt-1 leading-relaxed">
            {interaction.actor ? <span>操作人：{interaction.actor} · </span> : null}
            {interaction.resolvedAt ? <span>决定时间：{formatTime(interaction.resolvedAt)} · </span> : null}
            <span data-testid="interaction-history-response-summary">
              {interaction.responseSummary || '响应内容已脱敏'}
            </span>
          </div>
          <details data-testid="interaction-history-detail" className="mt-1">
            <summary className="cursor-pointer select-none text-text-muted hover:text-text-primary">
              查看确认快照
            </summary>
            <div
              data-testid="interaction-history-snapshot"
              className="mt-1 rounded border border-border bg-card px-2 py-1.5 leading-relaxed text-card-foreground"
            >
              <div>
                操作者：<span data-testid="interaction-history-actor-ref">{interaction.actor || '—'}</span>
              </div>
              <div>
                决定时间：{formatTime(interaction.resolvedAt) || '—'}
              </div>
              {batch ? (
                <ol aria-label="确认范围" className="list-inside list-decimal break-all">
                  {batch.actions.map((action, index) => <li key={index}>{action.name}</li>)}
                </ol>
              ) : decisionOnly ? (
                <div className="break-all">
                  确认范围：{interaction.title}
                  {interaction.outcome === 'approved' && <p>已同意本次操作，执行结果请查看任务记录。</p>}
                </div>
              ) : <div>
                关键参数：
                {schemaKeys.length > 0 ? (
                  <span data-testid="interaction-history-schema-keys">{schemaKeys.join('、')}</span>
                ) : (
                  <span>无结构化参数</span>
                )}
              </div>}
              {approvalPreview ? (
                <div data-testid="interaction-approval-history-preview">
                  <InteractionA2uiSurface a2ui={approvalPreview} disabled onSubmit={() => {}} onCancel={() => {}} />
                </div>
              ) : null}
              {submitted && interaction.requestSchema ? (
                <JsonSchemaInputSnapshot schema={interaction.requestSchema} value={submitted.value} />
              ) : null}
            </div>
          </details>
        </>
      ) : (
        <div className="mt-1">
          状态：{interaction.status === 'pending' ? '待处理（见输入区确认面板）' : '处理中…'}
        </div>
      )}
    </div>
  );
}
