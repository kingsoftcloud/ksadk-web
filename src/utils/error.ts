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
