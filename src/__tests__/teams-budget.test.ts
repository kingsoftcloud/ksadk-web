import { expect, it } from 'vitest';
import { HttpTeamsClient } from '../core/teams/client.js';
import { checkTeamsInput } from '../core/teams/contracts.js';

it('bounds Teams input before walking untrusted arrays and recursive objects', async () => {
  checkTeamsInput(Array(8192).fill(null));
  expect(() => checkTeamsInput(Array(8193))).toThrow();
  const cyclic: unknown[] = [];
  cyclic.push(cyclic);
  expect(() => checkTeamsInput(cyclic)).toThrow();
  const client = new HttpTeamsClient({ fetch: async () => new Response(' '.repeat(2097153)) });
  await expect(client.list()).rejects.toMatchObject({ code: 'response_too_large' });
});
