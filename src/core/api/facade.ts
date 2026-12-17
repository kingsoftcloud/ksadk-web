import type { JsonValue } from '../../types/json-value.js';
import type { ApiFacade, CancelRunOptions } from './types.js';
import {
  AgentEngineClient,
  type AgentEngineClientOptions,
} from '../../api/client.js';
import { decodeActionReceipt } from '../../types/agent-control.js';
import {
  normalizeSessionMessagesResponse, readSessionMessagePage,
  type ListSessionMessagesResponse, type ListSessionMessagesOptions,
} from '../../api/messages.js';

type ListSessionsData = {
  Sessions?: unknown[];
  Total?: number;
  Page?: number;
  PageSize?: number;
};

/**
 * Instance-scoped AgentEngine action adapter.
 *
 * Hosted UI uses the zero-argument form. Embedded hosts create one instance
 * with their authenticated fetch and target agent, avoiding global fetch
 * mutation and cookie-based target selection.
 */
export class ApiFacadeImpl implements ApiFacade {
  private readonly client: AgentEngineClient;

  constructor(options: AgentEngineClientOptions = {}) {
    this.client = new AgentEngineClient(options);
  }

  mcpAuthorization: import('../mcp-authorization/types.js').McpAuthorizationRequest = async (action, waitId, revision, sessionId) => {
    return this.client.postJsonAction(action, { WaitId: waitId, ...(sessionId ? { SessionId: sessionId } : {}), ...(revision ? { ExpectedRevision: revision } : {}) });
  };

  async compactSession(agentId: string, sessionId: string) {
    return this.client.postJsonAction<{ Status: string }>('CompactSession', {
      AgentId: agentId, SessionId: sessionId,
    });
  }

  async listSessions(agentId: string, opts?: { page?: number; pageSize?: number; signal?: AbortSignal }) {
    const data = await this.client.postJsonAction<ListSessionsData>('ListSessions', {
      AgentId: agentId,
      Page: opts?.page,
      PageSize: opts?.pageSize,
    }, opts);
    const sessions = data.Sessions ?? [];
    return {
      Sessions: sessions,
      Total: Number.isFinite(Number(data.Total)) ? Number(data.Total) : sessions.length,
      Page: Number.isFinite(Number(data.Page)) ? Number(data.Page) : opts?.page ?? 1,
      PageSize: Number.isFinite(Number(data.PageSize))
        ? Number(data.PageSize)
        : opts?.pageSize ?? sessions.length,
    };
  }

  async createSession(agentId: string, opts?: { signal?: AbortSignal }) {
    const data = await this.client.postJsonAction<{ Session?: { SessionId?: string } }>(
      'CreateSession',
      { AgentId: agentId },
      opts,
    );
    return { SessionId: String(data.Session?.SessionId || '') };
  }

  async deleteSession(sessionId: string, opts?: { signal?: AbortSignal }) {
    return this.client.postJsonAction<{ Deleted?: boolean; RuntimeSync?: string }>(
      'DeleteSession',
      { SessionId: sessionId },
      opts,
    );
  }

  async renameSession(agentId: string, sessionId: string, title: string) {
    const { Session } = await this.client.postJsonAction<{
      Session?: Awaited<ReturnType<NonNullable<ApiFacade['renameSession']>>>;
    }>('UpdateSession', { AgentId: agentId, SessionId: sessionId, Title: title });
    if (Session?.SessionId !== sessionId || Session.Title !== title || Session.TitleSource !== 'manual') {
      throw new Error('服务端未确认会话名称已保存');
    }
    return Session;
  }

  async getSession(sessionId: string, opts?: { signal?: AbortSignal }) {
    const data = await this.client.postJsonAction<{ Session: Awaited<ReturnType<ApiFacade['getSession']>> }>(
      'GetSession',
      { SessionId: sessionId },
      opts,
    );
    return data.Session;
  }

  async listSessionEvents(sessionId: string, opts?: { offset?: number; limit?: number; beforeSeqId?: number; afterSeqId?: number; eventTypes?: string[]; cursorSource?: string; historyEpoch?: string; snapshotSeqId?: number; signal?: AbortSignal }) {
    const data = await this.client.postJsonAction<{
      Events?: unknown[];
      Total?: number;
      HasMore?: boolean;
      Offset?: number;
      Limit?: number;
      DataSource?: string;
      Degraded?: boolean;
      CursorSource?: string;
      CursorCompatibleWithRuntime?: boolean;
      SessionContractVersion?: number;
      HistoryEpoch?: string;
      PersistenceDegraded?: boolean;
      SnapshotSeqId?: number;
    }>('ListSessionEvents', {
      SessionId: sessionId,
      Offset: opts?.offset,
      Limit: opts?.limit,
      BeforeSeqId: opts?.beforeSeqId,
      AfterSeqId: opts?.afterSeqId,
      EventTypes: opts?.eventTypes,
      CursorSource: opts?.cursorSource,
      HistoryEpoch: opts?.historyEpoch,
      SnapshotSeqId: opts?.snapshotSeqId,
    }, opts);
    const events = data.Events ?? [];
    return {
      Events: events,
      HasMore: data.HasMore,
      Total: Number.isFinite(Number(data.Total)) ? Number(data.Total) : events.length,
      Offset: Number.isFinite(Number(data.Offset)) ? Number(data.Offset) : opts?.offset ?? 0,
      Limit: Number.isFinite(Number(data.Limit)) ? Number(data.Limit) : opts?.limit ?? events.length,
      DataSource: data.DataSource,
      Degraded: data.Degraded,
      CursorSource: data.CursorSource,
      CursorCompatibleWithRuntime: data.CursorCompatibleWithRuntime,
      SessionContractVersion: data.SessionContractVersion,
      HistoryEpoch: data.HistoryEpoch,
      PersistenceDegraded: data.PersistenceDegraded,
      SnapshotSeqId: data.SnapshotSeqId,
    };
  }

  async listSessionMessages(
    sessionId: string,
    opts?: ListSessionMessagesOptions,
  ) {
    const data = await readSessionMessagePage(opts, (limit, signal) => this.client.postJsonAction<ListSessionMessagesResponse>('ListSessionMessages', {
      AgentId: opts?.agentId,
      SessionId: sessionId,
      HistoryView: opts?.historyView,
      ItemCursor: opts?.itemCursor,
      ContentSeqId: opts?.contentSeqId,
      ContentOffset: opts?.contentOffset,
      ContentPart: opts?.contentPart,
      AfterSeqId: opts?.afterSeqId,
      BeforeSeqId: opts?.beforeSeqId,
      CursorSource: opts?.cursorSource,
      HistoryEpoch: opts?.historyEpoch,
      SnapshotSeqId: opts?.snapshotSeqId,
      Limit: limit,
      IncludeReasoning: opts?.includeReasoning,
      IncludeToolEvents: opts?.includeToolEvents,
      IncludeAttachments: opts?.includeAttachments,
    }, { signal }));
    return normalizeSessionMessagesResponse(data);
  }

  async listSessionCheckpoints(params: { agentId: string; sessionId: string; runId?: string }, opts?: { signal?: AbortSignal }) {
    return this.client.postJsonAction<{ Checkpoints: unknown[] }>('ListSessionCheckpoints', {
      AgentId: params.agentId,
      SessionId: params.sessionId,
      ...(params.runId ? { RunId: params.runId } : {}),
    }, opts);
  }

  async previewCheckpointResume(params: { agentId: string; sessionId: string; runId: string; checkpointId: string }, opts?: { signal?: AbortSignal }) {
    return this.client.postJsonAction<{ Preview: unknown }>('GetCheckpointResumePreview', {
      AgentId: params.agentId,
      SessionId: params.sessionId,
      RunId: params.runId,
      CheckpointId: params.checkpointId,
    }, opts);
  }

  async listToolReceipts(params: { agentId: string; sessionId: string; runId?: string; checkpointId?: string }, opts?: { signal?: AbortSignal }) {
    return this.client.postJsonAction<{ ToolReceipts: unknown[] }>('ListToolReceipts', {
      AgentId: params.agentId,
      SessionId: params.sessionId,
      ...(params.runId ? { RunId: params.runId } : {}),
      ...(params.checkpointId ? { CheckpointId: params.checkpointId } : {}),
    }, opts);
  }

  async runAgent(body: Record<string, unknown>, opts?: Parameters<ApiFacade['runAgent']>[1]) {
    return this.client.streamAction('RunAgent', body, opts);
  }

  async resumeRun(
    params: { agentId: string; sessionId: string; runId: string; checkpointId: string; resumeAttemptId?: string; invocationId?: string },
    opts?: { signal?: AbortSignal },
  ) {
    return this.client.streamAction('ResumeRun', {
      AgentId: params.agentId,
      SessionId: params.sessionId,
      RunId: params.runId,
      CheckpointId: params.checkpointId,
      Stream: true,
      ...(params.resumeAttemptId ? { ResumeAttemptId: params.resumeAttemptId } : {}),
      ...(params.invocationId ? { InvocationId: params.invocationId } : {}),
    }, opts);
  }

  async subscribeRunEvents(params: { sessionId: string; invocationId: string; afterSeqId: number }, opts?: { signal?: AbortSignal }) {
    return this.client.streamGetAction('SubscribeRunEvents', {
      SessionId: params.sessionId,
      InvocationId: params.invocationId,
      AfterSeqId: String(params.afterSeqId),
    }, opts);
  }

  async submitControl(
    command: {
      command_type: 'enqueue' | 'steer' | 'inject' | 'interrupt' | 'pause' | 'resume' | 'submit_interaction';
      idempotency_key: string;
      payload: Record<string, unknown>;
    },
    opts?: { signal?: AbortSignal },
  ) {
    const data = await this.client.postJsonAction<unknown>('SubmitAgentControl', {
      CommandType: command.command_type,
      IdempotencyKey: command.idempotency_key,
      Payload: command.payload,
    }, opts);
    return decodeActionReceipt(data);
  }

  async submitInteraction(
    params: {
      AgentId: string;
      SessionId: string;
      RunId: string;
      InteractionId: string;
      ExpectedRevision: number;
      Action: 'approve' | 'reject' | 'submit' | 'cancel';
      Response: JsonValue;
      IdempotencyKey: string;
    },
    opts?: { signal?: AbortSignal },
  ) {
    return decodeActionReceipt(await this.client.postJsonAction<unknown>('SubmitInteraction', { ...params }, opts));
  }

  async getAgentStatus(opts?: { agentId?: string; sessionId?: string; signal?: AbortSignal }) {
    return this.client.postJsonAction('GetAgentStatus', {
      AgentId: opts?.agentId,
      SessionId: opts?.sessionId,
    }, opts);
  }

  async subscribeSessionEvents(sessionId: string, afterSeq: number, opts?: { signal?: AbortSignal; commandId?: string }) {
    return this.client.streamGetAction('SubscribeSessionEvents', {
      SessionId: sessionId,
      after_seq: String(afterSeq),
      ...(opts?.commandId ? { CommandId: opts.commandId } : {}),
    }, opts);
  }

  async cancelRun(agentId: string, sessionId: string, invocationId: string, opts?: CancelRunOptions) {
    if (opts?.scopeId !== undefined && (!opts.scopeId.trim() || !sessionId || !opts.clientToken?.trim())) {
      throw new Error('Scoped cancellation requires session, scope and client token');
    }
    return this.client.postJsonAction('CancelRun', {
      AgentId: agentId,
      SessionId: sessionId,
      InvocationId: invocationId,
      ...(opts?.scopeId !== undefined ? { ScopeId: opts.scopeId } : {}),
      ...(opts?.clientToken ? { ClientToken: opts.clientToken } : {}),
    }, opts);
  }

  async getResponseFeedback(payload: Record<string, unknown>, opts?: { signal?: AbortSignal }) {
    return this.client.postJsonAction('GetResponseFeedback', payload, opts);
  }

  async upsertResponseFeedback(payload: Record<string, unknown>, opts?: { signal?: AbortSignal }) {
    return this.client.postJsonAction('UpsertResponseFeedback', payload, opts);
  }

  async deleteResponseFeedback(payload: Record<string, unknown>, opts?: { signal?: AbortSignal }) {
    await this.client.postJsonAction('DeleteResponseFeedback', payload, opts);
  }

  async listWorkspaceFiles(agentId: string, path: string, recursive: boolean, opts?: { signal?: AbortSignal }) {
    return this.client.postJsonAction('ListWorkspaceFiles', { AgentId: agentId, Path: path, Recursive: recursive }, opts);
  }

  async addWorkspaceFile(formData: FormData, opts?: { signal?: AbortSignal }) {
    return this.client.postFormAction('AddWorkspaceFile', formData, opts);
  }

  async deleteWorkspaceFile(agentId: string, path: string, opts?: { signal?: AbortSignal }) {
    await this.client.postJsonAction('DeleteWorkspaceFile', { AgentId: agentId, Path: path }, opts);
  }

  async getWorkspaceFileContent(agentId: string, path: string, opts?: { signal?: AbortSignal; asText?: boolean }) {
    return this.client.getResource('GetWorkspaceFileContent', { AgentId: agentId, FilePath: path }, opts);
  }

  async listAgentModels(agentId: string, opts?: { signal?: AbortSignal }) {
    return this.client.postJsonAction('ListAgentModels', { AgentId: agentId }, opts);
  }

  async getAgentUiBootstrap(agentId?: string, opts?: { signal?: AbortSignal }) {
    return this.client.postJsonAction('GetAgentUiBootstrap', agentId ? { AgentId: agentId } : {}, opts);
  }

  async uploadFile(formData: FormData, opts?: { signal?: AbortSignal }) {
    return this.client.postFormAction<{
      FileData: { fileUri: string; displayName: string; mimeType: string };
    }>('UploadFile', formData, opts);
  }
}
