import test from 'node:test';
import assert from 'node:assert/strict';

async function loadRunStateUtils() {
  return import('../src/utils/run-state.js').catch(() => null);
}

test('run state utils identify active invocations from replayed events', async () => {
  const runStateUtils = await loadRunStateUtils();

  assert.ok(runStateUtils, 'expected run state helpers to exist');
  assert.deepEqual(
    runStateUtils.findActiveRunIds([
      { EventType: 'run_status', InvocationId: 'inv-done', Content: { status: 'in_progress' } },
      { EventType: 'run_status', InvocationId: 'inv-live', Content: { status: 'in_progress' } },
      { EventType: 'run_status', InvocationId: 'inv-done', Content: { status: 'completed' } },
    ]),
    ['inv-live'],
  );
});

test('run state utils keep in-progress invocations active after persisted output', async () => {
  const runStateUtils = await loadRunStateUtils();

  assert.ok(runStateUtils, 'expected run state helpers to exist');
  assert.deepEqual(
    runStateUtils.findActiveRunIds([
      { EventType: 'run_status', InvocationId: 'inv-replied', Content: { status: 'in_progress' } },
      {
        EventType: 'reasoning',
        InvocationId: 'inv-replied',
        Content: { text: 'thinking...' },
      },
      {
        EventType: 'tool_call',
        InvocationId: 'inv-replied',
        Content: { name: 'search' },
      },
      {
        EventType: 'assistant_message',
        InvocationId: 'inv-replied',
        Content: { role: 'model', parts: [{ text: '已经回复' }] },
      },
      { EventType: 'run_status', InvocationId: 'inv-live', Content: { status: 'in_progress' } },
    ]),
    ['inv-replied', 'inv-live'],
  );
});

test('run state utils identify RuntimeEvent lifecycle events', async () => {
  const runStateUtils = await loadRunStateUtils();

  assert.ok(runStateUtils, 'expected run state helpers to exist');
  assert.deepEqual(
    runStateUtils.findActiveRunIds([
      {
        EventType: 'run.started',
        InvocationId: 'runtime-active',
        Content: { payload: { status: 'in_progress' } },
      },
      {
        EventType: 'run.started',
        InvocationId: 'runtime-done',
        Content: { payload: { status: 'in_progress' } },
      },
      {
        EventType: 'run.completed',
        InvocationId: 'runtime-done',
        Content: { payload: { status: 'completed' } },
      },
    ]),
    ['runtime-active'],
  );
});

test('run state utils ignore stale in-progress invocations after refresh', async () => {
  const runStateUtils = await loadRunStateUtils();

  assert.ok(runStateUtils, 'expected run state helpers to exist');
  const now = Date.now();
  assert.deepEqual(
    runStateUtils.findActiveRunIds(
      [
        {
          EventType: 'run_status',
          InvocationId: 'inv-stale',
          Content: { status: 'in_progress' },
          Timestamp: now - 31 * 60 * 1000,
        },
        {
          EventType: 'run_status',
          InvocationId: 'inv-live',
          Content: { status: 'in_progress' },
          Timestamp: now - 10 * 1000,
        },
      ],
      { now, staleAfterMs: 30 * 60 * 1000 },
    ),
    ['inv-live'],
  );
});

test('run state utils build subscribe URLs with session and invocation id', async () => {
  const runStateUtils = await loadRunStateUtils();

  assert.ok(runStateUtils, 'expected run state helpers to exist');
  assert.equal(
    runStateUtils.buildSubscribeRunEventsUrl({
      sessionId: 'sess-1',
      invocationId: 'inv-1',
      afterSeqId: 7,
    }),
    '/agentengine/api/v1/SubscribeRunEvents?SessionId=sess-1&InvocationId=inv-1&AfterSeqId=7',
  );
});

test('tool and child statuses cannot settle a root and late progress cannot restart it', async () => {
  const { findActiveRunIds } = await loadRunStateUtils();
  const frame = (InvocationId, EventType, Content = {}) => ({ InvocationId, EventType, Content });
  assert.deepEqual(findActiveRunIds([
    frame('done', 'run.canceled'), frame('done', 'run.progress'),
    frame('done2', 'run.started'), frame('done2', 'run.cancelled'),
    frame('active', 'run.started'), frame('active', 'tool_result', { status: 'completed' }),
    frame('parent', 'run.started'), frame('parent', 'run.failed', { runtime_event: { parent_scope_id: 'parent' } }),
    frame('wait', 'run.started'), frame('wait', 'run.interrupted', { runtime_event: { interaction_id: 'approval' } }),
    frame('wait', 'run.progress'),
  ]), ['active', 'parent', 'wait']);
});

test('a reason-only ADK interrupt waits for input while a backend timeout still ends the run', async () => {
  const { sessionEventRunStatus, findActiveRunIds } = await loadRunStateUtils();
  const row = (reason, parent_scope_id) => ({
    EventType: 'run.interrupted', InvocationId: 'run',
    Content: { runtime_event: { status: 'interrupted', reason, parent_scope_id } },
  });
  assert.equal(sessionEventRunStatus(row('input_required')), 'waiting_input');
  assert.equal(sessionEventRunStatus(row('input_required', 'parent')), '');
  assert.equal(sessionEventRunStatus(row('runtime_backend_timeout')), 'interrupted');
  const resumed = { InvocationId: 'run', EventType: 'run.progress' };
  assert.deepEqual(findActiveRunIds([row('input_required'), resumed]), ['run']);
  assert.deepEqual(findActiveRunIds([row('runtime_backend_timeout'), resumed]), []);
});
