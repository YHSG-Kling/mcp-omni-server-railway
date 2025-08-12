// MCP OMNI Server (Railway-Ready, CommonJS) — ONE server for all endpoints
// Secrets come from Railway "Variables". Secure with x-auth-token header.

require('dotenv').config();
const express = require('express');
const cors = require('cors');
const axios = require('axios');
const axiosRetry = require('axios-retry').default;

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '2mb' }));
app.use(cors({
  origin: (origin, cb) => cb(null, true),
  methods: ['GET','POST'],
  allowedHeaders: ['Content-Type','x-auth-token']
}));

// Shared token (optional but recommended)
app.use((req, res, next) => {
  const expected = process.env.AUTH_TOKEN;
  if (!expected) return next(); // dev mode
  const got = req.get('x-auth-token');
  if (got !== expected) return res.status(401).json({ ok:false, error:'unauthorized' });
  next();
});

// Health
app.get('/', (_req, res) => res.json({ ok:true, service:'MCP OMNI', time:new Date().toISOString() }));
app.get('/health', (_req, res) => res.status(200).send('OK'));

// Client helper with retries
function makeClient({ baseURL, headers = {} }) {
  const c = axios.create({ baseURL, headers, timeout: 25000 });
  axiosRetry(c, { retries: 3, retryDelay: axiosRetry.exponentialDelay, retryCondition: e => !e.response || e.response.status >= 500 });
  return c;
}

// Optional external clients (only if keys set)
const anthropic = process.env.ANTHROPIC_API_KEY ? makeClient({
  baseURL: 'https://api.anthropic.com',
  headers: { 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' }
}) : null;

const heygen = process.env.HEYGEN_API_KEY ? makeClient({
  baseURL: 'https://api.heygen.com',
  headers: { 'X-API-Key': process.env.HEYGEN_API_KEY, 'content-type': 'application/json' }
}) : null;

// === Endpoints ===

// 1) Social Discovery (mock so wiring works now)
app.post('/api/social-discovery', (req, res) => {
  const city = req.body?.location?.city || 'your area';
  const queries = req.body?.searchQueries || [];
  const items = queries.slice(0,3).map((q,i)=> ({
    platform: 'web',
    url: `https://example.com/result-${i+1}`,
    content: `Public mention about ${city}: ${q}`,
    signals: ['moving','looking for'],
    timestamp: new Date().toISOString()
  }));
  res.json({ items, count: items.length, provider: 'mock' });
});

// 2) Fusion + simple scoring
app.post('/api/multi-source-fusion', (req, res) => {
  const sources = req.body?.sources || [];
  const loc = req.body?.location || {};
  const leads = [];
  for (const s of sources) {
    const arr = s?.data?.items || s?.data || [];
    if (!Array.isArray(arr)) continue;
    for (const it of arr) {
      const txt = String(it.content || '').toLowerCase();
      let score = 0;
      if (txt.includes('looking for') || txt.includes('searching for') || txt.includes('moving')) score += 4;
      if (txt.includes('buy') || txt.includes('purchase')) score += 3;
      if (txt.includes('agent') || txt.includes('realtor')) score += 2;
      score = Math.min(10, score);
      leads.push({
        source: 'mcp-fusion',
        platform: it.platform || 'web',
        url: it.url,
        content: it.content,
        signals: it.signals || [],
        finalIntentScore: score,
        urgency: score >= 8 ? 'immediate' : score >= 6 ? 'high' : score >= 4 ? 'medium' : 'low',
        timeline: score >= 8 ? '1-14 days' : score >= 6 ? '2-8 weeks' : score >= 4 ? '2-6 months' : '6+ months',
        city: loc.city || 'Unknown',
        state: loc.state || 'Unknown',
        timestamp: new Date().toISOString()
      });
    }
  }
  res.json({ leads });
});

// 3) Content Generation (Claude) — mock if no key
app.post('/api/content-generation', async (req, res) => {
  try {
    const city = req.body?.location?.city || 'your area';
    const lead = req.body?.lead || {};
    if (!anthropic) {
      return res.json({
        smsA: `Hi ${lead.firstName||'there'}! Quick question about ${city} homes.`.slice(0,160),
        smsB: `Hello! Want a short ${city} market update?`.slice(0,160),
        emailSubjectA: `${city} market snapshot for you`,
        emailBodyA: `Hi ${lead.firstName||'there'},\nHere’s a helpful update on ${city}.`,
        emailSubjectB: `Quick ${city} real estate insights`,
        emailBodyB: `Hi ${lead.firstName||'there'},\nSome useful info about ${city} homes.`,
        videoScript: `Hi ${lead.firstName||'there'}, here’s a quick ${city} update and how I can help.`,
        provider: 'mock'
      });
    }
    const resp = await anthropic.post('/v1/messages', {
      model: 'claude-3-haiku-20240307',
      max_tokens: 900,
      system: 'You are a Fair Housing–compliant real estate copywriter. No steering.',
      messages: [{
        role: 'user',
        content: `Return STRICT JSON with keys: smsA, smsB, emailSubjectA, emailBodyA, emailSubjectB, emailBodyB, videoScript. Lead=${JSON.stringify(lead)}; City=${city}.`
      }]
    });
    res.json(resp.data);
  } catch (e) {
    console.error('Claude error:', e?.response?.data || e.message);
    res.status(500).json({ ok:false, error:'content-generation failed' });
  }
});

// 4) HeyGen passthrough
app.post('/api/heygen/video', async (req, res) => {
  try {
    if (!heygen) return res.status(400).json({ ok:false, error:'HEYGEN_API_KEY not set' });
    const r = await heygen.post('/v2/video/generate', req.body);
    res.json(r.data);
  } catch (e) {
    console.error('HeyGen error:', e?.response?.data || e.message);
    res.status(500).json({ ok:false, error:'heygen failed' });
  }
});

// 5) Analytics + 6) Webhook
app.post('/api/analytics-tracking', (req, res) => {
  console.log('Analytics:', req.body?.event, req.body?.metrics);
  res.json({ ok:true });
});
app.post('/webhooks/video-complete', (req, res) => {
  console.log('Video complete payload:', req.body);
  res.json({ ok:true });
});

// Error guard
app.use((err, _req, res, _next) => {
  console.error('Unhandled error:', err);
  res.status(500).json({ ok:false, error:'server error' });
});

const port = process.env.PORT || 8080;
app.listen(port, () => console.log('MCP OMNI server listening on', port));
