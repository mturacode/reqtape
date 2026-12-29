import { createRequire } from 'node:module';
import { AsyncLocalStorage } from 'node:async_hooks';
import { internal, encode, decode } from './engine.js';

const ERR = ['message', 'name', 'code', 'severity', 'detail', 'hint', 'position', 'internalPosition', 'internalQuery', 'where', 'schema', 'table', 'column', 'dataType', 'constraint', 'file', 'line', 'routine', 'length', 'errno', 'syscall', 'address', 'port'];
const packError = (e) => encode(Object.fromEntries(ERR.filter((k) => e[k] !== undefined).map((k) => [k, e[k]])), () => {});

export function hookPg(engine) {
  const live = engine.mode === 'record';
  const g = {
    client(Client, file) {
      const P = Client.prototype;
      const { query, connect, end } = P;
      let DatabaseError;
      try { DatabaseError = createRequire(file)('pg-protocol').DatabaseError; } catch { /* very old pg */ }
      const unpackError = (o) => {
        const f = decode(o);
        const e = f.severity && DatabaseError ? new DatabaseError(f.message, f.length, f.name) : new Error(f.message);
        return Object.assign(e, f);
      };
      const packResult = (r) => {
        const one = (x) => ({ command: x.command, rowCount: x.rowCount, oid: x.oid, rowAsArray: x.rowAsArray, rows: x.rows, fields: x.fields?.map((f) => ({ ...f })) });
        return encode(Array.isArray(r) ? r.map(one) : one(r), (name) => engine.unsupported(`pg değer tipi: ${name}`));
      };

      function through(self, kind, data, run, cb) {
        const settle = (deliver) => engine.effect(kind, data,
          (back) => internal.run(true, () => run((err, res) => back(err ? { e: packError(err) } : { v: kind === 'pg' ? packResult(res) : null }, { err, res }))),
          (o, p) => (p ? deliver(p.err, p.res) : o.e ? deliver(unpackError(o.e)) : deliver(null, kind === 'pg' ? decode(o.v) : undefined)));
        if (cb) { settle(cb); return undefined; }
        return new Promise((ok, no) => settle((e, r) => (e ? no(e) : ok(kind === 'pgconnect' ? self : r))));
      }

      P.query = function (config, values, cb) {
        if (config == null) return query.apply(this, arguments);
        if (typeof config.submit === 'function') {
          engine.unsupported('pg cursor/stream');
          return internal.run(true, () => query.call(this, config, values, cb));
        }
        const obj = typeof config === 'string' ? { text: config } : config;
        if (typeof values === 'function') { cb = values; values = undefined; }
        cb ??= obj.callback;
        const q = { text: obj.text, values: values ?? obj.values };
        for (const k of ['name', 'rowMode', 'types', 'binary', 'query_timeout']) if (obj[k] !== undefined) q[k] = obj[k];
        const params = q.values?.map((v) => (v !== null && typeof v === 'object' && !(v instanceof Date) && !ArrayBuffer.isView(v)
          ? JSON.stringify(typeof v.toPostgres === 'function' ? v.toPostgres((x) => x) : v) : v));
        const data = { text: q.text };
        if (params?.length) data.values = encode(params);
        if (q.name) data.name = q.name;
        return through(this, 'pg', data, (back) => query.call(this, q, back), cb);
      };
      P.connect = function (cb) {
        return through(this, 'pgconnect', {}, (back) => connect.call(this, back), cb && ((e) => {
          cb(e, this);
        }));
      };
      P.end = function (cb) {
        if (!live) this._ending = true;
        return through(this, 'pgend', {}, (back) => end.call(this, () => back()), cb && (() => cb()))?.then(() => {});
      };
      if (!live) {
        const { effect } = engine; void effect;
        P.cancel = () => {};
        const end2 = P.end;
        P.end = function (cb) {
          const fin = () => { this._ended = true; this.emit('end'); };
          if (cb) return end2.call(this, () => { fin(); cb(); });
          return end2.call(this).then(fin);
        };
      } else {
        const note = P._handleNotification;
        if (note) P._handleNotification = function (m) { engine.unsupported('pg LISTEN/NOTIFY'); return note.call(this, m); };
      }
    },
    // A queued pool.connect callback otherwise runs in the context of whichever request released the client.
    pool(Pool) {
      const { connect } = Pool.prototype;
      Pool.prototype.connect = function (cb) { return connect.call(this, typeof cb === 'function' ? AsyncLocalStorage.bind(cb) : cb); };
    },
  };
  globalThis[Symbol.for('karakutu.pg')] = g;
}

export const pgSource = (path) => {
  if (/[\\/]pg[\\/]lib[\\/]client\.js$/.test(path)) return '\n;globalThis[Symbol.for("karakutu.pg")]?.client(module.exports, __filename);\n';
  if (/[\\/]pg-pool[\\/]index\.js$/.test(path)) return '\n;globalThis[Symbol.for("karakutu.pg")]?.pool(module.exports);\n';
  return null;
};
