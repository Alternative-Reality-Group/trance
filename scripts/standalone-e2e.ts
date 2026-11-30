/**
 * End-to-end check of the standalone build: the whole runtime inside Chromium,
 * in a Web Worker, with no Trance server. The model provider is simulated at
 * the network level, so no key or account is needed, but everything else is
 * real: SQLite in the origin-private file system, the QuickJS sandbox, the
 * policy gate, persistence across reloads.
 *
 *   npm run build:standalone && npx tsx scripts/standalone-e2e.ts [screenshot-dir]
 *
 * Playwright is expected to be installed globally (it is not a project dependency).
 */
import { readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { extname, join, normalize, resolve } from 'node:path';

const { chromium } = createRequire(import.meta.url)('playwright') as any;
const DIST = resolve(import.meta.dirname, '..', 'web', 'dist-standalone');
const TYPES: Record<string, string> = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.wasm': 'application/wasm',
  '.json': 'application/json',
};

// Any static file server will do; this one exists only to keep the check self-contained.
const server = createServer((req, res) => {
  const path = normalize(new URL(req.url ?? '/', 'http://x').pathname === '/' ? '/index.html' : new URL(req.url!, 'http://x').pathname);
  const file = join(DIST, path);
  try {
    if (!file.startsWith(DIST) || !statSync(file).isFile()) throw new Error();
    res.writeHead(200, { 'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream' }).end(readFileSync(file));
  } catch {
    res.writeHead(404).end();
  }
});

/** What the simulated model replies, decided from the request it is sent. */
function modelReply(body: any): string {
  const system: string = body.instructions ?? '';
  const prompt: string = body.input?.[0]?.content?.[0]?.text ?? '';
  if (system.startsWith('You write a new capability')) {
    return JSON.stringify({
      description: 'Add a percentage to an amount. `total` is the result.',
      input: { type: 'object', properties: { amount: { type: 'number' }, percent: { type: 'number' } }, required: ['amount', 'percent'], additionalProperties: false },
      output: { type: 'object', properties: { total: { type: 'number' } }, required: ['total'], additionalProperties: false },
      hosts: [],
      store: false,
      idempotent: true,
      code: 'async function run(input) { return { total: input.amount * (1 + input.percent / 100) }; }',
      tests: [
        { name: 'quarter', input: { amount: 80, percent: 25 }, expect: { total: 100 } },
        { name: 'zero', input: { amount: 5, percent: 0 }, check: 'output.total === 5' },
      ],
    });
  }
  if (prompt.includes('(automatic follow-up)')) {
    return JSON.stringify({
      reply: 'Working it out.',
      nodes: [
        { id: 'p', cap: 'math.add_percent', in: { amount: 80, percent: 25 }, label: 'Calculating' },
        { id: 't', cap: 'text.format', in: { template: '80 plus 25 percent is {total}.', values: { total: { $ref: 'p.total' } } } },
        { id: 's', cap: 'speech.say', in: { text: { $ref: 't.text' } } },
      ],
    });
  }
  if (prompt.includes('percent')) {
    return JSON.stringify({
      reply: 'I will build a capability for that.',
      nodes: [{ id: 'c', cap: 'capability.create', in: { name: 'math.add_percent', purpose: 'Add a percentage to an amount' }, label: 'Building it' }],
    });
  }
  return JSON.stringify({
    reply: 'Here is a counter.',
    nodes: [
      {
        id: 's',
        cap: 'surface.show',
        label: 'Showing a counter',
        in: {
          surfaceId: 'counter',
          title: 'Counter',
          data: { count: 0 },
          components: [
            { id: 'root', component: 'Column', children: ['t', 'b'] },
            { id: 't', component: 'Text', text: { path: '/count' } },
            { id: 'bt', component: 'Text', text: 'Add one' },
            { id: 'b', component: 'Button', child: 'bt', action: { event: { name: 'surface.add_to_number', context: { surfaceId: 'counter', path: '/count' } } } },
          ],
        },
      },
    ],
  });
}

const sse = (text: string) =>
  [
    { type: 'response.output_text.delta', delta: text },
    { type: 'response.completed', response: { usage: { input_tokens: 1, output_tokens: 1 } } },
  ]
    .map((e) => `data: ${JSON.stringify(e)}\n\n`)
    .join('');

async function main() {
  const out = process.argv[2];
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://localhost:${(server.address() as { port: number }).port}`;
  const browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1100, height: 760 } });
  const seen: string[] = [];
  await context.route('https://api.openai.com/**', async (route: any) => {
    const url = new URL(route.request().url());
    seen.push(url.pathname);
    const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' };
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: { ...cors, 'Access-Control-Allow-Methods': 'GET, POST' } });
    if (url.pathname === '/v1/models') return route.fulfill({ status: 200, headers: cors, json: { data: [] } });
    if (url.pathname === '/v1/responses') {
      return route.fulfill({ status: 200, headers: { ...cors, 'Content-Type': 'text/event-stream' }, body: sse(modelReply(route.request().postDataJSON())) });
    }
    return route.fulfill({ status: 404, headers: cors });
  });
  const page = await context.newPage();
  const problems: string[] = [];
  page.on('pageerror', (e: Error) => problems.push(`page: ${e.message}`));
  page.on('console', (m: any) => m.type() === 'error' && problems.push(`console: ${m.text()}`));
  const step = (s: string) => console.log(`  ✓ ${s}`);

  await page.goto(base);
  await page.getByLabel('OpenAI API key').waitFor({ timeout: 20_000 });
  step('the runtime started in the browser and asked for a key');
  await page.getByLabel('OpenAI API key').fill('sk-test-00000000000000000000');
  await page.getByRole('button', { name: 'Connect' }).click();
  await page.getByText('Connected').waitFor();
  step('key checked with the provider and kept');

  await page.getByLabel('Request').fill('a counter please');
  await page.getByRole('button', { name: 'Send' }).click();
  await page.locator('[data-surface]').first().waitFor({ timeout: 15_000 });
  await page.getByRole('button', { name: 'Add one' }).click();
  await page.getByRole('button', { name: 'Add one' }).click();
  await page.waitForFunction(() => document.querySelector('[data-surface]')?.textContent?.includes('2'));
  step('a surface was planned, shown and used, with button presses handled without a model');

  await page.getByLabel('Request').fill('What is 80 plus 25 percent?');
  await page.getByRole('button', { name: 'Send' }).click();
  await page.getByText('80 plus 25 percent is 100.').first().waitFor({ state: 'attached', timeout: 30_000 });
  step('a new capability was written, tested in the QuickJS sandbox inside the worker, registered and used');
  if (out) await page.screenshot({ path: join(out, 'standalone.png') });

  await page.reload();
  await page.getByText('Connected').waitFor({ timeout: 20_000 });
  await page.locator('[data-surface]').first().waitFor({ timeout: 10_000 });
  const text = await page.locator('[data-surface]').first().innerText();
  if (!text.includes('2')) throw new Error(`after reload the counter shows: ${text}`);
  const calls = seen.length;
  await page.getByRole('button', { name: 'Add one' }).click();
  await page.waitForFunction(() => document.querySelector('[data-surface]')?.textContent?.includes('3'));
  if (seen.length !== calls) throw new Error('a button press called the model');
  step('after a reload the key, the surface and its data were still there (origin-private file system)');

  const second = await context.newPage();
  await second.goto(base);
  await second.getByText(/could not start/).waitFor({ timeout: 20_000 });
  step('a second tab is told the runtime is already open, instead of silently using empty storage');

  await browser.close();
  server.close();
  if (problems.length) throw new Error(`errors in the page:\n${problems.join('\n')}`);
  console.log('standalone build: all checks passed');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
