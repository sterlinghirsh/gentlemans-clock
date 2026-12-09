// The generated wire code (client/src/wire.ts, crates/gc-server/src/wire.rs) matches wire.schema.json: `pnpm run wire`
// after a schema change.
import test from 'node:test';
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

test('the wire code is what the schema generates', () => {
  const cmd = JSON.parse(readFileSync('package.json', 'utf8')).scripts.wire;
  const r = spawnSync(`${cmd} --check`, { shell: true, encoding: 'utf8' });
  assert.equal(r.status, 0, `stale wire code; run pnpm run wire\n${r.stdout}${r.stderr}`);
});
