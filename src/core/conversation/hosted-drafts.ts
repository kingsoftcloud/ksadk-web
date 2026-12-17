import { DraftStore, type ConversationId } from './studio-controller.js';

export function hostedDraftKey(agentId: string, sessionId: string | null): ConversationId {
  return `conversation_${JSON.stringify([agentId, sessionId])}`;
}

// Keep the Hosted UI independent of Studio's persisted, cross-window drafts.
// A tab may remember that a file needs re-selection, never its name, contents
// or upload URL. A marker is not authorization to replay a submission.
export class HostedDrafts extends DraftStore {
  private readonly uploading = new Set<ConversationId>();

  constructor() { super(null, 32); }

  private remember(id: ConversationId) {
    const key = 'ksadk.pending-files.' + id;
    try {
      if (this.uploading.has(id) || this.get(id).attachments.length) sessionStorage.setItem(key, '1');
      else sessionStorage.removeItem(key);
    } catch { /* Storage may be disabled. File ownership stays in memory. */ }
  }

  needsFiles(id: ConversationId) {
    if (this.uploading.has(id) || this.get(id).attachments.length) return false;
    try { return sessionStorage.getItem('ksadk.pending-files.' + id) === '1'; }
    catch { return false; }
  }

  override set(id: ConversationId, text: string, attachments?: File[]) {
    const draft = super.set(id, text, attachments);
    this.remember(id);
    return draft;
  }

  // A real CreateSession can resolve while the user is still composing.
  bind(agentId: string, sessionId: string) {
    const from = hostedDraftKey(agentId, null);
    const to = hostedDraftKey(agentId, sessionId);
    const source = this.get(from);
    const target = this.get(to);
    if (this.uploading.delete(from)) this.uploading.add(to);
    if ((source.text || source.attachments.length) && !target.text && !target.attachments.length) {
      this.set(to, source.text, source.attachments);
    }
    this.delete(from);
    this.remember(from);
    this.remember(to);
  }

  startUpload(id: ConversationId) {
    this.uploading.add(id);
    this.remember(id);
  }

  finishUpload(id: ConversationId, failed?: { text: string; attachments: File[] }) {
    this.uploading.delete(id);
    const current = this.get(id);
    if (failed && !current.text && !current.attachments.length) {
      this.set(id, failed.text, failed.attachments);
    } else {
      this.remember(id);
    }
  }
}
