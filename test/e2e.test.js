import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';

const here = import.meta.dirname, bin = path.join(here, '../bin/reqtape.js');
const pgbin = process.env.PG_BIN ?? ['/opt/homebrew/opt/postgresql@17/bin', '/opt/homebrew/opt/postgresql@15/bin'].find((d) => fs.existsSync(d)) ?? '';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reqtape-test-')), data = path.join(dir, 'db'), rec = path.join(dir, 'run.jsonl'), busy = path.join(dir, 'busy.jsonl'), old = path.join(dir, 'old.jsonl'), full = path.join(dir, 'full.jsonl'), seat = path.join(dir, 'seat.jsonl');
const app = path.join(here, 'app'), example = path.join(here, '../examples/last-seat');
const TOKEN = 'Bearer very-private-token-42';
const freePort = () => new Promise((ok) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => ok(port)); }); });
const pgctl = (...a) => execFileSync(path.join(pgbin, 'pg_ctl'), ['-D', data, '-w', ...a], { stdio: 'ignore' });
let live, balance, dbUp = false, appProc, rates;

// Replay runs without DB and RATES: any real connection attempt would fail.
const run = (...a) => {
  const env = { ...process.env, POOL: a[1] === full ? '2' : '5', DB: 'postgres://nobody@127.0.0.1:1/none', RATES: process.env.RATES_URL, PORT: '0' };
  const r = spawnSync(process.execPath, [bin, ...a, '--json'], { cwd: dir, encoding: 'utf8', env, timeout: 60000 });
  assert.ok(r.stdout, r.stderr);
  return { code: r.status, out: JSON.parse(r.stdout) };
};
function patched(name, from, to) {
  const d = path.join(here, `.patched-${name}`);
  fs.rmSync(d, { recursive: true, force: true }); fs.mkdirSync(d);
  const src = fs.readFileSync(path.join(app, 'server.js'), 'utf8');
  assert.ok(src.includes(from));
  fs.writeFileSync(path.join(d, 'server.js'), src.replace(from, to));
  return d;
}

before(async () => {
  execFileSync(path.join(pgbin, 'initdb'), ['-D', data, '-U', 'reqtape', '-A', 'trust'], { stdio: 'ignore' });
  const port = await freePort();
  pgctl('-o', `-p ${port} -c listen_addresses=127.0.0.1 -c unix_socket_directories=''`, '-l', path.join(dir, 'pg.log'), 'start');
  dbUp = true;
  const DB = `postgres://reqtape@127.0.0.1:${port}/postgres`;
  const db = new pg.Client(DB); await db.connect();
  await db.query(`create table account(id int, balance int); insert into account values (1, 100);
    create table item(id int, price int, discount text, due timestamptz); insert into item values (1, 50, '5', '2026-03-01'), (2, 30, null, '2026-04-01')`);
  rates = http.createServer((q, s) => { s.setHeader('content-type', 'application/json'); s.end('{"usd":2}'); });
  await new Promise((ok) => rates.listen(0, '127.0.0.1', ok));
  process.env.RATES_URL = `http://127.0.0.1:${rates.address().port}/`;
  const session = async (out, drive, extra, cwd = app) => {
    const appPort = await freePort();
    appProc = spawn(process.execPath, [bin, 'record', '--out', out, '--', 'node', 'server.js'], { cwd, env: { ...process.env, DB, RATES: process.env.RATES_URL, PORT: String(appPort), ...extra }, stdio: ['ignore', 'pipe', 'inherit'] });
    await new Promise((ok, no) => { appProc.stdout.once('data', ok); appProc.once('exit', () => no(new Error('app exited'))); });
    await drive(async (p, body) => (await fetch(`http://127.0.0.1:${appPort}${p}`, { method: body ? 'POST' : 'GET', headers: { authorization: TOKEN }, body: body && JSON.stringify(body) })).json());
    const gone = new Promise((ok) => appProc.once('exit', ok));
    appProc.kill('SIGINT'); await gone; appProc = null;
  };
  await session(rec, async (call) => {
    live = await Promise.all([call('/withdraw', { amount: 30 }), call('/withdraw', { amount: 50 })]);
    live.push(await call('/invoice'));
    balance = (await db.query('select balance from account')).rows[0].balance;
  });
  await session(busy, async (call) => {
    let n = 0;
    await Promise.all(Array.from({ length: 25 }, async () => { while (n < 300) { const i = n++; await (i % 3 ? call('/withdraw', { amount: i }) : call('/invoice')); } }));
  });
  await session(full, async (call) => { await Promise.all(Array.from({ length: 60 }, (_, i) => call(`/report/${i}`))); }, { POOL: '2' });
  await session(seat, (call) => Promise.all([call('/?name=ada'), call('/?name=lin')]), {}, example);
  await session(old, (call) => call('/old-client'));
  await db.end();
  await new Promise((ok) => { rates.close(ok); rates.closeAllConnections(); });
  pgctl('-m', 'fast', 'stop'); dbUp = false;
});
after(() => {
  appProc?.kill('SIGKILL'); rates?.closeAllConnections(); rates?.close();
  if (dbUp) pgctl('-m', 'immediate', 'stop');
  for (const d of fs.readdirSync(here)) if (d.startsWith('.patched-')) fs.rmSync(path.join(here, d), { recursive: true, force: true });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the recorded run really has both bugs', () => {
  assert.deepEqual(live.slice(0, 2).map((x) => x.left).sort((a, b) => a - b), [50, 70]); // both read 100
  assert.notEqual(balance, 20);
  assert.equal(live[2].total, null); // NaN
});
test('ten replays with the database off give the same answers', () => {
  for (let i = 0; i < 10; i++) {
    const { code, out } = run('replay', rec);
    assert.equal(code, 0, JSON.stringify(out));
    assert.equal(out.compared, 3);
  }
});
test('a fixed calculation changes only the wrong answer', () => {
  const { code, out } = run('replay', rec, '--code', patched('calc', 'parseInt(row.discount)', 'parseInt(row.discount ?? 0)'));
  assert.equal(code, 1, JSON.stringify(out));
  assert.deepEqual(out.differences.map((d) => d.request), [3]);
  assert.equal(JSON.parse(out.differences[0].new.body).total, 150);
});
test('a patch that changes a query is reported, never answered with old data', () => {
  const { code, out } = run('replay', rec, '--code', patched('sql', 'set balance = $1 where', 'set balance = balance - $1 where'));
  assert.equal(code, 2);
  assert.match(out.divergence.actual.text, /balance - \$1/);
});
test('inspect shows the values at a line of one request', () => {
  const line = fs.readFileSync(path.join(app, 'server.js'), 'utf8').split('\n').findIndex((l) => l.includes('total += line')) + 1;
  const { code, out } = run('inspect', rec, '--at', `server.js:${line}`, '--expr', 'row.discount');
  assert.equal(code, 0, JSON.stringify(out));
  assert.deepEqual(out.hits.map((h) => [h.request, h.value]), [[3, '5'], [3, null]]);
  assert.equal(out.hits[1].locals.line, 'NaN');
});
test('300 requests, 25 at a time, replay the same five times', () => {
  for (let i = 0; i < 5; i++) {
    const { code, out } = run('replay', busy);
    assert.equal(code, 0, JSON.stringify(out).slice(0, 2000));
    assert.equal(out.compared, 300);
  }
});
test('60 requests that wait for a pool of 2 connections replay the same three times', () => {
  for (let i = 0; i < 3; i++) {
    const { code, out } = run('replay', full);
    assert.equal(code, 0, JSON.stringify(out).slice(0, 2000));
    assert.equal(out.compared, 60);
  }
});
test('the example: a fix that no longer waits is compared, and only one person gets the seat', () => {
  assert.equal(run('replay', seat).code, 0);
  const { code, out } = run('replay', seat, '--code', path.join(example, 'fixed'));
  assert.equal(code, 1, JSON.stringify(out));
  assert.equal(out.compared, 2);
  assert.equal(out.differences.filter((d) => JSON.parse(d.new.body).ticket === null).length, 1);
});
test('an outside call that is not supported is named', () => {
  const { code, out } = run('replay', old);
  assert.equal(code, 2);
  assert.deepEqual(out.unsupported, [{ name: 'http.request', request: 1 }]);
});
test('the token is not in the recording', () => {
  assert.ok(!fs.readFileSync(rec, 'utf8').includes('very-private-token'));
  assert.equal(fs.statSync(`${rec}.secrets`).mode & 0o777, 0o600);
});
