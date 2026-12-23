// Only mirror the hosted reference checks. The server still verifies the
// complete upload, ownership and size. Do not infer a MIME type from a suffix.
const headers = new Map<string, (head: string) => boolean>([
  ['application/pdf', head => head.includes('%PDF-')],
  ['image/png', head => head.startsWith('\x89PNG\r\n\x1a\n')],
  ['image/jpeg', head => head.startsWith('\xff\xd8\xff')],
  ['image/gif', head => head.startsWith('GIF87a') || head.startsWith('GIF89a')],
  ['image/webp', head => head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP'],
]);

export async function checkHostedAttachmentHeader(file: File): Promise<void> {
  const matches = headers.get(file.type.toLowerCase());
  if (!matches) return;
  let bytes: ArrayBuffer;
  try {
    // PDF readers allow a preamble. Match the server's first 1024 bytes.
    bytes = await file.slice(0, 1024).arrayBuffer();
  } catch {
    throw new Error(`无法读取附件「${file.name}」，请重新选择。本轮未发送。`);
  }
  if (!matches(String.fromCharCode(...new Uint8Array(bytes)))) {
    throw new Error(`附件「${file.name}」的内容与文件类型不符，请检查后重新选择。本轮未发送。`);
  }
}
