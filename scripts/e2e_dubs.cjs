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
                    assert.strictEqual(d.streams[0].provider, 'vidstuck', `Expected vidstuck first (f9f4702), got ${d.streams[0].provider}`);
                    assert.ok(d.streams.some(s => s.provider === 'nontongo'), 'Missing nontongo');
                    assert.ok(d.streams.some(s => s.provider === 'vidsrc'), 'Missing vidsrc');
                    assert.ok(d.streams.some(s => s.provider === 'vidlink'), 'Missing vidlink');
                },
            },
            {
                name: 'TV English (Dark)',
                url: `${baseUrl}/api/v1/stream/resolve?tmdbId=70523&type=tv&season=1&episode=1&title=Dark&lang=en`,
                verify: (d) => {
                    assert.strictEqual(d.streams[0].provider, 'vidstuck', `Expected vidstuck first (f9f4702), got ${d.streams[0].provider}`);
                    assert.ok(d.streams.some(s => s.provider === 'nontongo'), 'Missing nontongo');
                    assert.ok(d.streams.some(s => s.provider === 'vidlink'), 'Missing vidlink');
                },
            },
            {
                name: 'Anime Series (Jujutsu Kaisen S1E1)',
                url: `${baseUrl}/api/v1/stream/resolve?tmdbId=95479&type=anime&season=1&episode=1&title=Jujutsu%20Kaisen`,
                verify: (d) => {
                    assert.ok(Array.isArray(d.streams) && d.streams.length > 0, 'No streams');
                    assert.ok(d.streams.some(s => s.provider === 'vidstuck' || s.provider.startsWith('animesalt')), 'Missing vidstuck/animesalt');
                    assert.ok(d.streams.some(s => s.provider === 'vidlink'), 'Missing vidlink');
                },
            },
            {
                name: 'Anime Movie (Your Name 372058)',
                url: `${baseUrl}/api/v1/stream/resolve?tmdbId=372058&type=anime&title=Your%20Name`,
                verify: (d) => {
                    assert.ok(Array.isArray(d.streams) && d.streams.length > 0, 'No streams on anime movie');
                    assert.ok(d.streams.some(s => s.provider === 'vidstuck' || s.provider.startsWith('animesalt')), 'Missing vidstuck/animesalt on anime movie');
                    assert.ok(d.streams.some(s => s.provider === 'vidlink'), 'Missing vidlink on anime movie');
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
                                { source: 'vidstuck', sourceName: 'VidStuck Ultra Fast', kind: 'embed', url: 'https://vidstuck.cc/embed/movie/210577?loading=2&color=FFA500' },
                                { source: 'vidlink', sourceName: 'Vidlink (Ad-Free HD)', kind: 'embed', url: 'https://vidlink.pro/movie/210577' },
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
                                { label: '⚡ VidStuck Ultra Fast (HD)', provider: 'vidstuck', url: 'https://vidstuck.cc/embed/movie/210577?loading=2&color=FFA500', format: 'embed', quality: '1080p', language: 'en' },
                                { label: '⚡ Vidlink (Ad-Free 1080p HD)', provider: 'vidlink', url: 'https://vidlink.pro/movie/210577', format: 'embed', quality: '1080p', language: 'en' },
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
        assert.ok(/vidstuck\.cc/i.test(initialSrc), `Expected vidstuck.cc initial src (f9f4702), got ${initialSrc}`);

        // Open Dubs menu (player pill button, NOT the hidden drawer "Languages & Dubs" nav link) and switch to Hindi
        const dubBtn = page.getByText(/🎙️\s*Dubs/i).first();
        await dubBtn.click({ timeout: 10000 });
        await page.waitForTimeout(500);
        const hiBtn = page.getByText(/🇮🇳\s*Hindi/i).first();
        await hiBtn.click({ timeout: 10000 });
        await page.waitForTimeout(1000);

        const dubSrc = await page.evaluate(() => document.querySelector('iframe[title="ShadowStream Built-in Player"]')?.src || '');
        assert.ok(dubSrc.includes('dubLang=hi') && dubSrc.includes('vidstuck.cc'), `Expected vidstuck.cc Hindi dub src, got ${dubSrc}`);
        console.log(`  [PASS] UI switched to Hindi dub: ${dubSrc}`);

        // Switch back to default VidStuck Ultra Fast mirror via Source menu
        const srcBtn = page.getByText(/Source \(/i).first();
        await srcBtn.click({ timeout: 10000 });
        await page.waitForTimeout(500);
        const origBtn = page.getByText(/VidStuck Ultra Fast/i).first();
        await origBtn.click({ timeout: 10000 });
        await page.waitForTimeout(1000);

        const backSrc = await page.evaluate(() => document.querySelector('iframe[title="ShadowStream Built-in Player"]')?.src || '');
        assert.ok(/vidstuck\.cc/i.test(backSrc), `Expected vidstuck.cc after switching back, got ${backSrc}`);
        console.log(`  [PASS] UI switched back to VidStuck Ultra Fast: ${backSrc}`);

        await ctx.close();

        // 3. Mobile / Android compact viewport (412x915, isCompactTopBar = true)
        const mobCtx = await browser.newContext({
            serviceWorkers: isLocal ? 'block' : 'allow',
            viewport: { width: 412, height: 915 },
            userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36',
        });
        const mobPage = await mobCtx.newPage();
        await mobPage.addInitScript(() => {
            try { localStorage.setItem('no_ads_mode', 'true'); } catch (_) {}
        });
        if (isLocal) {
            await mobPage.route('**/api/v1/**', async route => {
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
                                { source: 'vidstuck', sourceName: 'VidStuck Ultra Fast', kind: 'embed', url: 'https://vidstuck.cc/embed/movie/210577?loading=2&color=FFA500' },
                                { source: 'vidlink', sourceName: 'Vidlink (Ad-Free HD)', kind: 'embed', url: 'https://vidlink.pro/movie/210577' },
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
                                { label: '⚡ VidStuck Ultra Fast (HD)', provider: 'vidstuck', url: 'https://vidstuck.cc/embed/movie/210577?loading=2&color=FFA500', format: 'embed', quality: '1080p', language: 'en' },
                                { label: '⚡ Vidlink (Ad-Free 1080p HD)', provider: 'vidlink', url: 'https://vidlink.pro/movie/210577', format: 'embed', quality: '1080p', language: 'en' },
                            ],
                            availableLanguages: [{ code: 'en', name: 'English', dub: true, sub: true }, { code: 'hi', name: 'Hindi', dub: true, sub: true }],
                        }),
                    });
                    return;
                }
                await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ items: [], languages: [], subtitles: [] }) });
            });
        }
        await mobPage.goto(`${baseUrl}/play/gone-girl-2014`, { waitUntil: 'domcontentloaded', timeout: 30000 });
        await mobPage.waitForSelector('iframe[title="ShadowStream Built-in Player"]', { timeout: 20000 });
        await mobPage.waitForTimeout(1500);
        // Tap compact "⋯ More" -> "🌐 Audio & Dubs" -> verify dub picker is actually visible!
        await mobPage.getByText(/⋯\s*More/i).first().click({ timeout: 10000 });
        await mobPage.waitForTimeout(400);
        await mobPage.getByText(/🌐\s*Audio & Dubs/i).first().click({ timeout: 10000 });
        await mobPage.waitForTimeout(400);
        const dubHeaderVisible = await mobPage.getByText(/Select Audio Dub Language/i).first().isVisible();
        assert.strictEqual(dubHeaderVisible, true, 'Mobile Audio & Dubs submenu must visibly show "Select Audio Dub Language"');
        await mobPage.getByText(/🇮🇳\s*Hindi/i).first().click({ timeout: 10000 });
        await mobPage.waitForTimeout(1000);
        const mobDubSrc = await mobPage.evaluate(() => document.querySelector('iframe[title="ShadowStream Built-in Player"]')?.src || '');
        assert.ok(mobDubSrc.includes('dubLang=hi') && mobDubSrc.includes('vidstuck.cc'), `Expected mobile Hindi dub src, got ${mobDubSrc}`);
        const stillOpen = await mobPage.getByText(/Select Audio Dub Language/i).first().isVisible().catch(() => false);
        assert.strictEqual(stillOpen, false, 'Mobile More/Dubs menu must close after selecting a dub language');
        console.log(`  [PASS] Mobile (412x915) More -> Audio & Dubs switched to Hindi & closed menu: ${mobDubSrc}`);
        await mobCtx.close();

        console.log('ALL DUBBING E2E CHECKS PASSED!');
    } finally {
        await browser.close();
        if (server) server.close();
    }
})().catch((err) => {
    console.error('DUBBING E2E FAILED:', err);
    process.exit(1);
});
