# 鉅亨網 news relay (Cloudflare Worker)

鉅亨網's per-stock news feed only answers browser requests from its own sites, so the News tab reads it through this Worker. Free plan is plenty (100,000 requests/day); answers are cached 10 minutes.

## Deploy (about 3 minutes, no install)

1. Sign up / log in at https://dash.cloudflare.com (free).
2. **Workers & Pages** → **Create** → **Create Worker** (Hello World template) → name it e.g. `cnyes-news` → **Deploy**.
3. **Edit code** → replace everything with [`cnyes-news.js`](cnyes-news.js) → **Deploy**.
4. Copy the URL, e.g. `https://cnyes-news.<you>.workers.dev/`, and open `…/?code=2330` to check it returns JSON.
5. Put that URL in `NEWS_RELAY` in `index.html` (or send it to Claude).

With `NEWS_RELAY` empty, or if the Worker is down, the News tab falls back to FinMind.

## Auto-deploy from GitHub

`.github/workflows/worker.yml` runs `wrangler deploy` (config in `wrangler.toml`) on every push to `main` that touches `worker/`. One-time setup:

1. Cloudflare → **My Profile → API Tokens → Create Token** → template **Edit Cloudflare Workers** → create, copy the token.
2. Cloudflare → **Workers & Pages** overview → copy **Account ID** (right sidebar).
3. GitHub repo → **Settings → Secrets and variables → Actions → New repository secret**: `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.
4. GitHub → **Actions → Deploy Cloudflare Worker → Run workflow**.

## ETF holdings (`?etf=0056`)

The Financials tab shows an ETF's full holdings (MoneyDJ 全部持股 page, relayed because it has no CORS). Redeploying the Worker code above adds the route.

Optional, for share changes vs the previous date across all your devices: **Workers & Pages → KV → Create namespace** (e.g. `etf-history`), then uncomment the `[[kv_namespaces]]` block in `wrangler.toml` with that namespace's id (binding `ETF_KV`) and push. (Bindings added in the dashboard are replaced on the next auto-deploy.) Without it, the page still compares against the last different date this browser has seen.
