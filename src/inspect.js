import path from 'node:path';

// Reads property descriptors only, so looking at a value never runs an app getter.
const SNAP = `function () {
  const seen = new Set();
  const go = (v, d) => {
    if (v === undefined) return '<undefined>';
    if (typeof v === 'bigint') return v + 'n';
    if (typeof v === 'number' && !Number.isFinite(v)) return String(v);
    if (typeof v === 'function') return '<function ' + v.name + '>';
    if (typeof v === 'symbol') return String(v);
    if (v === null || typeof v !== 'object') return v;
    if (seen.has(v)) return '<circular>';
    if (Object.prototype.toString.call(v) === '[object Date]') return Date.prototype.toISOString.call(v);
    if (ArrayBuffer.isView(v)) return '<' + v.byteLength + ' bytes>';
    if (d === 0) return Array.isArray(v) ? '<array ' + v.length + '>' : '<object>';
    seen.add(v);
    const out = Array.isArray(v) ? [] : {};
    let n = 0;
    for (const [k, p] of Object.entries(Object.getOwnPropertyDescriptors(v))) {
      if (!p.enumerable) continue;
      if (++n > 50) { if (!Array.isArray(out)) out['...'] = 'kesildi'; break; }
      out[k] = 'value' in p ? go(p.value, d - 1) : '<getter>';
    }
    seen.delete(v);
    return out;
  };
  return go(this, 4);
}`;

export async function attach(child, gone, { at, expr, request, cwd, secrets }) {
  const m = /^(.*):(\d+)$/.exec(at);
  if (!m) throw new Error('--at dosya.js:SATIR biçiminde olmalı');
  const url = await new Promise((ok, no) => {
    let buf = '';
    child.stderr.on('data', (d) => { buf += d; const x = /Debugger listening on (ws:\/\/\S+)/.exec(buf); if (x) ok(x[1]); });
    gone.then(() => no(new Error('hata ayıklayıcı açılmadan süreç kapandı')));
  });
  const ws = new WebSocket(url);
  await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = () => no(new Error('hata ayıklayıcıya bağlanılamadı')); });
  let id = 0; const pending = new Map(); const hits = []; let first = true, resolved = 0;
  const send = (method, params = {}) => new Promise((ok, no) => { pending.set(++id, { ok, no }); ws.send(JSON.stringify({ id, method, params })); });
  const drop = () => { for (const p of pending.values()) p.no(new Error('closed')); pending.clear(); };
  ws.onclose = drop;

  const onPause = async (p) => {
    const f = p.callFrames[0];
    if (!first || p.hitBreakpoints?.length) {
      const on = (e, extra) => send('Debugger.evaluateOnCallFrame', { callFrameId: f.callFrameId, expression: e, ...extra });
      const rid = (await on('globalThis[Symbol.for("karakutu")].request()', { returnByValue: true })).result.value;
      if (request === undefined || request === rid) {
        const locals = {};
        for (const s of f.scopeChain.filter((x) => ['local', 'block', 'catch'].includes(x.type)).reverse()) {
          const r = await send('Runtime.callFunctionOn', { objectId: s.object.objectId, functionDeclaration: SNAP, returnByValue: true });
          Object.assign(locals, r.result.value);
        }
        const hit = { hit: hits.length + 1, request: rid, line: f.location.lineNumber + 1, function: f.functionName, locals };
        if (expr) {
          // An expression that would change program state is refused rather than run.
          const r = await on(expr, { throwOnSideEffect: true });
          if (r.exceptionDetails) hit.error = r.exceptionDetails.exception?.description?.split('\n')[0] ?? r.exceptionDetails.text;
          else if (r.result.objectId) hit.value = (await send('Runtime.callFunctionOn', { objectId: r.result.objectId, functionDeclaration: SNAP, returnByValue: true })).result.value;
          else hit.value = r.result.value ?? r.result.unserializableValue ?? (r.result.type === 'undefined' ? '<undefined>' : null);
        }
        hits.push(secrets.hide(hit));
      }
    }
    first = false;
    await send('Debugger.resume');
  };
  ws.onmessage = ({ data }) => {
    const msg = JSON.parse(data);
    if (msg.id) { const p = pending.get(msg.id); pending.delete(msg.id); msg.error ? p.no(new Error(msg.error.message)) : p.ok(msg.result); }
    else if (msg.method === 'Debugger.paused') onPause(msg.params).catch(() => {});
    else if (msg.method === 'Debugger.breakpointResolved') resolved++;
    else if (msg.method === 'Runtime.executionContextDestroyed') ws.close();
  };
  const full = path.resolve(cwd, m[1]).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  await send('Runtime.enable'); await send('Debugger.enable');
  const bp = await send('Debugger.setBreakpointByUrl', { lineNumber: Number(m[2]) - 1, urlRegex: `^(file://)?${full}$` });
  resolved += bp.locations.length;
  await send('Runtime.runIfWaitingForDebugger');
  await gone; ws.close();
  if (!resolved) throw new Error(`kesme noktası yerleşmedi: ${at} (dosya yüklenmedi veya satır yok)`);
  return hits;
}
