import test from 'node:test';
import assert from 'node:assert/strict';

async function loadResponsesStreamUtils() {
  return import('../src/utils/responses-stream.js').catch(() => null);
}

test('responses stream reducer keys message items by Responses output item id', async () => {
  const responsesStream = await loadResponsesStreamUtils();
  assert.ok(responsesStream, 'expected Responses stream helpers to exist');
  assert.equal(typeof responsesStream.responsesEventToItemOperations, 'function');
  assert.equal(typeof responsesStream.RuntimeItemReducer, 'function');

  const reducer = new responsesStream.RuntimeItemReducer();
  const runId = 'run-1';
  const scopeId = 'scope-1';
  reducer.applyAll(
    responsesStream.responsesEventToItemOperations(
      'response.output_item.added',
      { item: { id: 'msg_1', type: 'message' } },
      runId,
      scopeId,
    ),
  );
  reducer.applyAll(
    responsesStream.responsesEventToItemOperations(
      'response.output_text.delta',
      { item_id: 'msg_1', delta: 'hel' },
      runId,
      scopeId,
    ),
  );
  reducer.applyAll(
    responsesStream.responsesEventToItemOperations(
      'response.output_item.done',
      { item: { id: 'msg_1', type: 'message', content: [{ type: 'output_text', text: 'hello' }] } },
      runId,
      scopeId,
    ),
  );

  const snapshot = reducer.snapshot();
  assert.equal(snapshot.items.length, 1);
  assert.equal(snapshot.items[0].itemId, 'msg_1');
  assert.equal(snapshot.items[0].parts[0].text, 'hello');
  assert.equal(snapshot.items[0].status, 'completed');
});

test('responses stream reducer keeps identical text from distinct output item ids', async () => {
  const responsesStream = await loadResponsesStreamUtils();
  assert.ok(responsesStream, 'expected Responses stream helpers to exist');

  const reducer = new responsesStream.RuntimeItemReducer();
  for (const itemId of ['msg_1', 'msg_2']) {
    reducer.applyAll(
      responsesStream.responsesEventToItemOperations(
        'response.output_item.done',
        { item: { id: itemId, type: 'message', content: [{ type: 'output_text', text: 'same' }] } },
        'run-1',
        'scope-1',
      ),
    );
  }
  const texts = responsesStream.projectRuntimeItems(reducer.snapshot()).map((item) => item.text);
  assert.deepEqual(texts, ['same', 'same']);
});

test('responses stream utils normalize native tool done and tool output items', async () => {
  const responsesStream = await loadResponsesStreamUtils();

  assert.ok(responsesStream, 'expected Responses stream helpers to exist');
  const state = responsesStream.createResponsesStreamState();

  const toolAdded = responsesStream.normalizeResponsesStreamEvent({
    eventName: 'response.output_item.added',
    data: {
      item: {
        id: 'fc_1',
        call_id: 'call_1',
        type: 'function_call',
        name: 'wps_user_search',
        arguments: '',
      },
    },
    state,
  });
  assert.deepEqual(toolAdded, [
    {
      type: 'tool_upsert',
      callId: 'call_1',
      name: 'wps_user_search',
      args: '',
      status: 'running',
    },
  ]);

  const argsDone = responsesStream.normalizeResponsesStreamEvent({
    eventName: 'response.output_item.done',
    data: {
      item: {
        id: 'fc_1',
        call_id: 'call_1',
        type: 'function_call',
        name: 'wps_user_search',
        arguments: '{"keyword":"夏雨"}',
      },
    },
    state,
  });
  assert.deepEqual(argsDone, [
    {
      type: 'tool_upsert',
      callId: 'call_1',
      name: 'wps_user_search',
      args: '{"keyword":"夏雨"}',
      status: 'completed',
    },
  ]);

  const outputDone = responsesStream.normalizeResponsesStreamEvent({
    eventName: 'response.output_item.done',
    data: {
      item: {
        type: 'function_call_output',
        call_id: 'call_1',
        output: [{ id: 'u1', name: '夏雨' }],
      },
    },
    state,
  });
  assert.deepEqual(outputDone, [
    {
      type: 'tool_result',
      callId: 'call_1',
      name: 'wps_user_search',
      output: '[\n  {\n    "id": "u1",\n    "name": "夏雨"\n  }\n]',
    },
  ]);
});

test('responses stream utils expose standard mcp approval request resume metadata', async () => {
  const responsesStream = await loadResponsesStreamUtils();

  assert.ok(responsesStream, 'expected Responses stream helpers to exist');
  const state = responsesStream.createResponsesStreamState();

  assert.deepEqual(
    responsesStream.normalizeResponsesStreamEvent({
      eventName: 'response.created',
      data: { id: 'resp_123' },
      state,
    }),
    [],
  );

  assert.deepEqual(
    responsesStream.normalizeResponsesStreamEvent({
      eventName: 'response.output_item.done',
      data: {
        item: {
          id: 'appr_123',
          type: 'mcp_approval_request',
          name: 'delete_file',
          server_label: 'workspace',
          arguments: '{"path":"README.md"}',
        },
      },
      state,
    }),
    [
      {
        type: 'tool_upsert',
        name: 'delete_file',
        args: '{"path":"README.md"}',
        status: 'paused',
        approvalRequestId: 'appr_123',
        previousResponseId: 'resp_123',
        serverLabel: 'workspace',
      },
      {
        type: 'approval_request',
        approvalRequestId: 'appr_123',
        previousResponseId: 'resp_123',
        name: 'delete_file',
        args: '{"path":"README.md"}',
      },
    ],
  );
});

test('responses stream utils preserve durable interaction identity and resolution', async () => {
  const responsesStream = await loadResponsesStreamUtils();
  const state = responsesStream.createResponsesStreamState();

  const requested = responsesStream.normalizeResponsesStreamEvent({
    eventName: 'response.output_item.added',
    data: {
      item: {
        id: 'approval-1',
        type: 'mcp_approval_request',
        name: 'command',
        arguments: '{"command":"echo safe"}',
        run_id: 'run-1',
      },
    },
    state,
  });
  assert.equal(requested[1].type, 'approval_request');
  assert.equal(requested[1].approvalRequestId, 'approval-1');
  assert.equal(requested[1].runId, 'run-1');

  assert.deepEqual(
    responsesStream.normalizeResponsesStreamEvent({
      eventName: 'response.ksadk.approval_resolved',
      data: {
        approvalRequestId: 'approval-1',
        decision: 'reject',
        revision: 2,
      },
      state,
    }),
    [{
      type: 'approval_resolved',
      approvalRequestId: 'approval-1',
      decision: 'rejected',
      revision: 2,
    }],
  );

  assert.deepEqual(
    responsesStream.normalizeResponsesStreamEvent({
      eventName: 'response.ksadk.approval_resolved',
      data: {
        approvalRequestId: 'approval-1',
        decision: 'cancel',
        revision: 3,
      },
      state,
    }),
    [{
      type: 'approval_resolved',
      approvalRequestId: 'approval-1',
      decision: 'cancelled',
      revision: 3,
    }],
  );
});

test('responses stream utils project wrapped LangGraph HITL interrupts immediately', async () => {
  const responsesStream = await loadResponsesStreamUtils();
  assert.ok(responsesStream, 'expected Responses stream helpers to exist');
  const state = responsesStream.createResponsesStreamState();

  assert.deepEqual(
    responsesStream.normalizeResponsesStreamEvent({
      eventName: 'response.approval_request',
      data: {
        interrupt_info: [{
          id: 'interrupt-1',
          value: {
            action_requests: [{ name: 'write_file', args: { path: '/tmp/x.txt' } }],
            review_configs: [{ allowed_decisions: ['approve', 'reject'] }],
          },
        }],
      },
      state,
    }),
    [{
      type: 'tool_upsert',
      name: 'write_file',
      args: '{"path":"/tmp/x.txt"}',
      status: 'paused',
      approvalRequestId: 'interrupt-1',
      previousResponseId: '',
    }, {
      type: 'approval_request',
      approvalRequestId: 'interrupt-1',
      previousResponseId: '',
      name: 'write_file',
      args: '{"path":"/tmp/x.txt"}',
    }],
  );
});

test('responses stream utils normalize reasoning summary and completed text variants', async () => {
  const responsesStream = await loadResponsesStreamUtils();

  assert.ok(responsesStream, 'expected Responses stream helpers to exist');
  const state = responsesStream.createResponsesStreamState();

  assert.deepEqual(
    responsesStream.normalizeResponsesStreamEvent({
      eventName: 'response.reasoning_summary_text.delta',
      data: { delta: '先查用户' },
      state,
    }),
    [{ type: 'reasoning_delta', text: '先查用户' }],
  );

  assert.deepEqual(
    responsesStream.normalizeResponsesStreamEvent({
      eventName: 'response.output_text.done',
      data: { text: '处理完成' },
      state,
    }),
    [{ type: 'text_final', text: '处理完成' }],
  );

  assert.deepEqual(
    responsesStream.normalizeResponsesStreamEvent({
      eventName: 'response.completed',
      data: {
        response: {
          output: [
            {
              type: 'message',
              content: [{ type: 'output_text', text: '最终答案' }],
            },
          ],
        },
      },
      state,
    }),
    [
      { type: 'text_final', text: '最终答案' },
      { type: 'terminal', status: 'completed' },
    ],
  );
});

test('responses stream utils do not use reasoning items as completed text', async () => {
  const responsesStream = await loadResponsesStreamUtils();

  assert.ok(responsesStream, 'expected Responses stream helpers to exist');
  const state = responsesStream.createResponsesStreamState();

  assert.deepEqual(
    responsesStream.normalizeResponsesStreamEvent({
      eventName: 'response.completed',
      data: {
        response: {
          output: [
            {
              id: 'rs_1',
              type: 'reasoning',
              summary: [{ text: '先分析问题' }],
            },
            {
              id: 'msg_1',
              type: 'message',
              content: [{ type: 'output_text', text: '最终答案' }],
            },
          ],
        },
      },
      state,
    }),
    [
      { type: 'reasoning_delta', itemId: 'rs_1', text: '先分析问题' },
      { type: 'text_final', text: '最终答案' },
      { type: 'terminal', status: 'completed' },
    ],
  );
});

test('responses stream completion does not replay text already delivered as deltas', async () => {
  const responsesStream = await loadResponsesStreamUtils();
  assert.ok(responsesStream, 'expected Responses stream helpers to exist');
  const state = responsesStream.createResponsesStreamState();

  assert.deepEqual(
    responsesStream.normalizeResponsesStreamEvent({
      eventName: 'response.output_text.delta',
      data: { item_id: 'message-1', delta: '先查询。' },
      state,
    }),
    [{ type: 'text_delta', text: '先查询。' }],
  );
  assert.deepEqual(
    responsesStream.normalizeResponsesStreamEvent({
      eventName: 'response.output_text.delta',
      data: { item_id: 'message-2', delta: '查询完成。' },
      state,
    }),
    [{ type: 'text_delta', text: '查询完成。' }],
  );
  assert.deepEqual(
    responsesStream.normalizeResponsesStreamEvent({
      eventName: 'response.completed',
      data: {
        response: {
          output: [{
            type: 'message',
            content: [{ type: 'output_text', text: '先查询。\n\n查询完成。' }],
          }],
        },
      },
      state,
    }),
    [{ type: 'terminal', status: 'completed' }],
  );
});

test('responses authoritative text edits include empty replacements', async () => {
  const utils = await loadResponsesStreamUtils();
  const state = utils.createResponsesStreamState();
  for (const text of ['corrected', '']) {
    assert.deepEqual(utils.normalizeResponsesStreamEvent({
      eventName: 'response.output_text.delta',
      data: { delta: text, replace: true },
      state,
    }), [{ type: 'text_replace', text }]);
  }
});

test('responses stream utils normalize tools and reasoning from completed response output', async () => {
  const responsesStream = await loadResponsesStreamUtils();

  assert.ok(responsesStream, 'expected Responses stream helpers to exist');
  const state = responsesStream.createResponsesStreamState();

  assert.deepEqual(
    responsesStream.normalizeResponsesStreamEvent({
      eventName: 'response.completed',
      data: {
        response: {
          id: 'resp_done',
          output: [
            {
              id: 'rs_1',
              type: 'reasoning',
              summary: [{ text: '需要先搜索资料' }],
            },
            {
              id: 'fc_1',
              call_id: 'call_1',
              type: 'function_call',
              name: 'web_search',
              arguments: '{"query":"agent tools"}',
            },
            {
              type: 'function_call_output',
              call_id: 'call_1',
              output: '{"result":"done"}',
            },
            {
              type: 'message',
              content: [{ type: 'output_text', text: '最终答案' }],
            },
          ],
        },
      },
      state,
    }),
    [
      { type: 'reasoning_delta', itemId: 'rs_1', text: '需要先搜索资料' },
      {
        type: 'tool_upsert',
        callId: 'call_1',
        name: 'web_search',
        args: '{"query":"agent tools"}',
        status: 'completed',
      },
      {
        type: 'tool_result',
        name: 'web_search',
        callId: 'call_1',
        output: '{"result":"done"}',
      },
      { type: 'text_final', text: '最终答案' },
      { type: 'terminal', status: 'completed' },
    ],
  );
});

test('responses stream utils mark terminal response events', async () => {
  const responsesStream = await loadResponsesStreamUtils();

  assert.ok(responsesStream, 'expected Responses stream helpers to exist');
  const state = responsesStream.createResponsesStreamState();

  assert.deepEqual(
    responsesStream.normalizeResponsesStreamEvent({
      eventName: 'response.completed',
      data: { output_text: 'done' },
      state,
    }),
    [
      { type: 'text_final', text: 'done' },
      { type: 'terminal', status: 'completed' },
    ],
  );

  assert.deepEqual(
    responsesStream.normalizeResponsesStreamEvent({
      eventName: 'response.incomplete',
      data: {},
      state,
    }),
    [
      { type: 'incomplete' },
      { type: 'terminal', status: 'incomplete' },
    ],
  );
});

test('a repeated reasoning snapshot cannot open a thought below the answer', async () => {
  const { createResponsesStreamState, normalizeResponsesStreamEvent } = await loadResponsesStreamUtils();
  const state = createResponsesStreamState();
  const parse = (eventName, data) => normalizeResponsesStreamEvent({ eventName, data, state });
  const item = { id: 'thought', type: 'reasoning', summary: [{ text: 'check' }] };
  parse('response.reasoning_summary_text.delta', { item_id: item.id, delta: 'check' });
  parse('response.output_text.delta', { item_id: 'answer', delta: 'done' });
  assert.deepEqual(parse('response.output_item.done', { item }), []);
  assert.deepEqual(parse('response.completed', { response: { output: [item] } }),
    [{ type: 'terminal', status: 'completed' }]);
  assert.deepEqual(parse('response.output_item.done', { item: { ...item, id: 'second' } }),
    [{ type: 'reasoning_delta', itemId: 'second', text: 'check' }]);
});

test('completed output reconciles bridged IDs and keeps a final-only message', async () => {
  const { createResponsesStreamState, normalizeResponsesStreamEvent } = await loadResponsesStreamUtils();
  const state = createResponsesStreamState();
  const parse = (eventName, data) => normalizeResponsesStreamEvent({ eventName, data, state });
  parse('response.reasoning.delta', { item_id: 'bridge-r', output_index: 0, delta: '思考' });
  parse('response.output_text.delta', { item_id: 'progress', output_index: 1, delta: '查询中' });
  const thought = { type: 'reasoning', summary: [{ text: '思考' }] };
  const output = [
    { ...thought, id: 'upstream-r' },
    { type: 'message', id: 'progress', content: [{ text: '查询中' }] },
    { ...thought, id: 'second-r' },
    { type: 'message', id: 'answer', content: [{ text: '完成' }] },
  ];
  assert.deepEqual(parse('response.completed', { response: { output } }), [
    { type: 'reasoning_delta', itemId: 'second-r', text: '思考' },
    { type: 'text_final', text: '完成' },
    { type: 'terminal', status: 'completed' },
  ]);
});

test('resumed tool receipt and next approval survive retries and incomplete snapshots', async () => {
  const { createResponsesStreamState, normalizeResponsesStreamEvent } = await loadResponsesStreamUtils();
  const state = createResponsesStreamState();
  const tool = { type: 'function_call', id: 'call_first', call_id: 'call_first',
    name: 'review', output: 'checked', status: 'completed' };
  const request = { type: 'mcp_approval_request', id: 'second', run_id: 'run_demo' };
  const done = { type: 'response.output_item.done', item: tool };
  const added = { type: 'response.output_item.added', item: request };
  const wait = { type: 'response.incomplete', response: { id: 'resp_first', output: [tool, request] } };
  const parse = data => normalizeResponsesStreamEvent({ state, data });
  const actions = [done, done, added, added, wait, wait, done].flatMap(parse);
  assert.deepEqual(actions.filter(a => a.type === 'tool_result').map(a => a.output), ['checked']);
  assert.equal(actions.filter(a => a.type === 'approval_request').length, 1);
  assert.equal(actions.filter(a => a.type === 'terminal').length, 1);
  const recovered = normalizeResponsesStreamEvent({ state: createResponsesStreamState(), data: wait });
  assert.equal(recovered.find(a => a.type === 'approval_request')?.previousResponseId, 'resp_first');
  assert.equal(recovered.find(a => a.type === 'tool_result')?.callId, 'call_first');
});

test('Responses binds opaque ids and drops replayed events without merging equal deltas', async () => {
  const { createResponsesStreamState, normalizeResponsesStreamEvent } = await loadResponsesStreamUtils();
  const state = createResponsesStreamState();
  const parse = data => normalizeResponsesStreamEvent({ state, data });
  parse({ type: 'response.created', response: { id: 'run_local' } });
  const delta = { type: 'response.output_text.delta', event_id: 'run:1', delta: 'ha' };
  assert.equal(parse(delta).length, 1);
  assert.deepEqual(parse(delta), []);
  assert.equal(parse({ ...delta, event_id: 'run:2' }).length, 1);
  const approval = { type: 'response.output_item.added', item: { type: 'mcp_approval_request', id: 'next' } };
  assert.equal(parse(approval)[1].previousResponseId, 'run_local');
  assert.deepEqual(parse({ type: 'response.cancelled', response: { id: 'elsewhere' } }), []);
  assert.deepEqual(parse({ type: 'response.cancelled', response: { id: 'run_local' } }),
    [{ type: 'terminal', status: 'cancelled' }]);
  assert.deepEqual(parse({ ...delta, event_id: 'run:3' }), []);
  assert.deepEqual(parse({ type: 'response.completed', response: { id: 'run_local' } }), []);
});

test('a resolved approval cannot be re-opened by a late request or unknown decision', async () => {
  const { createResponsesStreamState, normalizeResponsesStreamEvent } = await loadResponsesStreamUtils();
  const state = createResponsesStreamState();
  const parse = data => normalizeResponsesStreamEvent({ state, data });
  const resolved = { type: 'response.ksadk.approval_resolved', approvalRequestId: 'first' };
  assert.deepEqual(parse(resolved), []);
  assert.equal(parse({ ...resolved, decision: 'deny' })[0].decision, 'rejected');
  assert.deepEqual(parse({ type: 'response.output_item.added',
    item: { type: 'mcp_approval_request', id: 'first' } }), []);
  assert.deepEqual(parse({ type: 'response.completed', response: { id: 'r',
    output: [{ type: 'mcp_approval_request', id: 'first' }] } }), [{ type: 'terminal', status: 'completed' }]);
});

test('only an outstanding request in the closing output extends a completed Response', async () => {
  const { createResponsesStreamState, normalizeResponsesStreamEvent } = await loadResponsesStreamUtils();
  const item = { type: 'mcp_approval_request', id: 'a', name: 'review', arguments: '{}' };
  for (const repeat of [true, false]) {
    const state = createResponsesStreamState();
    const parse = data => normalizeResponsesStreamEvent({ state, data });
    parse({ type: 'response.created', response: { id: 'r' } });
    assert.equal(parse({ type: 'response.output_item.done', item })[1].previousResponseId, 'r');
    const output = repeat ? [item, item] : [];
    const actions = parse({ type: 'response.completed', response: { id: 'r', output } });
    assert.deepEqual(actions, [{ type: 'terminal', status: 'completed', ...(repeat && { awaitingInput: true }) }]);
    assert.deepEqual(parse({ type: 'response.output_item.added', item: { ...item, id: 'late' } }), []);
  }
});

test('the Python foreground cancellation spelling stops output and stale tools cannot replace a receipt', async () => {
  const { createResponsesStreamState, normalizeResponsesStreamEvent } = await loadResponsesStreamUtils();
  const state = createResponsesStreamState();
  const parse = data => normalizeResponsesStreamEvent({ state, data });
  parse({ type: 'response.created', response: { id: 'run_demo' } });
  const item = { type: 'function_call', id: 'fn', call_id: 'call', name: 'check', output: '' };
  parse({ type: 'response.output_item.done', item });
  const result = { type: 'response.tool_result', name: 'check', call_id: 'call', output: 'verified' };
  assert.equal(parse(result)[0].output, 'verified');
  assert.deepEqual(parse(result), []);
  assert.deepEqual(parse({ type: 'response.tool_call', name: 'check', call_id: 'call' }), []);
  assert.deepEqual(parse({ type: 'response.canceled' }), [{ type: 'terminal', status: 'cancelled' }]);
  assert.deepEqual(parse({ type: 'response.completed' }), []);
});

test('a resumed snapshot can recover unstreamed progress before the next wait', async () => {
  const { createResponsesStreamState, normalizeResponsesStreamEvent } = await loadResponsesStreamUtils();
  const state = createResponsesStreamState();
  const actions = normalizeResponsesStreamEvent({ state, data: { type: 'response.incomplete', response: {
    id: 'run_demo', output: [{ type: 'message', content: [{ type: 'output_text', text: 'checked' }] },
      { type: 'mcp_approval_request', id: 'second', name: 'write' }],
  } } });
  assert.deepEqual(actions.filter(a => a.type === 'text_final'), [{ type: 'text_final', text: 'checked' }]);
  assert.equal(actions.filter(a => a.type === 'approval_request').length, 1);
});

test('Responses approval exposes only the public preview with risk and truncation', async () => {
  const { createResponsesStreamState, normalizeResponsesStreamEvent } = await loadResponsesStreamUtils();
  const state = createResponsesStreamState();
  const actions = normalizeResponsesStreamEvent({ state, data: {
    type: 'response.output_item.done', item: {
      type: 'mcp_approval_request', id: 'review', name: 'review', run_id: 'run',
      risk: 'critical', previewTruncated: true, arguments: '{"rows":12}', extra: 'opaque',
    },
  } });
  assert.deepEqual(JSON.parse(actions.find(action => action.type === 'approval_request').message), {
    arguments: { rows: 12 }, risk: 'critical', previewTruncated: true,
  });
});

test('an empty in-progress output item cannot consume its completed receipt', async () => {
  const { createResponsesStreamState, normalizeResponsesStreamEvent } = await loadResponsesStreamUtils();
  const state = createResponsesStreamState();
  const parse = data => normalizeResponsesStreamEvent({ state, data });
  const item = { type: 'function_call_output', id: 'out', call_id: 'tool', name: 'check' };
  const started = parse({ type: 'response.output_item.added', item: { ...item, output: '', status: 'in_progress' } });
  const done = { type: 'response.output_item.done', item: { ...item, output: 'denied', status: 'failed' } };
  assert.deepEqual([...started, ...parse(done), ...parse(done)], [
    { type: 'tool_result', callId: 'tool', name: 'check', output: 'denied', failed: true },
  ]);
});

test('closing snapshots replay every missing message and receipt, without reopening cancelled approvals', async () => {
  const { createResponsesStreamState, normalizeResponsesStreamEvent } = await loadResponsesStreamUtils();
  for (const status of ['cancelled', 'canceled', 'incomplete', 'completed']) {
    const state = createResponsesStreamState();
    const message = { type: 'message', text: '核对', id: 'm1' };
    const output = [message, { type: 'function_call', id: 'tool', call_id: 'c1', name: 'check', output: 'ok' },
      { ...message, id: 'm2', text: '汇总' }];
    if (status.startsWith('cancel')) output.push({ type: 'mcp_approval_request', id: 'old' });
    const actions = normalizeResponsesStreamEvent({ state, data: {
      type: 'response.' + status, response: { id: 'resp', output },
    } });
    assert.deepEqual(actions.filter(a => a.type === 'text_final').map(a => a.text), ['核对', '汇总']);
    assert.deepEqual(actions.filter(a => a.type === 'tool_result').map(a => a.output), ['ok']);
    assert.equal(actions.filter(a => a.type === 'approval_request').length, 0);
    assert.equal(actions.filter(a => a.type === 'terminal').length, 1);
  }
});

test('a partial delta cannot hide the committed answer on a closing-only reconnect', async () => {
  const { createResponsesStreamState, normalizeResponsesStreamEvent } = await loadResponsesStreamUtils();
  for (const payload of [
    { output_text: 'checked 12 rows' },
    { output: [{ type: 'message', text: 'checked 12 rows' }] },
    { output: [{ type: 'message', id: 'final', text: 'checked 12 rows' }] },
  ]) {
    const state = createResponsesStreamState();
    const parse = data => normalizeResponsesStreamEvent({ state, data });
    parse({ type: 'response.output_text.delta', delta: 'checked ' });
    assert.deepEqual(parse({ type: 'response.completed', response: payload }), [
      { type: 'text_final', text: 'checked 12 rows' },
      { type: 'terminal', status: 'completed' },
    ]);
  }
});

test('a final snapshot adds no duplicate text after unkeyed deltas or a final-only retry', async () => {
  const { createResponsesStreamState, normalizeResponsesStreamEvent } = await loadResponsesStreamUtils();
  for (const type of ['response.output_text.delta', 'response.output_text.done']) {
    const state = createResponsesStreamState();
    const parse = data => normalizeResponsesStreamEvent({ state, data });
    parse({ type, delta: 'checked' });
    assert.deepEqual(parse({ type: 'response.completed', output_text: 'checked' }),
      [{ type: 'terminal', status: 'completed' }]);
  }
});

test('late text for a finalized item cannot change the answer or close another item', async () => {
  const { createResponsesStreamState, normalizeResponsesStreamEvent } = await loadResponsesStreamUtils();
  const state = createResponsesStreamState();
  const parse = data => normalizeResponsesStreamEvent({ state, data });
  const item = { type: 'message', id: 'answer', text: 'done' };
  const actions = [
    { type: 'response.output_item.done', item },
    { type: 'response.output_text.delta', item_id: 'answer', delta: 'late' },
    { type: 'response.content_part.delta', item_id: 'answer', delta: { text: 'late' } },
    { type: 'response.output_item.added', item: { ...item, text: 'late' } },
    { type: 'response.output_text.delta', item_id: 'next', delta: 'next' },
    { type: 'response.completed', response: { output: [item, { ...item, id: 'next', text: 'next' }] } },
  ].flatMap(parse);
  assert.deepEqual(actions, [
    { type: 'text_final', text: 'done' },
    { type: 'text_delta', text: 'next' },
    { type: 'terminal', status: 'completed' },
  ]);
});

test('a keyed final and the enclosing receipt deliver one final action per item', async () => {
  const { createResponsesStreamState, normalizeResponsesStreamEvent } = await loadResponsesStreamUtils();
  const state = createResponsesStreamState();
  const parse = data => normalizeResponsesStreamEvent({ state, data });
  const item = { type: 'message', id: 'm', text: 'final' };
  const actions = [
    { type: 'response.output_text.done', item_id: 'm', text: 'final' },
    { type: 'response.output_item.done', item },
    { type: 'response.completed', response: { id: 'resp', output: [item] } },
  ].flatMap(parse);
  assert.deepEqual(actions, [{ type: 'text_final', text: 'final' }, { type: 'terminal', status: 'completed' }]);
});

test('only a newer revision may supersede a resolved decision', async () => {
  const { createResponsesStreamState, normalizeResponsesStreamEvent } = await loadResponsesStreamUtils();
  const state = createResponsesStreamState();
  const parse = revision => normalizeResponsesStreamEvent({ state, data: {
    type: 'response.ksadk.approval_resolved', approvalRequestId: 'review', revision, decision: 'approve',
  } });
  assert.deepEqual([2, 2, 1, 3, 2].flatMap(parse).map(a => a.revision), [2, 3]);
});
