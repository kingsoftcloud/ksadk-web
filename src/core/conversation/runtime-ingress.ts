import { mcpReceiptKey, mcpReceiptMessage, mcpUnknownMessage, mcpUnknownOutcome } from '../../utils/error.js';
import { safeRuntimeToolOutput, safeToolValue } from './safe-tool-value.js';
import { validateAgentItem } from './agent.js';
import { type LangGraphOutputRefs, langGraphTerminalRefs, selectedPartIds, selectedParts } from './langgraph-output.js';
import { planSteps, runtimePlanKind } from './plan.js';
import { isInputInterrupt } from '../../utils/run-state.js';
import {
  RuntimeItemReducer,
  type RuntimeItemKind,
  type RuntimeItemPart,
  type RuntimeItemOperation,
} from '../stream/runtime-items.js';
import { ConversationItemReducer } from './reducer.js';
import type {
  ConversationItem,
  ConversationItemReducerState,
} from './types.js';

const record = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
/** LangGraph's tools channel uses the submitted tool_call_id as its native item ID,
 * including for exceptions that cannot produce a ToolResult part. */
export function langGraphToolResultCallId(frame: Record<string, unknown>): string | undefined {
  const source = record(frame.source);
  if (frame.item_kind === 'tool_result' && source.framework === 'langgraph'
    && record(source.metadata).channel === 'tools' && typeof source.native_item_id === 'string') {
    return source.native_item_id || undefined;
  }
}

export const runtimeConversationIdentity = (
  run: string,
  scope: string,
  item: string,
): string => JSON.stringify([run, scope, item]);

/** Compatibility ingress only. Native ConversationItem streams use their own authoritative lane. */
export class RuntimeConversationIngress {
  private readonly runtime = new RuntimeItemReducer();
  // Flat clients retain bare root IDs. Hidden child facts must never collide in that reducer.
  private readonly flatChildren = new ConversationItemReducer();
  private readonly seen = new Set<string>();
  private readonly answerEvents = new Map<number, string>();
  private feedbackTarget?: ConversationItemReducerState['feedbackTarget'];
  private readonly parents = new Map<string, string>();
  private readonly descriptorItemIds = new Map<string, string>();
  private readonly descriptors = new Map<string, Record<string, unknown>>();
  private outputRefs?: LangGraphOutputRefs | null;
  private unconfirmedMcp?: { runId: string; key: string };
  private readonly receiptKeys = new Map<string, string>();
  private rootScope = '';
  private runId = '';
  private readonly sessionId: string;
  private readonly conversation: ConversationItemReducer;
  private readonly profile: 'agent-block-v1' | 'flat-v1';
  constructor(
    sessionId: string,
    conversation = new ConversationItemReducer(),
    profile: 'agent-block-v1' | 'flat-v1' = 'flat-v1',
  ) {
    this.sessionId = sessionId;
    this.conversation = conversation;
    this.profile = profile;
  }
  private identity(run: string, scope: string, item: string, child = false): string {
    return this.profile === 'agent-block-v1' || child
      ? runtimeConversationIdentity(run, scope, item)
      : item;
  }
  snapshot(): ConversationItemReducerState {
    const root = this.conversation.snapshot();
    if (this.profile === 'flat-v1') {
      const children = this.flatChildren.snapshot();
      root.items = root.items.concat(children.items);
      root.appliedSources = root.appliedSources.concat(children.appliedSources);
    }
    // The runtime retains the part boundaries that the flat text payload
    // cannot express. Reconcile only the copied snapshot, never the event log.
    if (this.outputRefs?.size) {
      for (const item of root.items) {
        if (item.runId !== this.runId || item.kind !== 'assistant_text' || item.parentItemId) continue;
        const { scopeId, runtimeItemId } = item.nativeRef;
        if (typeof scopeId !== 'string' || typeof runtimeItemId !== 'string') continue;
        const ids = selectedPartIds(this.outputRefs, scopeId, runtimeItemId);
        if (!ids) continue;
        const runtime = this.runtime.getItem(scopeId, runtimeItemId);
        const parts = new Map<string, string>();
        for (const part of runtime?.parts ?? []) {
          if (part.contentType === 'text') parts.set(part.partId, part.text ?? '');
        }
        item.payload.text = selectedParts(ids, parts).join('');
      }
    }
    // LangGraph can publish a generic tool exception one event before the
    // typed MCP root failure. Only reconcile that exact receipt in this run.
    if (this.unconfirmedMcp) {
      for (const item of root.items) {
        if (item.runId === this.unconfirmedMcp.runId && item.kind === 'tool_call' && item.nativeRef.framework === 'langgraph'
          && item.lifecycle === 'failed' && item.payload.sourceKind === 'tool_result'
          && this.receiptKeys.get(item.itemId) === this.unconfirmedMcp.key) item.payload.executionStatus = 'unknown';
      }
    }
    if (this.feedbackTarget) root.feedbackTarget = { ...this.feedbackTarget };
    return root;
  }
  apply(frame: Record<string, unknown>): ConversationItem | null {
    if (frame.schema_version !== 2) return null;
    const run = String(frame.run_id || '');
    const scope = String(frame.scope_id || '');
    const event = String(frame.event_id || '');
    const type = String(frame.event_type || '');
    if (!type.startsWith('item.') && !type.startsWith('run.')) return null;
    if (!run || !scope || !event)
      throw new Error('RuntimeEvent identity missing');
    if (this.runId && this.runId !== run)
      throw new Error('RuntimeEvent run identity changed');
    if (this.seen.has(event)) return null;
    // The durable interaction, not the companion interrupt, owns this wait.
    if (isInputInterrupt(frame)) return null;
    const parent = String(frame.parent_scope_id ?? this.descriptors.get(scope)?.parent_scope_id ?? this.parents.get(scope) ?? '');
    const source = record(frame.source);
    // Native graph/node scopes are not remote AgentBlock scopes. Only the
    // latter require execution.scope/v1 descriptors before child content.
    const nativeScope = ['adk', 'langgraph', 'codex'].includes(String(source.framework))
      && !this.descriptors.has(scope);
    if (nativeScope && parent && type === 'run.progress') return null;
    if (
      type.startsWith('run.') &&
      (parent || (!nativeScope && this.rootScope && scope !== this.rootScope))
    )
      throw new Error('Child scope cannot transition root run');
    if (this.parents.has(scope) && this.parents.get(scope) !== parent)
      throw new Error('Scope parent changed');
    const nativeItem = String(frame.item_id || '');
    const id = this.identity(run, scope, nativeItem || event, Boolean(parent));
    const nativeRef = Object.fromEntries(
      Object.entries({
        framework: source.framework,
        protocol: source.protocol,
        eventId: source.native_event_id,
        cursor: source.native_cursor,
        runId: source.native_run_id,
        itemId: source.native_item_id,
        scopeId: scope,
        runtimeItemId: nativeItem || undefined,
        parentScopeId: parent || undefined,
        phase: frame.phase,
      }).filter(([, value]) => value !== undefined && value !== null),
    );
    const base: ConversationItem = {
      apiVersion: 'conversation.ksadk.io/v1',
      kindVersion: 1,
      itemId: id,
      sessionId: this.sessionId,
      runId: run,
      sourceEventIds: [event],
      kind: 'progress',
      operation: 'replace',
      lifecycle: 'streaming',
      visibility: 'public',
      payloadSchemaRef: 'conversation.item.progress/v1',
      payload: {},
      nativeRef,
    };
    const sourceMetadata = record(record(frame.source).metadata);
    const visibility = sourceMetadata.conversation_visibility ?? sourceMetadata.visibility;
    if (['public', 'internal', 'hidden'].includes(String(visibility)))
      base.visibility = visibility as ConversationItem['visibility'];
    else if (parent && frame.item_kind === 'reasoning')
      base.visibility = 'hidden';
    if (type.startsWith('run.')) {
      this.rootScope = scope;
      if (this.outputRefs === undefined) this.outputRefs = langGraphTerminalRefs(frame);
      base.payload = {
        status: ['run.started', 'run.progress'].includes(type)
          ? 'running'
          : type.slice(4),
        ...(frame.output_refs ? { outputRefs: frame.output_refs } : {}),
      };
      if (type === 'run.progress')
        Object.assign(base.payload, {
          progress: frame.progress,
          message: frame.message,
        });
      if (type === 'run.interrupted') base.payload.reason = frame.reason || '';
      base.operation = ['run.started', 'run.progress'].includes(type)
        ? 'append'
        : 'completed';
      if (['run.failed', 'run.canceled', 'run.cancelled'].includes(type)) {
        base.kind = 'error';
        base.payloadSchemaRef = 'conversation.item.error/v1';
        const outcome = mcpUnknownOutcome(frame.error, sourceMetadata.mcp);
        if (outcome?.key !== undefined && type === 'run.failed' && base.visibility === 'public') {
          this.unconfirmedMcp = { runId: run, key: outcome.key };
        }
        base.payload.error = outcome?.message || record(frame.error).message || frame.reason || '';
      }
      base.lifecycle = ['run.completed', 'run.interrupted'].includes(type)
        ? 'completed'
        : ['run.failed', 'run.canceled', 'run.cancelled'].includes(type)
          ? 'failed'
          : 'streaming';
    } else {
      if (!nativeItem) throw new Error('RuntimeEvent item identity missing');
      const holder = record(frame.snapshot || frame.initial);
      const rawParts =
        type === 'item.updated'
          ? [record(frame.update)]
          : Array.isArray(holder.parts)
            ? holder.parts
            : [];
      const parts: RuntimeItemPart[] = rawParts.map((value) => {
        const p = record(value);
        return {
          partId: String(p.part_id || 'part'),
          contentType: String(
            p.content_type || 'data',
          ) as RuntimeItemPart['contentType'],
          ...(typeof p.text === 'string' ? { text: p.text } : {}),
          value: p,
        };
      });
      const descriptor = rawParts
        .map((p) => record(record(p).data))
        .find((p) => p.schema === 'execution.scope/v1');
      if (parent && !descriptor && !nativeScope) {
        const descriptorItemId = this.descriptorItemIds.get(scope);
        if (!descriptorItemId)
          throw new Error('Child content requires its scope descriptor first');
        base.parentItemId = descriptorItemId;
      }
      if (descriptor) {
        if (this.descriptorItemIds.has(scope) && this.descriptorItemIds.get(scope) !== id) throw new Error('Scope descriptor item identity changed');
        const trigger = record(descriptor.trigger_ref);
        if (
          descriptor.scope_id !== scope ||
          descriptor.parent_scope_id !== parent ||
          trigger.scope_id !== parent ||
          !trigger.item_id ||
          !trigger.call_id ||
          !parent
        )
          throw new Error('Invalid scope descriptor locator');
        const triggerItem = typeof trigger.item_id === 'string'
          ? this.runtime.getItem(parent, trigger.item_id)
          : undefined;
        if (
          triggerItem &&
          !triggerItem.parts.some(
            (part) => record(part.value).call_id === trigger.call_id,
          )
        )
          throw new Error('Scope trigger call mismatch');
        const previous = this.descriptors.get(scope);
        validateAgentItem(
          {
            ...base,
            kind: 'agent',
            payloadSchemaRef: 'conversation.item.agent/v1',
            payload: descriptor,
          },
          previous ? { ...base, kind: 'agent', payload: previous } : undefined,
        );
        this.descriptors.set(scope, descriptor);
        this.descriptorItemIds.set(scope, id);
      }
      for (const scopeDescriptor of this.descriptors.values()) {
        const trigger = record(scopeDescriptor.trigger_ref);
        if (
          trigger.scope_id === scope &&
          trigger.item_id === nativeItem &&
          parts.length &&
          !parts.some((part) => record(part.value).call_id === trigger.call_id)
        )
          throw new Error('Scope trigger call mismatch');
      }
      const existing = this.runtime.getItem(scope, nativeItem);
      // A late nonterminal frame must not inherit the previous terminal's
      // status and republish its accumulated text under different visibility.
      // An authoritative completed revision can still replace that text.
      if ((!parent || nativeScope) && existing?.itemKind === 'message' && existing.status !== 'open'
        && ['item.started', 'item.updated', 'item.snapshot_replaced'].includes(type)) {
        this.seen.add(event);
        return null;
      }
      // Native subgraphs reuse tool item identity after a checkpoint interrupt.
      // Remote AgentBlock terminal items remain immutable.
      if (parent && !nativeScope && existing && existing.status !== 'open') {
        if (type === 'item.updated' || type === 'item.started')
          throw new Error('Remote item cannot reopen');
        if (
          Array.isArray(holder.parts) &&
          JSON.stringify(existing.parts) !== JSON.stringify(parts)
        )
          throw new Error('Remote terminal content conflict');
      }
      const op = {
        type: type.replaceAll('.', '_'),
        runId: run,
        scopeId: scope,
        itemId: nativeItem,
        itemKind: frame.item_kind as RuntimeItemKind,
        eventId: event,
        initialParts: parts,
        phase: frame.phase,
        ...(Array.isArray(holder.parts) ? { parts } : {}),
        ...(type === 'item.updated'
          ? {
              partId: parts[0]?.partId,
              part: parts[0],
              op: frame.op || 'replace',
            }
          : {}),
      } as RuntimeItemOperation;
      this.runtime.apply(op);
      const item = this.runtime.getItem(scope, nativeItem);
      if (!item) return null;
      if (parent && item.itemKind === 'status' && item.status === 'open' && !item.parts.length) return null;
      const failedCall = item.status === 'failed' ? langGraphToolResultCallId(frame) : undefined;
      if (parent && ['artifact', 'tool_call', 'tool_result'].includes(item.itemKind) && !item.parts.length && !failedCall) {
        this.runId = run;
        this.parents.set(scope, parent);
        this.seen.add(event);
        return null;
      }
      const values = item.parts.map((p) => record(p.value));
      const plan = runtimePlanKind(frame);
      const data = values
        .map((p) => record(p.data))
        .find((p) => p.schema === 'execution.scope/v1');
      base.lifecycle =
        item.status === 'open'
          ? type === 'item.started'
            ? 'pending'
            : 'streaming'
          : item.status;
      base.operation = ['completed', 'failed'].includes(base.lifecycle)
        ? 'completed'
        : type === 'item.started'
          ? 'append'
          : 'replace';
      if (data) {
        base.operation = ['completed', 'failed'].includes(base.lifecycle)
          ? 'completed'
          : 'replace';
        base.kind = 'agent';
        base.payloadSchemaRef = 'conversation.item.agent/v1';
        base.payload = data;
        base.parentItemId = this.identity(
          run,
          String(record(data.trigger_ref).scope_id),
          String(record(data.trigger_ref).item_id),
          Boolean(this.parents.get(String(record(data.trigger_ref).scope_id))),
        );
        base.capabilityRef = 'agent.block';
      } else if (
        item.itemKind === 'tool_call' ||
        item.itemKind === 'tool_result'
      ) {
        const call = values.find((p) => p.content_type === 'tool_call');
        const result = values.find((p) => p.content_type === 'tool_result');
        const error = record(frame.error);
        const receipt = failedCall && error.code === 'langgraph_tool_error' ? mcpReceiptKey(error.message) : undefined;
        if (receipt !== undefined) this.receiptKeys.set(id, receipt);
        const warning = failedCall && mcpUnknownMessage(frame.error, sourceMetadata.mcp);
        base.kind = 'tool_call';
        base.capabilityRef = 'tool.inspect';
        base.payloadSchemaRef = 'conversation.item.tool-call/v1';
        base.payload = {
          ...(call
            ? {
                callId: call.call_id,
                tool: call.name,
                args: safeToolValue(call.arguments),
              }
            : {}),
          ...(failedCall ? { callId: failedCall, isError: true,
            output: warning
              || (receipt !== undefined ? mcpReceiptMessage(receipt) : String(error.message || error.code || 'Tool execution failed')) } : {}),
          ...(result
            ? {
                callId: result.call_id,
                output: safeRuntimeToolOutput(result.result, source.framework, source.protocol),
                isError: result.is_error,
              }
            : {}),
          executionStatus:
            warning ? 'unknown' : item.status === 'failed' ? 'failed' : result && item.status !== 'open'
              ? result.is_error
                ? 'failed'
                : 'completed'
              : item.itemKind === 'tool_result'
                ? 'unknown'
                : 'running',
          sourceKind: item.itemKind,
        };
      } else if (plan) {
        const steps = plan === 'steps'
          ? planSteps(record(values.find(p => p.content_type === 'data')?.data).plan)
          : undefined;
        base.kind = 'plan';
        base.capabilityRef = 'plan';
        base.payloadSchemaRef = 'conversation.item.plan/v1';
        base.payload = {
          text: item.parts.filter(p => p.contentType === 'text').map(p => p.text || '').join(''),
          ...(steps ? { steps } : {}),
        };
      } else if (item.itemKind === 'data' && source.protocol === 'a2ui') {
        const data = values.find(part => part.content_type === 'data')?.data;
        base.kind = 'a2ui';
        base.payloadSchemaRef = 'conversation.item.a2ui/v1';
        base.payload = {
          surfaceId: String(record(source.metadata).surface_id || ''),
          ...(typeof record(source.metadata).interaction_id === 'string'
            ? { interactionId: record(source.metadata).interaction_id } : {}),
          data: Array.isArray(data) ? data : [],
        };
      } else if (item.itemKind === 'message' || item.itemKind === 'reasoning' ||
        (item.itemKind === 'artifact' && item.parts.length > 0 && item.parts.every(p => p.contentType === 'text'))) {
        base.kind =
          item.itemKind === 'reasoning'
            ? 'reasoning'
            : record(record(frame.source).metadata).native_item_kind ===
                'userMessage'
              ? 'user_message'
              : 'assistant_text';
        base.payloadSchemaRef = `conversation.item.${base.kind}/v1`;
        base.payload = { text: item.parts.map((p) => p.text || '').join('') };
        const metadata = record(source.metadata);
        if (base.kind === 'reasoning' && (metadata.public_summary === true || metadata.provider_reasoning === true)) {
          base.payload.presentationSource = metadata.public_summary === true ? 'public_summary' : 'provider_reasoning';
        }
        if (type === 'item.updated' && frame.op === 'append') {
          base.operation = 'append';
          base.payload.text = record(frame.update).text || '';
        }
      } else if (item.itemKind === 'artifact') {
        const artifact =
          values.find((p) => p.content_type === 'artifact') || {};
        base.kind = 'artifact';
        base.payloadSchemaRef = 'conversation.item.artifact/v1';
        base.payload = {
          name: artifact.name,
          mimeType: artifact.mime_type,
          uri: artifact.uri,
        };
      } else if (item.status === 'failed') {
        const error = record(frame.error);
        base.kind = 'error';
        base.payloadSchemaRef = 'conversation.item.error/v1';
        base.payload = { error: String(error.message || error.code || 'Remote call failed') };
      } else {
        base.visibility = visibility === 'public' ? 'public' : 'hidden';
        base.kind = 'unknown';
        base.payloadSchemaRef = 'conversation.item.unknown/v1';
        base.payload = { summary: 'Unsupported runtime content' };
      }
    }
    this.runId = run;
    this.parents.set(scope, parent);
    this.seen.add(event);
    const reducer = this.profile === 'flat-v1' && parent
      ? this.flatChildren
      : this.conversation;
    reducer.apply(base);
    // Session sequence numbers are authoritative. Never infer a rating from the
    // last text, a command receipt, or a partial replay missing the named answer.
    const seq = frame.seq;
    if (frame.family === 'runtime' && (!frame.session_id || frame.session_id === this.sessionId)
      && typeof seq === 'number' && Number.isSafeInteger(seq) && seq > 0) {
      if (type === 'item.completed' && base.kind === 'assistant_text' && base.visibility === 'public') {
        this.answerEvents.set(seq, event);
      } else if (type === 'run.completed' && frame.status === 'completed' && !parent) {
        const marker = record(record(source.metadata).ksadk_feedback);
        const target = marker.assistant_seq;
        const eventId = marker.version === 1 && typeof target === 'number' && target < seq
          ? this.answerEvents.get(target) : undefined;
        if (eventId) this.feedbackTarget = { runId: run, eventId };
      }
    }
    return base;
  }
}
