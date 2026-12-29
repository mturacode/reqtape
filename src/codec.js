// Tagged JSON: keeps types that plain JSON loses (Date, Buffer, bigint, undefined, NaN...).
export function encode(v, onClass) {
  if (v === undefined) return { $: 'undef' };
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return v;
  if (typeof v === 'number') {
    if (Number.isFinite(v) && !Object.is(v, -0)) return v;
    return { $: 'num', v: Object.is(v, -0) ? '-0' : String(v) };
  }
  if (typeof v === 'bigint') return { $: 'big', v: String(v) };
  if (typeof v === 'function' || typeof v === 'symbol') { onClass?.(typeof v); return { $: 'undef' }; }
  if (v instanceof Date) return { $: 'date', v: Number.isNaN(v.getTime()) ? 'NaN' : v.getTime() };
  if (ArrayBuffer.isView(v)) return { $: 'buf', v: Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('base64') };
  if (Array.isArray(v)) return Array.from(v, (x) => encode(x, onClass));
  const p = Object.getPrototypeOf(v);
  if (p !== null && Object.getPrototypeOf(p) !== null) onClass?.(v.constructor?.name ?? 'object');
  const out = {};
  for (const k of Object.keys(v)) out[k] = encode(v[k], onClass);
  return '$' in out ? { $: 'obj', v: out } : out;
}

export function decode(v) {
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(decode);
  switch (v.$) {
    case undefined: return mapObj(v);
    case 'undef': return undefined;
    case 'num': return Number(v.v);
    case 'big': return BigInt(v.v);
    case 'date': return new Date(v.v === 'NaN' ? NaN : v.v);
    case 'buf': return Buffer.from(v.v, 'base64');
    case 'obj': return mapObj(v.v);
    default: throw new Error(`karakutu: unknown tag ${v.$}`);
  }
}
function mapObj(o) {
  const r = {};
  for (const k of Object.keys(o)) Object.defineProperty(r, k, { value: decode(o[k]), enumerable: true, writable: true, configurable: true });
  return r;
}

export function encodeBody(buf) {
  const s = buf.toString('utf8');
  return Buffer.from(s, 'utf8').equals(buf) ? s : { $: 'buf', v: buf.toString('base64') };
}
export const decodeBody = (b) => (typeof b === 'string' ? Buffer.from(b, 'utf8') : Buffer.from(b.v, 'base64'));
