import type { Message } from '../components/chat/types.js';
import { mergeConversationRunMessages } from '../core/conversation/hosted.js';
import type { ActiveResponsesStream } from '../core/run/engine.js';
import { coalesceA2uiActivities } from '../core/a2ui/transcript.js';
import { coalesceHistoryToolCalls } from './history-tool-facts.js';

const runOf = (message: Message) => message.runId || message.invocationId;
const isPendingInput = (message: Message) => message.role === 'user' && message.eventType === 'optimistic_user_message';

export function bindSubmittedInput(
  rows: Message[], id: string, binding: Pick<Message, 'commandId' | 'invocationId'>,
): Message[] {
  const input = rows.find(row => row.id === id);
  if (!input) return rows;
  const bound = { ...input, ...binding };
  // Admission may complete after the history request has already rendered the inbox row.
  if (isPendingInput(bound) && bound.commandId && rows.some(row =>
    row.role === 'user' && !isPendingInput(row) && row.commandId === bound.commandId)) {
    return rows.filter(row => row.id !== id);
  }
  return rows.map(row => row.id === id ? bound : row);
}

export function preserveRecoveredUserInput(history: Message[], input?: Message): Message[] {
  if (!input) return history;
  const runId = runOf(input);
  // The admitted inbox row can precede the assignment of a durable run ID.
  if (!runId || history.some(message => message.role === 'user'
    && (runOf(message) === runId || (input.commandId && message.commandId === input.commandId)))) return history;
  const firstOwned = history.findIndex(message => runOf(message) === runId);
  if (firstOwned < 0) return history;
  return [...history.slice(0, firstOwned), input, ...history.slice(firstOwned)];
}

export function localSubmittedTurns(messages: Message[]): Message[] {
  const runs = new Set(messages.filter(isPendingInput).map(runOf).filter(Boolean));
  return messages.filter(row => runs.has(runOf(row)));
}

/** Carry visible turns preceding a partial page, including a turn that was
 * shown only on the local wire. Once a run appears in history it owns its
 * output; the question may still be on the preceding page. */
export function restoreEarlierTurns(history: Message[], previous: Message[], boundaryRun?: string): Message[] {
  if (!previous.length || !boundaryRun) return history;
  const present = new Set(history.map(runOf).filter(Boolean));
  present.add(boundaryRun);
  const boundaryIndex = previous.findIndex(row => present.has(runOf(row)));
  const earlier = boundaryIndex < 0 ? previous : previous.slice(0, boundaryIndex);
  const prefix = earlier.filter(row => runOf(row) && !present.has(runOf(row)));
  const input = previous.find(row => row.role === 'user' && runOf(row) === boundaryRun);
  return [...prefix, ...preserveRecoveredUserInput(history, input)];
}

/** A still-open local Responses stream owns its output through navigation.
 * Preserve its question even after the optimistic id was reconciled. */
export function restoreResponsesRow(history: Message[], current: Message[], output?: Message): Message[] {
  const run = output && runOf(output);
  if (!run || !output) return history;
  const ownsOutput = (row: Message) => row.role === 'model' && (row.id === output.id || runOf(row) === run);
  const index = history.findIndex(ownsOutput);
  const rows = history.filter(row => !ownsOutput(row));
  const inputIndex = rows.findIndex(row => row.role === 'user' && runOf(row) === run);
  const insertion = index >= 0 ? index : inputIndex >= 0 ? inputIndex + 1 : rows.length;
  rows.splice(insertion, 0, output);
  return preserveRecoveredUserInput(rows, current.find(row => row.role === 'user' && runOf(row) === run));
}

/** Both live transports belong to the original submitted turn across navigation. */
export function restoreResponsesTranscript(history: Message[], current: Message[], stream?: ActiveResponsesStream): Message[] {
  if (!stream?.replay) return restoreResponsesRow(history, current, stream?.message);
  const rows = mergeConversationRunMessages(history, stream.replay, undefined, stream.runId);
  return preserveRecoveredUserInput(rows, current.find(row => row.role === 'user' && runOf(row) === stream.runId));
}

/** Sort sequenced rows without turning clocks into log positions. Legacy rows
 * lacking a sequence stay attached to their nearest received neighbour. When
 * no sequence is available, the endpoint's existing order is authoritative. */
export function orderTranscript(messages: Message[], unsequencedLiveIds?: ReadonlySet<string>): Message[] {
  // A legacy running receipt can be projected before the same page's v2
  // assistant items. Once joined, only the actual output owns the avatar.
  const placeholder = (row: Message) => row.eventType === 'run_status' && row.id === `run-placeholder-${runOf(row)}`;
  if (messages.some(placeholder)) {
    const outputs = new Set(messages.filter(row => row.role === 'model' && !placeholder(row)).map(runOf));
    messages = messages.filter(row => !placeholder(row) || !outputs.has(runOf(row)));
  }
  const groups = new Map<string, number>();
  for (const message of messages) {
    const run = runOf(message), group = message.historyOrder?.group;
    if (run && group !== undefined) groups.set(run, Math.min(group, groups.get(run) ?? group));
  }
  const precedingRunRows = unsequencedLiveIds?.size
    ? new Map<string, { group: number; seq: number; part: number }>() : undefined;
  const positions = messages.map((message, index) => {
    const run = runOf(message) || '';
    const order = message.historyOrder;
    const group = order?.group ?? groups.get(run) ?? order?.seq;
    const preceding = precedingRunRows?.get(run);
    const sameGroup = preceding?.group === group ? preceding : undefined;
    if (precedingRunRows && run && order && group !== undefined && (message.role === 'user' || sameGroup)) {
      precedingRunRows.set(run, { group, seq: order.seq, part: order.index ?? 0 });
    }
    // The run start groups rows but is not the position of a live reply.
    // Once its input is present, keep unsequenced output beside the preceding
    // row of that run without writing a synthetic history sequence.
    const anchor = unsequencedLiveIds?.has(message.id) ? sameGroup : undefined;
    return { message, index, group, seq: order?.seq ?? anchor?.seq, part: order?.index ?? anchor?.part ?? 0 };
  });
  let next: number | undefined;
  const following = positions.map(() => undefined as number | undefined);
  for (let i = positions.length - 1; i >= 0; i--) {
    following[i] = next;
    if (positions[i].group !== undefined) next = positions[i].group;
  }
  let previous: number | undefined;
  const keyed = positions.map(row => {
    if (row.group !== undefined) {
      previous = row.group;
      return { ...row, anchor: row.group, side: 0 };
    }
    return { ...row, anchor: previous ?? following[row.index] ?? 0,
      side: previous === undefined && following[row.index] !== undefined ? -1 : 1 };
  });
  return keyed.sort((a, b) => a.anchor - b.anchor || a.side - b.side
    || (a.side === 0 ? (a.seq ?? a.anchor) - (b.seq ?? b.anchor) : 0)
    || (a.side === 0 ? a.part - b.part : 0) || a.index - b.index).map(row => row.message);
}

// Replaying a partial runtime page recreates text/tool block IDs and tool
// records. Only compare plain presentation data, never readers or live handles.
// Unknown or deeper shapes conservatively count as changes.
function sameFields(a: unknown, b: unknown, depth: number, ignoreBlockId = false): boolean {
  if (a === b) return true;
  if (!depth || !a || !b || typeof a !== 'object' || typeof b !== 'object'
    || Object.getPrototypeOf(a) !== Object.prototype || Object.getPrototypeOf(b) !== Object.prototype) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key)
    && ((ignoreBlockId && key === 'id') || sameFields(Reflect.get(a, key), Reflect.get(b, key), depth - 1)));
}

function contentChanged(message: Message, previous: Message | undefined, paging: boolean): boolean {
  if (!previous) return true;
  const changed = (key: keyof Message) => {
    if (key === 'feedback') return false;
    if (key === 'historyOrder') {
      return message.historyOrder?.seq !== previous.historyOrder?.seq
        || message.historyOrder?.index !== previous.historyOrder?.index
        || message.historyOrder?.group !== previous.historyOrder?.group;
    }
    if (message[key] === previous[key]) return false;
    if (paging && message.historyOrder && previous.historyOrder && message.itemId
      && message.id.startsWith('runtime:') && message.role === 'model') {
      if (key === 'tools') return !sameFields(message.tools, previous.tools, 2);
      if (key === 'blocks' && message.blocks && previous.blocks) {
        return message.blocks.length !== previous.blocks.length
          || message.blocks.some((block, i) => !sameFields(block, previous.blocks![i], 2, true));
      }
    }
    return true;
  };
  return (Object.keys(message) as (keyof Message)[]).some(changed)
    || (Object.keys(previous) as (keyof Message)[]).some(changed);
}

/** An in-flight page must not roll a live run back to its older snapshot.
 * Feedback updates are presentation changes, not new runtime content. Keep
 * them without replacing the run's newly hydrated historical items. */
export function mergeHistoryWithLive(
  history: Message[], baseline: Message[], currentMessages: Message[], preserveOlderItems = false,
): Message[] {
  const durableInputs = history.filter(message => message.role === 'user' && !isPendingInput(message));
  const durableRuns = new Set(durableInputs.map(runOf).filter(Boolean));
  const durableCommands = new Set(durableInputs.map(message => message.commandId).filter(Boolean));
  const historyRuns = new Set(history.map(runOf).filter(Boolean));
  const current = currentMessages.filter((message, index) => {
    if (!isPendingInput(message)) return true;
    if (durableRuns.has(runOf(message)) || durableCommands.has(message.commandId)) return false;
    // AG-UI wire IDs can differ from durable Kernel run IDs. An admitted
    // echo preceding a newer visible turn belongs outside this history window
    // until its own inbox/user row is paged in. Do not float it after older
    // answers or drop inputs whose admission is still unknown.
    return !message.commandId || !currentMessages.slice(index + 1).some(row => row.role === 'user'
      && ((row.commandId && durableCommands.has(row.commandId)) || historyRuns.has(runOf(row))));
  });
  // A session switch restores the local echo before the history request. It
  // can be unchanged for the entire request and still be absent upstream.
  const pending = current.filter(message => isPendingInput(message) && !history.some(row => row.id === message.id));
  if (pending.length) {
    history = [...history];
    for (const input of pending) {
      const run = runOf(input);
      const first = run ? history.findIndex(message => runOf(message) === run) : -1;
      if (first >= 0) history.splice(first, 0, input);
      else {
        // A newest-first page may omit this earlier submitted turn entirely.
        // Retain its position before the next visible turn instead of moving
        // the question behind that turn's answer after an approval resumes.
        const following = current.slice(current.indexOf(input) + 1).find(row =>
          history.some(item => item.id === row.id || (runOf(row) && runOf(item) === runOf(row))));
        const next = following ? history.findIndex(item => item.id === following.id
          || (runOf(following) && runOf(item) === runOf(following))) : -1;
        history.splice(next < 0 ? history.length : next, 0, input);
      }
    }
    history = orderTranscript(history);
  }
  const before = new Map(baseline.map(message => [message.id, message]));
  const feedback = current.filter(message => before.has(message.id)
    && before.get(message.id)?.feedback !== message.feedback);
  const feedbackById = new Map(feedback.map(message => [message.id, message.feedback]));
  const feedbackKey = (message: Message) => JSON.stringify([runOf(message), message.responseId]);
  const feedbackByResponse = new Map(feedback.filter(message => message.responseId)
    .map(message => [feedbackKey(message), message.feedback]));
  const withFeedback = (messages: Message[]) => messages.map(message => {
    if (feedbackById.has(message.id)) return { ...message, feedback: feedbackById.get(message.id) };
    const key = feedbackKey(message);
    return message.responseId && feedbackByResponse.has(key)
      ? { ...message, feedback: feedbackByResponse.get(key) } : message;
  });
  const changed = current.filter(message => contentChanged(message, before.get(message.id), preserveOlderItems));
  if (!changed.length) return coalesceA2uiActivities(coalesceHistoryToolCalls(withFeedback(history)));
  const changedRuns = new Set(changed.map(runOf).filter(Boolean));
  const changedIds = new Set(changed.map(message => message.id));
  const live = current.filter(message => changedRuns.has(runOf(message)) || changedIds.has(message.id));
  // Keep a durable input when the live projection only contains output. Each
  // changed run occupies its existing historical position, not the list tail.
  let result = history;
  for (const runId of changedRuns) {
    const run = live.filter(message => runOf(message) === runId);
    const original = history.filter(message => runOf(message) === runId);
    const first = result.findIndex(message => runOf(message) === runId);
    const liveIds = new Set(run.map(message => message.id));
    const input = preserveOlderItems ? original.filter(message => !liveIds.has(message.id) && !before.has(message.id))
      : run.some(message => message.role === 'user') ? []
      : original.filter(message => message.role === 'user');
    result = result.filter(message => runOf(message) !== runId);
    let insertion = first;
    if (insertion < 0) {
      // An inbox question may have a command identity before its durable run is assigned.
      // Insert its streaming reply before any later queued questions.
      const command = currentMessages.find(row => isPendingInput(row) && runOf(row) === runId)?.commandId;
      const question = command ? result.findIndex(row => row.role === 'user' && row.commandId === command) : -1;
      insertion = question >= 0 ? question + 1 : result.length;
    }
    result.splice(insertion, 0, ...input, ...run.map(message => ({ ...message,
      historyOrder: message.historyOrder || original.find(row => row.id === message.id)?.historyOrder,
    })));
  }
  // Rows without a run identity (e.g. optimistic inputs) retain arrival order.
  for (const message of live.filter(message => !runOf(message))) {
    const index = result.findIndex(row => row.id === message.id);
    if (index < 0) {
      // A just-submitted user input may not have its invocation ID yet. Its
      // live assistant already does; appending the input at the end would
      // render the answer before the question when an older page resolves.
      const position = current.indexOf(message);
      const following = current.slice(position + 1).find(row => result.some(item => item.id === row.id));
      const preceding = current.slice(0, position).findLast(row => result.some(item => item.id === row.id));
      const insertion = following ? result.findIndex(row => row.id === following.id)
        : preceding ? result.findIndex(row => row.id === preceding.id) + 1 : result.length;
      result = [...result.slice(0, insertion), message, ...result.slice(insertion)];
    }
    else result = result.map((row, i) => i === index
      ? { ...message, historyOrder: message.historyOrder || row.historyOrder } : row);
  }
  const unsequencedLiveIds = new Set(live
    .filter(message => message.role !== 'user' && !message.historyOrder)
    .map(message => message.id));
  return coalesceA2uiActivities(coalesceHistoryToolCalls(withFeedback(orderTranscript(result, unsequencedLiveIds))));
}
