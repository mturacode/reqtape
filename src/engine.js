import fs from 'node:fs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { encode, decode, encodeBody, decodeBody } from './codec.js';
import { readRecording } from './file.js';
import { Secrets } from './secrets.js';

export const als = new AsyncLocalStorage();       // current request
export const internal = new AsyncLocalStorage();  // true while a recorded library does its own I/O
const root = { id: 0, n: Object.create(null) };
export const ctx = () => als.getStore() ?? root;
const next = (key) => { const c = ctx(); return (c.n[key] = (c.n[key] ?? 0) + 1); };
export const native = {
  setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, setImmediate: globalThis.setImmediate,
  setInterval: globalThis.setInterval, clearInterval: globalThis.clearInterval, now: Date.now,
};

export class Recorder {
  mode = 'record';
  constructor(file, header) {
    this.fd = fs.openSync(file, 'w', 0o600);
    this.sfd = fs.openSync(`${file}.secrets`, 'w', 0o600);
    fs.fchmodSync(this.fd, 0o600); fs.fchmodSync(this.sfd, 0o600);
    this.secrets = new Secrets(); this.flushed = 0; this.seq = 0; this.calls = 0; this.named = new Set();
    this.write(header);
  }
  write(ev) {
    if (this.stopped) return;
    const safe = ev.t === 'v' ? ev : this.secrets.hide(ev);
    // Secrets go to disk first: a kill between the two writes must not leave an unreadable placeholder.
    for (; this.flushed < this.secrets.values.length; this.flushed++) fs.writeSync(this.sfd, JSON.stringify(this.secrets.values[this.flushed]) + '\n');
    fs.writeSync(this.fd, JSON.stringify(safe) + '\n');
  }
  event(ev) { this.write({ t: ev.t, s: ++this.seq, ...ev }); }
  value(kind, make) {
    const v = make();
    this.write({ t: 'v', r: ctx().id, k: kind, v: encode(v) });
    return v;
  }
  unsupported(name) {
    if (this.named.has(name)) return;
    this.named.add(name);
    this.event({ t: 'unsupported', r: ctx().id, name });
  }
  // live(cb) performs the real work; cb(outcome, payload). payload is handed to the app untouched.
  effect(kind, data, live, deliver) {
    const id = ++this.calls, r = ctx().id, i = next(kind);
    this.event({ t: 'call', id, r, k: kind, i, d: data });
    const back = AsyncLocalStorage.bind((o, payload) => { this.event({ t: 'done', id, r, k: kind, o }); deliver(o, payload); });
    live(back);
  }
  timerKey(ms) { return { r: ctx().id, ms, i: next(`timer:${ms}`) }; }
  fired(key) { this.event({ t: 'timer', ...key }); }
  stop(reason) { this.event({ t: 'stop', reason }); this.stopped = true; }
}

export class Diverged extends Error {}

export class Replayer {
  mode = 'replay';
  constructor(file, resultFile, opts) {
    this.rec = readRecording(file);
    this.events = this.rec.secrets.reveal(this.rec.events);
    this.resultFile = resultFile; this.opts = opts;
    this.values = new Map(); this.waiting = new Map(); this.timers = new Map(); this.calls = new Map();
    this.asked = new Set(); this.servers = []; this.requests = new Map(); this.responses = new Map(); this.warnings = new Set();
    this.finished = new Set(); this.done = false;
    for (const e of this.events) {
      if (e.t === 'v') push(this.values, `${e.r}|${e.k}`, e.v);
      if (e.t === 'call') push(this.calls, `${e.r}|${e.k}`, e);
    }
    this.end = new Set(this.events.filter((e) => e.t === 'done').map((e) => e.id));
  }
  value(kind, make) {
    if (this.done) return make();
    const r = ctx().id, q = this.values.get(`${r}|${kind}`);
    if (q?.length) { const v = decode(q.shift()); if (q.length === 0) q.last = v; return v; }
    const clock = kind === 'now' || kind === 'perf' || kind === 'hrtime' || kind === 'hrbig';
    if (r !== 0 && !clock) return this.fail({ reason: 'asked for a random value that was not recorded', request: r, actual: kind });
    // Asking the clock once more is not a behaviour change; answer with a time that keeps moving forward.
    this.warnings.add(`request ${r}: ${kind} read more often than recorded`);
    if (!clock) return make();
    if (q) return q.last;
    return this.lastNow?.[kind] ?? make();
  }
  unsupported(name) {
    if (this.done) return;
    this.fail({ reason: 'blocked an unsupported outside effect', request: ctx().id, actual: name });
  }
  effect(kind, data, live, deliver) {
    if (this.done) return;
    const r = ctx().id, i = next(kind), fp = JSON.stringify(data);
    const list = this.calls.get(`${r}|${kind}`) ?? [];
    const same = (e) => !this.asked.has(e.id) && JSON.stringify(e.d) === fp;
    const hit = list.find((e) => e.i === i && same(e)) ?? list.find(same);
    if (!hit) {
      const expected = list.find((e) => !this.asked.has(e.id));
      this.fail({ reason: expected ? 'different outside call' : 'extra outside call', request: r, kind, expected: expected?.d, actual: data });
      return;
    }
    this.asked.add(hit.id);
    this.waiting.set(hit.id, AsyncLocalStorage.bind((o) => deliver(o)));
  }
  timerKey(ms) { return { r: ctx().id, ms, i: next(`timer:${ms}`) }; }

  fail(d) {
    if (!this.done) this.finish({ status: 'diverged', divergence: d });
    throw new Diverged(`reqtape: ${d.reason}`);
  }
  finish(result) {
    if (this.done) return;
    this.done = true;
    const secrets = this.rec.secrets;
    const text = JSON.stringify(secrets.hide({ ...result, responses: [...this.responses.values()], warnings: [...this.warnings] }));
    fs.writeFileSync(this.resultFile, text, { mode: 0o600 });
    process.reallyExit(0); // app exit handlers must not run: they could undo or delay the verdict
  }

  async until(test, what, limit = 2000) {
    for (let n = 0; ; n++) {
      if (this.done) return new Promise(() => {});
      if (test()) return;
      // Polls are counted instead of wall time, so a debugger pause cannot look like a hang.
      if (n > limit) { try { this.fail(what()); } catch { /* finish() already exited */ } }
      await new Promise((r) => (n < 50 ? native.setImmediate(r) : native.setTimeout(r, 5)));
    }
  }
  async drain() { for (let i = 0; i < 3; i++) await new Promise((r) => native.setImmediate(r)); }

  async run() {
    const starting = this.opts.startLimit;
    let started = false;
    const patience = () => (started ? this.opts.stuckLimit : starting);
    for (const e of this.events) {
      if (e.t === 'v' || e.t === 'unsupported') continue;
      if (e.t === 'call') {
        await this.until(() => this.asked.has(e.id), () => ({ reason: 'expected outside call was not made', request: e.r, kind: e.k, expected: e.d }), patience());
      } else if (e.t === 'done') {
        await this.until(() => this.waiting.has(e.id), () => ({ reason: 'expected outside call was not made', request: e.r, kind: e.k }), patience());
        const w = this.waiting.get(e.id); this.waiting.delete(e.id);
        w(e.o);
      } else if (e.t === 'timer') {
        const key = `${e.r}|${e.ms}|${e.i}`;
        await this.until(() => this.timers.has(key), () => ({ reason: 'expected timer was not set', request: e.r, kind: 'timer', expected: `${e.ms} ms` }), patience());
        this.timers.get(key)();
      } else if (e.t === 'arrive') {
        await this.until(() => this.servers[e.srv]?.ready, () => ({ reason: 'the server did not start listening', request: e.r }), patience());
        started = true;
        this.inject(this.servers[e.srv].server, e);
      } else if (e.t === 'body') {
        const q = this.requests.get(e.r);
        const b = decodeBody(e.b);
        if (b.length) q.push(b);
        q.push(null);
      } else if (e.t === 'abort') {
        this.requests.get(e.r)?.socket.destroy();
      } else if (e.t === 'res') {
        await this.until(() => this.finished.has(e.r), () => ({ reason: 'the response did not finish', request: e.r }), patience());
      } else if (e.t === 'crash') {
        await this.until(() => false, () => ({ reason: 'the recorded crash did not happen', expected: e.message }), patience());
      }
      await this.drain();
    }
    await new Promise((r) => native.setTimeout(r, 50)); // catches work started after the last response
    this.finish({ status: 'finished' });
  }
}
const push = (m, k, v) => { const a = m.get(k); if (a) a.push(v); else m.set(k, [v]); };
export { encode, decode, encodeBody, decodeBody };
