// One seat is left. Two people buy it at the same moment.
import http from 'node:http';

let seats = 1;
const payment = () => new Promise((ok) => setTimeout(ok, 20 + Math.random() * 30));

async function buy(name) {
  if (seats < 1) return { name, ticket: null };
  seats = seats - 1; // take the seat before waiting
  await payment();
  return { name, ticket: Math.random().toString(36).slice(2, 8), seats };
}

http.createServer(async (req, res) => {
  const result = await buy(new URL(req.url, 'http://x').searchParams.get('name'));
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(result));
}).listen(process.env.PORT ?? 4321, '127.0.0.1', () => console.log('listening'));
