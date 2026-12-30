import fs from 'node:fs/promises';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

const pool = new pg.Pool({ connectionString: process.env.DB, max: Number(process.env.POOL ?? 5) });
const json = (res, status, v) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };

async function withdraw(req, res) {
  let body = ''; for await (const c of req) body += c;
  const { amount } = JSON.parse(body);
  const { rows: [a] } = await pool.query('select balance from account where id = $1', [1]);
  await new Promise((r) => setTimeout(r, 20 + Math.floor(Math.random() * 20)));
  const left = a.balance - amount;
  await pool.query('update account set balance = $1 where id = $2', [left, 1]);
  json(res, 200, { left, receipt: randomUUID(), at: new Date().toISOString() });
}

async function invoice(res) {
  const { rows } = await pool.query('select price, discount, due from item order by id');
  const rate = await (await fetch(process.env.RATES)).json();
  let total = 0;
  for (const row of rows) {
    const line = row.price - parseInt(row.discount);
    total += line * rate.usd;
  }
  json(res, 200, { total, due: rows[0].due });
}

// Holds a connection while it reads files. How long a file takes is not recorded, so requests can get connections in another order.
async function report(req, res) {
  for (let i = Number(req.url.split('/')[2]) % 4; i > 0; i--) await fs.readFile(new URL(import.meta.url));
  const db = await pool.connect();
  try {
    const { rows: [a] } = await db.query('select id from account where id = $1', [1]);
    await fs.readFile(new URL(import.meta.url));
    const { rows } = await db.query('select id from item order by id');
    json(res, 200, { account: a.id, items: rows.length });
  } finally { db.release(); }
}

const server = http.createServer((req, res) => {
  if (req.url === '/old-client') { http.get(process.env.RATES, (r) => { r.resume(); r.on('end', () => json(res, 200, {})); }); return; }
  const work = req.url === '/withdraw' ? withdraw(req, res) : req.url.startsWith('/report/') ? report(req, res) : invoice(res);
  work.catch((e) => json(res, 500, { error: e.message }));
});
// Listens first and never gets a request in the tests.
const health = http.createServer((req, res) => res.end('ok')).listen(0, '127.0.0.1');
server.listen(Number(process.env.PORT), '127.0.0.1', () => console.log('ready'));
process.on('SIGINT', () => health.close(() => server.close(() => pool.end().then(() => process.exit(0)))));
