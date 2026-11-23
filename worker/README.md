# 鉅亨網 news relay (Cloudflare Worker)

鉅亨網's per-stock news feed only answers browser requests from its own sites, so the News tab reads it through this Worker. Free plan is plenty (100,000 requests/day); answers are cached 10 minutes.

## Deploy (about 3 minutes, no install)

1. Sign up / log in at https://dash.cloudflare.com (free).
2. **Workers & Pages** → **Create** → **Create Worker** (Hello World template) → name it e.g. `cnyes-news` → **Deploy**.
3. **Edit code** → replace everything with [`cnyes-news.js`](cnyes-news.js) → **Deploy**.
4. Copy the URL, e.g. `https://cnyes-news.<you>.workers.dev/`, and open `…/?code=2330` to check it returns JSON.
5. Put that URL in `NEWS_RELAY` in `index.html` (or send it to Claude).

With `NEWS_RELAY` empty, or if the Worker is down, the News tab falls back to FinMind.

## ETF holdings (`?etf=0056`)

The Financials tab shows an ETF's full holdings (MoneyDJ 全部持股 page, relayed because it has no CORS). Redeploying the Worker code above adds the route.

Optional, for share changes vs the previous date across all your devices: **Workers & Pages → KV → Create namespace** (e.g. `etf-history`), then in the Worker **Settings → Bindings → Add → KV namespace**, variable name `ETF_KV`, pick that namespace, **Deploy**. Without it, the page still compares against the last different date this browser has seen.
