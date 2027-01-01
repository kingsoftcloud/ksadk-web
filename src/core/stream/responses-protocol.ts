import type { StreamProtocol, StreamAction } from './types.js';
import type { TransportEvent } from '../transport/types.js';
import {
  createResponsesStreamState,
  normalizeResponsesStreamEvent,
} from '../../utils/responses-stream.js';
import {
  responsesEventToItemOperations,
  type RuntimeItemOperation,
} from './runtime-items.js';

export class ResponsesProtocol implements StreamProtocol {
  readonly id = 'responses';

  createState(isApprovalClosed?: (id: string, runId?: string) => boolean): Record<string, unknown> {
    return { ...createResponsesStreamState({ includeTextItemIds: true }), isApprovalClosed };
  }

  /**
   * Identity-aware item operations for one transport event, keyed by the
   * Responses output item id. This is the schema-v2 path; `parse` remains the
   * legacy action projection for the existing dispatcher.
   */
  parseItemOperations(
    event: TransportEvent,
    runId: string,
    scopeId: string,
  ): RuntimeItemOperation[] {
    return responsesEventToItemOperations(event.eventName, event.data as Record<string, unknown>, runId, scopeId);
  }

  parse(event: TransportEvent, state: Record<string, unknown>): StreamAction[] {
    const frame = event.data as Record<string, unknown> | null;
    if (frame && ((event.eventName === 'interaction.requested' && frame.family === 'interaction') || event.eventName?.startsWith('mcp.authorization.'))) {
      const payload = frame.payload as Record<string, unknown> | undefined;
      const interactionId = String(payload?.interaction_id || payload?.wait_id || '');
      if (interactionId && frame.session_id && frame.run_id) {
        return [{ type: 'canonical_interaction', interactionId, event: {
          EventType: event.eventName, SessionId: String(frame.session_id),
          InvocationId: String(frame.run_id), SeqId: Number(frame.seq || 0),
          Content: { session_event: frame },
        } }];
      }
    }
    const actions = normalizeResponsesStreamEvent({
      eventName: event.eventName,
      data: event.data,
      state: state as ReturnType<typeof createResponsesStreamState>,
    });

    return actions.map((action) => {
      if (action.type === 'tool_upsert') {
        const { approvalRequestId, previousResponseId, serverLabel, ...rest } = action as typeof action & {
          approvalRequestId?: string;
          previousResponseId?: string;
          serverLabel?: string;
        };
        // output_item.done can close only the arguments. The execution
        // receipt arrives separately, even when it shares the same packet.
        const argumentsDone = (frame?.type ?? event.eventName) === 'response.output_item.done'
          && (frame?.item as { type?: string } | undefined)?.type === 'function_call'
          && rest.status === 'completed';
        return {
          ...rest,
          ...(argumentsDone && { status: 'running' }),
          extra: {
            ...(approvalRequestId ? { approvalRequestId } : {}),
            ...(previousResponseId ? { previousResponseId } : {}),
            ...(serverLabel ? { serverLabel } : {}),
            ...(approvalRequestId ? { approvalProtocol: 'responses' } : {}),
          },
        } as StreamAction;
      }
      return action as StreamAction;
    });
  }
}
