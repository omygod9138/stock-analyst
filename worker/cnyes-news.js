// Cloudflare Worker: relays 鉅亨網 (cnyes) per-stock news to the stock-analyst page.
// 鉅亨網 only lets its own sites read this feed from a browser, so the page asks this Worker instead.
// Only the one feed is relayed (no open proxy), and answers are cached at the edge for 10 minutes.
//   GET https://<your-worker>.workers.dev/?code=2330&page=1
//   -> { total, page, last, items: [{ id, title, at, cat }] }   (at = unix seconds)
// It also relays TWSE's live quote (the 個股即時報價 feed), which likewise blocks other sites:
//   GET https://<your-worker>.workers.dev/?quote=0056
//   -> { code, name, price, prev, open, high, low, date, time, at }   (price = last trade, or best bid before the first trade)
// And an ETF's full holdings (MoneyDJ 全部持股 page, which has no CORS):
//   GET https://<your-worker>.workers.dev/?etf=0056
//   -> { code, date, items: [{ n, c, w, sh }], prev: { date, items } | null }   (w = weight %, sh = shares held, c = stock code or "")
//   prev = the previous trading date's holdings, kept in the optional KV namespace bound as ETF_KV (see README).
// And where an ETF's payouts came from (TDCC 基金資訊觀測站 ETF 配息資訊, no CORS), 2020 on:
//   GET https://<your-worker>.workers.dev/?etfdiv=0056
//   -> { code, items: [{ ex, amt, div, int, eq, cg, oth }] }   (ex = YYYY-MM-DD ex-dividend day, amt = NT$ per unit as announced,
//   div/int/eq/cg/oth = % from dividend income / interest / 收益平準金 / realized capital gains / other; all 0 = not disclosed)
const FEED = "https://api.cnyes.com/media/api/v1/newslist/TWS:{code}:STOCK/symbolNews";
const MIS = "https://mis.twse.com.tw/stock/api/getStockInfo.jsp";
const FC = "https://www.fundclear.com.tw/api/etf/dividend/query-dividend";
const MDJ = "https://www.moneydj.com/ETF/X/Basic/Basic0007B.xdjhtm?etfId={code}.TW";
const CORS = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, OPTIONS" };

export default {
  async fetch(req, env, ctx) {
    if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
    const u0 = new URL(req.url);
    if (u0.searchParams.has("quote")) return quote((u0.searchParams.get("quote") || "").toUpperCase());
    if (u0.searchParams.has("etfdiv")) return etfDiv((u0.searchParams.get("etfdiv") || "").toUpperCase(), ctx, u0.origin);
    if (u0.searchParams.has("etf")) return etf((u0.searchParams.get("etf") || "").toUpperCase(), env, ctx, u0.origin);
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

// MoneyDJ's all-holdings table: <td class="col05">name(code.TW)</td><td class="col06">weight</td><td class="col07">shares</td>
async function etf(code, env, ctx, origin) {
  if (!/^[0-9]{4,6}[A-Z]?$/.test(code)) return json({ error: "bad code" }, 400);
  const cache = typeof caches !== "undefined" ? caches.default : null, key = new Request(origin + "/?etf=" + code);
  const hit = cache && await cache.match(key);
  if (hit) return hit;

  const r = await fetch(MDJ.replace("{code}", code), { headers: { "user-agent": "Mozilla/5.0", "accept-language": "zh-TW" } });
  if (!r.ok) return json({ error: "moneydj HTTP " + r.status }, 502);
  const h = await r.text(), dm = h.match(/資料日期：(\d{4})\/(\d{2})\/(\d{2})/);
  const strip = x => x.replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&nbsp;/g, " ").trim();
  const items = [...h.matchAll(/<td class="col05">([\s\S]*?)<\/td>\s*<td class="col06">([\s\S]*?)<\/td>\s*<td class="col07">([\s\S]*?)<\/td>/g)].map(m => {
    const full = strip(m[1]), sm = full.match(/^(.*)\(([0-9A-Z]{4,6})\.TWO?\)$/), sh = parseFloat(strip(m[3]).replace(/,/g, ""));
    return { n: sm ? sm[1].trim() : full, c: sm ? sm[2] : "", w: parseFloat(strip(m[2])) || 0, sh: isFinite(sh) ? sh : null };
  });
  if (!dm || !items.length) return json({ error: "no holdings for " + code }, 404);
  const date = dm[1] + "-" + dm[2] + "-" + dm[3];

  // history: keep the latest two distinct dates per ETF in KV (if bound)
  let prev = null;
  if (env && env.ETF_KV) {
    try {
      const st = JSON.parse(await env.ETF_KV.get("h:" + code) || "null") || {};
      if (st.cur && st.cur.date < date) { prev = st.cur; await env.ETF_KV.put("h:" + code, JSON.stringify({ cur: { date, items }, prev })); }
      else if (st.cur && st.cur.date === date) prev = st.prev || null;
      else if (!st.cur) await env.ETF_KV.put("h:" + code, JSON.stringify({ cur: { date, items }, prev: null }));
    } catch (e) { /* KV hiccup: answer without history */ }
  }
  const res = json({ code, date, items, prev, kv: !!(env && env.ETF_KV) }, 200, { "cache-control": "public, max-age=1800" });
  if (cache && ctx) ctx.waitUntil(cache.put(key, res.clone()));
  return res;
}

// TDCC's ETF payout list (the 配息資訊 search on fundclear.com.tw/etf/dividend): one POST, every payout since 2020
async function etfDiv(code, ctx, origin) {
  if (!/^[0-9]{4,6}[A-Z]?$/.test(code)) return json({ error: "bad code" }, 400);
  const cache = typeof caches !== "undefined" ? caches.default : null, key = new Request(origin + "/?etfdiv=" + code);
  const hit = cache && await cache.match(key);
  if (hit) return hit;
  const today = new Date().toISOString().slice(0, 10).replace(/-/g, "/");
  const r = await fetch(FC, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json", "user-agent": "Mozilla/5.0", origin: "https://www.fundclear.com.tw", referer: "https://www.fundclear.com.tw/etf/dividend" },
    body: JSON.stringify({ _pageNum: 1, _pageSize: 200, column: "", asc: true, etfType: "", searchName: code, exDividendDateStart: "2020/01/01", exDividendDateEnd: today, payDateStart: "", payDateEnd: "" })
  });
  if (!r.ok) return json({ error: "fundclear HTTP " + r.status }, 502);
  let j; try { j = await r.json(); } catch (e) { return json({ error: "fundclear bad answer" }, 502); }
  const n = v => { const f = parseFloat(v); return isFinite(f) ? f : 0; };
  const items = (j.list || []).filter(x => x.stockNo === code && /^\d{8}$/.test(x.exDivDate || "")).map(x => ({
    ex: x.exDivDate.slice(0, 4) + "-" + x.exDivDate.slice(4, 6) + "-" + x.exDivDate.slice(6, 8), amt: n(x.disAmount),
    div: n(x.divDet1), int: n(x.divDet2), eq: n(x.divDet3), cg: n(x.divDet4), oth: n(x.divDet5)
  })).sort((a, b) => a.ex < b.ex ? -1 : 1);
  const res = json({ code, items }, 200, { "cache-control": "public, max-age=21600" });
  if (cache && ctx) ctx.waitUntil(cache.put(key, res.clone()));
  return res;
}
