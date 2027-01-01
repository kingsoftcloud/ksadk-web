export function getErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

// Older SDKs embedded checkpoint IDs and A2UI inputs in failures. Match only their
// diagnostic format, never scan assistant text or tool output for keywords.
export function publicRunFailure(message: string): string {
  if (/^\d+ validation errors? for union\[CreateSurfaceMessage,UpdateComponentsMessage,UpdateDataModelMessage,DeleteSurfaceMessage\](?:\r?\n|$)/.test(message)) {
    return 'A2UI 卡片格式不正确，无法展示。';
  }
  return /^(?:aput|aput_writes|adelete_thread) commit outcome unknown for thread=[\s\S]* checkpoint=/.test(message)
    ? '无法确认会话状态是否已保存，请先核对执行结果，避免重复操作。'
    : message;
}

const MCP_UNKNOWN = 'MCP_TOOL_OUTCOME_UNKNOWN';
const UNKNOWN_HINT = '工具可能已执行，暂未收到确认。请先查询执行记录，避免重复操作。';
const ID_PREFIX = UNKNOWN_HINT + ' RequestId: ';

// Keep application-selected IDs private. They can identify an exact receipt
// within a run, but only SDK-generated IDs may be shown in the transcript.
export function mcpReceiptKey(text: unknown): string | undefined {
  if (text === UNKNOWN_HINT) return '';
  if (typeof text !== 'string' || !text.startsWith(ID_PREFIX)) return;
  const id = text.slice(ID_PREFIX.length);
  return /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$/.test(id) ? id : undefined;
}

export function mcpReceiptMessage(key: string): string {
  return /^mcp-[0-9a-f]{32}$/.test(key) ? ID_PREFIX + key : UNKNOWN_HINT;
}

// Only protocol errors opt in. Never render arbitrary error text, or treat
// text in an assistant answer or tool output as an execution receipt.
export function mcpUnknownOutcome(error: unknown, fact?: unknown) {
  if (!error || typeof error !== 'object' || !('code' in error) || error.code !== MCP_UNKNOWN) return;
  let key: string | undefined;
  if (fact === undefined) {
    const text = 'message' in error ? error.message : undefined;
    key = mcpReceiptKey(text);
  } else if (fact && typeof fact === 'object' && 'code' in fact && fact.code === MCP_UNKNOWN
    && 'outcome_unknown' in fact && fact.outcome_unknown === true) {
    const id = 'request_id' in fact ? fact.request_id : undefined;
    // The SDK omits a redacted ID. Only its exact ID-less warning can
    // match the corresponding LangGraph tool failure in this run.
    if (id === undefined && 'message' in error && error.message === UNKNOWN_HINT) key = '';
    else if (id === null || id === '') key = '';
    else if (typeof id === 'string') key = mcpReceiptKey(ID_PREFIX + id);
  }
  return { key, message: mcpReceiptMessage(key ?? '') };
}

export function mcpUnknownMessage(error: unknown, fact?: unknown): string | undefined {
  return mcpUnknownOutcome(error, fact)?.message;
}
