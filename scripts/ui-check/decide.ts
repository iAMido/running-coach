/**
 * bun run ui:decide [--out dir]   (needs DEMO_SCENARIO=tired or exhausted bun run ui:demo)
 *
 * Walks the "recovery check disagrees with the plan" flow: the pop-up opens by
 * itself once, each choice changes the plan as promised, undo puts it back,
 * the coach's own decision (exhausted) applies itself and can be taken back,
 * and the plan page shows the same advice. Saves a screenshot of each step.
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { encode } from 'next-auth/jwt';
import { chromium } from 'playwright-core';
import { BASE, DEMO_SECRET } from './env';
import { DEMO_USER } from './seed';

const i = process.argv.indexOf('--out'), out = i > 0 ? process.argv[i + 1] : 'ui-shots/decide';
const j = process.argv.indexOf('--sizes'), only = j > 0 ? process.argv[j + 1] : null;
const SIZES = { phone: { width: 390, height: 844 }, small: { width: 320, height: 640 }, desktop: { width: 1440, height: 900 } };
mkdirSync(out, { recursive: true });

async function main() {
  const token = await encode({ token: { name: 'Demo Runner', email: DEMO_USER, sub: 'demo' }, secret: DEMO_SECRET });
  const browser = await chromium.launch({ channel: 'chrome', timeout: 15_000 });
  let failed = 0;
  const ok = (name: string, pass: boolean, extra = '') => { if (!pass) failed++; console.log(`${pass ? 'ok  ' : 'FAIL'} ${name}${pass ? '' : ` ${extra}`}`); };
  for (const [size, viewport] of Object.entries(SIZES).filter(([s]) => !only || only.split(',').includes(s))) {
    const ctx = await browser.newContext({ viewport, deviceScaleFactor: size === 'desktop' ? 1 : 2, isMobile: size !== 'desktop', hasTouch: size !== 'desktop', timezoneId: 'Asia/Jerusalem', reducedMotion: 'reduce', serviceWorkers: 'block' });
    await ctx.addCookies([{ name: 'next-auth.session-token', value: token, url: BASE }]);
    const page = await ctx.newPage();
    page.on('pageerror', (e) => ok(`${size} page error`, false, e.message));
    const shot = (n: string) => page.screenshot({ path: join(out, `${n}-${size}.png`) });
    const sheet = page.locator('dialog[open]'), h1 = page.locator('h1').first();
    const has = (t: string) => page.getByText(t).first().waitFor({ timeout: 6_000 }).then(() => true, () => false);
    const pick = async (title: string) => { await sheet.getByRole('button', { name: new RegExp(`^${title}`) }).click(); await sheet.waitFor({ state: 'detached', timeout: 8_000 }).catch(() => {}); };
    const undo = async () => { await page.getByRole('button', { name: 'Change my choice' }).click(); return page.getByRole('button', { name: 'More options' }).waitFor({ timeout: 8_000 }).then(() => true, () => false); };

    await page.goto(`${BASE}/coach`, { waitUntil: 'load' });
    ok(`${size} pop-up opens by itself`, await sheet.waitFor({ timeout: 8_000 }).then(() => true, () => false));
    if (await sheet.getByText('No run today').count()) {
      await shot('7-coach-decided');
      await sheet.getByRole('button', { name: 'OK, I will rest' }).click();
      ok(`${size} coach skipped the run and says why`, (await h1.innerText()) === 'No run today' && await has('The plan was') && await has('three days running'), await h1.innerText());
      await shot('8-hard-stop');
      await page.reload({ waitUntil: 'load' });
      await page.waitForTimeout(1_600);
      ok(`${size} told once`, (await sheet.count()) === 0);
      await page.getByRole('button', { name: 'I want to change this' }).click();
      ok(`${size} taken back: his choice now`, await has('What do you want to do?'));
      await page.reload({ waitUntil: 'load' });
      await page.waitForTimeout(1_600);
      ok(`${size} coach does not decide twice`, (await h1.innerText()) === 'Rest today', await h1.innerText());
      await ctx.close();
      break; // the demo day is decided once: --sizes picks which size sees it
    }
    const small = await sheet.locator('button, a').evaluateAll((b) => b.filter((e) => e.getBoundingClientRect().height < 40).length);
    const wide = await sheet.evaluate((d) => d.scrollWidth > d.clientWidth + 1);
    ok(`${size} pop-up fits, buttons big enough`, !small && !wide, `small=${small} wide=${wide}`);
    await shot('1-popup');
    await page.keyboard.press('Escape');
    ok(`${size} home says one thing`, (await h1.innerText()) === 'Rest today' && await has('It is recommended:'), await h1.innerText());
    await shot('2-home');
    await page.reload({ waitUntil: 'load' });
    await page.waitForTimeout(1_600);
    ok(`${size} does not ask twice`, (await sheet.count()) === 0);

    await page.goto(`${BASE}/coach/plan`, { waitUntil: 'load' });
    await page.locator('button[aria-current="date"]').first().click();
    ok(`${size} plan page shows the advice`, await has('Advice for today: rest instead'));
    await shot('3-plan-day');
    await sheet.getByRole('button', { name: 'Choose what to do' }).click();
    await pick('Rest today');
    await page.goto(`${BASE}/coach`, { waitUntil: 'load' });
    ok(`${size} rest is in the plan`, (await h1.innerText()) === 'Rest day' && await has('You chose to rest.'), await h1.innerText());
    await shot('4-rested');
    ok(`${size} undo asks again`, await undo());
    await page.getByRole('button', { name: 'Run as planned' }).click();
    ok(`${size} blue-area button`, await has('You chose to run as planned.'));
    ok(`${size} undo blue-area button`, await undo());
    for (const [title, text] of [['Run easy instead', 'You chose an easy run.'], ['Do it as planned', 'You chose to run as planned.']]) {
      await page.getByRole('button', { name: 'More options' }).click();
      await pick(title);
      ok(`${size} ${title}`, await has(text));
      await shot(title.startsWith('Run') ? '5-easy' : '6-kept');
      ok(`${size} undo ${title}`, await undo());
    }
    const stale = await page.evaluate(() => fetch('/api/coach/today', { method: 'POST', body: JSON.stringify({ day: '2020-01-01', choice: 'rest' }) }).then((r) => r.status));
    ok(`${size} another day is refused`, stale === 409, String(stale));
    await ctx.close();
  }
  await browser.close();
  console.log(failed ? `${failed} problem(s)` : 'decision flow clean');
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(String(e)); process.exit(1); });
