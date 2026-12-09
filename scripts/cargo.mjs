// cargo with this checkout's target folder under the machine's Rust build root (kitten/tools/rust-build.ts: one folder
// per checkout, outside the repo and every Syncthing folder):
//   node scripts/cargo.mjs test --workspace      (pnpm run cargo -- test --workspace)
//   node scripts/cargo.mjs --print-target-dir    the folder, for scripts that run a built binary
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { checkoutTargetDir } from '../kitten/tools/rust-build.ts';

export const ROOT = resolve(import.meta.dirname, '..');
export const targetDir = () => process.env.CARGO_TARGET_DIR || checkoutTargetDir('gentlemans-clock', ROOT);
export const cargoEnv = () => ({ ...process.env, CARGO_TARGET_DIR: targetDir() });

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args[0] === '--print-target-dir') { console.log(targetDir()); process.exit(0); }
  const r = spawnSync('cargo', args, { cwd: ROOT, stdio: 'inherit', env: cargoEnv() });
  process.exit(r.status ?? 1);
}
