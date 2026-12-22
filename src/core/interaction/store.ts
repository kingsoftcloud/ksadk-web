/**
 * Single Interaction store.
 *
 * Holds the normalized Interaction records for all sessions and enforces
 * first-wins terminal semantics locally: a terminal record never
 * regresses to pending, so a replayed history or a racing second tab
 * cannot resurrect an already-resolved decision.
 */
import {
  isTerminalInteraction,
  type Interaction,
  type InteractionEvent,
} from './types.js';
import { DEFAULT_INTERACTION_MESSAGE, DEFAULT_INTERACTION_TITLE, DEFAULT_INPUT_MESSAGE, DEFAULT_INPUT_TITLE } from './adapters/normalize.js';
import type { Admission } from './submission-replay.js';

export type InteractionStoreListener = (event: InteractionEvent) => void;

export class InteractionStore {
  /** key: `${sessionId}\u0000${interactionId}` */
  private records = new Map<string, Interaction>();
  /** Run terminal facts can arrive before replay reaches its interaction. */
  private terminalRuns = new Set<string>();
  private rejectedCommands = new Map<string, string>();
  // Newer history pages can arrive before the request they refer to.
  private admissions = new Map<string, Admission[]>();
  private submittedMessages = new Map<string, Admission | 'claimed'>();
  private listeners = new Set<InteractionStoreListener>();

  private key(sessionId: string, interactionId: string): string {
    return `${sessionId}\u0000${interactionId}`;
  }

  private runKey(sessionId: string, runId: string): string {
    return `${sessionId}\u0000${runId}`;
  }

  subscribe(listener: InteractionStoreListener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private emit(event: InteractionEvent) {
    for (const listener of this.listeners) {
      listener(event);
    }
  }

  get(sessionId: string, interactionId: string): Interaction | null {
    return this.records.get(this.key(sessionId, interactionId)) || null;
  }

  isClosed(sessionId: string, interactionId: string, runId?: string): boolean {
    return isTerminalInteraction(this.get(sessionId, interactionId)?.status ?? 'pending')
      || Boolean(runId && this.terminalRuns.has(this.runKey(sessionId, runId)));
  }

  listPending(sessionId: string): readonly Interaction[] {
    return this.listAll(sessionId).filter(
      (interaction) => interaction.status === 'pending',
    );
  }

  /** A restored form has no live RunEngine. Only its own admitted run can be stopped. */
  submittedRunId(sessionId: string): string | null {
    const active = this.listAll(sessionId).filter(row => !isTerminalInteraction(row.status));
    if (active.length !== 1) return null;
    const [row] = active;
    return row.status === 'resolving' && row.extensions.submit_command_id ? row.runId : null;
  }

  listAll(sessionId: string): readonly Interaction[] {
    return this.all().filter(
      (interaction) => interaction.sessionId === sessionId,
    );
  }

  all(): readonly Interaction[] {
    return [...this.records.values()].sort((a, b) =>
      String(a.createdAt).localeCompare(String(b.createdAt)),
    );
  }

  /**
   * Insert or merge an Interaction. Returns the emitted event.
   *
   * - A terminal record never regresses to a non-terminal status
   *   (first-wins).
   * - A newer revision of the same status wins (revision CAS).
   * - Terminal facts (actor, outcome, resolvedAt, responseSummary) are
   *   preserved on merge.
   */
  upsert(interaction: Interaction): InteractionEvent {
    const existing = this.get(interaction.sessionId, interaction.interactionId);
    if (
      interaction.runId
      && !isTerminalInteraction(interaction.status)
      && !isTerminalInteraction(existing?.status ?? 'pending')
      && this.terminalRuns.has(this.runKey(interaction.sessionId, interaction.runId))
    ) {
      interaction = {
        ...interaction,
        status: 'expired',
        outcome: 'expired',
        resolvedAt: interaction.resolvedAt ?? new Date().toISOString(),
        responseSummary: interaction.responseSummary ?? '运行已结束',
      };
    }
    let next: Interaction;
    let event: InteractionEvent;

    if (!existing) {
      next = interaction;
      event = { type: 'interaction_requested', interaction: next };
    } else if (isTerminalInteraction(existing.status) && !isTerminalInteraction(interaction.status)) {
      // First-wins: keep the terminal record, only fill missing facts.
      next = {
        ...existing,
        title: [DEFAULT_INTERACTION_TITLE, DEFAULT_INPUT_TITLE].includes(existing.title) ? interaction.title : existing.title,
        message: [DEFAULT_INTERACTION_MESSAGE, DEFAULT_INPUT_MESSAGE].includes(existing.message) ? interaction.message : existing.message,
        kind: existing.kind === 'approval' && !existing.requestSchema
          ? interaction.kind : existing.kind,
        requestSchema: existing.requestSchema ?? interaction.requestSchema,
        presentation: existing.presentation ?? interaction.presentation,
      };
      event = { type: 'interaction_updated', interaction: next };
    } else if (
      interaction.revision < existing.revision
      || (interaction.revision === existing.revision
        && isTerminalInteraction(existing.status)
        && !isTerminalInteraction(interaction.status))
    ) {
      next = existing;
      event = { type: 'interaction_updated', interaction: next };
    } else if (
      existing.status === 'failed'
      && existing.extensions.rejected_command_id
      && interaction.revision === existing.revision
      && !isTerminalInteraction(interaction.status)
    ) {
      // Replaying the original request does not undo a later command rejection
      // or discard the command identity needed for a deliberate retry.
      next = existing;
      event = { type: 'interaction_updated', interaction: next };
    } else if (existing.status === 'resolving' && existing.revision === interaction.revision
      && !isTerminalInteraction(interaction.status)) {
      // An in-flight submit is never demoted by a non-terminal fact (the
      // receipt path no longer resolves locally): keep resolving until the
      // authoritative terminal SessionEvent arrives.
      next = existing;
      event = { type: 'interaction_updated', interaction: next };
    } else if (isTerminalInteraction(interaction.status)) {
      next = {
        ...existing,
        ...interaction,
        // The terminal SessionEvent carries only the decision facts —
        // descriptive snapshot fields (title, kind, request_schema,
        // presentation) come from the original request and must survive
        // the merge so history anchors can render the read-only snapshot.
        title: existing.title || interaction.title,
        kind: existing.kind || interaction.kind,
        message: existing.message || interaction.message,
        runId: interaction.runId ?? existing.runId,
        requestSchema: existing.requestSchema ?? interaction.requestSchema,
        presentation: existing.presentation ?? interaction.presentation,
        actor: interaction.actor ?? existing.actor,
        outcome: interaction.outcome ?? existing.outcome,
        resolvedAt: interaction.resolvedAt ?? existing.resolvedAt,
        responseSummary: interaction.responseSummary ?? existing.responseSummary,
        ...(Object.hasOwn(existing, 'response') ? { response: existing.response } : {}),
      };
      event = { type: 'interaction_resolved', interaction: next };
    } else {
      // Polling must not reorder OAuth cards. Changing the active card remounts
      // it and immediately starts another status request.
      next = { ...existing, ...interaction };
      if (existing.extensions.mcpAuthorization && interaction.extensions.mcpAuthorization) {
        next.createdAt = existing.createdAt;
      }
      event = { type: 'interaction_updated', interaction: next };
    }

    if (!existing || next.revision !== existing.revision || next.runId !== existing.runId) {
      const admission = this.currentAdmission(next);
      if (admission && !isTerminalInteraction(next.status)) {
        next = this.withAdmission(next, admission);
        event = { ...event, interaction: next };
      }
    }
    this.records.set(this.key(next.sessionId, next.interactionId), next);
    this.emit(event);
    return event;
  }

  /** Locally mark a record as resolving while a submit is in flight. */
  markResolving(sessionId: string, interactionId: string): void {
    const existing = this.get(sessionId, interactionId);
    if (!existing || !['pending', 'failed'].includes(existing.status)) return;
    const extensions = { ...existing.extensions };
    delete extensions.submit_error;
    delete extensions.submit_command_id;
    delete extensions.submit_processing;
    this.records.set(this.key(sessionId, interactionId), {
      ...existing,
      status: 'resolving',
      extensions,
    });
    this.emit({
      type: 'interaction_updated',
      interaction: this.get(sessionId, interactionId)!,
    });
  }

  /** Locally resolve a record (optimistic legacy paths). */
  resolveLocally(
    sessionId: string,
    interactionId: string,
    patch: Partial<Pick<Interaction, 'status' | 'outcome' | 'actor' | 'responseSummary' | 'resolvedAt' | 'revision'>>,
  ): void {
    const existing = this.get(sessionId, interactionId);
    if (!existing) return;
    const next: Interaction = {
      ...existing,
      ...patch,
      resolvedAt: patch.resolvedAt ?? existing.resolvedAt ?? new Date().toISOString(),
      revision: patch.revision ?? existing.revision,
    };
    this.records.set(this.key(sessionId, interactionId), next);
    this.emit({ type: 'interaction_resolved', interaction: next });
  }

  private submissionKey(record: Pick<Interaction, 'sessionId' | 'interactionId' | 'runId' | 'revision'>) {
    return this.key(record.sessionId, JSON.stringify([record.runId, record.interactionId, record.revision]));
  }

  // Competing tabs can receive distinct admissions for the same revision.
  // A rejection releases only its own command. Offer a retry only when all
  // observed attempts failed, using the most recent one for retry identity.
  private currentAdmission(record: Interaction): Admission | undefined {
    const attempts = this.admissions.get(this.submissionKey(record));
    return attempts?.find(attempt => !this.rejectedCommands.has(this.key(record.sessionId, attempt.commandId)))
      ?? attempts?.[0];
  }

  private withAdmission(record: Interaction, admission: Admission): Interaction {
    const extensions = { ...record.extensions };
    delete extensions.submit_error;
    delete extensions.rejected_command_id;
    extensions.submit_command_id = admission.commandId;
    extensions.submit_processing = admission.processing;
    const reason = this.rejectedCommands.get(this.key(record.sessionId, admission.commandId));
    if (reason) {
      extensions.rejected_command_id = admission.commandId;
      extensions.submit_error = this.rejectionError(reason);
    }
    return { ...record, status: reason ? 'failed' : 'resolving', extensions };
  }

  recordAdmission(sessionId: string, admission: Admission) {
    const { target, messageId } = admission;
    const key = this.submissionKey({
      sessionId, interactionId: target.interaction_id, runId: target.run_id, revision: target.expected_revision,
    });
    const attempts = this.admissions.get(key) ?? [];
    if (attempts.some(attempt => attempt.commandId === admission.commandId)) return;
    if (messageId) {
      const messageKey = this.key(sessionId, messageId);
      if (this.submittedMessages.get(messageKey) === 'claimed') admission = { ...admission, processing: true };
      this.submittedMessages.set(messageKey, admission);
    }
    attempts.push(admission);
    this.admissions.set(key, attempts.sort((a, b) => b.seq - a.seq));
    const record = this.get(sessionId, target.interaction_id);
    if (!record || isTerminalInteraction(record.status) || this.submissionKey(record) !== key) return;
    if (this.currentAdmission(record) !== admission) return;
    const next = this.withAdmission(record, admission);
    this.records.set(this.key(sessionId, next.interactionId), next);
    this.emit({ type: 'interaction_updated', interaction: next });
  }

  markProcessing(sessionId: string, messageId: string) {
    const key = this.key(sessionId, messageId);
    const admission = this.submittedMessages.get(key);
    if (!admission) {
      this.submittedMessages.set(key, 'claimed');
      return;
    }
    if (admission === 'claimed' || admission.processing) return;
    admission.processing = true;
    const record = this.get(sessionId, admission.target.interaction_id);
    if (record?.status !== 'resolving' || record.extensions.submit_command_id !== admission.commandId) return;
    const next = this.withAdmission(record, admission);
    this.records.set(this.key(sessionId, next.interactionId), next);
    this.emit({ type: 'interaction_updated', interaction: next });
  }

  private rejectionError(reason: string) {
    return { code: reason, message: `提交未执行（${reason}），请重试`, retryable: true };
  }

  /** Correlate durable Inbox receipts with later execution rejections. */
  recordCommand(sessionId: string, interactionId: string, commandId: string): void {
    const existing = this.get(sessionId, interactionId);
    if (!existing || !commandId || isTerminalInteraction(existing.status)) return;
    this.records.set(this.key(sessionId, interactionId), {
      ...existing, extensions: { ...existing.extensions, submit_command_id: commandId },
    });
    const reason = this.rejectedCommands.get(this.key(sessionId, commandId));
    if (reason) this.rejectCommand(sessionId, commandId, reason);
  }

  rejectCommand(sessionId: string, commandId: string, reason: string): void {
    if (!sessionId || !commandId) return;
    this.rejectedCommands.set(this.key(sessionId, commandId), reason);
    for (const record of this.listAll(sessionId)) {
      if (record.extensions.submit_command_id !== commandId || isTerminalInteraction(record.status)) continue;
      const admission = this.currentAdmission(record);
      const next: Interaction = admission ? this.withAdmission(record, admission) : {
        ...record, status: 'failed', extensions: {
          ...record.extensions, rejected_command_id: commandId, submit_error: this.rejectionError(reason),
        },
      };
      this.records.set(this.key(sessionId, record.interactionId), next);
      this.emit({ type: 'interaction_updated', interaction: next });
    }
  }

  /** Attach an idempotency key to a resolving record (replay correlation). */
  recordIdempotencyKey(sessionId: string, interactionId: string, key: string): void {
    const existing = this.get(sessionId, interactionId);
    if (!existing) return;
    const next: Interaction = {
      ...existing,
      extensions: { ...existing.extensions, idempotency_key: key },
    };
    this.records.set(this.key(sessionId, interactionId), next);
    this.emit({ type: 'interaction_updated', interaction: next });
  }

  /** Locally mark a submit as failed after a definitive receipt rejection. */
  markFailed(
    sessionId: string,
    interactionId: string,
    error: { code: string; message: string; retryable: boolean },
  ): void {
    const existing = this.get(sessionId, interactionId);
    if (!existing || isTerminalInteraction(existing.status)) return;
    const next: Interaction = {
      ...existing,
      status: 'failed',
      extensions: { ...existing.extensions, submit_error: error },
    };
    this.records.set(this.key(sessionId, interactionId), next);
    this.emit({ type: 'interaction_updated', interaction: next });
  }

  /** Revert a resolving record to pending (retryable receipt, legacy rejection). */
  revertToPending(sessionId: string, interactionId: string): void {
    const existing = this.get(sessionId, interactionId);
    if (!existing || existing.status !== 'resolving') return;
    const next: Interaction = { ...existing, status: 'pending' };
    this.records.set(this.key(sessionId, interactionId), next);
    this.emit({ type: 'interaction_updated', interaction: next });
  }

  /** Close every actionable interaction when its owning run reaches a terminal state. */
  markRunTerminal(sessionId: string, runId: string): void {
    if (!sessionId || !runId) return;
    this.terminalRuns.add(this.runKey(sessionId, runId));
    for (const interaction of this.listAll(sessionId)) {
      if (
        interaction.runId !== runId
        || isTerminalInteraction(interaction.status)
      ) continue;
      const next: Interaction = {
        ...interaction,
        status: 'expired',
        outcome: 'expired',
        resolvedAt: interaction.resolvedAt ?? new Date().toISOString(),
        responseSummary: interaction.responseSummary ?? '运行已结束',
      };
      this.records.set(this.key(sessionId, interaction.interactionId), next);
      this.emit({ type: 'interaction_resolved', interaction: next });
    }
  }

  /** Close the active session's open cards when a transport terminal is run-scoped only implicitly. */
  markSessionTerminal(sessionId: string): void {
    if (!sessionId) return;
    const runIds = new Set(
      this.listAll(sessionId)
        .filter((interaction) => !isTerminalInteraction(interaction.status))
        .map((interaction) => interaction.runId)
        .filter((runId): runId is string => Boolean(runId)),
    );
    for (const runId of runIds) this.markRunTerminal(sessionId, runId);
    for (const interaction of this.listAll(sessionId)) {
      if (interaction.runId || isTerminalInteraction(interaction.status)) continue;
      const next: Interaction = {
        ...interaction,
        status: 'expired',
        outcome: 'expired',
        resolvedAt: interaction.resolvedAt ?? new Date().toISOString(),
        responseSummary: interaction.responseSummary ?? '运行已结束',
      };
      this.records.set(this.key(sessionId, interaction.interactionId), next);
      this.emit({ type: 'interaction_resolved', interaction: next });
    }
  }

  remove(sessionId: string, interactionId: string): void {
    const key = this.key(sessionId, interactionId);
    if (!this.records.has(key)) return;
    this.records.delete(key);
    this.emit({ type: 'interaction_removed', interactionId });
  }

  clearSession(sessionId: string): void {
    for (const interaction of this.listAll(sessionId)) {
      this.remove(sessionId, interaction.interactionId);
    }
    const prefix = `${sessionId}\u0000`;
    for (const map of [this.rejectedCommands, this.admissions, this.submittedMessages]) {
      for (const key of map.keys()) {
        if (key.startsWith(prefix)) map.delete(key);
      }
    }
    for (const key of this.terminalRuns) {
      if (key.startsWith(prefix)) this.terminalRuns.delete(key);
    }
  }
}
