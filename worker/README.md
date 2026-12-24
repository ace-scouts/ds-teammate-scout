# ds-scout-proxy Worker

CORS proxy + shared edge cache for public ds-rating data
(game logs 7d, profiles 6h, games lists 1h, search 10m;
sc2arcade lobby feed never cached; failures never cached;
stale-while-revalidate). Only public data, no user data.

## Deploy (needs Cloudflare login for ace62@muse.ai)

```sh
npx wrangler deploy worker/ds-scout-proxy.js \
  --name ds-scout-proxy --compatibility-date 2026-12-23
```

No KV/paid resources needed: uses the Cache API (`caches.default`).
Verify: request a player profile twice through
`https://ds-scout-proxy.ace-scouts.workers.dev/?url=<encoded>`;
second response should carry `X-Scout-Cache: hit`.
