/**
 * npx tsx scripts/make-icons.ts: writes the RunCoach app icons (the Summit mark)
 * to public/icons. The same drawing is `SummitMark` in components/coach/bottom-nav.tsx.
 * iPhones only accept PNG, and round the corners themselves, so theirs is square.
 */
import { writeFileSync } from 'node:fs';
import { chromium } from 'playwright-core';

const MARK = '<path d="M8 48L25 24L34 35L42 20L56 48Z" fill="#fff"/><circle cx="42" cy="18" r="6.5" fill="#E8590C" stroke="#12202E" stroke-width="3"/>';
const svg = (px: number, radius: number, scale = 1) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${px}" height="${px}" viewBox="0 0 64 64"><rect width="64" height="64" rx="${radius}" fill="#12202E"/><g transform="translate(${32 - 32 * scale} ${32 - 32 * scale}) scale(${scale})">${MARK}</g></svg>\n`;

async function main() {
  writeFileSync('public/icons/icon-192x192.svg', svg(192, 15));
  writeFileSync('public/icons/icon-512x512.svg', svg(512, 15));
  writeFileSync('public/icons/icon-maskable.svg', svg(512, 0, 0.78)); // Android crops up to 20% off each edge
  const browser = await chromium.launch({ channel: 'chrome' });
  const png = async (name: string, px: number, radius: number, scale?: number) => {
    const page = await browser.newPage({ viewport: { width: px, height: px } });
    await page.setContent(`<style>body{margin:0}svg{display:block}</style>${svg(px, radius, scale)}`);
    await page.screenshot({ path: `public/icons/${name}`, omitBackground: true });
    await page.close();
  };
  await png('apple-touch-icon.png', 180, 0, 0.92);
  await png('icon-192x192.png', 192, 15);
  await png('icon-512x512.png', 512, 15);
  await browser.close();
}
main().catch((e) => { console.error(String(e)); process.exit(1); });
