import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { readRecording } from './file.js';
import { attach } from './inspect.js';

const preload = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), 'preload.js')).href;
const childEnv = (cfg) => ({ ...process.env, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import=${preload}`.trim(), REQTAPE: JSON.stringify({ ...cfg, nodeOptions: process.env.NODE_OPTIONS ?? '' }) });

export class Usage extends Error {}

export async function record(out, cmd) {
  if (path.basename(cmd[0] ?? '') !== 'node') throw new Usage('the command must start with "node <entry file>"');
  const at = cmd.findIndex((a, i) => i > 0 && !a.startsWith('-'));
  if (at < 0) throw new Usage('no entry file');
  const cwd = fs.realpathSync(process.cwd());
  const header = { t: 'header', version: 1, node: process.version, cwd, nodeArgs: cmd.slice(1, at), entry: path.relative(cwd, path.resolve(cmd[at])), args: cmd.slice(at + 1), tz: Intl.DateTimeFormat().resolvedOptions().timeZone };
  const child = spawn(process.execPath, cmd.slice(1), { cwd, stdio: 'inherit', env: childEnv({ mode: 'record', file: path.resolve(out), header }) });
  for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => child.kill(s));
  return new Promise((ok, no) => { child.on('error', no); child.on('exit', (code, sig) => ok(code ?? (sig ? 0 : 1))); });
}

export async function replay(file, { code, verbose, at, expr, request, stuckMs = 10000, startMs = 120000 } = {}) {
  const rec = readRecording(file);
  const h = rec.header;
  const open = [...new Set(rec.events.filter((e) => e.t === 'arrive').map((e) => e.r))].filter((r) => !rec.events.some((e) => e.t === 'res' && e.r === r));
  const base = { exit: 2, truncated: rec.truncated, unfinished: open, hasSecrets: rec.hasSecrets, differences: [], compared: 0 };
  const bad = rec.events.filter((e) => e.t === 'unsupported');
  if (bad.length) return { ...base, status: 'unsupported', unsupported: bad.map((e) => ({ name: e.name, request: e.r })) };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reqtape-'));
  const result = path.join(dir, 'result.json');
  try {
    const cwd = code ? path.resolve(code) : h.cwd;
    if (!fs.existsSync(path.resolve(cwd, h.entry))) throw new Usage(`entry file not found: ${path.resolve(cwd, h.entry)}`);
    const cfg = { mode: 'replay', file: path.resolve(file), result, stuckLimit: Math.ceil(stuckMs / 5), startLimit: Math.ceil(startMs / 5) };
    const child = spawn(process.execPath, [...(at ? ['--inspect-brk=127.0.0.1:0'] : []), ...h.nodeArgs, h.entry, ...h.args], { cwd, stdio: ['ignore', 'pipe', 'pipe'], env: { ...childEnv(cfg), TZ: h.tz } });
    let err = '';
    child.stdout.on('data', (d) => { if (verbose) process.stderr.write(d); });
    child.stderr.on('data', (d) => { err = (err + d).slice(-4000); if (verbose) process.stderr.write(d); });
    const gone = new Promise((ok, no) => { child.on('error', no); child.on('exit', (c, s) => ok({ c, s })); });
    let hits;
    if (at) { try { hits = await attach(child, gone, { at, expr, request, cwd, secrets: rec.secrets }); } catch (e) { child.kill('SIGKILL'); throw e; } }
    const { c, s } = await gone;
    if (!fs.existsSync(result)) throw new Error(`the app exited without a result (code ${c ?? s})\n${rec.secrets.hide(err)}`);
    const r = JSON.parse(fs.readFileSync(result, 'utf8'));
    return { ...base, hits, ...judge(rec, r) };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function judge(rec, r) {
  const wanted = rec.events.filter((e) => e.t === 'res');
  const got = new Map(r.responses.map((x) => [x.r, x]));
  const crash = rec.events.find((e) => e.t === 'crash'), exit = rec.events.find((e) => e.t === 'exit');
  const differences = [];
  let compared = 0;
  for (const w of wanted) {
    const g = got.get(w.r);
    if (!g) continue;
    compared++;
    const pick = (x) => ({ status: x.status, headers: x.headers, body: x.b });
    if (JSON.stringify(sorted(pick(w))) !== JSON.stringify(sorted(pick(g)))) differences.push({ request: w.r, old: pick(w), new: pick(g) });
  }
  const out = { compared, differences, warnings: r.warnings, reordered: r.reordered, status: r.status, divergence: r.divergence, message: r.message };
  if (r.status === 'diverged') return { ...out, exit: 2 };
  const same = r.status === 'finished' ? !crash && compared === wanted.length
    : r.status === 'crashed' ? crash && rec.secrets.hide(crash.message) === r.message
      : exit && !crash && exit.code === r.code && compared === wanted.length;
  if (!same) return { ...out, exit: 2, status: 'diverged', divergence: { reason: r.status === 'crashed' ? 'the app crashed' : 'the process ended differently than recorded', expected: crash?.message ?? exit?.code, actual: r.message ?? r.code } };
  return { ...out, exit: differences.length ? 1 : 0 };
}
const sorted = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v);

export function timeline(file, request) {
  const { events } = readRecording(file);
  const calls = new Map(events.filter((e) => e.t === 'call').map((e) => [e.id, e]));
  return events.filter((e) => e.t !== 'v' && (request === undefined || e.r === request)).map((e) => {
    const x = { seq: e.s, request: e.r, type: e.t };
    if (e.t === 'arrive') x.text = `${e.method} ${e.url}`;
    if (e.t === 'body' && e.b !== '') x.text = str(e.b);
    if (e.t === 'res') x.text = `${e.status} ${str(e.b)}`;
    if (e.t === 'call') x.text = `${e.k}#${e.id} ${e.d.text ?? e.d.url ?? ''} ${e.d.values ? JSON.stringify(e.d.values) : ''}`.trim();
    if (e.t === 'done') { const c = calls.get(e.id); x.text = `${e.k}#${e.id} ${e.o.e ? `ERROR ${e.o.e.message}` : c.k === 'pg' ? JSON.stringify(e.o.v.rows ?? e.o.v) : c.k === 'fetch' ? `${e.o.status} ${str(e.o.b)}` : 'ok'}`; }
    if (e.t === 'timer') x.text = `${e.ms} ms`;
    if (e.t === 'unsupported') x.text = e.name;
    if (e.t === 'crash') x.text = e.message;
    return x;
  });
}
const str = (b) => (typeof b === 'string' ? b : `<${Buffer.from(b.v, 'base64').length} bytes>`);
