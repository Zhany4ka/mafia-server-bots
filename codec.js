'use strict';
// Socket.IO payloads carry a character shift and two reversible array swaps.
// Numeric fields use a trailing space to distinguish them from strings.

function shiftStr(s, n) {
  let out = '';
  for (let i = 0; i < s.length; i++) out += String.fromCharCode((s.charCodeAt(i) + n) & 0xffff);
  return out;
}

function isObj(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }

function permute(arr) {
  // same operation is its own inverse (two disjoint swaps)
  const t0 = arr[0]; arr[0] = arr[arr.length - 1]; arr[arr.length - 1] = t0;
  const t1 = arr[1]; arr[1] = arr[3]; arr[3] = t1;
  return arr;
}

function encodeValue(v, shift) {
  if (typeof v === 'string') return shiftStr(v, shift);
  if (typeof v === 'number') return shiftStr(String(v), shift) + ' ';
  if (Array.isArray(v)) {
    const a = v.map((x) => (isObj(x) ? encodeObject(x, shift) : encodeValue(x, shift)));
    if (a.length >= 5) permute(a);
    return a;
  }
  return v; // boolean / null
}

function encodeObject(obj, shift) {
  const out = {};
  for (const k of Object.keys(obj)) {
    const v = obj[k];
    if (isObj(v)) out[shiftStr(k, shift)] = encodeObject(v, shift);
    else out[shiftStr(k, shift)] = encodeValue(v, shift);
  }
  out.lfm5 = shift;
  return out;
}

function randomShift() { return 100 + Math.floor(Math.random() * 101); }

/** Encode a message or a batch of messages. */
function encodePayload(obj, shift) {
  shift = shift || randomShift();
  if (Array.isArray(obj)) {
    // In a top-level array only objects carry their own shift.
    const a = obj.map((x) => (isObj(x) ? encodeObject(x, shift) : x));
    if (a.length >= 5) permute(a);
    return a;
  }
  if (isObj(obj)) return encodeObject(obj, shift);
  return obj;
}

function decodeValue(v, shift) {
  if (Array.isArray(v)) {
    const a = v.map((x) => decodeValue(x, shift));
    if (a.length >= 5) permute(a);
    return a;
  }
  if (typeof v === 'boolean' || v === null || v === undefined) return v;
  if (isObj(v)) return decodeObject(v, shift); // rare: object nested in primitive context
  let s = typeof v === 'string' ? v : String(v);
  // trailing space means "this was a number"
  if (s.length > 0 && s.charCodeAt(s.length - 1) === 32) {
    const num = Number(s.slice(0, -1) ? shiftStr(s.slice(0, -1), -shift) : '');
    return Number.isFinite(num) ? num : shiftStr(s.slice(0, -1), -shift);
  }
  return shiftStr(s, -shift);
}

function decodeObject(obj, shift) {
  if (shift === 0 || shift === undefined) {
    const l5 = obj.lfm5;
    shift = Number(l5) || 0;
  }
  const out = {};
  for (const k of Object.keys(obj)) {
    if (k === 'lfm1' || k === 'lfm2' || k === 'lfm3' || k === 'lfm4' || k === 'lfm5') continue;
    const v = obj[k];
    const nk = shiftStr(k, -shift);
    if (isObj(v)) out[nk] = decodeObject(v, shift);
    else if (Array.isArray(v) && v.length >= 1 && v[0] !== null && typeof v[0] === 'object') {
      out[nk] = decodeObjectArray(v, shift);
    } else out[nk] = decodeValue(v, shift);
  }
  return out;
}

function decodeObjectArray(arr, shift) {
  const a = arr.map((x) => (x !== null && typeof x === 'object' ? (Array.isArray(x) ? decodeObjectArray(x, shift) : decodeObject(x, shift)) : decodeValue(x, shift)));
  if (a.length >= 5) permute(a);
  return a;
}

/** Decode the first Socket.IO argument. */
function decodePayload(v) {
  if (Array.isArray(v)) return decodeObjectArray(v, 0);
  if (isObj(v)) {
    const shift = Number(v.lfm5) || 0;
    if (!shift) return v; // not encoded
    return decodeObject(v, shift);
  }
  return v;
}

module.exports = { shiftStr, permute, encodePayload, decodePayload, randomShift };
