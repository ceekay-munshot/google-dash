/**
 * Cloudflare Pages Function — Google Trends via Firecrawl (server-side)
 * Route: GET /api/trends?window=12m|3m
 *
 * The Firecrawl API key is read from the Pages environment variable
 * FIRECRAWL_API_KEY and is NEVER exposed to the browser. The browser
 * (js/trends-client.js) calls this endpoint and parses the returned markdown.
 */

const FC_BASE = 'https://api.firecrawl.dev/v2/scrape';
const TERMS   = ['Gemini AI', 'ChatGPT', 'Claude AI', 'Perplexity', 'Copilot'];

export async function onRequestGet({ request, env }) {
  const key = env && env.FIRECRAWL_API_KEY;
  if (!key) {
    return json({ success: false, error: 'FIRECRAWL_API_KEY not configured' }, 500);
  }

  const url = new URL(request.url);
  const gtDate = url.searchParams.get('window') === '3m' ? 'today 3-m' : 'today 12-m';
  const gtUrl =
    'https://trends.google.com/trends/explore?q=' +
    encodeURIComponent(TERMS.join(',')) + '&date=' + encodeURIComponent(gtDate);

  try {
    const r = await fetch(FC_BASE, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + key },
      body: JSON.stringify({ url: gtUrl, formats: ['markdown'], onlyMainContent: true, waitFor: 3000, maxAge: 0 })
    });
    const data = await r.json();
    return json(data, 200);
  } catch (e) {
    return json({ success: false, error: e.message }, 502);
  }
}

function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status,
    headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' }
  });
}
