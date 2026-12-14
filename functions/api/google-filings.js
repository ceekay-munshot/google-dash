/**
 * Cloudflare Pages Function — Google / Alphabet Filing Anchor
 * Route: GET /api/google-filings
 *
 * Pipeline (no external AI, no SEC JSON API):
 *   1. Firecrawl scrapes Alphabet's EDGAR 8-K index page
 *   2. Extracts latest exhibit 99.1 URL from scraped content
 *   3. Firecrawl scrapes the press release
 *   4. Regex extracts KPIs — zero AI dependency, always works if page loads
 */

// Firecrawl key is read from the Pages env (secret) at request time — never hardcoded.

// Saved-copy cache (Cloudflare KV, HISTORY_KV). Both the panel and the MCP read
// this copy; a live Firecrawl scrape only happens on a cold cache, a stale-cache
// background refresh, or an authorized ?refresh=<HISTORY_CAPTURE_SECRET>.
const KV_KEY       = 'filings:v1';
const FRESH_TTL_MS = 20 * 60 * 60 * 1000;      // 20h — serve silently
const STALE_TTL_MS = 7 * 24 * 60 * 60 * 1000;  // 7d  — serve stale + background refresh
const KV_TTL_SEC   = 14 * 24 * 60 * 60;        // 14d — KV expiry ceiling

const CORS = {
  'Access-Control-Allow-Origin':  '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: CORS });
}

export async function onRequestGet(ctx) {
  const { request, env, waitUntil } = ctx || {};
  const url = request ? new URL(request.url) : null;

  // CapEx view: SEC EDGAR only — no Firecrawl, no cache needed.
  if (url && url.searchParams.get('view') === 'capex') {
    return handleCapEx();
  }

  const kv            = env?.HISTORY_KV || null;
  const now           = Date.now();
  const cachedOnly    = url && (url.searchParams.get('cached') === '1' || url.searchParams.get('nofetch') === '1');
  const refreshKey    = url ? url.searchParams.get('refresh') : null;
  const captureSecret = env?.HISTORY_CAPTURE_SECRET || null;
  const forceRefresh  = refreshKey != null && captureSecret != null && refreshKey === captureSecret;

  // Load the saved copy.
  let cached = null;
  if (kv) {
    try { cached = await kv.get(KV_KEY, 'json'); } catch (_) { /* non-fatal */ }
  }
  const age     = cached && typeof cached.ts === 'number' ? (now - cached.ts) : Infinity;
  const isFresh = cached && age < FRESH_TTL_MS;
  const isStale = cached && age >= FRESH_TTL_MS && age < STALE_TTL_MS;

  // Read-only mode (MCP): return the saved copy, NEVER scrape.
  if (cachedOnly) {
    if (cached?.payload) {
      return jsonOk({ ...cached.payload, fromCache: true, stale: !isFresh,
                      cacheAge: Math.round(age / 60000) + 'm' });
    }
    return jsonOk({ success: false, error: 'no_cached_filing', fromCache: true,
                    note: 'No saved filing snapshot yet — call once without ?cached=1 to populate it.' });
  }

  // Fresh saved copy: serve silently.
  if (isFresh && !forceRefresh) {
    return jsonOk({ ...cached.payload, fromCache: true, stale: false,
                    cacheAge: Math.round(age / 60000) + 'm' });
  }

  // Stale saved copy: serve immediately, refresh in the background.
  if (isStale && !forceRefresh) {
    if (waitUntil && env?.FIRECRAWL_API_KEY) waitUntil(refreshFilings(env, kv));
    return jsonOk({ ...cached.payload, fromCache: true, stale: true,
                    cacheAge: Math.round(age / 60000) + 'm',
                    staleReason: 'Serving saved copy while a background refresh runs' });
  }

  // Cold cache or forced refresh: a live scrape is required.
  if (!env?.FIRECRAWL_API_KEY) {
    if (cached?.payload) {
      return jsonOk({ ...cached.payload, fromCache: true, stale: true,
                      staleReason: 'FIRECRAWL_API_KEY not configured — serving last saved copy' });
    }
    return jsonOk({ success: false, error: 'FIRECRAWL_API_KEY not configured' });
  }

  const fresh = await scrapeFilings(env);
  if (fresh.success && kv) {
    const put = kv.put(KV_KEY, JSON.stringify({ payload: fresh, ts: now }), { expirationTtl: KV_TTL_SEC }).catch(() => {});
    if (waitUntil) waitUntil(put); else await put;
  }
  // Prefer the last good saved copy over a hard error.
  if (!fresh.success && cached?.payload) {
    return jsonOk({ ...cached.payload, fromCache: true, stale: true,
                    staleReason: fresh.error || 'live scrape failed — serving last saved copy' });
  }
  return jsonOk({ ...fresh, fromCache: false });
}

/* Build a fresh filing payload: SEC discovery → Firecrawl scrape → regex KPIs. */
async function scrapeFilings(env) {
  try {
    const exhibitUrl = await findLatestExhibit();
    if (!exhibitUrl) throw new Error('Could not locate latest Alphabet 8-K exhibit on EDGAR');
    const md = await firecrawlScrape(env, exhibitUrl);
    if (!md) throw new Error('Firecrawl could not scrape exhibit: ' + exhibitUrl);
    const kpis = extractKPIs(md);
    if (!kpis.period) throw new Error('Could not parse filing period from document');
    return {
      success:   true,
      ...kpis,
      source:    exhibitUrl,
      fetchedAt: new Date().toISOString(),
      _debug: { mdLength: md.length, mdSnippet: md.slice(0, 600) },
    };
  } catch (err) {
    return { success: false, error: err.message };
  }
}

/* Background refresh: scrape and store, response ignored. */
async function refreshFilings(env, kv) {
  try {
    const fresh = await scrapeFilings(env);
    if (fresh.success && kv) {
      await kv.put(KV_KEY, JSON.stringify({ payload: fresh, ts: Date.now() }), { expirationTtl: KV_TTL_SEC });
    }
  } catch (_) { /* non-fatal */ }
}

/* ── Step 1: Find latest Alphabet earnings exhibit 99.1 URL ─────────
   Uses SEC EDGAR submissions JSON API (no scraping needed for discovery).
   Filters for 8-K filings with item 2.02 (Results of Operations) which
   is always the earnings release. Then constructs the exhibit URL from
   the accession number using Alphabet's consistent naming convention.
──────────────────────────────────────────────────────────────────── */
const SEC_UA = 'Tybourne-Capital-Dashboard/1.0 (research@tybourne.com)';

async function findLatestExhibit() {
  try {
    const resp = await fetch('https://data.sec.gov/submissions/CIK0001652044.json', {
      headers: { 'User-Agent': SEC_UA, 'Accept': 'application/json' }
    });
    if (!resp.ok) throw new Error('submissions HTTP ' + resp.status);
    const data = await resp.json();
    const recent = data?.filings?.recent;
    if (!recent) throw new Error('no recent filings');

    const forms = recent.form || [];
    const accns = recent.accessionNumber || [];
    const items = recent.items || [];
    const docs  = recent.primaryDocument || [];

    // Find the most recent 8-K with item 2.02 (Results of Operations = earnings)
    for (let i = 0; i < forms.length && i < 100; i++) {
      if (forms[i] !== '8-K') continue;
      const itemStr = items[i] || '';
      if (!itemStr.includes('2.02')) continue;

      // Found an earnings 8-K. Build the exhibit URL.
      const accnClean = accns[i].replace(/-/g, '');
      const base = 'https://www.sec.gov/Archives/edgar/data/1652044/' + accnClean + '/';

      // Check if primary doc is already the exhibit
      if (/exhibit99|ex99/i.test(docs[i])) {
        return base + docs[i];
      }

      // Alphabet's naming convention: googexhibit991q{N}{YYYY}.htm
      // Try to fetch the filing index JSON to find the exhibit
      try {
        const idxResp = await fetch(base + 'index.json', {
          headers: { 'User-Agent': SEC_UA, 'Accept': 'application/json' }
        });
        if (idxResp.ok) {
          const idxData = await idxResp.json();
          const idxItems = idxData?.directory?.item || [];
          for (const item of idxItems) {
            const name = item?.name || '';
            if (/exhibit99/i.test(name) && /\.htm/i.test(name)) {
              return base + name;
            }
          }
        }
      } catch (_) {}

      // Fallback: just use the primary document
      return base + docs[i];
    }
  } catch (_) {}

  // Final fallback: known Q4 2025 exhibit URL
  return 'https://www.sec.gov/Archives/edgar/data/1652044/000165204426000012/googexhibit991q42025.htm';
}

/* ── Step 2: Firecrawl scrape ──────────────────────────────────────── */
async function firecrawlScrape(env, url) {
  try {
    const key = env?.FIRECRAWL_API_KEY;
    if (!key) return null;
    const r = await fetch('https://api.firecrawl.dev/v2/scrape', {
      method: 'POST',
      headers: {
        'Content-Type':  'application/json',
        'Authorization': 'Bearer ' + key,
      },
      body: JSON.stringify({
        url,
        formats:         ['markdown'],
        onlyMainContent: true,
        timeout:         25000,
        maxAge:          0,   // v2 defaults to a 2-day cache; 0 keeps v1's always-fresh behaviour
      }),
    });
    const d = await r.json();
    return d?.success ? (d?.data?.markdown || '') : null;
  } catch (_) {
    return null;
  }
}

/* ── Step 3: Regex KPI extraction ─────────────────────────────────────
   Parses Alphabet press release markdown. No AI needed.
   Handles both "Q4 2025" and future quarters automatically.
──────────────────────────────────────────────────────────────────── */
function extractKPIs(text) {
  const kpis = {};

  // ── Filing period ──────────────────────────────────────────────
  // "Fourth Quarter and Fiscal Year 2025" → "Q4 2025"
  // "First Quarter 2026" → "Q1 2026"
  const quarterMap = { first:'Q1', second:'Q2', third:'Q3', fourth:'Q4' };
  const periodMatch = text.match(
    /(?:announces?\s+)?(?:fourth|third|second|first)\s+quarter[^2]*?(20\d\d)/i
  );
  if (periodMatch) {
    const qWord = periodMatch[0].match(/fourth|third|second|first/i)?.[0]?.toLowerCase();
    kpis.period = (quarterMap[qWord] || 'Q?') + ' ' + periodMatch[1];
  } else {
    // Try "Q4 2025" format directly
    const qMatch = text.match(/Q([1-4])\s*(20\d\d)/i);
    if (qMatch) kpis.period = 'Q' + qMatch[1] + ' ' + qMatch[2];
  }

  // ── Search & Other Revenue ─────────────────────────────────────
  // Firecrawl markdown table format:
  //   | Google Search & other | $ | 54,034 |  |  | $ | 63,073 |  |  |  |  |  |
  // We want the LAST large number in that row (the latest quarter).
  {
    const searchLine = text.match(/Google Search\s*(?:&|&amp;)\s*other[^\n]*/i);
    if (searchLine) {
      // Extract all 5-6 digit numbers from the table row
      const nums = [...searchLine[0].matchAll(/([\d]{2},[\d]{3})/g)].map(m => m[1]);
      if (nums.length) {
        const rawStr = nums[nums.length - 1]; // rightmost = latest quarter
        const num = parseInt(rawStr.replace(/,/g, ''));
        kpis.searchRevenue = num > 1000 ? '$' + (num / 1000).toFixed(1) + 'B' : '$' + num + 'M';
      }
    }
    // Prose fallback: "$XX.X billion" — but NOT YouTube/annual figures
    if (!kpis.searchRevenue) {
      const proseMatch = text.match(/Google Search\s*(?:&|&amp;)\s*other[^.]*?\$([\d.]+)\s*billion/i);
      if (proseMatch) kpis.searchRevenue = '$' + parseFloat(proseMatch[1]).toFixed(1) + 'B';
    }
  }

  // ── Search revenue YoY growth ──────────────────────────────────
  // "17% growth in Google Search & other" or "Google Search & other ... increased 17%"
  const searchGrowthMatch = text.match(
    /(\d+)%\s+(?:growth|increase|decline)\s+in\s+Google Search/i
  ) || text.match(
    /Google Search[^%\n]{0,200}(?:increased|grew|rose|declined|decreased)[^%\n]*?(\d+)\s*%/i
  ) || text.match(
    /Search & other[^%\n]{0,200}(?:increased|grew|rose|declined|decreased)[^%\n]*?(\d+)\s*%/i
  );
  if (searchGrowthMatch) {
    const pct = searchGrowthMatch[1] || searchGrowthMatch[2];
    const dir = /declin|decreas/i.test(searchGrowthMatch[0]) ? '-' : '+';
    kpis.searchRevenueGrowth = dir + pct + '%';
  }

  // ── Total Revenue ──────────────────────────────────────────────
  // Table: | Total revenues | $ | 96,469 |  |  | $ | 113,828 |  |  |  |  |  |
  {
    const totalLine = text.match(/Total revenues[^\n]*/i);
    if (totalLine) {
      const nums = [...totalLine[0].matchAll(/([\d]{2,3},[\d]{3})/g)].map(m => m[1]);
      if (nums.length) {
        const rawStr = nums[nums.length - 1];
        const num = parseInt(rawStr.replace(/,/g, ''));
        kpis.totalRevenue = num > 1000 ? '$' + (num / 1000).toFixed(1) + 'B' : '$' + num + 'M';
      }
    }
    // Prose fallback
    if (!kpis.totalRevenue) {
      const proseMatch = text.match(/(?:consolidated|total)\s+.*?revenues?\s+.*?\$([\d.]+)\s*billion/i);
      if (proseMatch) kpis.totalRevenue = '$' + parseFloat(proseMatch[1]).toFixed(1) + 'B';
    }
  }

  // ── Total revenue YoY growth ───────────────────────────────────
  const totalGrowthMatch = text.match(
    /(?:consolidated|total)[^\n]{0,80}revenues?[^\n]{0,50}(?:increased|grew|rose|declined)\s+(\d+)\s*%/i
  ) || text.match(
    /(?:revenues?|revenue)[^\n]{0,50}(?:increased|grew|rose|declined)\s+(\d+)\s*%/i
  );
  if (totalGrowthMatch) {
    const dir = totalGrowthMatch[0].match(/declin|decreas/i) ? '-' : '+';
    kpis.totalRevenueGrowth = dir + totalGrowthMatch[1] + '%';
  }

  // ── Paid clicks ────────────────────────────────────────────────
  const clicksMatch = text.match(
    /paid[- ]clicks?[^%\n]{0,100}?([+-]?\d+)\s*%/i
  ) || text.match(
    /paid[- ]clicks?[^%\n]{0,100}(?:increased|decreased|grew|declined)[^%\n]{0,50}(\d+)\s*%/i
  );
  if (clicksMatch) {
    const pctStr = clicksMatch[1];
    const isNeg = pctStr.startsWith('-') || /declin|decreas/i.test(clicksMatch[0]);
    kpis.paidClicksGrowth = (isNeg ? '-' : '+') + pctStr.replace(/[+-]/,'') + '%';
  }

  // ── CPC (cost-per-click) ───────────────────────────────────────
  const cpcMatch = text.match(
    /cost[- ]per[- ]click[^%\n]{0,100}?([+-]?\d+)\s*%/i
  ) || text.match(
    /CPC[^%\n]{0,100}?([+-]?\d+)\s*%/i
  );
  if (cpcMatch) {
    const pctStr = cpcMatch[1];
    const isNeg = pctStr.startsWith('-') || /declin|decreas/i.test(cpcMatch[0]);
    kpis.cpcGrowth = (isNeg ? '-' : '+') + pctStr.replace(/[+-]/,'') + '%';
  }

  return kpis;
}

function jsonOk(obj) {
  return new Response(JSON.stringify(obj), {
    status:  200,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...CORS },
  });
}


/* ═══════════════════════════════════════════════════════════════
   CapEx handler — SEC EDGAR companyconcept (per tag, per company)
   YTD-to-single-quarter decomposition for true quarterly CapEx
   Route: GET /api/google-filings?view=capex

   KEY: uses /api/xbrl/companyconcept/ instead of /companyfacts/.
   companyfacts returns ALL XBRL facts (10-50 MB per company) —
   too large for CF Pages' wall-clock limit. companyconcept returns
   only the specific tag (a few KB), so all 5 fetches finish fast.

   SEC cash-flow items (like CapEx) are cumulative YTD in 10-Q:
     Q1 10-Q  →  3-month value  (= single Q1)
     Q2 10-Q  →  6-month YTD    (Q2 alone = Q2_YTD − Q1_YTD)
     Q3 10-Q  →  9-month YTD    (Q3 alone = Q3_YTD − Q2_YTD)
     10-K     → 12-month FY     (Q4 alone = FY     − Q3_YTD)
═══════════════════════════════════════════════════════════════ */

const CX_UA = 'Tybourne-Capital-Dashboard/1.0 (research@tybourne.com)';
const CX_DEFAULT_TAG = 'PaymentsToAcquirePropertyPlantAndEquipment';
const CX_COMPANIES = [
  // Amazon switched to PaymentsToAcquireProductiveAssets after 2017
  { cik: '1018724',  ticker: 'AMZN', name: 'Amazon',    color: '#fb923c', tag: 'PaymentsToAcquireProductiveAssets' },
  { cik: '789019',   ticker: 'MSFT', name: 'Microsoft', color: '#60a5fa' },
  { cik: '1652044',  ticker: 'GOOG', name: 'Alphabet',  color: '#34d399' },
  { cik: '1326801',  ticker: 'META', name: 'Meta',       color: '#818cf8' },
  { cik: '1341439',  ticker: 'ORCL', name: 'Oracle',    color: '#f87171' },
];

/* Benchmark totals (all 5 companies stacked, $B) for deviation tracking */
const CX_BENCHMARK = {
  'Q3 2020':24,'Q4 2020':28,'Q1 2021':37,'Q2 2021':30,'Q3 2021':33,
  'Q4 2021':35,'Q1 2022':35,'Q2 2022':37,'Q3 2022':40,'Q4 2022':41,
  'Q1 2023':35,'Q2 2023':34,'Q3 2023':37,'Q4 2023':43,'Q1 2024':45,
  'Q2 2024':54,'Q3 2024':60,'Q4 2024':75,'Q1 2025':77,'Q2 2025':97,
  'Q3 2025':105,
};

function padCik(cik) { return String(cik).padStart(10, '0'); }

function endToCalQ(end) {
  const [y, m] = end.split('-').map(Number);
  return 'Q' + Math.ceil(m / 3) + ' ' + y;
}

function sortQLabels(labels) {
  return [...labels].sort((a, b) => {
    const ya = parseInt(a.split(' ')[1]), yb = parseInt(b.split(' ')[1]);
    return ya !== yb ? ya - yb : parseInt(a[1]) - parseInt(b[1]);
  });
}

/*
 * Fetch one company's CapEx via companyconcept (tag-specific, ~KB not MB).
 * URL: /api/xbrl/companyconcept/CIK{padded}/us-gaap/{tag}.json
 * Response: { units: { USD: [ {fy,fp,form,start,end,val,filed,...}, ... ] } }
 *
 * Decompose YTD → single-quarter, filtering out trailing/standalone entries
 * when multiple entries exist for the same (fy, fp) with different start dates.
 */
async function fetchCompanyCapEx(company) {
  const tag = company.tag || CX_DEFAULT_TAG;
  const url = 'https://data.sec.gov/api/xbrl/companyconcept/CIK' + padCik(company.cik) + '/us-gaap/' + tag + '.json';
  const math = [];
  try {
    const resp = await fetch(url, { headers: { 'User-Agent': CX_UA, 'Accept': 'application/json' } });
    if (!resp.ok) return { ticker: company.ticker, tag, quarters: {}, math, factCount: 0, error: 'HTTP ' + resp.status };
    const data = await resp.json();

    // companyconcept puts entries directly under units (not facts.us-gaap.tag.units)
    const entries = data?.units?.['USD'];
    if (!entries || !entries.length) return { ticker: company.ticker, tag, quarters: {}, math, factCount: 0, error: 'no USD entries' };

    /* ── Step 1: Group valid entries by fiscal year ──────────────── */
    const rawByFY = {};
    entries.forEach(e => {
      if (!e.fy || !e.fp || !e.end) return;
      const form = (e.form || '').replace(/\/A$/i, '');
      if (form !== '10-Q' && form !== '10-K') return;
      const validFps = form === '10-Q' ? ['Q1','Q2','Q3'] : ['FY'];
      if (!validFps.includes(e.fp)) return;
      if (e.fy < 2019) return;
      if (!rawByFY[e.fy]) rawByFY[e.fy] = [];
      rawByFY[e.fy].push(e);
    });

    /* ── Step 2: Per FY, find fyStart and keep only YTD entries ─── */
    const quarters = {};
    Object.keys(rawByFY).sort().forEach(fy => {
      const group = rawByFY[fy];

      // Detect fiscal-year start from entries that have a `start` field
      let fyStart = null;
      const fyEntry = group.find(e => e.fp === 'FY' && e.start);
      if (fyEntry) { fyStart = fyEntry.start; }
      if (!fyStart) {
        const startCounts = {};
        group.forEach(e => { if (e.start) startCounts[e.start] = (startCounts[e.start] || 0) + 1; });
        const sorted = Object.entries(startCounts).sort((a, b) => b[1] - a[1]);
        if (sorted.length) fyStart = sorted[0][0];
      }

      // Keep only YTD entries: if entry has `start`, it must match fyStart.
      // Entries without `start` (older filings) pass through — no ambiguity.
      const best = {};
      group.forEach(e => {
        if (fyStart && e.start && e.start !== fyStart) return;
        const prev = best[e.fp];
        if (!prev || (e.filed && (!prev.filed || e.filed > prev.filed))) {
          best[e.fp] = e;
        }
      });

      /* ── Step 3: YTD decomposition ──────────────────────────────── */
      const ytdQ1 = best.Q1?.val, ytdQ2 = best.Q2?.val, ytdQ3 = best.Q3?.val, ytdFY = best.FY?.val;
      const m = { fy: +fy, fyStart, ytdQ1, ytdQ2, ytdQ3, ytdFY, singles: {} };

      if (ytdQ1 != null && best.Q1.end) {
        const lbl = endToCalQ(best.Q1.end);
        const v = Math.round(ytdQ1 / 1e9);
        if (v > 0) { quarters[lbl] = v; m.singles[lbl] = v + 'B=Q1ytd'; }
      }
      if (ytdQ2 != null && ytdQ1 != null && best.Q2.end) {
        const lbl = endToCalQ(best.Q2.end);
        const v = Math.round((ytdQ2 - ytdQ1) / 1e9);
        if (v > 0) { quarters[lbl] = v; m.singles[lbl] = v + 'B=Q2ytd-Q1ytd'; }
      }
      if (ytdQ3 != null && ytdQ2 != null && best.Q3.end) {
        const lbl = endToCalQ(best.Q3.end);
        const v = Math.round((ytdQ3 - ytdQ2) / 1e9);
        if (v > 0) { quarters[lbl] = v; m.singles[lbl] = v + 'B=Q3ytd-Q2ytd'; }
      }
      if (ytdFY != null && ytdQ3 != null && best.FY.end) {
        const lbl = endToCalQ(best.FY.end);
        const v = Math.round((ytdFY - ytdQ3) / 1e9);
        if (v > 0) { quarters[lbl] = v; m.singles[lbl] = v + 'B=FY-Q3ytd'; }
      }

      if (Object.keys(m.singles).length) math.push(m);
    });

    return { ticker: company.ticker, tag, quarters, math, factCount: entries.length, error: null };
  } catch (e) {
    return { ticker: company.ticker, tag, quarters: {}, math, factCount: 0, error: 'fetch: ' + (e.message || String(e)) };
  }
}

async function handleCapEx() {
  try {
    // Fetch all 5 companies in parallel — companyconcept responses are small (~KB)
    const results = await Promise.allSettled(CX_COMPANIES.map(c => fetchCompanyCapEx(c)));
    const cr = results.map((r, i) =>
      r.status === 'fulfilled' ? r.value : { ticker: CX_COMPANIES[i].ticker, tag: CX_COMPANIES[i].tag || CX_DEFAULT_TAG, quarters: {}, math: [], factCount: 0, error: 'rejected' }
    );

    // Merge all quarter labels, sort chronologically
    const allLabels = new Set();
    cr.forEach(c => Object.keys(c.quarters).forEach(l => allLabels.add(l)));
    const sorted = sortQLabels(allLabels);

    // Build chartData
    const chartData = sorted.map(label => {
      const row = { quarter: label };
      cr.forEach(c => { if (c.quarters[label] != null) row[c.ticker] = c.quarters[label]; });
      return row;
    });

    // Generated totals vs benchmark
    const generatedTotalsByQuarter = {};
    const deviationByQuarter = {};
    chartData.forEach(row => {
      const total = CX_COMPANIES.reduce((s, c) => s + (row[c.ticker] || 0), 0);
      generatedTotalsByQuarter[row.quarter] = total;
      if (CX_BENCHMARK[row.quarter] != null) {
        deviationByQuarter[row.quarter] = total - CX_BENCHMARK[row.quarter];
      }
    });

    // Debug
    const perCompanyQuarterMath = {};
    const perCompanySelectedQuarters = {};
    const perCompanyTag = {};
    const missingCompanies = [];
    cr.forEach(c => {
      perCompanyQuarterMath[c.ticker] = c.math;
      perCompanySelectedQuarters[c.ticker] = sortQLabels(Object.keys(c.quarters));
      perCompanyTag[c.ticker] = c.tag;
      if (!Object.keys(c.quarters).length) missingCompanies.push(c.ticker + ' (' + c.tag + '): ' + (c.error || 'no data'));
    });

    const debug = {
      debugVersion: 'trace-6',
      perCompanyTag,
      perCompanyQuarterMath,
      perCompanySelectedQuarters,
      missingCompanies,
      generatedTotalsByQuarter,
      benchmarkTotalsByQuarter: CX_BENCHMARK,
      deviationByQuarter,
    };

    if (!chartData.length) {
      return new Response(
        JSON.stringify(Object.assign({ success: false, error: 'No quarterly CapEx data found' }, debug)),
        { status: 200, headers: Object.assign({ 'Content-Type': 'application/json' }, CORS) }
      );
    }

    const companies = CX_COMPANIES.map(c => ({ ticker: c.ticker, name: c.name, color: c.color }));
    return new Response(
      JSON.stringify(Object.assign({ success: true, chartData, companies, fetchedAt: new Date().toISOString() }, debug)),
      { status: 200, headers: Object.assign({ 'Content-Type': 'application/json' }, CORS) }
    );
  } catch (err) {
    return new Response(
      JSON.stringify({ success: false, error: 'CapEx: ' + (err.message || String(err)), debugVersion: 'trace-6' }),
      { status: 200, headers: Object.assign({ 'Content-Type': 'application/json' }, CORS) }
    );
  }
}
