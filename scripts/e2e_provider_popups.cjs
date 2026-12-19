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

const CLEAN_HOST_RE = /vidsrc\.wtf|vidfast\.pro|vidlink\.pro/i;
const TEST_TITLES = [
    { label: 'Movie (Gone Girl)', path: '/play/gone-girl-2014' },
    { label: 'TV (Dark)', path: '/play/dark-70523?season=1&episode=1' },
    { label: 'Anime (Jujutsu Kaisen)', path: '/play/jujutsu-kaisen-95479?season=1&episode=1' },
];

(async () => {
    const argUrl = process.argv[2] || '';
    const isLocal = !argUrl;
    let server = null;
    let baseUrl = argUrl.replace(/\/$/, '');
    if (isLocal) {
        const started = await startStaticServer();
        server = started.server;
        baseUrl = started.baseUrl;
    }

    const browser = await chromium.launch({
        executablePath: fs.existsSync(CHROME_EXE) ? CHROME_EXE : undefined,
        headless: true,
    });

    const results = [];
    try {
        for (const tc of TEST_TITLES) {
            const ctx = await browser.newContext({
                serviceWorkers: isLocal ? 'block' : 'allow',
                userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
            });
            const page = await ctx.newPage();
            await page.addInitScript(() => {
                try { localStorage.setItem('no_ads_mode', 'true'); } catch (_) {}
            });

            const popups = [];
            let topNavRedirect = false;
            ctx.on('page', pg => popups.push(pg.url() || 'blank'));
            page.on('framenavigated', f => {
                if (f === page.mainFrame() && !f.url().startsWith(baseUrl) && !f.url().startsWith('about:')) {
                    topNavRedirect = f.url();
                }
            });

            if (isLocal) {
                // Route /api/v1/* calls cleanly to mock responses verifying local client ranking & zero-popup UI
                await page.route('**/api/v1/**', async route => {
                    const u = route.request().url();
                    if (u.includes('/title/') && !u.includes('/availability') && !u.includes('/seasons') && !u.includes('/audio-languages')) {
                        const isTv = tc.path.includes('dark') || tc.path.includes('jujutsu');
                        const tmdbId = tc.path.includes('gone-girl') ? 210577 : (tc.path.includes('dark') ? 70523 : 95479);
                        const type = tc.path.includes('jujutsu') ? 'anime' : (isTv ? 'tv' : 'movie');
                        await route.fulfill({
                            status: 200,
                            contentType: 'application/json',
                            body: JSON.stringify({
                                id: String(tmdbId), tmdbId, slug: tc.path.split('/play/')[1].split('?')[0],
                                title: tc.label, type, year: 2020,
                                availability: [
                                    { source: 'vidstuck', sourceName: 'VidStuck', kind: 'embed', url: `https://vidstuck.cc/embed/${isTv ? 'tv' : 'movie'}/${tmdbId}` },
                                    { source: 'vidnest', sourceName: 'VidNest Clean HD', kind: 'embed', url: `https://vidnest.fun/${isTv ? `tv/${tmdbId}/1/1` : `movie/${tmdbId}`}` },
                                ],
                            }),
                        });
                        return;
                    }
                    if (u.includes('/availability')) {
                        const isTv = tc.path.includes('dark') || tc.path.includes('jujutsu');
                        const tmdbId = tc.path.includes('gone-girl') ? 210577 : (tc.path.includes('dark') ? 70523 : 95479);
                        await route.fulfill({
                            status: 200,
                            contentType: 'application/json',
                            body: JSON.stringify({
                                availability: [
                                    { source: 'vidstuck', sourceName: 'VidStuck', kind: 'embed', url: `https://vidstuck.cc/embed/${isTv ? `tv/${tmdbId}/1/1` : `movie/${tmdbId}`}` },
                                    { source: 'vidsrc_wtf', sourceName: 'VidSrc Multi HD', kind: 'embed', url: `https://vidsrc.wtf/api/1/${isTv ? `tv/?id=${tmdbId}&s=1&e=1` : `movie/?id=${tmdbId}`}` },
                                    { source: 'vidfast', sourceName: 'VidFast Ultra HD', kind: 'embed', url: `https://vidfast.pro/${isTv ? `tv/${tmdbId}/1/1` : `movie/${tmdbId}`}` },
                                ],
                            }),
                        });
                        return;
                    }
                    if (u.includes('/stream/resolve')) {
                        const isTv = tc.path.includes('dark') || tc.path.includes('jujutsu');
                        const tmdbId = tc.path.includes('gone-girl') ? 210577 : (tc.path.includes('dark') ? 70523 : 95479);
                        await route.fulfill({
                            status: 200,
                            contentType: 'application/json',
                            body: JSON.stringify({
                                status: 'success',
                                streams: [
                                    { label: '⚡ VidSrc Multi HD', provider: 'vidsrc_wtf', url: `https://vidsrc.wtf/api/1/${isTv ? `tv/?id=${tmdbId}&s=1&e=1` : `movie/?id=${tmdbId}`}`, format: 'embed', quality: '1080p', language: 'en' },
                                    { label: '⚡ VidFast Ultra HD', provider: 'vidfast', url: `https://vidfast.pro/${isTv ? `tv/${tmdbId}/1/1` : `movie/${tmdbId}`}`, format: 'embed', quality: '1080p', language: 'en' },
                                ],
                                availableLanguages: [{ code: 'en', name: 'English', dub: true, sub: true }],
                            }),
                        });
                        return;
                    }
                    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ items: [], seasons: [], languages: [], subtitles: [] }) });
                });
            }

            await page.goto(`${baseUrl}${tc.path}`, { waitUntil: 'domcontentloaded', timeout: 30000 });
            await page.waitForSelector('iframe[title="ShadowStream Built-in Player"]', { timeout: 20000 });
            await page.waitForTimeout(isLocal ? 2500 : 5500);

            const info = await page.evaluate(() => {
                const f = document.querySelector('iframe[title="ShadowStream Built-in Player"]');
                return f ? { src: f.src, sandbox: f.getAttribute('sandbox'), rect: f.getBoundingClientRect() } : null;
            });

            assert.ok(info && info.src, `${tc.label}: iframe src missing`);
            assert.ok(CLEAN_HOST_RE.test(info.src), `${tc.label}: expected clean default provider, got ${info.src}`);
            assert.ok(!/(vidstuck\.cc|vidnest\.fun)/i.test(info.src), `${tc.label}: default provider must NOT be vidstuck.cc or vidnest.fun`);

            if (!isLocal && info.rect && info.rect.width > 100) {
                const cx = info.rect.x + info.rect.width / 2;
                const cy = info.rect.y + info.rect.height / 2;
                for (let i = 0; i < 4; i++) {
                    await page.mouse.click(cx, cy).catch(() => {});
                    await page.waitForTimeout(900);
                }
            }

            assert.strictEqual(popups.length, 0, `${tc.label}: unexpected popups: ${popups.join(', ')}`);
            assert.strictEqual(topNavRedirect, false, `${tc.label}: unexpected top-window redirect: ${topNavRedirect}`);
            results.push({ label: tc.label, src: info.src, sandbox: info.sandbox, popups: popups.length, topNavRedirect });
            await ctx.close();
        }

        console.log(JSON.stringify(results, null, 2));
        console.log('ALL PROVIDER POPUP E2E CHECKS PASSED!');
    } finally {
        await browser.close();
        if (server) server.close();
    }
})().catch((err) => {
    console.error('PROVIDER POPUP E2E FAILED:', err);
    process.exit(1);
});
