import {chromium} from 'playwright';

const BASE = process.env.TEST_BASE_URL || 'http://localhost:3000';
const PLAN = process.env.TEST_PLANS || '15s';

const res = await fetch(`${BASE}/api/debug/unlock-all-plans`, {
  method: 'POST',
  headers: {'Content-Type': 'application/json'},
});
const {token} = await res.json();
console.log('token ok?', Boolean(token));

const browser = await chromium.launch({
  channel: 'chrome',
  headless: true,
  args: [
    '--autoplay-policy=no-user-gesture-required',
    '--use-fake-ui-for-media-stream',
    '--use-fake-device-for-media-stream',
  ],
});
const ctx = await browser.newContext({
  viewport: {width: 720, height: 1280},
  permissions: ['camera', 'microphone'],
});
await ctx.addInitScript((cfg) => {
  try {
    sessionStorage.setItem('santa_pending_checkout', JSON.stringify({config: cfg}));
  } catch {
    // ignore
  }
}, {
  planId: PLAN,
  childName: 'Vinicius',
  childAge: '7',
  praise: 'muito corajoso',
  advice: 'continue gentil',
  farewellType: 'duendes',
  parentEmail: 'a@b.com',
});

const page = await ctx.newPage();
page.on('console', (m) => console.log('CONSOLE', m.type(), m.text().slice(0, 160)));
page.on('pageerror', (e) => console.log('PAGEERROR', e.message.slice(0, 200)));
page.on('requestfailed', (r) => console.log('REQFAIL', r.url().slice(0, 120), r.failure()?.errorText));

console.log('goto...');
await page.goto(`${BASE}/?chamada=true&plano=${PLAN}&token=${encodeURIComponent(token)}`, {
  waitUntil: 'domcontentloaded',
  timeout: 60000,
});

for (let i = 0; i < 14; i++) {
  await new Promise((r) => setTimeout(r, 3000));
  const info = await page.evaluate(() => {
    const ids = Array.from(document.querySelectorAll('[data-testid]')).map((e) =>
      e.getAttribute('data-testid')
    );
    const text = (document.body.innerText || '').replace(/\s+/g, ' ').slice(0, 140);
    return {ids, text, url: location.href.slice(0, 80)};
  });
  console.log(`t=${(i + 1) * 3}s ids=${JSON.stringify(info.ids)} text="${info.text}"`);
}

await browser.close();
