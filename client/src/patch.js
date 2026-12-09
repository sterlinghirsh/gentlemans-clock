// The server's patches to the clock (kitten-wire's detail::merge, which this mirrors; the server makes them with
// detail::diff): objects merge key by key, {"$":0} removes a key, {"$i":{"<index>":patch}} patches the elements of an
// array of objects that changed, and anything else replaces. Merges into `target` and returns it (or the replacement).
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const clone = (v) => (v !== null && typeof v === 'object' ? JSON.parse(JSON.stringify(v)) : v);
const deleted = (v) => isObj(v) && v.$ === 0 && Object.keys(v).length === 1;
function elements(p) {
  if (!isObj(p)) { return null; }
  const keys = Object.keys(p);
  return keys.length === 1 && keys[0] === '$i' && isObj(p.$i) ? p.$i : null;
}

export function mergePatch(target, patch) {
  const els = elements(patch);
  if (els && Array.isArray(target)) {
    for (const [i, ep] of Object.entries(els)) {
      const n = Number(i);
      if (Number.isInteger(n) && n >= 0 && n < target.length) { target[n] = mergePatch(target[n], ep); }
    }
    return target;
  }
  if (!isObj(patch)) { return clone(patch); }
  if (!isObj(target)) { target = {}; }
  for (const [k, pv] of Object.entries(patch)) {
    if (deleted(pv)) { delete target[k]; continue; }
    const has = Object.prototype.hasOwnProperty.call(target, k);
    if (has && isObj(pv) && (isObj(target[k]) || (elements(pv) && Array.isArray(target[k])))) { target[k] = mergePatch(target[k], pv); }
    else { target[k] = clone(pv); }
  }
  return target;
}
