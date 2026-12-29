import fs from 'node:fs';
import module from 'node:module';
import { fileURLToPath } from 'node:url';
import { isMainThread } from 'node:worker_threads';
import { Recorder, Replayer, ctx, native } from './engine.js';
import { hookServer } from './http.js';
import { hookPg, pgSource } from './pg.js';
import { hookAmbient } from './ambient.js';

if (isMainThread && process.env.KARAKUTU) {
  const cfg = JSON.parse(process.env.KARAKUTU);
  // Children of the app must not write into this recording.
  delete process.env.KARAKUTU;
  if (cfg.nodeOptions) process.env.NODE_OPTIONS = cfg.nodeOptions; else delete process.env.NODE_OPTIONS;

  const engine = cfg.mode === 'record' ? new Recorder(cfg.file, cfg.header) : new Replayer(cfg.file, cfg.result, cfg);
  globalThis[Symbol.for('karakutu')] = { request: () => ctx().id };

  module.registerHooks({
    load(url, context, nextLoad) {
      const extra = url.startsWith('file:') && pgSource(fileURLToPath(url));
      if (!extra) return nextLoad(url, context);
      return { format: 'commonjs', source: fs.readFileSync(fileURLToPath(url), 'utf8') + extra, shortCircuit: true };
    },
  });
  hookServer(engine); hookPg(engine); hookAmbient(engine);
  module.syncBuiltinESMExports();

  const crash = (e) => { const message = String(e?.message ?? e); if (cfg.mode === 'record') engine.event({ t: 'crash', message }); else engine.finish({ status: 'crashed', message }); };
  process.on('uncaughtExceptionMonitor', crash);
  if (cfg.mode === 'record') {
    const { emit } = process;
    process.emit = function (name, ...a) {
      if ((name === 'SIGTERM' || name === 'SIGINT') && !engine.stopped) engine.stop(name);
      return emit.call(this, name, ...a);
    };
    process.on('exit', (code) => engine.event({ t: 'exit', code }));
  } else {
    process.on('exit', (code) => engine.finish({ status: 'exited', code }));
    native.setImmediate(() => engine.run());
  }
}
