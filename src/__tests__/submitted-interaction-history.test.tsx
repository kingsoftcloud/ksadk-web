import { createRef } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ChatMessageList } from '../components/chat/ChatMessageList.js';
import { ProcessingBlocksView } from '../components/chat/ProcessingBlocksView.js';
import { interactionFromAguiInterrupt } from '../core/interaction/adapters/agui.js';
import { interactionFromSessionEvent } from '../core/interaction/adapters/session-events.js';
import { A2UIActivityMessage } from '../components/chat/A2UIActivityMessage.js';
import { interactionForA2uiActivity, missingSubmittedInputHistory } from '../components/chat/submitted-interaction-history.js';
import { a2uiManifest } from '../core/a2ui/catalog.js';
import { A2uiSurfaces } from '../core/a2ui/surfaces.js';
import type { Message } from '../components/chat/types.js';
import type { Interaction } from '../core/interaction/types.js';

const interaction: Interaction = { interactionId: 'input', sessionId: 'session', runId: 'run', kind: 'structured_input',
  title: '补充资源参数', message: '请填写资源', requestSchema: { type: 'object', properties: { resource: { type: 'string' } } },
  presentation: null, response: { resource: 'accepted-resource' }, status: 'resolved', outcome: 'submitted', revision: 2,
  source: 'interaction_v1', createdAt: '2026-10-22', expiresAt: null, resolvedAt: '2026-10-22', actor: 'user',
  responseSummary: null, extensions: {},
};
const row = (id: string, runId = 'run', seq = 10): Message => ({ id, runId, role: 'model', content: 'Agent completed',
  timestamp: seq, historyOrder: { seq } });
const render = (messages: Message[], records = [interaction]) => renderToStaticMarkup(<ChatMessageList
  agentName="Agent" isMobile={false} isStreaming={false} activity={null} contextIndicator={null} messages={messages}
  interactionRecords={records} scrollRef={createRef()} onOpenAttachmentPreview={() => {}}
  onRespondToApproval={() => {}} onSubmitFeedback={() => {}} onDeleteFeedback={() => {}} />);

describe('approval identities on replayed tool blocks', () => {
  const review = (id: string, runId: string): Interaction => ({
    ...interaction, interactionId: id, runId, title: id, kind: 'approval', outcome: 'approved',
    extensions: { call_id: 'call-1' }, requestSchema: { properties: { decision: { enum: ['approve', 'reject'] } } },
  });
  const first = review('older-review', 'older');
  const second = { ...review('newer-review', 'newer'), outcome: 'rejected' as const };
  const toolRow = (run: string): Message => ({
    ...row(run, run), blocks: [{ id: 'block', type: 'tool', toolName: 'save',
      args: '{}', status: 'completed', extra: { callId: 'call-1' } }],
  });

  it('never borrows a decision from a previous run that reused the provider call ID', () => {
    const current = toolRow('newer');
    const html = render([current], [first]);
    expect(html).not.toContain('older-review');
    const both = render([toolRow('older'), current], [first, second]);
    expect(both.match(/data-interaction-id="older-review"/g)).toHaveLength(1);
    expect(both.match(/data-interaction-id="newer-review"/g)).toHaveLength(1);
    expect(missingSubmittedInputHistory([current], [first, second]).size).toBe(0);
  });

  it('uses matching call identities from both AG-UI and session events', () => {
    const agui = interactionFromAguiInterrupt({
      sessionId: 'session', runId: 'newer', interruptId: 'agui-review', toolCallId: 'call-1',
    })!;
    const native = interactionFromSessionEvent({
      family: 'interaction', session_id: 'session', run_id: 'newer', event_type: 'interaction.requested',
      payload: { kind: 'approval', interaction_id: 'native-review', call_id: 'call-1' },
    })!;
    for (const record of [agui, native]) {
      const html = render([toolRow('newer')], [first, record]);
      expect(html).toContain(`data-interaction-id="${record.interactionId}"`);
      expect(html).not.toContain('older-review');
      expect(html).not.toContain('interaction-approve');
    }
  });

  it('does not rescan every message and approval for each history row', () => {
    const count = 400;
    let messageReads = 0;
    let recordReads = 0;
    const records = Array.from({ length: count }, (_, i) => ({
      ...review('review-' + i, 'run-' + i),
      extensions: { get call_id() { recordReads++; return i % 2 ? 'call-1' : 'different'; } },
    }));
    const messages = records.map((_, i) => ({
      ...toolRow('row-' + i),
      get runId() { messageReads++; return 'run-' + i; },
    }));
    // Half already have a matching tool. The other half need a fallback row.
    const result = missingSubmittedInputHistory(messages, records);
    expect(result.size).toBe(count / 2);
    expect(result.get('row-0')?.[0].interaction.interactionId).toBe('review-0');
    expect(result.has('row-1')).toBe(false);
    expect(messageReads).toBeLessThan(count * 12);
    expect(recordReads).toBeLessThan(count * 12);
  });

  it('uses an invocation alias and leaves an ambiguous call unbound without an explicit review ID', () => {
    const current = { ...toolRow('alias'), invocationId: 'newer' };
    const blocks = (records: Interaction[]) => renderToStaticMarkup(
      <ProcessingBlocksView message={current} isStreaming={false} interactionRecords={records} />);
    expect(blocks([first, second])).toContain('newer-review');
    const repeated = [second, review('next-review', 'newer')];
    expect(blocks(repeated)).not.toContain('interaction-history-anchor');
    expect(missingSubmittedInputHistory([current], repeated).get('alias')).toHaveLength(2);
    const block = current.blocks![0];
    if (block.type !== 'tool') throw new Error('missing tool block');
    block.extra = { callId: 'call-1', approvalRequestId: 'next-review' };
    expect(blocks(repeated)).toContain('next-review');
    expect(missingSubmittedInputHistory([current], repeated).get('alias')).toHaveLength(1);
  });
});

describe('unprojected submitted node input history', () => {
  it('keeps each resolved native decision on its own run when the graph returned text directly', () => {
    const first: Interaction = {
      ...interaction, kind: 'approval', outcome: 'approved', title: '写入临时核对回执', interactionId: 'first',
      requestSchema: { type: 'object', properties: { decision: { type: 'string', enum: ['approve', 'reject'] } },
        required: ['decision'] },
      message: JSON.stringify({ arguments: { file: 'hidden-argument.csv' } }),
    };
    const second = { ...first, title: '生成本次核对摘要', interactionId: 'second', outcome: 'rejected' as const };
    const records = [first, first, second];
    const messages = [row('final'), row('foreign', 'other', 20)];
    const html = render(messages, records);
    expect(html.match(/data-testid="interaction-history-anchor"/g)).toHaveLength(2);
    expect(html).toContain('写入临时核对回执');
    expect(html).toContain('已同意');
    expect(html).toContain('生成本次核对摘要');
    expect(html).toContain('已拒绝');
    expect(html).toContain('执行结果请查看任务记录');
    expect(html).not.toMatch(/>decision<|hidden-argument|accepted-resource|interaction-approve|interaction-reject/);
    const anchored = missingSubmittedInputHistory(messages, records);
    expect([...anchored.keys()]).toEqual(['final']);
    expect(anchored.get('final')?.map(r => r.interaction.interactionId)).toEqual(['first', 'second']);
    expect(missingSubmittedInputHistory(messages, [
      { ...first, status: 'pending', outcome: null }, { ...interaction, status: 'cancelled', outcome: 'cancelled' },
      { ...first, requestSchema: null }, { ...first, runId: 'missing' },
    ]).size).toBe(0);
  });

  it('shows one read-only cancelled review on its run when no tool row carries it', () => {
    const cancelled: Interaction = {
      ...interaction, kind: 'approval', status: 'cancelled', outcome: 'cancelled', title: 'call_a2a_agent',
      requestSchema: { properties: { decision: { enum: ['approve', 'reject'] } } },
      message: 'private-preview',
    };
    const messages = [row('final'), row('other', 'unrelated')];
    const records = [cancelled, cancelled];
    const html = render(messages, records);
    expect([...missingSubmittedInputHistory(messages, records).keys()]).toEqual(['final']);
    expect(html.match(/已取消/g)).toHaveLength(1);
    expect(html).toContain('call_a2a_agent');
    expect(html).not.toMatch(/private-preview|accepted-resource|interaction-approve|interaction-reject|处理中…|等待确认/);
    const bound = { ...row('tool'), blocks: [{ id: 'call', type: 'tool' as const, toolName: 'call_a2a_agent',
      args: '{}', status: 'completed' as const, extra: { approvalRequestId: 'input' } }] };
    expect(missingSubmittedInputHistory([bound], records).size).toBe(0);
    expect(render([bound], records).match(/已取消/g)).toHaveLength(1);
  });

  it('does not duplicate a native decision already attached to a tool', () => {
    const record: Interaction = { ...interaction, kind: 'approval', outcome: 'rejected',
      requestSchema: { type: 'object', properties: { decision: { enum: ['approve', 'reject'] } } } };
    const tool = { name: 'save', args: '', status: 'completed' as const, approvalRequestId: 'input' };
    const message = { ...row('with-tool'), tools: { save: tool } };
    expect(missingSubmittedInputHistory([message], [record]).size).toBe(0);
    expect(render([message], [record]).match(/data-testid="interaction-history-anchor"/g)).toHaveLength(1);
  });

  it.each([false, true])('distinguishes pending input from approval in the timeline (%s)', blocks => {
    const tool = { name: 'input', args: '', status: 'paused' as const,
      approvalRequestId: 'input', approvalStatus: 'pending' as const };
    const message = { ...row('pending'), tools: { input: tool }, ...(blocks ? { blocks: [{
      id: 'input-block', type: 'tool' as const, toolName: 'input', args: '', status: 'paused' as const,
      extra: { approvalRequestId: 'input', approvalStatus: 'pending' },
    }] } : {}) };
    for (const kind of ['structured_input', 'approval'] as const) {
      const html = render([message], [{ ...interaction, kind, status: 'pending', outcome: null }]);
      if (kind === 'structured_input') {
        expect(html).toContain('等待填写');
        expect(html).toContain('请在输入区填写后提交。');
        expect(html).not.toContain('等待确认');
        expect(html).not.toContain('请在输入区确认面板中操作。');
      } else {
        expect(html).toContain('请在输入区确认面板中操作。');
        expect(html).not.toContain('等待填写');
      }
    }
  });

  it('renders the saved answer for a pure graph node without requiring a tool call', () => {
    const html = render([row('final')]);
    expect(html.match(/data-testid="interaction-history-anchor"/g)).toHaveLength(1);
    expect(html).toContain('accepted-resource');
    expect(html).toContain('Agent completed');
  });

  it('recovers a presentation-only legacy card once without requiring separate activity events', () => {
    const messages = [
      { version: 'v0.9', createSurface: { surfaceId: 'form', catalogId: 'a2ui.org/catalogs/basic/v1.0' } },
      { version: 'v0.9', updateComponents: { surfaceId: 'form', components: [
        { id: 'input-form', component: 'Form', fields: [{ name: 'resource', label: '资源', type: 'string' }] },
      ] } },
    ];
    const record = { ...interaction, presentation: { a2ui: { wireVersion: '0.9.1', catalogDigest: 'fixture', messages } } };
    const html = render([row('first', 'run', 5), row('final')], [record]);
    expect(html.match(/data-testid="a2ui-input-history"/g)).toHaveLength(1);
    expect(html.match(/data-testid="interaction-history-anchor"/g)).toHaveLength(1);
    expect(html).toContain('value="accepted-resource"');
    const projected = { ...row('final'), aguiActivities: [{ surfaceId: 'form', messages, interactionId: 'input' }] };
    const recovered = missingSubmittedInputHistory([projected], [record]).get('final');
    expect(recovered).toEqual([{ interaction: record, anchor: true, surfaceIds: [] }]);
    const resultActivity = { ...row('result'), aguiActivities: [{ surfaceId: 'form', messages: [] }] };
    expect(missingSubmittedInputHistory([resultActivity], [record]).get('result')?.[0]?.surfaceIds).toEqual([]);
    const anotherRun = { ...resultActivity, runId: 'older-run' };
    expect(missingSubmittedInputHistory([anotherRun, row('final')], [record]).get('final')?.[0]?.surfaceIds).toEqual(['form']);
  });

  it.each([false, true])('does not duplicate an existing tool or processing block anchor (%s)', blocks => {
    const tool = { name: 'input', args: '', status: 'completed' as const, approvalRequestId: 'input' };
    const message = { ...row('existing'), tools: { input: tool }, ...(blocks ? { blocks: [{
      id: 'input-block', type: 'tool' as const, toolName: 'input', args: '', status: 'completed' as const,
      extra: { approvalRequestId: 'input' },
    }] } : {}) };
    expect(missingSubmittedInputHistory([message], [interaction]).size).toBe(0);
    expect(render([message]).match(/data-testid="interaction-history-anchor"/g)).toHaveLength(1);
  });

  it('recovers a completed approval plan without a tool anchor, and does not duplicate existing anchors', () => {
    const record = { ...interaction, kind: 'approval' as const, outcome: 'approved', presentation: { a2ui: {
      wireVersion: '0.9.1', catalogDigest: a2uiManifest.catalog_digest, messages: [
        { version: 'v0.9', createSurface: { surfaceId: 'plan', catalogId: 'a2ui.org/catalogs/basic/v1.0' } },
        { version: 'v0.9', updateComponents: { surfaceId: 'plan', components: [{ id: 'body', component: 'Card', body: 'Restored approval plan' }] } },
      ],
    } } };
    const html = render([row('final')], [record]);
    expect(html.match(/data-testid="interaction-history-anchor"/g)).toHaveLength(1);
    expect(html.match(/Restored approval plan/g)).toHaveLength(1);
    const existing = { ...row('with-tool'), tools: { approval: { name: 'approval', args: '', status: 'completed' as const, approvalRequestId: 'input' } } };
    expect(missingSubmittedInputHistory([existing], [record]).size).toBe(0);
    expect(render([existing], [record]).match(/Restored approval plan/g)).toHaveLength(1);
  });

  it('keeps an approval on a short page containing only its A2UI Activity, after the body preview is folded', () => {
    const messages = [
      { version: 'v0.9', createSurface: { surfaceId: 'plan', catalogId: 'a2ui.org/catalogs/basic/v1.0' } },
      { version: 'v0.9', updateComponents: { surfaceId: 'plan', components: [{ id: 'body', component: 'Card', body: 'Only Activity plan' }] } },
    ];
    const record = { ...interaction, kind: 'approval' as const, outcome: 'approved', presentation: { a2ui: {
      wireVersion: '0.9.1', catalogDigest: a2uiManifest.catalog_digest, messages,
    } } };
    const activity: Message = { ...row('only-activity'), role: 'a2ui', aguiActivity: { surfaceId: 'plan', messages, interactionId: 'input' } };
    const html = render([activity], [record]);
    expect(html.match(/data-testid="interaction-history-anchor"/g)).toHaveLength(1);
    expect(html.match(/Only Activity plan/g)).toHaveLength(1);
    expect(missingSubmittedInputHistory([activity], [record]).has('only-activity')).toBe(true);
    const user = { ...row('user', 'run', 1), role: 'user' as const };
    expect([...missingSubmittedInputHistory([activity, user], [record]).keys()]).toEqual(['user']);
    expect(missingSubmittedInputHistory([activity], [{ ...record, kind: 'structured_input', outcome: 'submitted' }]).size).toBe(0);
  });

  it('uses loaded run ownership and session sequence even when metadata or rows arrive in reverse order', () => {
    const other = { ...interaction, interactionId: 'other', runId: 'other-run' };
    const messages = [row('final', 'run', 30), row('other-final', 'other-run', 20), row('early', 'run', 10)];
    const result = missingSubmittedInputHistory(messages, [other, interaction]);
    expect([...result.keys()]).toEqual(['other-final', 'final']);
    expect(result.get('final')?.map(entry => entry.interaction.interactionId)).toEqual(['input']);
    expect(missingSubmittedInputHistory([row('unrelated', 'elsewhere')], [interaction]).size).toBe(0);
    // Virtual windows render this chosen loaded row; the record is never moved
    // to an unrelated visible row when its owner lies outside the viewport.
    expect(result.has('early')).toBe(false);
  });

  it('keeps a history entry on the loaded user row if the graph emits no assistant answer', () => {
    const message = { ...row('user'), role: 'user' as const, content: 'Run business task' };
    const html = render([message]);
    expect(html).toContain('Run business task');
    expect(html).toContain('accepted-resource');
    expect(html.match(/data-testid="interaction-history-anchor"/g)).toHaveLength(1);
  });

  it('does not invent recoverable input history for pending forms, missing snapshots or old approvals', () => {
    const { response: _response, ...withoutResponse } = interaction;
    void _response;
    expect(missingSubmittedInputHistory([row('final')], [
      { ...interaction, status: 'pending', outcome: null }, withoutResponse,
      { ...interaction, kind: 'approval', outcome: 'approved' },
    ]).size).toBe(0);
  });
});

const official = [
  { version: 'v0.9.1', createSurface: { surfaceId: 'form', catalogId: a2uiManifest.catalog_id } },
  { version: 'v0.9.1', updateComponents: { surfaceId: 'form', components: [
    { id: 'root', component: 'Column', children: ['field', 'submit'] },
    { id: 'field', component: 'TextField', label: '资源', value: { path: '/answer/resource' } },
    { id: 'submit', component: 'Button', child: 'submit-label', action: { event: { name: 'submit', context: { payload: { path: '/answer' } } } } },
    { id: 'submit-label', component: 'Text', text: '提交' },
  ] } },
];
const presented: Interaction = { ...interaction,
  presentation: { a2ui: { wireVersion: '0.9.1', catalogDigest: 'fixture', messages: official } },
};

describe('same-run A2UI activity ownership', () => {
  it('keeps an initialized official input foldable after editing the active presentation', () => {
    const initial = [...official, { version: 'v0.9.1', updateDataModel: { surfaceId: 'form', path: '/',
      value: { answer: { resource: 'initial-resource' } } } }];
    const timeline = structuredClone(initial);
    const record = { ...presented, presentation: { a2ui: { ...presented.presentation!.a2ui!, messages: initial } } };
    const controller = new A2uiSurfaces(() => {});
    try {
      controller.apply(record.presentation.a2ui.messages);
      controller.get('form')!.dataModel.set('/answer/resource', 'accepted-resource');
      const html = render([{ ...row('final'), aguiActivities: [{ surfaceId: 'form', messages: timeline }] }], [record]);
      expect(html.match(/data-testid="a2ui-input-history"/g)).toHaveLength(1);
    } finally { controller.dispose(); }
  });

  it.each([false, true])('recovers the missing id on an existing official activity (%s)', standalone => {
    const activity = { surfaceId: 'form', messages: official };
    const message: Message = standalone
      ? { ...row('activity'), role: 'a2ui', aguiActivity: activity }
      : { ...row('final'), runId: undefined, invocationId: 'run', aguiActivities: [activity] };
    expect(interactionForA2uiActivity(activity, message, [presented])).toBe(presented);
    const html = render([message], [presented]);
    expect(html.match(/data-testid="a2ui-input-history"/g)).toHaveLength(1);
    expect(html).not.toContain('a2ui-input-response-fallback');
  });

  it('keeps explicit IDs authoritative and never guesses among multiple or other-run candidates', () => {
    const activity = { surfaceId: 'form' };
    expect(interactionForA2uiActivity({ ...activity, interactionId: 'wrong' }, row('final'), [presented])).toBeUndefined();
    expect(interactionForA2uiActivity(activity, row('final', 'other-run'), [presented])).toBeUndefined();
    expect(interactionForA2uiActivity(activity, row('final'), [presented, { ...presented, interactionId: 'another-input' }])).toBeUndefined();
    expect(interactionForA2uiActivity({ ...activity, interactionId: 'input' }, row('final'),
      [presented, { ...presented, interactionId: 'another-input' }])).toBe(presented);
  });

  it('binds a same-surface result without folding it back into the original input', () => {
    const result = [...official, { version: 'v0.9.1', updateComponents: { surfaceId: 'form', components: [
      { id: 'root', component: 'Text', text: 'Agent result remains visible' },
    ] } }];
    const message = { ...row('final'), aguiActivities: [{ surfaceId: 'form', messages: result }] };
    const html = render([message], [presented]);
    expect(html).toContain('data-testid="a2ui-surface"');
    // The result remains a standalone card; the original submitted form has
    // its own read-only history after that surface's content changes.
    expect(html.match(/data-testid="a2ui-input-history"/g)).toHaveLength(1);
    expect(missingSubmittedInputHistory([message], [presented]).get('final')?.[0]?.surfaceIds).toEqual(['form']);
    const resultHtml = renderToStaticMarkup(<A2UIActivityMessage surfaceId="form" messages={result}
      boundInteraction={presented} />);
    expect(resultHtml).not.toContain('data-testid="a2ui-input-history"');
    expect(resultHtml).toContain('data-testid="a2ui-surface"');
  });
});
