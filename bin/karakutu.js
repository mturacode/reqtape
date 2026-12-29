#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { record, replay, timeline, Usage } from '../src/cli.js';

const help = `karakutu: çalışan Node uygulamasını kaydeder, veritabanı ve ağ olmadan aynen tekrar oynatır

  record  --out kayit.jsonl -- node app.js [...]
  replay  kayit.jsonl [--code yamali-klasor] [--json] [--verbose]
  events  kayit.jsonl [--request N] [--json]
  inspect kayit.jsonl --at dosya.js:SATIR [--request N] [--expr JS] [--code klasor] [--json]

replay çıkış kodu: 0 aynı, 1 yanıt değişti, 2 sapma veya desteklenmeyen etki, 3 kullanım/altyapı hatası`;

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
    else for (const e of list) console.log(`${String(e.seq).padStart(5)}  istek ${e.request ?? '-'}  ${e.type.padEnd(8)} ${e.text ?? ''}`);
    return 0;
  }
  const r = await replay(file, { ...o, request, at: cmd === 'inspect' ? o.at : undefined, stuckMs: Number(o['stuck-ms'] ?? 10000), startMs: Number(o['start-ms'] ?? 120000) });
  if (o.json) { console.log(JSON.stringify(r)); return r.exit; }
  for (const h of r.hits ?? []) {
    console.log(`#${h.hit} istek ${h.request} ${h.function || '(anonim)'}:${h.line}`);
    if ('value' in h) console.log(`  ${o.expr} = ${show(h.value)}`);
    if (h.error) console.log(`  ifade çalışmadı: ${h.error}`);
    for (const [k, v] of Object.entries(h.locals)) console.log(`  ${k} = ${show(v)}`);
  }
  if (r.truncated) console.log('not: kayıt yarım satırla bitiyor (süreç zorla kapatılmış)');
  if (r.unfinished.length) console.log(`not: kayıtta tamamlanmayan istekler karşılaştırılmadı: ${r.unfinished.join(', ')}`);
  if (!r.hasSecrets) console.log('not: .secrets dosyası yok, gizli değerler yer tutucuyla oynatıldı');
  for (const w of r.warnings ?? []) console.log(`uyarı: ${w}`);
  if (r.status === 'unsupported') console.log(`TEKRARLANAMAZ: ${r.unsupported.map((u) => `${u.name} (istek ${u.request})`).join(', ')}`);
  else if (r.exit === 2) {
    const d = r.divergence;
    console.log(`SAPMA: ${d.reason}${d.request !== undefined ? ` (istek ${d.request}${d.kind ? `, ${d.kind}` : ''})` : ''}`);
    if (d.expected !== undefined) console.log(`  kayıtta: ${show(d.expected)}`);
    if (d.actual !== undefined) console.log(`  şimdi:   ${show(d.actual)}`);
  } else {
    for (const d of r.differences) {
      console.log(`istek ${d.request} değişti`);
      for (const k of ['status', 'headers', 'body']) if (show(d.old[k]) !== show(d.new[k])) console.log(`  ${k}\n    eski: ${show(d.old[k])}\n    yeni: ${show(d.new[k])}`);
    }
    console.log(`${r.exit ? 'FARKLI' : 'AYNI'}: ${r.compared} yanıt karşılaştırıldı, ${r.differences.length} fark`);
  }
  return r.exit;
}
main(process.argv.slice(2)).then((c) => { process.exitCode = c; }, (e) => {
  console.error(e instanceof Usage || e.code?.startsWith?.('ERR_PARSE_ARGS') ? e.message : `hata: ${e.message}`);
  process.exitCode = 3;
});
