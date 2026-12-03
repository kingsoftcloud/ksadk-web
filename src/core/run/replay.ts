import type { SessionEventRecord } from '../../types/session-events.js';
import { persistedRuntimeFrame } from '../../utils/persisted-session-history.js';
import { RuntimeConversationIngress } from '../conversation/runtime-ingress.js';
import { projectConversationItems } from '../conversation/presentation.js';
import type { ConversationStreamResult } from '../conversation/types.js';

/** One reducer per invocation subscription, retained across cursor retries. */
export function createRunReplay(
  sessionId: string, runId: string, profile: 'flat-v1' | 'agent-block-v1',
) {
  const ingress = new RuntimeConversationIngress(sessionId, undefined, profile);
  return (event: SessionEventRecord, publish?: (result: ConversationStreamResult) => void): boolean => {
    const frame = persistedRuntimeFrame(event);
    if (frame?.schema_version !== 2 || frame.run_id !== runId) return false;
    if (ingress.apply(frame) && publish) {
      const state = ingress.snapshot();
      publish({ state, presentation: projectConversationItems(state, { profile }),
        runId, cursor: event.SeqId ?? 0 });
    }
    return true;
  };
}
