import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HostedDrafts, hostedDraftKey } from './hosted-drafts.js';

describe('Hosted drafts', () => {
  const a = hostedDraftKey('agent', 'session');
  const b = hostedDraftKey('other', 'session');
  const newKey = hostedDraftKey('agent', null);
  const files = [{ name: 'private.txt' } as File];
  const storage = new Map<string, string>();
  beforeEach(() => {
    storage.clear();
    vi.stubGlobal('sessionStorage', {
      getItem: (key: string) => storage.get(key),
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('binds a new composer once without exposing text or files to other owners', () => {
    const drafts = new HostedDrafts();
    drafts.set(newKey, 'private text', files);
    drafts.bind('agent', 'session');
    expect(drafts.get(a)).toMatchObject({ text: 'private text', attachments: files });
    for (const id of [b, newKey]) expect(drafts.get(id)).toMatchObject({ text: '', attachments: [] });
    expect([...storage.values()]).toEqual(['1']);
    const refreshed = new HostedDrafts();
    expect(refreshed.needsFiles(a)).toBe(true);
    expect(refreshed.needsFiles(b)).toBe(false);
    expect(refreshed.get(a)).toMatchObject({ text: '', attachments: [] });
  });

  it('reminds only before dispatch and never replays a submitted file on reload', () => {
    const drafts = new HostedDrafts();
    drafts.startUpload(newKey);
    drafts.bind('agent', 'session');
    expect(drafts.needsFiles(a)).toBe(false);
    expect(new HostedDrafts().needsFiles(a)).toBe(true);
    drafts.finishUpload(a);
    expect(new HostedDrafts().needsFiles(a)).toBe(false);
    expect(storage.size).toBe(0);
  });

  it('never replaces a newer draft or another agent on late failure', () => {
    const drafts = new HostedDrafts();
    drafts.startUpload(a);
    drafts.set(a, 'next');
    drafts.set(b, 'other');
    drafts.finishUpload(a, { text: 'failed', attachments: files });
    expect(drafts.get(a)).toMatchObject({ text: 'next', attachments: [] });
    expect(drafts.get(b)).toMatchObject({ text: 'other', attachments: [] });
    expect(storage.size).toBe(0);
  });
});
