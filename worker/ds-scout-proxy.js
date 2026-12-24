// ds-scout-proxy: CORS proxy + shared edge cache for public
// ds-rating data only. No user data ever passes through: the
// client sends ?url=<public ds-rating/sc2arcade URL>.
// TTLs by data type: game logs are immutable (7d), profiles
// change slowly (6h), games lists faster (1h), search 10m.
// Lobby feed is never cached (countdown freshness).
// Failures are never cached as negatives: only HTTP 200 stored.
// Stale-while-revalidate: stale copy served instantly while a
// background refresh updates the cache.
const ALLOWED_HOSTS = new Set(["ds-rating.com", "sc2arcade.com"]);

function ttlSeconds(url) {
  if (url.hostname === "sc2arcade.com") return 0; // live feed
  const path = url.pathname;
  if (/^\/game\/\d+/.test(path)) return 7 * 24 * 3600;
  if (/^\/player\/\d+\/games/.test(path)) return 3600;
  if (/^\/player\/\d+/.test(path)) return 6 * 3600;
  if (path.startsWith("/search")) return 600;
  return 300;
}

async function handleRequest(request, ctx, deps = {}) {
  const fetchFn = deps.fetch || fetch;
  const cache = deps.cache ||
    (typeof caches !== "undefined" ? caches.default : null);
  const reqUrl = new URL(request.url);
  const target = reqUrl.searchParams.get("url");
  if (!target) return new Response("missing url", { status: 400 });
  let url;
  try { url = new URL(target); } catch {
    return new Response("bad url", { status: 400 });
  }
  if (!ALLOWED_HOSTS.has(url.hostname) || url.protocol !== "https:") {
    return new Response("forbidden host", { status: 403 });
  }
  const ttl = ttlSeconds(url);
  const cacheKey = new Request(url.toString(), { method: "GET" });
  const cors = (resp) => {
    const out = new Response(resp.body, resp);
    out.headers.set("Access-Control-Allow-Origin", "*");
    return out;
  };
  const fetchAndStore = async () => {
    const resp = await fetchFn(url.toString(), {
      headers: { "User-Agent": "ds-teammate-scout proxy" },
    });
    if (resp.status === 200 && ttl > 0 && cache) {
      const stored = new Response(resp.clone().body, resp);
      stored.headers.set("Cache-Control",
        `public, max-age=${ttl}, stale-while-revalidate=${ttl}`);
      stored.headers.set("X-Scout-Cached-At",
        String(Math.floor(Date.now() / 1000)));
      await cache.put(cacheKey, stored);
    }
    return resp;
  };
  if (ttl > 0 && cache) {
    const hit = await cache.match(cacheKey);
    if (hit) {
      const cachedAt = Number(hit.headers.get("X-Scout-Cached-At") || 0);
      const age = Math.floor(Date.now() / 1000) - cachedAt;
      if (age > ttl && ctx && ctx.waitUntil) {
        ctx.waitUntil(fetchAndStore().catch(() => {}));
      }
      const out = cors(hit);
      out.headers.set("X-Scout-Cache", age > ttl ? "stale" : "hit");
      return out;
    }
  }
  const resp = await fetchAndStore();
  const out = cors(resp);
  out.headers.set("X-Scout-Cache", ttl > 0 ? "miss" : "bypass");
  return out;
}

if (typeof addEventListener !== "undefined") {
  addEventListener("fetch", (event) => {
    event.respondWith(handleRequest(event.request, event));
  });
}
if (typeof module !== "undefined") {
  module.exports = { handleRequest, ttlSeconds, ALLOWED_HOSTS };
}
