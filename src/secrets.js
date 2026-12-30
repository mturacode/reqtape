const KEY = /passwo?r?d|passwd|secret|token|authorization|cookie|api[-_]?key/i;
const HOLDER = /reqtape_secret_(\d+)_/g;

export class Secrets {
  constructor(values = []) {
    this.values = values;
    this.index = new Map(values.map((v, i) => [v, i]));
    this.sort();
  }
  sort() { this.byLength = [...this.index.keys()].sort((a, b) => b.length - a.length); }

  add(value) {
    if (typeof value !== 'string' || !value || /^reqtape_secret_\d+_$/.test(value)) return;
    // Very short values would match ordinary text everywhere, so only their quoted JSON form is hidden.
    const forms = value.length >= 6
      ? [value, JSON.stringify(value).slice(1, -1), encodeURIComponent(value)]
      : [JSON.stringify(value)];
    let grew = false;
    for (const f of forms) if (!this.index.has(f)) { this.index.set(f, this.values.push(f) - 1); grew = true; }
    if (grew) this.sort();
  }

  addUnder(key, v) {
    if (typeof v === 'string') {
      this.add(v);
      if (/authorization/i.test(key)) this.add(v.split(' ').slice(1).join(' '));
      if (/cookie/i.test(key)) for (const part of v.split(';')) {
        const val = part.slice(part.indexOf('=') + 1).trim();
        if (val.length >= 6 && !/^(path|domain|expires|max-age|samesite|httponly|secure)\b/i.test(part.trim())) this.add(val);
      }
    } else if (Array.isArray(v)) v.forEach((x) => this.addUnder(key, x));
  }

  collect(v) {
    if (typeof v === 'string') {
      const c = v.trimStart()[0];
      if (c === '{' || c === '[') { try { this.collect(JSON.parse(v)); } catch { /* not JSON */ } }
      else if (v.length < 65536 && KEY.test(v) && /^[^\s=&]+=/.test(v)) for (const [k, x] of new URLSearchParams(v)) if (KEY.test(k)) this.add(x);
      return;
    }
    if (v === null || typeof v !== 'object') return;
    if (Array.isArray(v)) { for (const x of v) this.collect(x); return; }
    for (const k of Object.keys(v)) {
      if (KEY.test(k)) this.addUnder(k, v[k]);
      this.collect(v[k]);
    }
  }

  maskText(s) {
    for (const v of this.byLength) if (s.includes(v)) s = s.replaceAll(v, `reqtape_secret_${this.index.get(v)}_`);
    return s;
  }
  mask(v, underSecret = false) {
    if (typeof v === 'string') {
      if (underSecret && v && v.length < 6) { this.add(v); return `reqtape_secret_${this.index.get(JSON.stringify(v))}_`; }
      return this.maskText(v);
    }
    return walk(v, (x, k) => this.mask(x, underSecret || (k !== undefined && KEY.test(k))));
  }
  hide(v) { this.collect(v); return this.mask(v); }

  reveal(v) {
    if (typeof v !== 'string') return walk(v, (x) => this.reveal(x));
    const whole = /^reqtape_secret_(\d+)_$/.exec(v);
    if (whole && this.values[whole[1]] !== undefined) {
      const s = this.values[whole[1]];
      // A short secret is stored quoted; standing alone it was the bare value.
      if (s.length < 8 && /^".*"$/.test(s)) return JSON.parse(s);
      return s;
    }
    return v.replace(HOLDER, (m, i) => this.values[i] ?? m);
  }
}

function walk(v, fn) {
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map((x) => fn(x));
  const o = {};
  for (const k of Object.keys(v)) o[k] = fn(v[k], k);
  return o;
}
