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
// And an ETF's audited yearly financial reports (基金財務報告書 on TWSE's 電子資料查詢作業, doc.twse.com.tw):
//   GET https://<your-worker>.workers.dev/?etfrep=0056
//   -> { code, issuer, items: [{ y, file }] }   (y = year the report covers; file = annual (Q4) report file name)
//   GET https://<your-worker>.workers.dev/?etfpdf=2025_04_A00005_D95.pdf  -> 302 to that report's PDF
//   add &raw=1 to get the PDF bytes themselves (with CORS), so the page can read the report
// And FactSet analyst EPS estimates per stock (鉅亨網 預估 page, no CORS), up to 20 codes:
//   GET https://<your-worker>.workers.dev/?est=2330,2454
//   -> { at, items: { "2330": [{ y, med, up, down, n, d }] } }   (y = financial year, med = median EPS,
//   up / down = analysts who raised / cut their estimate recently, n = analysts, d = date of the latest estimate)
const FEED = "https://api.cnyes.com/media/api/v1/newslist/TWS:{code}:STOCK/symbolNews";
const MIS = "https://mis.twse.com.tw/stock/api/getStockInfo.jsp";
const FC = "https://www.fundclear.com.tw/api/etf/dividend/query-dividend";
const FCP = "https://www.fundclear.com.tw/api/etf/product/query";
const DOC = "https://doc.twse.com.tw/server-java/t57sb01";
const MDJ = "https://www.moneydj.com/ETF/X/Basic/Basic0007B.xdjhtm?etfId={code}.TW";
const EST = "https://marketinfo.api.cnyes.com/mi/api/v1/financialIndicator/estimateProfit/TWS:{code}:STOCK?type=eps";
const CORS = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, OPTIONS" };

export default {
  async fetch(req, env, ctx) {
    if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
    const u0 = new URL(req.url);
    if (u0.searchParams.has("quote")) return quote((u0.searchParams.get("quote") || "").toUpperCase());
    if (u0.searchParams.has("est")) return est(u0.searchParams.get("est") || "", ctx, u0.origin);
    if (u0.searchParams.has("etfrep")) return etfRep((u0.searchParams.get("etfrep") || "").toUpperCase(), ctx, u0.origin);
    if (u0.searchParams.has("etfpdf")) return etfPdf(u0.searchParams.get("etfpdf") || "", u0.searchParams.has("raw"), ctx, u0.origin);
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
async function est(list, ctx, origin) {
  const codes = [...new Set(list.toUpperCase().split(",").map(c => c.trim()).filter(c => /^[0-9]{4,6}[A-Z]?$/.test(c)))].slice(0, 20).sort();
  if (!codes.length) return json({ error: "bad code" }, 400);
  const cache = typeof caches !== "undefined" ? caches.default : null, key = new Request(origin + "/?est=" + codes.join(","));
  const hit = cache && await cache.match(key);
  if (hit) return hit;
  const items = {};
  await Promise.all(codes.map(async c => {
    try {
      const r = await fetch(EST.replace("{code}", c), { headers: { "user-agent": "Mozilla/5.0", origin: "https://www.cnyes.com", referer: "https://www.cnyes.com/" } });
      if (!r.ok) return;
      const j = await r.json();
      items[c] = (j.data || []).map(x => ({ y: x.financialYear, med: x.feMedian, up: x.feUp || 0, down: x.feDown || 0, n: x.numEst || 0, d: x.rateDate || "" }))
        .sort((a, b) => a.y - b.y);
    } catch (e) { /* skip this code */ }
  }));
  const res = json({ at: new Date().toISOString(), items }, 200, { "cache-control": "public, max-age=21600" });
  if (cache && ctx && Object.keys(items).length) ctx.waitUntil(cache.put(key, res.clone()));
  return res;
}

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

// issuer code (A00005 = 元大投信) from the prospectus file name TDCC lists for the ETF, then the issuer's fund-report list
// on doc.twse.com.tw for the latest year that has one; a fund keeps its file id (D95 = 0056) every year,
// so earlier years' annual reports are YYYY_04_<issuer>_<id>.<ext>
async function etfRep(code, ctx, origin) {
  if (!/^[0-9]{4,6}[A-Z]?$/.test(code)) return json({ error: "bad code" }, 400);
  const cache = typeof caches !== "undefined" ? caches.default : null, key = new Request(origin + "/?etfrep=" + code);
  const hit = cache && await cache.match(key);
  if (hit) return hit;
  const pr = await fetch(FCP, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json", "user-agent": "Mozilla/5.0", origin: "https://www.fundclear.com.tw", referer: "https://www.fundclear.com.tw/etf/product" },
    body: JSON.stringify({ _pageSize: 10, _pageNum: 1, column: "", asc: true, searchName: code, etfType: "", etfStatus: "",
      etfCate: ["國內成分股ETF", "國外成分股ETF", "債券及固定收益ETF", "原型期貨ETF", "槓桿型及反向型ETF", "槓桿型及反向型期貨ETF", "多資產ETF"],
      minAmount: "0", maxAmount: "999999", minClosingPrice: "0", maxClosingPrice: "9999", listingDateStart: "", listingDateEnd: "", minBeneficiary: "", maxBeneficiary: "" })
  });
  if (!pr.ok) return json({ error: "fundclear HTTP " + pr.status }, 502);
  const p = ((await pr.json()).list || []).find(x => x.stockNo === code);
  const im = p && String(p.detail3 || "").match(/_(A\d{5})_/);
  if (!im) return json({ error: "no issuer for " + code }, 404);
  const issuer = im[1], y0 = new Date().getFullYear();
  let id = null, ext = "pdf", last = null;
  for (const y of [y0 - 1, y0]) {
    const r = await fetch(DOC + "?step=1&colorchg=1&co_id=" + issuer + "&year=" + (y - 1911) + "&mtype=D", { headers: { "user-agent": "Mozilla/5.0" } });
    if (!r.ok) return json({ error: "twse doc HTTP " + r.status }, 502);
    const h = new TextDecoder("latin1").decode(await r.arrayBuffer());
    const rows = h.split(/<tr[\s>]/i).filter(row => new RegExp(">\\s*" + code + "\\s*<").test(row));
    for (const row of rows) {
      const m = row.match(/(\d{4})_(\d{2})_A\d{5}_(D\d+)\.(pdf|zip)/i);
      if (m) { id = m[3]; ext = m[4].toLowerCase(); if (m[2] === "04") last = +m[1]; else if (!last) last = null; }
    }
    if (id && last) break;
    if (/\xac\x64\xb8\xdf\xb9\x4c\xb6\x71/.test(h)) break;   // big5 查詢過量 (rate limited)
  }
  if (!id) return json({ error: "no fund reports for " + code }, 404);
  const top = last || y0 - 2, items = [];
  for (let y = top; y > top - 5; y--) items.push({ y, file: y + "_04_" + issuer + "_" + id + "." + ext });
  const res = json({ code, issuer, items }, 200, { "cache-control": "public, max-age=604800" });
  if (cache && ctx) ctx.waitUntil(cache.put(key, res.clone()));
  return res;
}

// doc.twse.com.tw hands out a fresh copy at /pdf/<name>_<date>_<time>.pdf; send the browser straight there
async function etfPdf(file, raw, ctx, origin) {
  const m = file.match(/^(\d{4}_\d{2}_(A\d{5})_D\d+\.(?:pdf|zip))$/i);
  if (!m) return json({ error: "bad file" }, 400);
  const cache = raw && typeof caches !== "undefined" ? caches.default : null, key = new Request(origin + "/?etfpdf=" + m[1] + "&raw=1");
  const hit = cache && await cache.match(key);
  if (hit) return hit;
  const r = await fetch(DOC + "?step=9&colorchg=1&kind=D&co_id=" + m[2] + "&filename=" + m[1], { headers: { "user-agent": "Mozilla/5.0" } });
  const h = new TextDecoder("latin1").decode(await r.arrayBuffer()), lm = h.match(/href='(\/pdf\/[^']+)'/);
  if (raw) {
    if (!lm) return json({ error: "no report " + m[1] }, 404);
    // one connection from Cloudflare to doc.twse.com.tw runs at ~20 KB/s, so pull the file as parallel byte ranges
    const url = "https://doc.twse.com.tw" + lm[1], H = { "user-agent": "Mozilla/5.0", "accept-encoding": "identity", referer: DOC };
    const probe = await fetch(url, { headers: { ...H, range: "bytes=0-0" } });
    const total = +(String(probe.headers.get("content-range") || "").split("/")[1] || 0);
    if (probe.status !== 206 || !total) {
      // server ignored the range: fall back to streaming the whole file
      if (!probe.ok) return json({ error: "twse pdf HTTP " + probe.status }, 502);
      const res = new Response(probe.body, { headers: { "content-type": "application/pdf", "x-ranges": "no", ...CORS } });
      return res;
    }
    try { await probe.arrayBuffer(); } catch (e) {}
    const N = Math.min(16, Math.max(1, Math.ceil(total / 300000))), step = Math.ceil(total / N);
    let parts;
    try {
      parts = await Promise.all(Array.from({ length: N }, async (_, i) => {
        const a = i * step, b = Math.min(total, a + step) - 1;
        for (let k = 0; k < 2; k++) {
          const r = await fetch(url, { headers: { ...H, range: "bytes=" + a + "-" + b } });
          if (r.status === 206) { const buf = new Uint8Array(await r.arrayBuffer()); if (buf.length === b - a + 1) return buf; }
        }
        throw new Error("range " + a + "-" + b);
      }));
    } catch (e) { return json({ error: "twse pdf " + e.message }, 502); }
    const body = new Uint8Array(total); parts.forEach((x, i) => body.set(x, i * step));
    const res = new Response(body, { headers: { "content-type": "application/pdf", "cache-control": "public, max-age=2592000", ...CORS } });
    if (cache && ctx) ctx.waitUntil(cache.put(key, res.clone()));
    return res;
  }
  if (!lm) return new Response(null, { status: 302, headers: { location: DOC + "?step=1&colorchg=1&co_id=" + m[2] + "&year=" + (+file.slice(0, 4) - 1911) + "&mtype=D", ...CORS } });
  return new Response(null, { status: 302, headers: { location: "https://doc.twse.com.tw" + lm[1], ...CORS } });
}
