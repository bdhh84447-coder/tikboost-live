'use strict';
const express = require('express');
const path = require('path');
const fs = require('fs');
const { chromium, devices } = require('playwright');

const app = express();
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const PORT = process.env.PORT || 8787;
const HEADLESS = process.env.HEADLESS !== '0';
const rnd = (a, b) => Math.floor(Math.random() * (b - a + 1)) + a;
const pick = a => a[Math.floor(Math.random() * a.length)];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const readLines = f => {
  try {
    return fs.readFileSync(path.join(__dirname, f), 'utf8')
      .split(/\r?\n/).map(s => s.trim()).filter(s => s && !s.startsWith('#'));
  } catch { return []; }
};

function parseProxy(line) {
  let s = (line || '').trim();
  if (!s) return null;
  let type = 'http';
  if (/^socks5:?\/\//i.test(s)) { type = 'socks5'; s = s.replace(/^socks5:?\/\//i, ''); }
  else if (/^https?:\/\//i.test(s)) { s = s.replace(/^https?:\/\//i, ''); }
  let auth = null;
  const at = s.lastIndexOf('@');
  if (at > -1) {
    const u = s.slice(0, at);
    const i = u.indexOf(':');
    auth = i > -1 ? { username: u.slice(0, i), password: u.slice(i + 1) } : { username: u, password: '' };
    s = s.slice(at + 1);
  }
  const p = s.split(':');
  if (p.length >= 4 && !auth) auth = { username: p[2], password: p[3] };
  if (!p[0] || !p[1]) return null;
  const out = { server: `${type}://${p[0]}:${p[1]}` };
  if (auth) { out.username = auth.username; out.password = auth.password; }
  return out;
}
const loadLocalProxies = () => readLines('proxies.txt').map(parseProxy).filter(Boolean);

let cachedProxies = [];
let lastFetchTime = 0;

async function getSmartProxies(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && cachedProxies.length >= 15 && (now - lastFetchTime) < 10 * 60 * 1000) {
    return [...cachedProxies];
  }

  const urls = [
    'https://proxyscrape.com',
    'https://proxyscrape.com'
  ];
  let fresh = [];

  try {
    const [httpRes, socksRes] = await Promise.all([
      fetch(urls[0], { signal: AbortSignal.timeout(6000) }),
      fetch(urls[1], { signal: AbortSignal.timeout(6000) })
    ]);
    const httpText = await httpRes.text();
    const socksText = await socksRes.text();

    const httpList = httpText.split(/\r?\n/).map(s => s.trim()).filter(Boolean).slice(0, 60).map(s => parseProxy(`http://${s}`));
    const socksList = socksText.split(/\r?\n/).map(s => s.trim()).filter(Boolean).slice(0, 60).map(s => parseProxy(`socks5://${s}`));

    fresh = [...httpList, ...socksList].filter(Boolean);
    // خلط القائمة عشوائياً
    for (let i = fresh.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [fresh[i], fresh[j]] = [fresh[j], fresh[i]];
    }
  } catch (e) {
    console.log('ProxyScrape fetch error, using local proxies');
  }

  const local = loadLocalProxies();
  const combined = [...local, ...fresh];
  if (combined.length > 0) {
    cachedProxies = combined;
    lastFetchTime = now;
  }
  return [...cachedProxies];
}

async function resolveShortUrl(rawUrl) {
  if (!/(vm|vt)\.tiktok\.com/i.test(rawUrl)) return rawUrl;
  try {
    const res = await fetch(rawUrl, { method: 'HEAD', redirect: 'follow', signal: AbortSignal.timeout(5000) });
    return res.url || rawUrl;
  } catch {
    return rawUrl;
  }
}

function loadAccounts() {
  return readLines('accounts.txt').map(raw => {
    const kv = {};
    raw.split(';').forEach(part => {
      const i = part.indexOf('=');
      if (i > -1) kv[part.slice(0, i).trim()] = part.slice(i + 1).trim();
    });
    if (!kv.sessionid && /^[A-Za-z0-9_\-%]{16,}$/.test(raw)) kv.sessionid = raw;
    if (!kv.sessionid) return null;
    const cookies = [
      { name: 'sessionid', value: kv.sessionid, domain: '.tiktok.com', path: '/' },
      { name: 'sessionid_ss', value: kv.sessionid_ss || kv.sessionid, domain: '.tiktok.com', path: '/' },
    ];
    return { id: kv.sessionid.slice(0, 8), cookies };
  }).filter(Boolean);
}

const jobs = new Map();
const newJob = () => ({ id: Math.random().toString(36).slice(2, 8), running: true, done: 0, total: 0, ok: 0, fail: 0, log: [] });
const logTo = (job, msg) => { job.log.push(`${new Date().toLocaleTimeString('ar-SA')} · ${msg}`); if (job.log.length > 300) job.log.shift(); };

async function runView({ url, actions, proxy, account, job, index }) {
  let browser = null;
  try {
    browser = await chromium.launch({
      headless: HEADLESS,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--no-zygote',
        '--single-process',
        '--disable-extensions',
        '--js-flags=--max-old-space-size=256',
        '--disable-blink-features=AutomationControlled'
      ],
    });

    const device = pick([devices['iPhone 13'], devices['Pixel 7']].filter(Boolean)) || {};
    const ctxOpts = {
      ...device,
      locale: 'ar-SA',
      timezoneId: pick(['Asia/Riyadh', 'Asia/Dubai', 'Africa/Cairo']),
    };
    if (proxy) ctxOpts.proxy = proxy;

    const context = await browser.newContext(ctxOpts);
    await context.route('**/*.{png,jpg,jpeg,gif,webp,svg,woff,woff2,ttf}', route => route.abort());
    const page = await context.newPage();

    if (account && (actions.like || actions.save || actions.follow)) {
      await context.addCookies(account.cookies);
      logTo(job, `#${index} حساب ${account.id}…`);
    }
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 12000 });
    await sleep(rnd(1200, 2000));

    await page.evaluate(() => {
      const v = document.querySelector('video');
      if (v) { v.muted = true; v.play().catch(() => {}); }
    }).catch(() => {});

    const secs = rnd(4, 6);
    await sleep(secs * 1000);

    const did = [];
    if (actions.like) {
      const el = await page.$('[data-e2e="like-icon"], button[data-e2e="like-btn"]');
      if (el) { await el.click({ timeout: 4000 }).catch(() => {}); did.push('لايك'); }
    }
    if (actions.save) {
      const el = await page.$('[data-e2e="favorite-icon"], button[data-e2e="favorite-btn"]');
      if (el) { await el.click({ timeout: 4000 }).catch(() => {}); did.push('حفظ'); }
    }
    if (actions.follow) {
      const el = await page.$('[data-e2e="follow-button"], button:has-text("متابعة"), button:has-text("Follow")');
      if (el) { await el.click({ timeout: 4000 }).catch(() => {}); did.push('متابعة'); }
    }
    await sleep(rnd(400, 800));
    logTo(job, `#${index} ✅ مشاهدة ${secs}ث${did.length ? ' + ' + did.join('/') : ''}${proxy ? ' عبر ' + proxy.server : ' بدون بروكسي'}`);
    return true;
  } catch (e) {
    logTo(job, `#${index} ❌ ${String(e.message || e).split('\n')[0].slice(0, 75)}`);
    return false;
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
}

app.post('/api/start', async (req, res) => {
  const { url, views = 10, like = false, save = false, follow = false } = req.body || {};
  if (!/^https?:\/\/(www\.|vm\.|vt\.)?tiktok\.com\//i.test(url || '')) {
    return res.status(400).json({ error: 'رابط تيك توك غير صالح' });
  }
  let proxies = await getSmartProxies(true);
  const accounts = loadAccounts();
  const job = newJob();
  job.total = Math.max(1, Math.min(500, parseInt(views) || 10));
  jobs.set(job.id, job);
  res.json({ jobId: job.id, total: job.total, proxies: proxies.length, accounts: accounts.length });

  const targetUrl = await resolveShortUrl(url);
  if (targetUrl !== url) logTo(job, `🔗 تم فك اختصار الرابط تلقائياً`);

  const actions = { like: !!like, save: !!save, follow: !!follow };
  for (let i = 1; i <= job.total; i++) {
    if (proxies.length === 0) proxies = await getSmartProxies(true);
    const proxy = proxies.length ? proxies[i % proxies.length] : null;
    const account = accounts.length ? accounts[(i - 1) % accounts.length] : null;

    const ok = await runView({ url: targetUrl, actions, proxy, account, job, index: i });
    if (ok) {
      job.ok++;
    } else {
      job.fail++;
      // استبعاد البروكسي الفاشل فوراً عشان ما يتكرر
      if (proxy) {
        proxies = proxies.filter(p => p.server !== proxy.server);
        cachedProxies = cachedProxies.filter(p => p.server !== proxy.server);
      }
    }
    job.done++;
    await sleep(1000);
  }
  job.running = false;
});

app.get('/api/job/:id', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'المهمة غير موجودة' });
  res.json(job);
});

app.get('/api/info', async (req, res) => {
  const proxies = await getSmartProxies();
  res.json({ proxies: proxies.length, accounts: loadAccounts().length, headless: HEADLESS });
});

app.listen(PORT, '0.0.0.0', () => console.log(`TikBoost LIVE → http://localhost:${PORT}`));
