# reqtape

**Record a running Node app. Replay the bug exactly, with the database and network off.**

[![test](https://github.com/mturacode/reqtape/actions/workflows/test.yml/badge.svg)](https://github.com/mturacode/reqtape/actions/workflows/test.yml)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

![Two people buy the last seat. reqtape replays the run, shows that both requests saw one free seat, and shows which answer the fix changes.](docs/demo.gif)

A race condition that shows up once in a hundred runs is hard to fix, for you and for your coding agent, because there is nothing to run
again. reqtape gives you that run. You do not change your app, and you do not write mocks.

## Try it in a minute

You need Node 22.15 or newer. No database is needed for this example.

```sh
git clone https://github.com/mturacode/reqtape && cd reqtape/examples/last-seat
alias reqtape="node $PWD/../../bin/reqtape.js"

# run "node buy.js" in a second terminal, then press Ctrl-C here
reqtape record --out run.jsonl -- node server.js

reqtape replay run.jsonl
reqtape inspect run.jsonl --at server.js:8 --expr seats
reqtape replay run.jsonl --code fixed
```

## Use it on your app

```sh
npm install --save-dev github:mturacode/reqtape

# use the app until the bug happens, then press Ctrl-C
npx reqtape record --out run.jsonl -- node server.js

npx reqtape replay run.jsonl
```

| Command | What it does |
|---|---|
| `record --out run.jsonl -- node app.js` | runs your app and writes down everything that comes in |
| `replay run.jsonl` | runs the same code against the recording and compares every response |
| `replay run.jsonl --code ../patched` | runs changed code against the recording and lists the responses that change |
| `inspect run.jsonl --at file.js:LINE --expr JS` | shows the local variables each time that line runs |
| `events run.jsonl --request N` | lists what happened, in order |

Add `--json` to `replay`, `inspect` or `events` when a script or a coding agent reads the output.

## How it works

![reqtape records requests, Postgres results, fetch responses, the clock and random values in order, then feeds them to the same or a patched app and compares the answers.](docs/how-it-works.png)

reqtape is loaded into your app with Node's `--import` option. It records HTTP requests, Postgres results, `fetch` responses, the time,
random values and timers, and the order in which they arrived. During a replay the app gets them back in that order. No port is opened and
no connection is made.

## What a replay tells you

| Exit code | Meaning |
|---|---|
| 0 | every response is the same |
| 1 | the code ran to the end and some responses changed; they are listed |
| 2 | the code asked for something that was not recorded, or used something reqtape does not support |
| 3 | wrong usage, or the app could not start |

If your fix changes a query, there is no recorded answer for it. reqtape stops and shows the query. It does not guess, and it does not
answer with old rows. Such a fix needs the real database.

## Tested on a real app

[Unleash](https://github.com/Unleash/unleash) 8.4.0 is an open source feature flag server. I recorded its start on an empty database, all
its migrations, and 72 API requests from 12 clients working at the same time. Then I stopped Postgres and replayed the recording.

- I made 5 recordings. In every one, all 73 responses came back the same with the database off.
- Some answers were given in a different order than recorded, 29 to 62 out of about 2,400 in each recording. The next section explains why.

The test suite also replays 300 requests, 25 at a time, and 60 requests that wait for a pool of 2 connections.

## Limits

- **The order inside your app is not recorded.** reqtape records when outside answers arrive, not how long your own code or a file read
  takes. When many requests wait for the same connection pool, another request can get a connection first. reqtape then gives answers in a
  slightly different order and prints how many. A race that depends on such a wait may not come back.
- One Node process, HTTP servers, the `pg` driver in JavaScript (also through knex), and global `fetch`.
- Not supported, and named when your app uses them: other databases, Redis, `http.request` clients (so also axios), WebSocket, child
  processes, worker threads, `pg` cursors, LISTEN/NOTIFY.
- Files are read from disk again, not recorded.
- Tested on macOS and Linux. Not tested on Windows. The cost of recording in production is not measured, so use it in development, in
  tests and in staging.

## Secrets

A recording holds real data. Values under names such as `password`, `token`, `authorization` and `cookie` are replaced and kept in
`run.jsonl.secrets`. Share the first file, never the second. **Everything else is in the recording as it was, customer data included**, so
look at it before you share it.

## Contributing

Bug reports with a small app that does not replay are the most useful thing you can send. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE)
