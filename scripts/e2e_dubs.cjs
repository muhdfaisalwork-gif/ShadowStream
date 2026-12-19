const http = require('http');
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { chromium } = require('C:/Users/Lucifer/Projects/shadowric-style-studio/node_modules/.pnpm/playwright-core@1.66.0/node_modules/playwright-core');

const DIST_DIR = path.resolve(__dirname, '..', 'frontend', 'dist');
const CHROME_EXE = 'C:\\Users\\Lucifer\\AppData\\Local\\ms-playwright\\chromium-1259\\chrome-win64\\chrome.exe';

const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.ico': 'image/x-icon',
    '.svg': 'image/svg+xml',
    '.woff2': 'font/woff2',
    '.txt': 'text/plain; charset=utf-8',
    '.webmanifest': 'application/manifest+json',
};

function startStaticServer() {
    return new Promise((resolve) => {
        const server = http.createServer((req, res) => {
            const urlPath = (req.url || '/').split('?')[0];
            let filePath = path.join(DIST_DIR, urlPath === '/' ? 'index.html' : urlPath);
            if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
                filePath = path.join(DIST_DIR, 'index.html');
            }
            const ext = path.extname(filePath).toLowerCase();
            res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
            fs.createReadStream(filePath).pipe(res);
        });
        server.listen(0, '127.0.0.1', () => {
            resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}` });
        });
    });
}

async function fetchJson(url) {
    const res = await fetch(url, { headers: { 'User-Agent': 'ShadowStream-E2E/1.0' } });
    return { status: res.status, data: await res.json() };
}

(async () => {
    const argUrl = process.argv[2] || '';
    const isLocal = !argUrl;
    let server = null;
    let baseUrl = argUrl.replace(/\/$/, '');

    // 1. Live worker API checks (when testing against a live/dev worker URL)
    if (!isLocal) {
        console.log(`Testing /api/v1/stream/resolve dubs on ${baseUrl}...`);
        const cases = [
            {
                name: 'Movie Hindi dub (Gone Girl)',
                url: `${baseUrl}/api/v1/stream/resolve?tmdbId=210577&type=movie&title=Gone%20Girl&lang=hi`,
                verify: (d) => {
                    assert.ok(Array.isArray(d.streams) && d.streams.length > 0, 'No streams');
                    assert.strictEqual(d.streams[0].provider, 'vidsrc_wtf', `Expected vidsrc_wtf first, got ${d.streams[0].provider}`);
                    const seen = new Set();
                    for (const s of d.streams) {
                        assert.ok(!seen.has(s.provider), `Duplicate provider: ${s.provider}`);
                        seen.add(s.provider);
                    }
                    assert.ok(d.streams.some(s => s.isDub && s.language === 'hi' && s.url.includes('dubLang=hi')), 'Missing Hindi dub stream');
                },
            },
            {
                name: 'TV English clean (Dark)',
                url: `${baseUrl}/api/v1/stream/resolve?tmdbId=70523&type=tv&season=1&episode=1&title=Dark&lang=en`,
                verify: (d) => {
                    assert.strictEqual(d.streams[0].provider, 'vidsrc_wtf', `Expected vidsrc_wtf first, got ${d.streams[0].provider}`);
                    assert.ok(d.streams.some(s => s.provider === 'vidfast'), 'Missing vidfast');
                    assert.ok(d.streams.some(s => s.provider === 'vidlink'), 'Missing vidlink');
                },
            },
            {
                name: 'Anime Series (Jujutsu Kaisen S1E1)',
                url: `${baseUrl}/api/v1/stream/resolve?tmdbId=95479&type=anime&season=1&episode=1&title=Jujutsu%20Kaisen`,
                verify: (d) => {
                    assert.ok(d.streams.some(s => s.provider === 'vidlink_sub'), 'Missing vidlink_sub');
                    assert.ok(d.streams.some(s => s.provider === 'vidlink_dub' && s.isDub), 'Missing vidlink_dub');
                    assert.ok(d.streams.some(s => s.provider === 'vidsrc_wtf'), 'Missing vidsrc_wtf');
                },
            },
            {
                name: 'Anime Movie (Your Name 372058)',
                url: `${baseUrl}/api/v1/stream/resolve?tmdbId=372058&type=anime&title=Your%20Name`,
                verify: (d) => {
                    assert.ok(d.streams.some(s => s.provider === 'vidlink_sub'), 'Missing vidlink_sub on anime movie');
                    assert.ok(d.streams.some(s => s.provider === 'vidlink_dub' && s.isDub), 'Missing vidlink_dub on anime movie');
                },
            },
        ];

        for (const tc of cases) {
            const { status, data } = await fetchJson(tc.url);
            assert.strictEqual(status, 200, `${tc.name}: HTTP ${status}`);
            tc.verify(data);
            console.log(`  [PASS] ${tc.name} (${data.streams.length} mirrors)`);
        }
    }

    // 2. Playwright UI Dub switcher verification (local dist or live)
    if (isLocal) {
        const started = await startStaticServer();
        server = started.server;
        baseUrl = started.baseUrl;
    }

    const browser = await chromium.launch({
        executablePath: fs.existsSync(CHROME_EXE) ? CHROME_EXE : undefined,
        headless: true,
    });
    try {
        const ctx = await browser.newContext({
            serviceWorkers: isLocal ? 'block' : 'allow',
            viewport: { width: 1280, height: 800 },
            userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
        });
        const page = await ctx.newPage();
        await page.addInitScript(() => {
            try { localStorage.setItem('no_ads_mode', 'true'); } catch (_) {}
        });

        if (isLocal) {
            await page.route('**/api/v1/**', async route => {
                const u = route.request().url();
                if (u.includes('/title/gone-girl-2014') && !u.includes('/availability') && !u.includes('/audio-languages')) {
                    await route.fulfill({
                        status: 200, contentType: 'application/json',
                        body: JSON.stringify({ id: '210577', tmdbId: 210577, slug: 'gone-girl-2014', title: 'Gone Girl', type: 'movie', year: 2014, availability: [] }),
                    });
                    return;
                }
                if (u.includes('/availability')) {
                    await route.fulfill({
                        status: 200, contentType: 'application/json',
                        body: JSON.stringify({
                            availability: [
                                { source: 'vidsrc_wtf', sourceName: 'VidSrc Multi HD', kind: 'embed', url: 'https://vidsrc.wtf/api/1/movie/?id=210577' },
                                { source: 'vidfast', sourceName: 'VidFast Ultra HD', kind: 'embed', url: 'https://vidfast.pro/movie/210577' },
                            ],
                        }),
                    });
                    return;
                }
                if (u.includes('/stream/resolve')) {
                    await route.fulfill({
                        status: 200, contentType: 'application/json',
                        body: JSON.stringify({
                            status: 'success',
                            streams: [
                                { label: '⚡ VidSrc Multi HD', provider: 'vidsrc_wtf', url: 'https://vidsrc.wtf/api/1/movie/?id=210577', format: 'embed', quality: '1080p', language: 'en' },
                                { label: '⚡ VidFast Ultra HD', provider: 'vidfast', url: 'https://vidfast.pro/movie/210577', format: 'embed', quality: '1080p', language: 'en' },
                            ],
                            availableLanguages: [{ code: 'en', name: 'English', dub: true, sub: true }, { code: 'hi', name: 'Hindi', dub: true, sub: true }],
                        }),
                    });
                    return;
                }
                await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ items: [], languages: [], subtitles: [] }) });
            });
        }

        await page.goto(`${baseUrl}/play/gone-girl-2014`, { waitUntil: 'domcontentloaded', timeout: 30000 });
        await page.waitForSelector('iframe[title="ShadowStream Built-in Player"]', { timeout: 20000 });
        await page.waitForTimeout(2000);

        const initialSrc = await page.evaluate(() => document.querySelector('iframe[title="ShadowStream Built-in Player"]')?.src || '');
        assert.ok(/vidsrc\.wtf|vidfast\.pro|vidlink\.pro/i.test(initialSrc), `Expected clean initial src, got ${initialSrc}`);

        // Open Dubs menu (player pill button, NOT the hidden drawer "Languages & Dubs" nav link) and switch to Hindi
        const dubBtn = page.getByText(/🎙️\s*Dubs/i).first();
        await dubBtn.click({ timeout: 10000 });
        await page.waitForTimeout(500);
        const hiBtn = page.getByText(/🇮🇳\s*Hindi/i).first();
        await hiBtn.click({ timeout: 10000 });
        await page.waitForTimeout(1000);

        const dubSrc = await page.evaluate(() => document.querySelector('iframe[title="ShadowStream Built-in Player"]')?.src || '');
        assert.ok(dubSrc.includes('dubLang=hi') || dubSrc.includes('abyssplayer.com'), `Expected Hindi dub src, got ${dubSrc}`);
        console.log(`  [PASS] UI switched to Hindi dub: ${dubSrc}`);

        // Switch back to clean VidSrc Multi mirror via Source menu
        const srcBtn = page.getByText(/Source \(/i).first();
        await srcBtn.click({ timeout: 10000 });
        await page.waitForTimeout(500);
        const cleanBtn = page.getByText(/VidSrc Multi/i).first();
        await cleanBtn.click({ timeout: 10000 });
        await page.waitForTimeout(1000);

        const backSrc = await page.evaluate(() => document.querySelector('iframe[title="ShadowStream Built-in Player"]')?.src || '');
        assert.ok(/vidsrc\.wtf|vidfast\.pro|vidlink\.pro/i.test(backSrc), `Expected clean mirror after switching back, got ${backSrc}`);
        console.log(`  [PASS] UI switched back to clean mirror: ${backSrc}`);

        await ctx.close();
        console.log('ALL DUBBING E2E CHECKS PASSED!');
    } finally {
        await browser.close();
        if (server) server.close();
    }
})().catch((err) => {
    console.error('DUBBING E2E FAILED:', err);
    process.exit(1);
});
