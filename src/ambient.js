import crypto from 'node:crypto';
import timers from 'node:timers';
import timersPromises from 'node:timers/promises';
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import cp from 'node:child_process';
import workers from 'node:worker_threads';
import { promisify } from 'node:util';
import { AsyncLocalStorage } from 'node:async_hooks';
import { internal, native, encode, decode, encodeBody, decodeBody } from './engine.js';

export function hookAmbient(engine) {
  const live = engine.mode === 'record';
  hookClock(engine); hookRandom(engine); hookTimers(engine, live); hookFetch(engine); hookBlocked(engine, live);
}

function hookClock(engine) {
  const Real = Date, now = Date.now;
  const read = () => (internal.getStore() ? now() : engine.value('now', now));
  const Fake = new Proxy(Real, {
    construct: (t, a, nt) => Reflect.construct(t, a.length ? a : [read()], nt === Fake ? t : nt),
    apply: () => new Real(read()).toString(),
    get: (t, k, r) => (k === 'now' ? read : Reflect.get(t, k, r === Fake ? t : r)),
  });
  Real.prototype.constructor = Fake;
  globalThis.Date = Fake;
  const perf = performance.now.bind(performance);
  performance.now = () => (internal.getStore() ? perf() : engine.value('perf', perf));
  const { hrtime } = process, big = hrtime.bigint;
  process.hrtime = (prev) => {
    const t = engine.value('hrtime', () => hrtime());
    if (!prev) return t;
    let s = t[0] - prev[0], n = t[1] - prev[1];
    if (n < 0) { s--; n += 1e9; }
    return [s, n];
  };
  process.hrtime.bigint = () => engine.value('hrbig', big);
}

function hookRandom(engine) {
  const { random } = Math;
  Math.random = () => engine.value('random', random);
  const { randomBytes, randomUUID } = crypto;
  const bytes = (n) => engine.value('bytes', () => randomBytes(n));
  // Async forms are answered in order on the next tick: the thread pool would finish them in any order.
  const later = (cb, v) => { process.nextTick(cb, null, v); };
  crypto.randomBytes = (n, cb) => (cb ? later(cb, bytes(n)) : bytes(n));
  crypto.pseudoRandomBytes = crypto.randomBytes;
  crypto.randomUUID = () => engine.value('uuid', () => randomUUID());
  const fill = (view, off = 0, size) => {
    const b = ArrayBuffer.isView(view) ? Buffer.from(view.buffer, view.byteOffset, view.byteLength) : Buffer.from(view);
    const n = size ?? b.length - off;
    bytes(n).copy(b, off);
    return view;
  };
  crypto.randomFillSync = fill;
  crypto.randomFill = (v, ...a) => { const cb = a.pop(); later(cb, fill(v, ...a)); };
  const { randomInt } = crypto;
  crypto.randomInt = (a, b, cb) => {
    if (typeof b === 'function') { cb = b; b = undefined; }
    const v = engine.value('int', () => (b === undefined ? randomInt(a) : randomInt(a, b)));
    return cb ? later(cb, v) : v;
  };
  const web = globalThis.crypto;
  Object.defineProperty(web, 'getRandomValues', { value: (v) => fill(v), configurable: true, writable: true });
  Object.defineProperty(web, 'randomUUID', { value: crypto.randomUUID, configurable: true, writable: true });
}

function hookTimers(engine, live) {
  class VirtualTimer {
    constructor(fn, key, repeat) {
      const run = AsyncLocalStorage.bind(fn);
      this.id = `${key.r}|${key.ms}|${key.i}`; this.on = true;
      this.fire = () => { if (!repeat) engine.timers.delete(this.id); run(); };
      engine.timers.set(this.id, this.fire);
    }
    ref() { return this; } unref() { return this; } hasRef() { return true; }
    refresh() { engine.timers.set(this.id, this.fire); return this; }
    close() { engine.timers.delete(this.id); return this; }
    [Symbol.toPrimitive]() { byNumber.set(++numbers, this); return numbers; }
    [Symbol.dispose]() { this.close(); }
  }
  const byNumber = new Map(); let numbers = 0;
  const make = (nativeSet, repeat) => (fn, ms, ...args) => {
    if (typeof fn !== 'function' || internal.getStore()) return nativeSet(fn, ms, ...args);
    ms = Number(ms) >= 1 && Number(ms) <= 2147483647 ? Math.trunc(Number(ms)) : 1;
    const key = engine.timerKey(ms);
    if (!live) return new VirtualTimer(() => fn(...args), key, repeat);
    return nativeSet(function () { engine.fired(key); return fn.apply(this, args); }, ms);
  };
  const clear = (nativeClear) => (t) => {
    if (t instanceof VirtualTimer) t.close();
    else if (byNumber.has(Number(t)) && typeof t !== 'object') byNumber.get(Number(t)).close();
    else nativeClear(t);
  };
  const set = make(native.setTimeout, false), every = make(native.setInterval, true);
  const sleep = (ms, value, { signal } = {}) => new Promise((ok, no) => {
    const bail = () => { drop(t); no(new DOMException('The operation was aborted', { name: 'AbortError', cause: signal.reason })); };
    if (signal?.aborted) { no(new DOMException('The operation was aborted', 'AbortError')); return; }
    const t = set(() => { signal?.removeEventListener('abort', bail); ok(value); }, ms);
    signal?.addEventListener('abort', bail, { once: true });
  });
  const drop = clear(native.clearTimeout), dropEvery = clear(native.clearInterval);
  Object.defineProperty(set, promisify.custom, { value: sleep });
  Object.assign(globalThis, { setTimeout: set, setInterval: every, clearTimeout: drop, clearInterval: dropEvery });
  Object.assign(timers, { setTimeout: set, setInterval: every, clearTimeout: drop, clearInterval: dropEvery });
  timersPromises.setTimeout = sleep;
  timersPromises.scheduler.wait = (ms, o) => sleep(ms, undefined, o);
}

const errOut = (e) => ({ name: e.name, message: e.message, code: typeof e.code === 'string' ? e.code : undefined, cause: e.cause instanceof Error ? errOut(e.cause) : undefined });
const errIn = (o) => {
  const c = o.cause ? { cause: errIn(o.cause) } : undefined;
  if (o.name === 'AbortError' || o.name === 'TimeoutError') return new DOMException(o.message, o.name);
  const e = o.name === 'TypeError' ? new TypeError(o.message, c) : new Error(o.message, c);
  e.name = o.name; if (o.code) e.code = o.code;
  return e;
};

function hookFetch(engine) {
  const real = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const req = new Request(input, init);
    const body = req.body ? Buffer.from(await req.clone().arrayBuffer()) : null;
    const data = { method: req.method, url: req.url };
    if (body) data.body = encodeBody(body);
    return new Promise((ok, no) => engine.effect('fetch', data,
      (back) => internal.run(true, async () => {
        let o;
        try {
          const r = await real(req);
          if (/text\/event-stream/.test(r.headers.get('content-type') ?? '')) engine.unsupported('fetch event-stream');
          o = { status: r.status, text: r.statusText, url: r.url, headers: [...r.headers], b: encodeBody(Buffer.from(await r.arrayBuffer())) };
        } catch (e) { o = { e: encode(errOut(e)) }; }
        back(o);
      }),
      // Both modes rebuild the Response from the same data, so the app cannot tell them apart.
      (o) => {
        if (o.e) { no(errIn(decode(o.e))); return; }
        const empty = [101, 204, 205, 304].includes(o.status);
        const r = new Response(empty ? null : decodeBody(o.b), { status: o.status, statusText: o.text, headers: o.headers });
        Object.defineProperty(r, 'url', { value: o.url });
        ok(r);
      }));
  };
}

function hookBlocked(engine, live) {
  const guard = (obj, key, name) => {
    const f = obj[key];
    obj[key] = function (...a) {
      if (internal.getStore()) return f.apply(this, a);
      engine.unsupported(name);
      return internal.run(true, () => f.apply(this, a));
    };
    if (f[promisify.custom]) Object.defineProperty(obj[key], promisify.custom, { value: (...a) => { engine.unsupported(name); return internal.run(true, () => f[promisify.custom](...a)); } });
  };
  guard(http, 'request', 'http.request'); guard(http, 'get', 'http.request');
  guard(https, 'request', 'https.request'); guard(https, 'get', 'https.request');
  guard(net.Socket.prototype, 'connect', 'net.connect');
  for (const k of ['spawn', 'exec', 'execFile', 'fork', 'spawnSync', 'execSync', 'execFileSync']) guard(cp, k, `child_process.${k}`);
  const ctor = (C, name) => new Proxy(C, { construct(t, a, nt) { engine.unsupported(name); return internal.run(true, () => Reflect.construct(t, a, nt)); } });
  workers.Worker = ctor(workers.Worker, 'worker_threads');
  if (globalThis.WebSocket) globalThis.WebSocket = ctor(globalThis.WebSocket, 'WebSocket');
  void live;
}
