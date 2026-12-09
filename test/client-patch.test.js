// The page's merge patch (client/src/patch.js), the mirror of kitten-wire's detail::merge, which the server's patches
// are made for: objects merge key by key, {"$":0} removes a key, {"$i":{…}} patches elements of an array of objects,
// anything else replaces. The server-side round trip (diff then merge) is crates/gc-server/tests/room.rs.
import test from 'node:test';
import assert from 'node:assert';
const load = () => import('../client/src/patch.js');

test('objects merge key by key; a removed key; arrays and values replace', async () => {
  const { mergePatch } = await load();
  const t = { a: 1, b: { c: 2, d: 3 }, e: [1, 2], f: 'x' };
  const out = mergePatch(t, { a: 5, b: { d: { $: 0 }, g: null }, e: [3], h: true });
  assert.deepStrictEqual(out, { a: 5, b: { c: 2, g: null }, e: [3], f: 'x', h: true });
  assert.strictEqual(out, t, 'in place');
});

test("an array of objects patches only the elements that changed; a patch never aliases the patch's own objects", async () => {
  const { mergePatch } = await load();
  const game = { state: 'paused', players: [{ name: 'A', state: 'waiting' }, { name: 'B', state: 'waiting' }, { name: 'C', state: 'waiting' }] };
  const patch = { state: 'active', players: { $i: { 1: { state: 'playing', date_turn_started: 5 } } } };
  mergePatch(game, patch);
  assert.deepStrictEqual(game.players, [{ name: 'A', state: 'waiting' }, { name: 'B', state: 'playing', date_turn_started: 5 }, { name: 'C', state: 'waiting' }]);
  const whole = { players: [{ name: 'Z' }] };
  mergePatch(game, whole);
  whole.players[0].name = 'changed later';
  assert.strictEqual(game.players[0].name, 'Z');
  assert.deepStrictEqual(mergePatch(5, { a: 1 }), { a: 1 }, 'a patch object over a non-object');
  assert.deepStrictEqual(mergePatch({ a: 1 }, 7), 7);
});
