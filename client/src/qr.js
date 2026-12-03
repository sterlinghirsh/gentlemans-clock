// The join QR code in the menu: the game's link in the fewest modules. The scheme and host are case-insensitive, so they
// go in upper case, which QR's alphanumeric mode holds at 5.5 bits a character instead of 8; the rest (the '#game/<code>'
// fragment: '#' has no alphanumeric code) stays as it is, in byte mode. qrcode's own segmenting picks the cheapest mix,
// at error correction L (a phone screen doesn't get scratched): https://gmclk.com/#game/abcde fits version 2 (25x25),
// where the plain lower-case link at qrcode's default M needs version 3 (29x29).
import QR from 'qrcode/lib/core/qrcode.js';

/** The text the code holds: `url` with its scheme and host in upper case, its path, query and fragment untouched. */
export function qrText(url) {
  const u = new URL(url);
  return `${u.protocol}//${u.host}`.toUpperCase() + u.pathname + u.search + u.hash;
}

/** The code for `url`: its version, its size in modules, and a function telling whether a module is dark. */
export function qrCode(url) {
  const q = QR.create(qrText(url), { errorCorrectionLevel: 'L' });
  const size = q.modules.size;
  return { version: q.version, size, dark: (x, y) => !!q.modules.get(y, x) };
}

/** The code as SVG markup: dark modules on white with a quiet zone of `quiet` modules, scaled by CSS. */
export function qrSvg(url, quiet = 3) {
  const { size, dark } = qrCode(url);
  let d = '';
  for (let y = 0; y < size; ++y) {
    for (let x = 0; x < size; ++x) {
      if (dark(x, y)) { d += `M${x + quiet} ${y + quiet}h1v1h-1z`; }
    }
  }
  const n = size + 2 * quiet;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n} ${n}" shape-rendering="crispEdges">`
    + `<g stroke="none"><rect width="${n}" height="${n}" fill="#fff"/><path fill="#000" d="${d}"/></g></svg>`;
}
