import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { InteractionTray } from '../components/chat/InteractionTray.js';
import { InteractionHistoryAnchor } from '../components/chat/InteractionHistoryAnchor.js';
import { missingSubmittedInputHistory } from '../components/chat/submitted-interaction-history.js';
import type { Message } from '../components/chat/types.js';
import { interactionFromSessionEvent } from '../core/interaction/adapters/session-events.js';
import { InteractionStore } from '../core/interaction/store.js';
import type { Interaction } from '../core/interaction/types.js';

const actions = [
  { name: '保存回执', args: { 行数: 12, 文件: 'preview.csv', token: '[REDACTED]' } },
  { name: '保存回执', args: { 行数: 5 } },
  { name: '生成摘要', args: { 格式: '纯文本' } },
];
const preview = { arguments: { actions }, risk: 'medium' };
const envelope = { family: 'interaction', session_id: 'local', run_id: 'review' };
const requested = interactionFromSessionEvent({
  ...envelope, event_type: 'interaction.requested',
  payload: { interaction_id: 'batch', kind: 'approval', revision: 1, request: {
    request_schema: { type: 'object', properties: { decision: { enum: ['approve', 'reject'] } } },
    presentation: { title: '确认 3 项工具操作', description: JSON.stringify(preview) },
  } },
})!;
const resolved = interactionFromSessionEvent({
  ...envelope, event_type: 'interaction.resolved',
  payload: { interaction_id: 'batch', revision: 2, outcome: 'rejected' },
})!;
const message: Message = { role: 'model', id: 'answer', content: '已结束', runId: 'review', timestamp: 12 };
function tray(record: Interaction) {
  return renderToStaticMarkup(<InteractionTray interactions={[record]} activeIndex={0}
    onSelectIndex={() => {}} onRespond={() => {}} />);
}

describe('one LangChain decision across multiple reviewed actions', () => {
  it('lists every action in order with one decision, including repeated names', () => {
    const html = tray(requested);
    expect(html).toContain('approval-action-list');
    expect(html).toContain('中等风险');
    expect(html.match(/保存回执/g)).toHaveLength(2);
    expect(html.indexOf('生成摘要')).toBeGreaterThan(html.lastIndexOf('保存回执'));
    expect(html).toContain('preview.csv');
    expect(html).toContain('[REDACTED]');
    expect(html).toContain('批准全部');
    expect(html).toContain('拒绝全部');
    expect(html.match(/data-testid="interaction-approve"/g)).toHaveLength(1);
    expect(html.match(/data-testid="interaction-reject"/g)).toHaveLength(1);
  });

  it('preserves unknown disclosures, ordinary tool arguments and incomplete previews', () => {
    for (const value of [
      { ...preview, warning: 'custom warning' },
      { ...preview, previewTruncated: true },
      { arguments: { actions, extra: 'context' } },
      { arguments: { actions: [{ ...actions[0], extra: 'context' }, ...actions.slice(1)] } },
      { arguments: { actions: actions.slice(0, 2) } },
    ]) {
      const html = tray({ ...requested, message: JSON.stringify(value) });
      expect(html).not.toContain('approval-action-list');
      expect(html).toContain('preview.csv');
      if ('warning' in value) expect(html).toContain('custom warning');
      if ('previewTruncated' in value) expect(html).toContain('预览已截断');
    }
    expect(tray({ ...requested, title: 'configure_actions' })).not.toContain('批准全部');
  });

  it.each([true, false])('keeps just one read-only history summary, request first = %s', requestFirst => {
    const store = new InteractionStore();
    for (const event of requestFirst ? [requested, resolved] : [resolved, requested]) store.upsert(event);
    const record = store.get('local', 'batch')!;
    const result = missingSubmittedInputHistory([message], [record, record]);
    expect(result.get('answer')).toEqual([{ interaction: record, anchor: true, surfaceIds: [] }]);
    const html = renderToStaticMarkup(<InteractionHistoryAnchor interaction={record} />);
    expect(html).toContain('已拒绝');
    expect(html.match(/保存回执/g)).toHaveLength(2);
    expect(html).toContain('生成摘要');
    expect(html).not.toMatch(/preview\.csv|token|纯文本|<button|<input|<textarea/);
    expect(missingSubmittedInputHistory([{ ...message, runId: 'other' }], [record]).size).toBe(0);
    expect(missingSubmittedInputHistory([message], [requested]).size).toBe(0);
    const withTool = { ...message, blocks: [{ type: 'tool', toolName: 'review',
      extra: { approvalRequestId: 'batch' } }] } as Message;
    expect(missingSubmittedInputHistory([withTool], [record]).size).toBe(0);
  });
});
