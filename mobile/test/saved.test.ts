/// <reference types="node" />
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';

import { fetchLeaders, fetchStandings, getV1 } from '../lib/api.ts';
import { getOfflineSince, loadCopy, saveCopy, setSavedStorage } from '../lib/saved.ts';

const originalFetch = globalThis.fetch;
let mem: Map<string, string>;
beforeEach(() => {
  mem = new Map();
  setSavedStorage({ get: (k) => mem.get(k) ?? null, set: (k, v) => void mem.set(k, v), remove: (k) => void mem.delete(k) });
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  setSavedStorage(null);
});

const env = (data: unknown, updatedAt = '2026-04-01T18:00:00.000Z') => ({ data, meta: { updatedAt, stale: false } });
const down = async () => {
  throw new TypeError('Network request failed');
};

test('serves the saved copy, marked stale, when the server is unreachable or erroring', async () => {
  globalThis.fetch = async () => Response.json(env([{ id: 1, score: '7-6' }]));
  const fresh = await getV1('/v1/games/lacrosse-men/d1/2026-04-01');
  assert.equal(fresh.meta.stale, false);
  assert.equal(getOfflineSince(), null);

  globalThis.fetch = down;
  const saved = await getV1<{ id: number }[]>('/v1/games/lacrosse-men/d1/2026-04-01');
  assert.deepEqual(saved.data, [{ id: 1, score: '7-6' }]);
  assert.equal(saved.meta.stale, true);
  assert.equal(saved.meta.saved, true);
  assert.equal(getOfflineSince(), '2026-04-01T18:00:00.000Z');

  globalThis.fetch = async () => new Response('bad gateway', { status: 502 });
  assert.equal((await getV1('/v1/games/lacrosse-men/d1/2026-04-01')).meta.saved, true);

  globalThis.fetch = async () => Response.json(env([{ id: 1, score: '9-6' }], '2026-04-01T19:00:00.000Z'));
  assert.equal((await getV1('/v1/games/lacrosse-men/d1/2026-04-01')).meta.stale, false);
  assert.equal(getOfflineSince(), null);
});

test('still errors with no saved copy, on 4xx, and on abort', async () => {
  globalThis.fetch = down;
  await assert.rejects(getV1('/v1/game/123'));

  globalThis.fetch = async () => Response.json(env({ id: 123 }));
  await getV1('/v1/game/123');
  globalThis.fetch = async () => new Response('nope', { status: 404 });
  await assert.rejects(getV1('/v1/game/123'), /404/);

  const ctrl = new AbortController();
  ctrl.abort();
  globalThis.fetch = down;
  await assert.rejects(getV1('/v1/game/123', ctrl.signal));
});

test('leaderboards keep the lax.com fallback ahead of the saved copy', async () => {
  const boards = { goals: [{ name: 'A', team: 'x', value: 50 }] };
  globalThis.fetch = async () => Response.json(env(boards));
  await fetchLeaders('lacrosse-men', 'd1', '2026');

  const lax = { goals: [{ name: 'B', team: 'y', value: 40 }] };
  globalThis.fetch = async (input) =>
    String(input).includes('/lax-stats/') ? Response.json(lax) : new Response('', { status: 502 });
  assert.deepEqual(await fetchLeaders('lacrosse-men', 'd1', '2026'), lax);

  globalThis.fetch = down;
  assert.deepEqual(await fetchLeaders('lacrosse-men', 'd1', '2026'), boards);
});

test('standings fall back to the saved copy', async () => {
  globalThis.fetch = async () =>
    Response.json([{ conference: { name: 'Big Ten', id: '1' }, conf_leaderboard: [{ name: 'maryland', wins: '10', losses: '2', conf_wins: 5, conf_losses: 0 }] }]);
  await fetchStandings('lacrosse-men', 'd1', '2026');
  globalThis.fetch = down;
  const [conf] = await fetchStandings('lacrosse-men', 'd1', '2026');
  assert.equal(conf.standings[0].team, 'Maryland');
  assert.ok(getOfflineSince());
});

test('keeps at most 150 saved copies, dropping the oldest', async () => {
  for (let i = 0; i < 160; i++) {
    saveCopy(`/k/${i}`, { i });
    await new Promise((r) => setTimeout(r, 1));
  }
  assert.equal(loadCopy('/k/0'), null);
  assert.deepEqual(loadCopy<{ i: number }>('/k/159')?.value, { i: 159 });
  assert.equal([...mem.keys()].filter((k) => k.startsWith('saved:')).length, 150);
});

test('malformed standings never replace the saved copy', async () => {
  globalThis.fetch = async () =>
    Response.json([{ conference: { name: 'Big Ten', id: '1' }, conf_leaderboard: [{ name: 'maryland', wins: '10', losses: '2', conf_wins: 5, conf_losses: 0 }] }]);
  await fetchStandings('lacrosse-men', 'd1', '2026');
  globalThis.fetch = async () => Response.json('<html>oops');
  const [conf] = await fetchStandings('lacrosse-men', 'd1', '2026');
  assert.equal(conf.standings[0].team, 'Maryland');
  globalThis.fetch = down;
  assert.equal((await fetchStandings('lacrosse-men', 'd1', '2026'))[0].standings[0].team, 'Maryland');
});
