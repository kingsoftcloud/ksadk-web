/** Some bridges do not propagate fetch aborts to an already-open stream. */
export function cancelReaderOnAbort(reader: ReadableStreamDefaultReader<Uint8Array>, signal?: AbortSignal) {
  const cancel = () => { void reader.cancel().catch(() => {}); };
  if (signal?.aborted) cancel();
  else signal?.addEventListener('abort', cancel, { once: true });
  return () => signal?.removeEventListener('abort', cancel);
}
