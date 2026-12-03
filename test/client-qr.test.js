// The join QR code (client/src/qr.js): upper-case scheme and host in alphanumeric mode, the fragment as it was, level L,
// the smallest version; and a decoder (jsQR, no network) reads the drawn code back to a link that opens the game.
const test = require('node:test');
const assert = require('node:assert');
const jsQR = require('jsqr');
const load = () => import('../client/src/qr.js');

/** The code as RGBA pixels, `scale` px a module with a 4-module quiet zone, for jsQR. */
function pixels({ size, dark }, scale = 4) {
  const n = (size + 8) * scale;
  const data = new Uint8ClampedArray(n * n * 4).fill(255);
  for (let y = 0; y < size; ++y) {
    for (let x = 0; x < size; ++x) {
      if (!dark(x, y)) { continue; }
      for (let py = 0; py < scale; ++py) {
        for (let px = 0; px < scale; ++px) {
          const i = (((y + 4) * scale + py) * n + (x + 4) * scale + px) * 4;
          data[i] = data[i + 1] = data[i + 2] = 0;
        }
      }
    }
  }
  return { data, n };
}

test('scheme and host in upper case; path, query and fragment untouched', async () => {
  const Q = await load();
  assert.strictEqual(Q.qrText('https://gmclk.com/#game/abcde'), 'HTTPS://GMCLK.COM/#game/abcde');
  assert.strictEqual(Q.qrText('http://localhost:3996/gentlemans-clock/?x=Y#game/abcde'),
    'HTTP://LOCALHOST:3996/gentlemans-clock/?x=Y#game/abcde');
});

test('gmclk.com fits version 2 at level L (the plain link at M needs 3); the decoded link opens the game', async () => {
  const Q = await load();
  const M = await import('../client/src/model.js');
  const url = 'https://gmclk.com/#game/qwert';
  const code = Q.qrCode(url);
  assert.deepStrictEqual([code.version, code.size], [2, 25]);
  const { data, n } = pixels(code);
  const read = jsQR(data, n, n);
  assert.ok(read, 'jsQR read the code');
  assert.strictEqual(read.data, 'HTTPS://GMCLK.COM/#game/qwert');
  const u = new URL(read.data);
  assert.strictEqual(u.href, url, 'a browser opens the same page');
  const m = u.hash.slice(1).match(/^game\/(.+)$/);
  assert.strictEqual(M.joinCode(m[1]), 'qwert', 'the page\'s router joins that game');
});

test('the SVG has one path of dark modules on a white square with the quiet zone', async () => {
  const Q = await load();
  const svg = Q.qrSvg('https://gmclk.com/#game/abcde');
  assert.match(svg, /^<svg [^>]*viewBox="0 0 31 31"/);
  assert.match(svg, /<g stroke="none"><rect width="31" height="31" fill="#fff"\/><path fill="#000" d="M3 3h1v1h-1z/);
});
