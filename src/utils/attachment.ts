export function mergeAttachmentFiles(current: File[], incoming: File[]): File[] {
  // Distinct files can have identical metadata. Only collapse repeated references.
  return Array.from(new Set([...current, ...incoming]));
}

export function extractClipboardFiles(event: React.ClipboardEvent<HTMLTextAreaElement>): File[] {
  return Array.from(event.clipboardData.items || [])
    .filter((item) => item.kind === 'file')
    .map((item) => item.getAsFile())
    .filter((file): file is File => Boolean(file));
}
