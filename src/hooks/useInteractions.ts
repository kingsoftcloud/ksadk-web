import type { JsonValue } from '../types/json-value.js';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  InteractionClientImpl,
  sharedInteractionStore,
} from '../core/interaction/index.js';
import type {
  Interaction,
  InteractionAction,
  InteractionReceipt,
} from '../core/interaction/types.js';
import type { ApiFacade } from '../core/api/types.js';
import { useA2uiCatalogRegistry } from '../core/a2ui/provider.js';
import { isUserPendingInteraction } from '../core/interaction/pending.js';
import { rememberAcceptedTarget } from '../core/interaction/submission-replay.js';
import { useBootstrapStore } from '../stores/bootstrap.js';

import { observeMcpConnections } from '../core/mcp-authorization/recovery.js';

type UseInteractionsContext = {
  agentId: string;
  /** Read the current agent id at submit time (bootstrap may arrive late). */
  getAgentId?: () => string;
  currentSessionId: string | null;
  api: ApiFacade;
  /**
   * Bootstrap-advertised `interaction_v1`. When absent the client keeps
   * the 0.3.1 Responses/AG-UI fallback callbacks.
   */
  interactionV1Enabled: boolean;
  reloadHistory: (sessionId: string) => void;
  onAcceptedInteraction?: (interaction: Interaction) => void;
  /** 0.3.1 fallback: official `mcp_approval_response` submission. */
  legacyResponsesApproval?: (
    approvalRequestId: string,
    approve: boolean,
    previousResponseId?: string,
  ) => boolean | void | Promise<boolean | void>;
  /** 0.3.1 fallback: AG-UI `resumeAguiInterrupt`. */
  legacyAguiResume?: (
    interruptId: string,
    status: 'resolved' | 'cancelled',
    payload?: unknown,
  ) => boolean;
};

export function useInteractions(ctx: UseInteractionsContext) {
  const registry = useA2uiCatalogRegistry();
  const [client] = useState(
    () =>
      new InteractionClientImpl({
        agentId: ctx.agentId,
        store: sharedInteractionStore,
        submitInteraction: (params) =>
          ctx.api.submitInteraction({
            ...params,
            AgentId: ctx.getAgentId?.() ?? params.AgentId,
          }),
        interactionV1Enabled: ctx.interactionV1Enabled,
        legacyResponsesApproval: ctx.legacyResponsesApproval,
        legacyAguiResume: ctx.legacyAguiResume,
      }),
  );

  // Keep capability routing current (capability can change after bootstrap).
  useEffect(() => {
    client.setInteractionV1Enabled(ctx.interactionV1Enabled);
  }, [client, ctx.interactionV1Enabled]);

  const [version, setVersion] = useState(0);
  useEffect(() => {
    return sharedInteractionStore.subscribe(() => setVersion((v) => v + 1));
  }, []);

  const shareLink = useBootstrapStore(s => s.accessMode === 'Share');
  const records = useMemo<readonly Interaction[]>(() => {
    void version;
    if (!ctx.currentSessionId) return [];
    const items = sharedInteractionStore.listAll(ctx.currentSessionId);
    return shareLink ? items.filter(item => !item.extensions.mcpAuthorization) : items;
  }, [version, ctx.currentSessionId, shareLink]);
  const pending = useMemo(() => records.filter(isUserPendingInteraction), [records]);

  const { currentSessionId, interactionV1Enabled, onAcceptedInteraction } = ctx;
  const requestAuthorization = shareLink ? undefined : ctx.api.mcpAuthorization;
  const reloadHistory = ctx.reloadHistory;
  useEffect(() => {
    if (currentSessionId && requestAuthorization) {
      return observeMcpConnections(sharedInteractionStore, currentSessionId, requestAuthorization, reloadHistory);
    }
  }, [ctx.agentId, currentSessionId, requestAuthorization, reloadHistory]);

  const followedAuthorization = useRef(new Set<string>());
  useEffect(() => {
    for (const interaction of records) {
      const auth = interaction.extensions.mcpAuthorization as { status?: string } | undefined;
      if (!auth || !['credential_ready', 'connecting', 'resumed', 'cancelled', 'expired'].includes(auth.status || '')) continue;
      const key = `${interaction.sessionId}:${interaction.interactionId}:${auth.status}`;
      if (!followedAuthorization.current.has(key)) {
        followedAuthorization.current.add(key);
        onAcceptedInteraction?.(interaction);
      }
    }
  }, [records, onAcceptedInteraction]);

  const respond = useCallback(
    (input: {
      interactionId: string;
      expectedRevision: number;
      action: InteractionAction;
      response: JsonValue;
      idempotencyKey: string;
    }): Promise<InteractionReceipt> => {
      const interaction = currentSessionId
        ? sharedInteractionStore.get(currentSessionId, input.interactionId)
        : null;
      if (!currentSessionId) return Promise.reject(new Error('请先选择会话。'));
      return client.respond({ ...input, sessionId: currentSessionId }).then((receipt) => {
        if (interaction && (interactionV1Enabled || interaction.source === 'interaction_v1')
          && (receipt.status === 'accepted' || receipt.status === 'duplicate')) {
          rememberAcceptedTarget(interaction, receipt.command_id);
          onAcceptedInteraction?.(interaction);
        }
        return receipt;
      });
    },
    [client, currentSessionId, interactionV1Enabled, onAcceptedInteraction],
  );

  return {
    client,
    pending,
    records,
    respond,
    localCatalog: registry,
  };
}
