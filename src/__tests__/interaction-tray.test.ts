import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  A2UI_WIRE_VERSION,
  computeA2uiCatalogDigest,
  validateA2uiPresentation,
} from '../core/interaction/a2ui-validate.js';
import { schemaFields } from '../components/chat/schema-fields.js';
import { a2uiCatalog, a2uiManifest } from '../core/a2ui/catalog.js';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { InteractionTray } from '../components/chat/InteractionTray.js';
import { interactionFromSessionEvent } from '../core/interaction/adapters/session-events.js';
import { interactionFromAguiInterrupt } from '../core/interaction/adapters/agui.js';
import { interactionFromResponsesApproval } from '../core/interaction/adapters/responses.js';

function readSource(relativePath: string): string {
  return readFileSync(
    fileURLToPath(new URL(`../${relativePath}`, import.meta.url)),
    'utf-8',
  );
}

describe('InteractionTray contract', () => {
  it('shows a prompt once and retains meaningful operation translations', () => {
    const record = interactionFromAguiInterrupt({ interruptId: 'wait', sessionId: 'session' })!;
    const render = (title: string) => renderToStaticMarkup(createElement(InteractionTray, {
      interactions: [{ ...record, title }], activeIndex: 0, onSelectIndex: () => {}, onRespond: () => {},
    }));
    expect(render('核对迁移方案').split('核对迁移方案')).toHaveLength(2);
    expect(render('审批：检查排班').split('检查排班')).toHaveLength(2);
    expect(render('审批：command_execution')).toContain('命令执行');
  });


  it.each([{}, { type: 'boolean' }])('renders input as input for Schema %j, without approval controls', requestSchema => {
    const records = [
      interactionFromSessionEvent({ family: 'interaction', session_id: 'session',
        event_type: 'interaction.requested', payload: { interaction_id: 'wait', kind: 'structured_input',
          request_schema: requestSchema } })!,
      interactionFromAguiInterrupt({ interruptId: 'wait', sessionId: 'session', requestSchema })!,
    ];
    for (const record of records) {
      expect(record.title).toBe('补充信息');
      const html = renderToStaticMarkup(createElement(InteractionTray, {
        interactions: [record], activeIndex: 0, onSelectIndex: () => {}, onRespond: () => {},
      }));
      expect(html).toContain('interaction-schema-form');
      expect(html).not.toContain('interaction-approve');
      expect(html).not.toContain('批准并继续');
      expect(html).not.toContain('人工确认');
      if (Object.keys(requestSchema).length === 0) {
        expect(html).toContain('interaction-generic-input');
        expect(html).toContain('答案格式');
      }
    }
  });

  it('retains explicit and legacy approvals without converting them to generic input', () => {
    const records = [
      interactionFromSessionEvent({ family: 'interaction', session_id: 'session',
        event_type: 'interaction.requested', payload: { interaction_id: 'wait', kind: 'approval' } })!,
      interactionFromAguiInterrupt({ interruptId: 'wait', sessionId: 'session' })!,
    ];
    for (const record of records) {
      const html = renderToStaticMarkup(createElement(InteractionTray, {
        interactions: [record], activeIndex: 0, onSelectIndex: () => {}, onRespond: () => {},
      }));
      expect(html).toContain('interaction-approve');
      expect(html).toContain('interaction-reject');
      expect(html).not.toContain('interaction-schema-form');
    }
  });

  it('shows a read-only progress check after acceptance and hides the original decision', () => {
    const record = interactionFromSessionEvent({ family: 'interaction', session_id: 'session',
      event_type: 'interaction.requested', payload: { interaction_id: 'wait', kind: 'approval' } })!;
    for (const phase of ['sending', 'accepted', 'processing']) {
      const accepted = phase !== 'sending';
      const html = renderToStaticMarkup(createElement(InteractionTray, {
        interactions: [{ ...record, status: 'resolving', extensions: accepted
          ? { submit_command_id: 'command', submit_processing: phase === 'processing' } : {} }],
        activeIndex: 0, onSelectIndex: () => {}, onRespond: () => {}, onCheckStatus: () => {},
      }));
      expect(html).toContain(phase === 'processing' ? 'Agent 正在处理'
        : accepted ? '已提交，等待 Agent 处理' : '正在发送，请稍候');
      expect(html.includes('检查进度')).toBe(accepted);
      expect(html.includes('interaction-approve')).toBe(!accepted);
      expect(html.includes('interaction-reject')).toBe(!accepted);
      expect(html).toContain('role="status"');
      expect(html).toContain('disabled=""');
    }
  });

  it('renders above the composer inside ConnectedComposer', () => {
    const source = readSource('components/chat/ConnectedComposer.tsx');
    expect(source).toContain('InteractionTray');
    expect(source.indexOf('InteractionTray')).toBeLessThan(
      source.indexOf('<ChatComposer'),
    );
  });

  it('never auto-approves: every submit is an explicit user action', () => {
    const source = readSource('components/chat/InteractionTray.tsx');
    expect(source).toContain("respond('approve'");
    expect(source).toContain("respond('reject'");
    expect(source).toContain('disabled={disabled}');
    // No approval on mount or expiry.
    expect(source).not.toContain('useEffect');
  });

  it('uses the shared Interaction submit path, not protocol branches', () => {
    const source = readSource('components/chat/InteractionTray.tsx');
    expect(source).not.toContain('approvalProtocol');
    expect(source).not.toContain('mcp_approval_response');
    expect(source).not.toContain('resumeAguiInterrupt');
  });

  it('shows pending count and supports queue navigation', () => {
    const source = readSource('components/chat/InteractionTray.tsx');
    expect(source).toContain('data-testid="interaction-tray-count"');
    expect(source).toContain('data-testid="interaction-tray-prev"');
    expect(source).toContain('data-testid="interaction-tray-next"');
  });

  it('uses a compact neutral card with host-overridable style tokens', () => {
    const source = readSource('components/chat/InteractionTray.tsx');
    const styles = readSource('embed.css');
    expect(source).toContain('max-w-[64rem]');
    expect(source).toContain('data-slot="interaction-summary"');
    expect(source).toContain('--ksadk-interaction-primary-background');
    expect(source).not.toContain('bg-emerald-600');
    expect(source).toContain("active.kind === 'approval'");
    expect(styles).toContain('--ksadk-interaction-muted-background');
    expect(styles).toContain('--ksadk-interaction-focus-ring');
  });

  it('submits non-empty custom feedback with Enter outside IME composition', () => {
    const source = readSource('components/chat/InteractionTray.tsx');
    expect(source).toContain("event.key !== 'Enter'");
    expect(source).toContain('isImeComposing(event)');
    expect(source).toContain("respond('cancel', { feedback: comment.trim() })");
    expect(source).toContain("respond('submit', { value: comment.trim() })");
  });

  it('queues approval feedback as the next user turn instead of approving the old command', () => {
    const source = readSource('hooks/useAgentChat.ts');
    expect(source).toContain("input.action === 'cancel'");
    expect(source).toContain("String(input.response.feedback || '').trim()");
    expect(source).toContain("receipt.status === 'accepted' && feedback");
    expect(source).toContain('await submitDraft(feedback, [])');
  });

  it('recognises JSON-schema arrays as multi-select questions', () => {
    expect(schemaFields({
      type: 'object',
      properties: {
        checks: {
          type: 'array',
          items: { type: 'string', enum: ['单测', '端到端', '回归'] },
        },
      },
    })).toMatchObject([{
      name: 'checks',
      type: 'array',
      enumValues: ['单测', '端到端', '回归'],
    }]);
    const source = readSource('components/chat/InteractionSchemaForm.tsx');
    expect(source).toContain("field.type === 'array'");
    expect(source).toContain("'checkbox' : 'radio'");
  });

  it('resolved anchors expand into a read-only snapshot with schema summary', () => {
    const source = readSource('components/chat/InteractionHistoryAnchor.tsx');
    expect(source).toContain("interaction.actor");
    expect(source).toContain('interaction-history-detail');
    expect(source).toContain('requestSchemaKeys');
    // The snapshot is never editable: no inputs, no form, no buttons.
    expect(source).not.toContain('<input');
    expect(source).not.toContain('<form');
    expect(source).not.toContain('<textarea');
    expect(source).not.toContain('<button');
  });

  it('history anchors are read-only: no buttons, retain actor/time/outcome/summary', () => {
    const source = readSource('components/chat/InteractionHistoryAnchor.tsx');
    expect(source).not.toContain('<button');
    expect(source).toContain('interaction.actor');
    expect(source).toContain('interaction.resolvedAt');
    expect(source).toContain('interaction.outcome');
    expect(source).toContain('interaction.responseSummary');
  });

  it('ChatMessageList keeps legacy history read-only even without interaction events', () => {
    const source = readSource('components/chat/ChatMessageList.tsx');
    expect(source).toContain('InteractionHistoryAnchor');
    // Anchors render after the (collapsed) tool details and filter on
    // records whose id matches a tool approvalRequestId.
    const anchorIndex = source.indexOf('interactionRecords?.some');
    expect(anchorIndex).toBeGreaterThan(-1);
    expect(source).not.toContain('允许执行');
    expect(source).not.toContain('onRespondToApproval({');
    expect(source).toContain('请在输入区确认面板中操作。');
    expect(source).toContain("tool.approvalStatus === 'pending' ? (");
  });

  it('keeps all streamed tool approvals read-only', () => {
    const source = readSource('components/chat/ProcessingBlocksView.tsx');
    expect(source).toContain('interactionRecord={record}');
    expect(source).toContain('toolBlockBinding(');
    expect(readSource('components/chat/approval-status.ts')).toContain('entry.extensions.call_id');
    expect(source).toContain("status === 'error' && !cancelledByInteraction");
    expect(source).toContain('output && !cancelledByInteraction');
    expect(source).not.toContain('tool-approval-card');
    expect(source).not.toContain('允许执行');
    expect(source).not.toContain('onRespondToApproval?.(');
    expect(source).toContain('请在输入区确认面板中操作。');
  });
});

describe('A2UI v0.9.1 validation and safe fallback', () => {
  const catalog = a2uiCatalog;

  it('accepts the locked wire version with a matching catalog digest', () => {
    const matching = {
      wireVersion: A2UI_WIRE_VERSION,
      catalogDigest: computeA2uiCatalogDigest(catalog),
      messages: [{ version: 'v0.9.1', createSurface: {
        surfaceId: 'test', catalogId: a2uiManifest.catalog_id,
      } }],
    };
    expect(validateA2uiPresentation(matching, catalog)).toBe('a2ui');
  });

  it('rejects unknown wire versions without ever mapping to approval', () => {
    const future = {
      wireVersion: '1.0',
      catalogDigest: 'whatever',
      messages: [{ id: 'm1' }],
    };
    expect(validateA2uiPresentation(future, catalog)).not.toBe('a2ui');
  });

  it('falls back to the JSON schema form on catalog mismatch', () => {
    const mismatch = {
      wireVersion: A2UI_WIRE_VERSION,
      catalogDigest: 'different-digest',
      messages: [{ inputSchema: { type: 'object' } }],
    };
    expect(validateA2uiPresentation(mismatch, catalog)).toBe('json-schema-form');
  });

  it('falls back to basic controls when no schema is usable', () => {
    expect(validateA2uiPresentation(null, catalog)).toBe('basic-controls');
    expect(
      validateA2uiPresentation(
        { wireVersion: A2UI_WIRE_VERSION, catalogDigest: '', messages: [] },
        catalog,
      ),
    ).toBe('basic-controls');
  });
});


describe('native question fields', () => {
  it('keeps suggested choices and custom answers for a multi-select question', () => {
    expect(schemaFields({ type: 'object', properties: { checks: {
      type: 'array', items: { type: 'string' },
      'x-codex-options': [{ label: '单测' }, { label: '回归' }],
      'x-codex-is-other': true, description: '请选择检查项目',
    } }, required: ['checks'] })).toMatchObject([{
      name: 'checks', type: 'array', enumValues: ['单测', '回归'],
      allowOther: true, required: true, description: '请选择检查项目',
    }]);
  });
});

it('renders plain Responses arguments once without requiring a risk field', () => {
  const record = interactionFromResponsesApproval({ sessionId: 's', approvalRequestId: 'request',
    args: JSON.stringify({ rows: 12, command: 'save review' }), name: 'review' })!;
  const html = renderToStaticMarkup(createElement(InteractionTray, {
    interactions: [record], activeIndex: 0, onSelectIndex: () => {}, onRespond: () => {},
  }));
  expect(html).toContain('rows');
  expect(html.match(/save review/g)).toHaveLength(1);
});

it('renders only the bounded public approval preview and keeps risk and truncation visible', () => {
  const record = interactionFromSessionEvent({ family: 'interaction', session_id: 'session',
    event_type: 'interaction.requested', payload: { interaction_id: 'wait', kind: 'approval' } })!;
  const render = (fields: Record<string, unknown>) => renderToStaticMarkup(createElement(InteractionTray, {
    interactions: [{ ...record, title: 'save_review', message: JSON.stringify(fields) }],
    activeIndex: 0, onSelectIndex: () => {}, onRespond: () => {},
  }));
  const html = render({ arguments: { rows: 12, nested: { token: '[REDACTED]' } },
    risk: 'high', previewTruncated: true });
  expect(html.match(/save_review/g)).toHaveLength(1);
  expect(html).toContain('<dt');
  expect(html).toContain('rows');
  expect(html).toContain('[REDACTED]');
  expect(html).toContain('高风险');
  expect(html).toContain('预览已截断');
  expect(html).not.toContain('&quot;arguments&quot;');
  expect(render({ arguments: {}, warning: 'custom warning' })).toContain('custom warning');
});
