import type { HostedChatTransport } from '../../types/api.js';

/** Decide once, before reading or uploading any part of this turn. */
export function shouldUseAguiForTurn(transport: HostedChatTransport | undefined | null,
  files: readonly File[], executionMode?: string, resume = false): boolean {
  return transport?.Protocol === 'ag-ui' && !resume && !executionMode && files.every(file =>
    transport.Capabilities[file.type.startsWith('image/') ? 'InputImage' : 'InputDocument'] === true);
}
