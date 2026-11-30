/**
 * End-to-end check in a real browser with a fake microphone and camera.
 * Uses the live models, so it is run by hand rather than with the unit tests:
 *   npm run build && npx tsx scripts/e2e.ts <spoken-request.wav> <output-dir>
 * Set MOBILE=1 to run it as a phone, arriving through a proxy with the access key.
 */
import { mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer } from '../src/platforms/node/server';

// Playwright is expected to be installed globally (it is not a project dependency).
const { chromium, devices } = createRequire(import.meta.url)('playwright') as any;
const mobile = !!process.env.MOBILE;

async function main() {
  const [wav, out = '.'] = process.argv.slice(2);
  const dbPath = join(mkdtempSync(join(tmpdir(), 'e2e-')), 'env.db');
  let s = await startServer({ dbPath, port: 0 });
  const browser = await chromium.launch({
    args: [
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      ...(wav ? [`--use-file-for-fake-audio-capture=${wav}%noloop`] : []),
    ],
  });
  const context = await browser.newContext(
    mobile
      ? { ...devices['Pixel 7'], extraHTTPHeaders: { 'x-forwarded-for': '203.0.113.9' } }
      : { viewport: { width: 1280, height: 800 } },
  );
  const page = await context.newPage();
  const shot = (name: string) => page.screenshot({ path: join(out, `${mobile ? 'm' : ''}${name}.png`) });
  const closeSheet = async () => {
    const close = page.getByRole('button', { name: 'Close' });
    if (await close.isVisible()) await close.click();
  };
  page.on('pageerror', (e: Error) => console.log('PAGE ERROR', e.stack?.split('\n').slice(0, 4).join(' <- ')));
  const t = () => `${((performance.now() - t0) / 1000).toFixed(1)}s`;
  if (mobile) {
    const refused = await page.goto(`http://127.0.0.1:${s.port}/`);
    console.log('without the key:', refused.status());
  }
  await page.goto(`http://127.0.0.1:${s.port}${mobile ? s.accessPath : '/'}`);
  await page.getByText('Connected').waitFor();
  let t0 = performance.now();

  if (wav) {
    await page.getByRole('button', { name: 'Speak' }).click();
    await page.locator('.said').first().waitFor({ state: 'attached', timeout: 30_000 });
    console.log(t(), 'heard:', await page.locator('.said').first().textContent());
    await page.getByRole('button', { name: 'Allow once' }).waitFor({ timeout: 30_000 });
    console.log(t(), 'approval requested');
    await shot('1-approval');
    await page.getByRole('button', { name: 'Allow once' }).click();
    await page.locator('[data-plan-status]:not([data-plan-status="running"])').first().waitFor({ state: 'attached', timeout: 60_000 });
    await page.waitForTimeout(500);
    console.log(t(), 'plan finished');
    console.log((await page.locator('.reply').allTextContents()).join(' | '));
    await shot('2-camera-answer');
    await closeSheet();
    await shot('2b-strip');
  }

  t0 = performance.now();
  await page.getByLabel('Request').fill('Put up a notepad called Groceries with a field for a note');
  await page.getByRole('button', { name: 'Send' }).click();
  await page.locator('[data-surface]').first().waitFor({ timeout: 60_000 });
  console.log(t(), 'surface appeared');
  await page.locator('[data-surface] input, [data-surface] textarea').first().fill('oat milk, lemons');
  await page.waitForTimeout(900);
  await shot('3-surface');

  // Restart the whole runtime: the surface and what was typed must come back.
  await s.close();
  s = await startServer({ dbPath, port: s.port, accessKey: s.accessPath.split('=')[1] });
  await page.reload();
  await page.locator('[data-surface]').first().waitFor({ timeout: 15_000 });
  const kept = await page.locator('[data-surface] input, [data-surface] textarea').first().inputValue();
  console.log('after restart, field contains:', JSON.stringify(kept));
  await shot('4-after-restart');

  await browser.close();
  await s.close();
}

main().catch((e) => (console.error(e), process.exit(1)));
