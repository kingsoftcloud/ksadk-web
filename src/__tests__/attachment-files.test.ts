import { describe, expect, it } from 'vitest';
import { mergeAttachmentFiles } from '../utils/attachment.js';

function receipt(text: string) {
  return new File([text], '单据 (南) & #1.txt', {
    type: 'text/plain',
    lastModified: 1700000000000,
  });
}

describe('composer attachments', () => {
  it('keeps separate files in order even when their metadata matches', () => {
    const first = receipt('A-101');
    const second = receipt('B-102');
    const current = [first];
    for (const files of [
      mergeAttachmentFiles([], [first, second]),
      mergeAttachmentFiles(current, [second]),
    ]) {
      expect(files).toHaveLength(2);
      expect(files[0]).toBe(first);
      expect(files[1]).toBe(second);
    }
    expect(current).toHaveLength(1);
  });

  it('keeps only the first occurrence of the same File object', () => {
    const first = receipt('A-101');
    const second = receipt('B-102');
    const files = mergeAttachmentFiles([first], [second, first, second]);
    expect(files).toHaveLength(2);
    expect(files[0]).toBe(first);
    expect(files[1]).toBe(second);
  });
});
