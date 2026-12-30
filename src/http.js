import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { Duplex } from 'node:stream';
import { als, encodeBody } from './engine.js';

export function hookServer(engine) {
  let requests = 0;
  const servers = [];
  const index = (s) => { let i = servers.indexOf(s); if (i < 0) i = servers.push(s) - 1; return i; };

  // The body as the app wrote it, taken above the socket so record and replay see the same bytes.
  function capture(res, id, onEnd) {
    const chunks = []; let head = {};
    const take = (c, enc) => { if (c != null && typeof c !== 'function') chunks.push(Buffer.from(c, typeof enc === 'string' ? enc : undefined)); };
    const { write, end, writeHead } = res;
    res.writeHead = function (status, a, b) {
      const h = typeof a === 'string' ? b : a;
      if (Array.isArray(h)) {
        if (Array.isArray(h[0])) for (const [k, v] of h) head[String(k).toLowerCase()] = v;
        else for (let i = 0; i < h.length; i += 2) head[String(h[i]).toLowerCase()] = h[i + 1];
      } else if (h) for (const k of Object.keys(h)) head[k.toLowerCase()] = h[k];
      return writeHead.apply(this, arguments);
    };
    let inEnd = false, ended = false;
    res.write = function (c, enc) { if (!inEnd) take(c, enc); return write.apply(this, arguments); };
    res.end = function (c, enc) {
      if (ended) return end.apply(this, arguments);
      ended = true; take(c, enc);
      const headers = { ...res.getHeaders(), ...head };
      delete headers.date;
      onEnd({ t: 'res', r: id, status: res.statusCode, headers: JSON.parse(JSON.stringify(headers)), b: encodeBody(Buffer.concat(chunks)) });
      inEnd = true;
      try { return end.apply(this, arguments); } finally { inEnd = false; }
    };
    return () => ended;
  }

  if (engine.mode === 'record') {
    // Servers are numbered in the order they listen, the same way replay finds them.
    const { listen } = net.Server.prototype;
    net.Server.prototype.listen = function () {
      if (this instanceof http.Server || this instanceof https.Server) index(this);
      return listen.apply(this, arguments);
    };
    for (const S of [http.Server, https.Server]) {
      const emit = S.prototype.emit;
      S.prototype.emit = function (name, req, res) {
        if (name === 'upgrade') engine.unsupported('http.upgrade');
        if (name !== 'request' || res.__reqtape) return emit.apply(this, arguments);
        res.__reqtape = true;
        const id = ++requests;
        // Learn the secrets first: raw headers are a flat list, so their names cannot mark the values.
        engine.secrets.collect({ headers: req.headers });
        engine.event({ t: 'arrive', r: id, srv: index(this), method: req.method, url: req.url, raw: req.rawHeaders });
        const chunks = []; const push = req.push;
        req.push = function (c, enc) {
          if (c === null) engine.event({ t: 'body', r: id, b: encodeBody(Buffer.concat(chunks)) });
          else chunks.push(Buffer.from(c, enc));
          return push.apply(this, arguments);
        };
        const ended = capture(res, id, (e) => engine.event(e));
        res.once('close', () => { if (!ended()) engine.event({ t: 'abort', r: id }); });
        return als.run({ id, n: Object.create(null) }, () => emit.apply(this, arguments));
      };
    }
    return;
  }

  engine.servers = [];
  const fake = function (...args) {
    if (!(this instanceof http.Server) && !(this instanceof https.Server)) { engine.unsupported('net.listen'); return this; }
    const slot = { server: this, ready: false };
    const o = typeof args[0] === 'object' && args[0] ? args[0] : { port: Number(args[0]) || 0 };
    Object.defineProperty(this, 'listening', { get: () => slot.ready, configurable: true });
    this.address = () => ({ address: '127.0.0.1', family: 'IPv4', port: o.port || 1 });
    this.close = (cb) => { slot.ready = false; process.nextTick(() => { this.emit('close'); cb?.(); }); return this; };
    const cb = args.findLast((a) => typeof a === 'function');
    if (cb) this.once('listening', cb);
    process.nextTick(() => { slot.ready = true; this.emit('listening'); });
    slots.push(slot);
    return this;
  };
  net.Server.prototype.listen = fake;
  const slots = engine.servers;

  engine.inject = (server, e) => {
    const socket = new Duplex({ read() {}, write(c, enc, cb) { cb(); } });
    Object.assign(socket, {
      remoteAddress: '127.0.0.1', remotePort: 1, remoteFamily: 'IPv4', localAddress: '127.0.0.1', localPort: 1,
      setTimeout() { return this; }, setNoDelay() { return this; }, setKeepAlive() { return this; }, ref() { return this; }, unref() { return this; },
    });
    socket.on('error', () => {});
    const req = new http.IncomingMessage(socket);
    req.method = e.method; req.url = e.url; req.httpVersion = '1.1'; req.httpVersionMajor = 1; req.httpVersionMinor = 1;
    req.rawHeaders = e.raw;
    // Node's own header merging rules (duplicates, set-cookie arrays) apply here too.
    for (let i = 0; i < e.raw.length; i += 2) req._addHeaderLine(e.raw[i], e.raw[i + 1], req.headers);
    req._read = () => {};
    req.once('end', () => { req.complete = true; });
    engine.requests.set(e.r, req);
    const res = new http.ServerResponse(req);
    res.assignSocket(socket);
    capture(res, e.r, (r) => { engine.responses.set(e.r, r); engine.finished.add(e.r); });
    res.once('finish', () => {
      res.detachSocket(socket);
      process.nextTick(() => { res.destroyed = true; res._closed = true; res.emit('close'); });
    });
    socket.once('close', () => { if (!res.writableEnded) { req.aborted = true; req.emit('aborted'); req.destroy(); res.destroyed = true; res.emit('close'); } });
    als.run({ id: e.r, n: Object.create(null) }, () => server.emit('request', req, res));
  };
}
