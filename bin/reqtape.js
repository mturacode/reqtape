#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { record, replay, timeline, Usage } from '../src/cli.js';

const help = `reqtape: record a running Node app, then replay it exactly, without its database or network

  record  --out run.jsonl -- node app.js [...]
  replay  run.jsonl [--code patched-folder] [--json] [--verbose]
  events  run.jsonl [--request N] [--json]
  inspect run.jsonl --at file.js:LINE [--request N] [--expr JS] [--code folder] [--json]

replay exit code: 0 same, 1 a response changed, 2 diverged or unsupported effect, 3 usage or setup error`;

const show = (v) => (typeof v === 'string' ? v : JSON.stringify(v));
async function main([cmd, ...argv]) {
  const cut = argv.indexOf('--');
  const { values: o, positionals: [file] } = parseArgs({
    args: cut < 0 ? argv : argv.slice(0, cut), allowPositionals: true,
    options: { out: { type: 'string' }, code: { type: 'string' }, json: { type: 'boolean' }, verbose: { type: 'boolean' }, request: { type: 'string' }, at: { type: 'string' }, expr: { type: 'string' }, 'stuck-ms': { type: 'string' }, 'start-ms': { type: 'string' } },
  });
  const request = o.request === undefined ? undefined : Number(o.request);
  if (cmd === 'record') {
    if (!o.out || cut < 0) throw new Usage(help);
    return record(o.out, argv.slice(cut + 1));
  }
  if (!['replay', 'events', 'inspect'].includes(cmd) || !file || (cmd === 'inspect' && !o.at)) throw new Usage(help);
  if (cmd === 'events') {
    const list = timeline(file, request);
    if (o.json) console.log(JSON.stringify(list));
    else for (const e of list) console.log(`${String(e.seq).padStart(5)}  request ${e.request ?? '-'}  ${e.type.padEnd(8)} ${e.text ?? ''}`);
    return 0;
  }
  const r = await replay(file, { ...o, request, at: cmd === 'inspect' ? o.at : undefined, stuckMs: Number(o['stuck-ms'] ?? 10000), startMs: Number(o['start-ms'] ?? 120000) });
  if (o.json) { console.log(JSON.stringify(r)); return r.exit; }
  for (const h of r.hits ?? []) {
    console.log(`#${h.hit} request ${h.request} ${h.function || '(anonymous)'}:${h.line}`);
    if ('value' in h) console.log(`  ${o.expr} = ${show(h.value)}`);
    if (h.error) console.log(`  expression failed: ${h.error}`);
    for (const [k, v] of Object.entries(h.locals)) console.log(`  ${k} = ${show(v)}`);
  }
  if (r.truncated) console.log('note: the recording ends in half a line (the process was killed)');
  if (r.unfinished.length) console.log(`note: requests unfinished in the recording were not compared: ${r.unfinished.join(', ')}`);
  if (!r.hasSecrets) console.log('note: no .secrets file, secrets were replayed as placeholders');
  if (r.reordered) console.log(`note: ${r.reordered} answers were given in a different order than recorded; each call still got its own answer`);
  for (const w of r.warnings ?? []) console.log(`warning: ${w}`);
  if (r.status === 'unsupported') console.log(`CANNOT REPLAY: ${r.unsupported.map((u) => `${u.name} (request ${u.request})`).join(', ')}`);
  else if (r.exit === 2) {
    const d = r.divergence;
    console.log(`DIVERGED: ${d.reason}${d.request !== undefined ? ` (request ${d.request}${d.kind ? `, ${d.kind}` : ''})` : ''}`);
    if (d.expected !== undefined) console.log(`  recorded: ${show(d.expected)}`);
    if (d.actual !== undefined) console.log(`  now:      ${show(d.actual)}`);
  } else {
    for (const d of r.differences) {
      console.log(`request ${d.request} changed`);
      for (const k of ['status', 'headers', 'body']) if (show(d.old[k]) !== show(d.new[k])) console.log(`  ${k}\n    old: ${show(d.old[k])}\n    new: ${show(d.new[k])}`);
    }
    console.log(`${r.exit ? 'DIFFERENT' : 'SAME'}: ${r.compared} responses compared, ${r.differences.length} different`);
  }
  return r.exit;
}
main(process.argv.slice(2)).then((c) => { process.exitCode = c; }, (e) => {
  console.error(e instanceof Usage || e.code?.startsWith?.('ERR_PARSE_ARGS') ? e.message : `error: ${e.message}`);
  process.exitCode = 3;
});
