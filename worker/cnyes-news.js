// Cloudflare Worker: relays 鉅亨網 (cnyes) per-stock news to the stock-analyst page.
// 鉅亨網 only lets its own sites read this feed from a browser, so the page asks this Worker instead.
// Only the one feed is relayed (no open proxy), and answers are cached at the edge for 10 minutes.
//   GET https://<your-worker>.workers.dev/?code=2330&page=1
//   -> { total, page, last, items: [{ id, title, at, cat }] }   (at = unix seconds)
// It also relays TWSE's live quote (the 個股即時報價 feed), which likewise blocks other sites:
//   GET https://<your-worker>.workers.dev/?quote=0056
//   -> { code, name, price, prev, open, high, low, date, time, at }   (price = last trade, or best bid before the first trade)
const FEED = "https://api.cnyes.com/media/api/v1/newslist/TWS:{code}:STOCK/symbolNews";
const MIS = "https://mis.twse.com.tw/stock/api/getStockInfo.jsp";
const CORS = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, OPTIONS" };

export default {
  async fetch(req, env, ctx) {
    if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
    const u0 = new URL(req.url);
    if (u0.searchParams.has("quote")) return quote((u0.searchParams.get("quote") || "").toUpperCase());
    const u = u0, code = (u.searchParams.get("code") || "").toUpperCase(), page = Math.max(1, Math.min(50, +u.searchParams.get("page") || 1));
    if (!/^[0-9A-Z]{4,6}$/.test(code)) return json({ error: "bad code" }, 400);

    const cache = typeof caches !== "undefined" ? caches.default : null, key = new Request(u.origin + "/?code=" + code + "&page=" + page);
    const hit = cache && await cache.match(key);
    if (hit) return hit;

    const r = await fetch(FEED.replace("{code}", code) + "?limit=30&page=" + page, { headers: { "user-agent": "Mozilla/5.0", origin: "https://www.cnyes.com" } });
    if (!r.ok) return json({ error: "cnyes HTTP " + r.status }, 502);
    const it = (await r.json()).items || {};
    const res = json({
      total: it.total || 0, page: it.current_page || page, last: it.last_page || page,
      items: (it.data || []).map(x => ({ id: x.newsId, title: x.title, at: x.publishAt, cat: x.categoryName || "" }))
    }, 200, { "cache-control": "public, max-age=600" });
    if (cache && ctx) ctx.waitUntil(cache.put(key, res.clone()));
    return res;
  }
};

function json(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", ...CORS, ...extra } });
}

// listed (tse) and OTC (otc) are separate markets; ask both and keep whichever knows the code
async function quote(code) {
  if (!/^[0-9A-Z]{4,6}$/.test(code)) return json({ error: "bad code" }, 400);
  const r = await fetch(MIS + "?json=1&delay=0&ex_ch=" + encodeURIComponent("tse_" + code + ".tw|otc_" + code + ".tw") + "&_=" + Date.now(),
    { headers: { "user-agent": "Mozilla/5.0", referer: "https://mis.twse.com.tw/stock/fibest.jsp?stock=" + code } });
  if (!r.ok) return json({ error: "twse HTTP " + r.status }, 502);
  const x = ((await r.json()).msgArray || []).find(m => m.c === code);
  if (!x) return json({ error: "no quote for " + code }, 404);
  const n = v => { const f = parseFloat(v); return isFinite(f) && f > 0 ? f : null; };
  const bid = n(String(x.b || "").split("_")[0]), ask = n(String(x.a || "").split("_")[0]);
  return json({
    code, name: x.n || "", price: n(x.z) ?? bid ?? ask, prev: n(x.y), open: n(x.o), high: n(x.h), low: n(x.l),
    date: x.d ? x.d.slice(0, 4) + "-" + x.d.slice(4, 6) + "-" + x.d.slice(6, 8) : null, time: x.t || null, at: +x.tlong || null
  }, 200, { "cache-control": "public, max-age=15" });
}
