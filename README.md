# reqtape

**Record a running Node app. Replay the bug exactly, with the database and network off.**

A race condition that shows up once in a hundred runs is hard to fix, for you and for your coding agent: there is nothing to run again.
reqtape records what came into the process (requests, Postgres results, `fetch` responses, time, random values, timers and the order they
finished in) and plays it back to the same code.

    reqtape record --out run.jsonl -- node server.js     # use the app until the bug happens, then Ctrl-C
    reqtape replay run.jsonl                             # SAME: 3 responses compared, 0 different
    reqtape inspect run.jsonl --at server.js:24 --expr row.discount
    reqtape replay run.jsonl --code ../patched           # which responses does the fix change?

`inspect` shows the local variables each time a line runs, without changing the app. Every command takes `--json`.

## What a replay tells you

| Exit code | |
|---|---|
| 0 | every response is the same |
| 1 | the code ran to the end and some responses changed; they are listed |
| 2 | the code asked for something that was not recorded, or used an unsupported effect |

If your fix changes a query, there is no recorded answer for it. reqtape stops and shows the query; it does not guess. Such a fix needs
the real database.

## Limits

- One Node process, Node 22.15 or newer, HTTP servers, the `pg` driver in JavaScript, global `fetch`.
- Not supported, and reported when used: other databases, Redis, `http.request` clients (so also axios), WebSocket, child processes,
  worker threads, `pg` cursors and LISTEN/NOTIFY.
- Files are read from disk again, not recorded.
- Tested on macOS with small apps. Not tested on large apps, on Windows, or for its cost in production.

## Secrets

Values under names such as `password`, `token`, `authorization` and `cookie` are replaced in the recording and kept in
`run.jsonl.secrets`. Share the first file, not the second. Everything else, customer data included, is in the recording as it was.

## Develop

    npm ci && npm test      # starts its own Postgres; set PG_BIN if it is not from Homebrew
