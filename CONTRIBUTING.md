# Contributing

```sh
npm ci && npm test
```

The tests start their own temporary Postgres. Homebrew's Postgres is found automatically. Anywhere else, set `PG_BIN` to the folder that
holds `initdb` and `pg_ctl`, for example `PG_BIN=/usr/lib/postgresql/16/bin npm test`.

- **An app does not replay:** open an issue with the last lines of `reqtape replay` and, if you can, a small app that shows it. Do not
  attach a recording that holds real data.
- **A code change:** add a test that fails without it.
- **A new driver or client:** what it cannot replay must be reported by name. A replay must never answer with a guess.

| File | Job |
|---|---|
| `src/engine.js` | the recorder, the replayer and the order of events |
| `src/http.js`, `src/pg.js`, `src/ambient.js` | HTTP servers, Postgres, and `fetch`, time, random values and timers |
| `src/secrets.js` | hides secrets in the recording |
| `src/inspect.js` | reads variables through Node's debugger |
