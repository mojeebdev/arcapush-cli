import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { wordmark, terminalText, onboardingScreen } from '../dist/ui.js';
import { apiBase, readStoredToken, writeStoredToken, clearStoredToken, detectProject } from '../dist/lib.js';

const cli = resolve('dist/cli.js');
const temp = mkdtempSync(join(tmpdir(), 'arcapush-test-'));
const calls = [];
const server = createServer(async (req, res) => {
  let raw = ''; for await (const chunk of req) raw += chunk;
  const body = raw ? JSON.parse(raw) : null;
  calls.push({ path: req.url, method: req.method, body, auth: req.headers.authorization });
  res.setHeader('content-type', 'application/json');
  if (req.url === '/api/v1/cli/submissions' && req.method === 'GET') return res.end(JSON.stringify({ contractVersion: 1, types: {}, media: {} }));
  if (req.url?.startsWith('/api/v1/cli/search?q=')) { assert.equal(req.headers.authorization, undefined, 'search needs no account'); return res.end(JSON.stringify({ query: 'x', count: 1, results: [{ kind: 'product', title: 'Billable\u001b[2J', summary: 'Invoicing', category: 'Finance', url: 'https://arcapush.com/startup/finance/billable' }] })); }
  if (req.url === '/api/v1/cli/not-here') { res.statusCode = 404; res.setHeader('content-type', 'text/html'); return res.end('<!doctype html><title>404</title>'); }
  if (req.headers.authorization === 'Bearer apc_revoked') { res.statusCode = 401; return res.end('{"error":"Unauthorized","code":"token_invalid"}'); }
  if (req.headers.authorization !== 'Bearer apc_test') { res.statusCode = 401; return res.end('{"error":"Unauthorized"}'); }
  if (body?.payload?.name === 'Paused account') { res.statusCode = 403; return res.end(JSON.stringify({ error: 'Your account is paused. Open your dashboard for support.', code: 'account_paused' })); }
  if (body?.payload?.name === 'Reject me') { res.statusCode = 422; return res.end('{"error":"Invalid listing"}'); }
  if (req.url?.startsWith('/api/v1/cli/submissions?contextId=')) { res.statusCode = 404; return res.end('{"error":"Submission draft not found."}'); }
  if (body?.payload?.name === 'Undeclared account') { res.statusCode = 403; return res.end(JSON.stringify({ error: "Confirm you're 18 or older in your browser before publishing: sign in to Arcapush and open /dashboard.", code: 'declaration_required' })); }
  if (req.url === '/api/v1/cli/ship') {
    if (body.action === 'validate') return res.end(JSON.stringify({ success: true, valid: true, review: { type: body.type, id: body.id, listing: 'Test build', body: body.body, link: body.link ?? null } }));
    res.statusCode = 201; return res.end(JSON.stringify({ success: true, id: 'post-1', duplicate: false, url: 'https://arcapush.com/test-build' }));
  }
  if (req.url?.startsWith('/api/v1/cli/featured')) {
    if (req.method === 'GET' && req.url.includes('reference=')) return res.end(JSON.stringify({ reference: 'LC-20261207-CARD1', status: 'checkout_pending', paid: false, paymentMethod: 'card' }));
    if (body?.paymentMethod === 'card') {
      if (body.action === 'prepare') return res.end(JSON.stringify({ review: { listing: 'Test build', priceUsd: 49, paymentMethod: 'card', currency: 'USD' }, next: 'Show it.' }));
      assert.equal(body.payment, undefined); assert.equal(body.acceptance?.termsAccepted, true);
      res.statusCode = 201; return res.end(JSON.stringify({ outcome: 'checkout_open', paid: false, reference: 'LC-20261207-CARD1', checkoutUrl: 'https://whop.com/checkout/ch_test' }));
    }
    if (req.method === 'GET') return res.end(JSON.stringify({ listings: [{ type: 'agent', id: 'abc_123', name: 'Test build', tagline: 'x' }], packages: [{ key: 'banner_spotlight', name: 'Featured', priceUsd: 49, days: 7 }, { key: 'launch_campaign', name: 'Launch', priceUsd: 149, days: 7 }], payment: { methods: ['usdc'] }, terms: { url: 'https://arcapush.com/featured-terms', version: '1' } }));
    const paymentRequired = { x402Version: 2, accepts: [{ scheme: 'exact', network: 'eip155:8453', amount: '49000000' }] };
    if (body.action === 'prepare') { res.statusCode = 402; return res.end(JSON.stringify({ review: { listing: 'Test build', package: 'Featured', priceUsd: 49 }, paymentRequired })); }
    if (!body.payment) { res.statusCode = 402; return res.end(JSON.stringify({ paymentRequired })); }
    res.statusCode = 201; return res.end(JSON.stringify({ success: true, campaignId: 'camp-1', settlement: { transaction: '0xabc', network: 'eip155:8453' } }));
  }
  if (req.url === '/api/v1/cli/listings') return res.end(JSON.stringify({ success: true, count: 1, listings: [{ type: 'agent', id: 'abc_123', name: 'Test build', tagline: 'x', status: 'pending_review', url: 'https://arcapush.com/agents/test-build' }] }));
  if (req.url === '/api/v1/cli/agents') return res.end(JSON.stringify({ success: true, open: true, count: 0, agents: [], listingsWaiting: 0 }));
  if (req.url?.endsWith('/edit')) {
    if (body.action === 'validate') return res.end(JSON.stringify({ success: true, valid: true, fingerprint: 'f'.repeat(64), review: { listing: 'Test build', url: 'https://arcapush.com/test-build', publication: 'Live at once.', changes: Object.entries(body.changes).map(([field, after]) => ({ field, before: 'old', after })) } }));
    if (body.fingerprint !== 'f'.repeat(64)) { res.statusCode = 409; return res.end('{"error":"This listing changed.","code":"listing_changed"}'); }
    return res.end(JSON.stringify({ success: true, applied: true }));
  }
  if (body?.action === 'validate') return res.end(JSON.stringify({ valid: true, contextId: body.contextId }));
  if (body?.action === 'submit') return res.end(JSON.stringify({ success: true, id: 'test-id', slug: 'test-build', type: body.type, status: body.type === 'product' ? 'pending_review' : 'published', href: '/test-build', message: 'Received.' }));
  return res.end(JSON.stringify({ success: true, name: 'Test build', status: 'published', url: 'https://arcapush.com/test-build' }));
});
server.listen(0, '127.0.0.1'); await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;
const env = { ...process.env, ARCAPUSH_API_URL: base, ARCAPUSH_TOKEN: 'apc_test', XDG_CONFIG_HOME: temp, APPDATA: temp, NO_COLOR: '1' };
function run(args, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], { cwd: temp, env: { ...env, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', x => stdout += x); child.stderr.on('data', x => stderr += x);
    child.on('error', reject); child.on('close', code => resolve({ code, stdout, stderr }));
  });
}
const input = type => ({ type, payload: { name: 'Test build', tagline: 'A useful builder tool', category: 'Developer Tools', problemStatement: 'A useful tool that saves builders time every day.', website: 'https://example.com', founderName: 'Test Builder' } });

test.after(async () => { server.close(); await once(server, 'close'); rmSync(temp, { recursive: true, force: true }); });
test('wordmark fits narrow and wide terminals; terminal control sequences are stripped', () => {
  assert.equal(wordmark(40).split('\n').length, 5);
  assert.ok(wordmark(40).split('\n').every(x => x.length === 31));
  assert.equal(wordmark(80, true).split('\n').length, 5);
  assert.ok(wordmark(80, true).split('\n').every(x => x.length === 47));
  assert.ok(!terminalText('\x1b[2Junsafe').includes('\x1b'));
});
test('onboarding keeps four stages and type selection readable at narrow widths', () => {
  const shortScreen = onboardingScreen(2, 'product', { width: 40, height: 21, color: false });
  assert.ok(shortScreen.trimEnd().split('\n').length <= 21, 'Logo would scroll off a 24-row terminal');
  for (const width of [20, 32, 40, 47, 80, 120]) {
    const screen = onboardingScreen(2, 'agent', { width, color: false, ascii: true });
    assert.ok(screen.split('\n').every(line => line.length <= width), `Overflow at ${width} columns`);
    assert.match(screen, />  02/);
    assert.match(screen, /\(\*\) AI agent/);
    assert.ok(!screen.includes('\x1b'));
    assert.ok(!/[^\x00-\x7f]/.test(screen));
    assert.ok(!screen.includes('Submit a build'));
  }
});
test('metadata suggestions strip repository credentials and query secrets', () => {
  const dir = mkdtempSync(join(temp, 'metadata-'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'demo', homepage: 'https://user:password@example.com/?secret=value', repository: 'https://user:token@github.com/example/demo.git?token=value' }));
  const detected = detectProject(dir);
  assert.equal(detected.website, 'https://example.com/');
  assert.equal(detected.repositoryUrl, 'https://github.com/example/demo');
  assert.ok(!JSON.stringify(detected).includes('password'));
});
test('noninteractive invocation exits instead of hanging or silently submitting', async () => {
  const result = await run([]); assert.equal(result.code, 1); assert.match(result.stderr, /terminal/);
  const json = await run(['submit', '--json']); assert.equal(json.code, 1); assert.match(JSON.parse(json.stdout).error, /requires --input/);
});
test('schema and help do not require credentials', async () => {
  assert.equal((await run(['--help'], { ARCAPUSH_TOKEN: '' })).code, 0);
  const result = await run(['schema', '--json'], { ARCAPUSH_TOKEN: '' }); assert.equal(JSON.parse(result.stdout).contractVersion, 1);
});
test('dry-run validates without a submission or linking file', async () => {
  const file = join(temp, 'dry.json'); writeFileSync(file, JSON.stringify(input('product')));
  const before = calls.length;
  const result = await run(['submit', '--input', file, '--dry-run', '--json']);
  assert.equal(result.code, 0, result.stderr + result.stdout); assert.equal(JSON.parse(result.stdout).valid, true);
  assert.deepEqual(calls.slice(before).map(c => c.body.action), ['validate']);
});
test('all three listing types submit with stable retry IDs and machine-readable output', async () => {
  for (const type of ['product', 'agent', 'hackathon']) {
    const file = join(temp, `${type}.json`); writeFileSync(file, JSON.stringify(input(type)));
    const first = await run(['submit', '--input', file, '--yes', '--json']);
    assert.equal(first.code, 0, first.stdout + first.stderr); assert.equal(JSON.parse(first.stdout).type, type);
    const contextId = JSON.parse(readFileSync(file)).contextId; assert.ok(contextId);
    await run(['submit', `--input=${file}`, '--yes', '--json']);
    assert.equal(calls.at(-1).body.contextId, contextId);
    const linked = JSON.parse(readFileSync(join(temp, 'arcapush.json'))); assert.equal(linked.type, type); assert.equal(linked.apiUrl, base);
  }
});
test('missing explicit approval fails without sending submit', async () => {
  const file = join(temp, 'approve.json'); writeFileSync(file, JSON.stringify(input('product')));
  const before = calls.length; const result = await run(['submit', '--input', file, '--json']);
  assert.equal(result.code, 1); assert.ok(!calls.slice(before).some(c => c.body?.action === 'submit'));
});
test('validation errors remain errors and do not submit', async () => {
  const data = input('product'); data.payload.name = 'Reject me';
  const file = join(temp, 'invalid.json'); writeFileSync(file, JSON.stringify(data));
  const before = calls.length; const result = await run(['submit', '--input', file, '--yes', '--json']);
  assert.equal(result.code, 1); assert.equal(JSON.parse(result.stdout).status, 422); assert.equal(calls.length, before + 1);
});
test('saved credentials are isolated by origin', () => {
  const original = { ...process.env };
  try {
    process.env.XDG_CONFIG_HOME = temp; process.env.APPDATA = temp; delete process.env.ARCAPUSH_TOKEN;
    process.env.ARCAPUSH_API_URL = 'https://arcapush.com'; writeStoredToken('apc_production'); assert.equal(readStoredToken(), 'apc_production');
    process.env.ARCAPUSH_API_URL = 'https://staging.example.com'; assert.equal(readStoredToken(), null);
    process.env.ARCAPUSH_API_URL = 'http://remote.example.com'; assert.throws(apiBase, /HTTPS/);
    process.env.ARCAPUSH_API_URL = 'https://arcapush.com'; clearStoredToken(); assert.equal(readStoredToken(), null);
  } finally { process.env = original; }
});
test('MCP performs a real stdio handshake and prepare/approve/submit flow', async () => {
  const transport = new StdioClientTransport({ command: process.execPath, args: [cli, 'mcp', '--local'], env, stderr: 'pipe' });
  const client = new Client({ name: 'arcapush-test', version: '1.0.0' });
  try {
    await client.connect(transport);
    const list = await client.listTools(); assert.equal(list.tools.length, 12);
    assert.equal(list.tools.find(x => x.name === 'arcapush_submit').annotations.readOnlyHint, false);
    const reviewResult = await client.callTool({ name: 'arcapush_prepare_submission', arguments: input('agent') });
    assert.ok(!reviewResult.isError, JSON.stringify(reviewResult));
    const review = JSON.parse(reviewResult.content[0].text); assert.equal(review.review.type, 'agent');
    const invalid = await client.callTool({ name: 'arcapush_submit', arguments: { confirmationId: review.confirmationId, confirmed: false } }); assert.equal(invalid.isError, true);
    const before = calls.length;
    const receipt = await client.callTool({ name: 'arcapush_submit', arguments: { confirmationId: review.confirmationId, confirmed: true } });
    assert.ok(!receipt.isError); assert.equal(JSON.parse(receipt.content[0].text).status, 'published');
    await client.callTool({ name: 'arcapush_submit', arguments: { confirmationId: review.confirmationId, confirmed: true } });
    assert.equal(calls.length, before + 1);
  } finally { await client.close(); }
});

test('CLI and MCP preserve policy errors without attempting submission', async () => {
  const data = input('product'); data.payload.name = 'Paused account';
  const file = join(temp, 'paused.json'); writeFileSync(file, JSON.stringify(data));
  const before = calls.length;
  const result = await run(['submit', '--input', file, '--yes', '--json']);
  assert.equal(result.code, 1);
  assert.equal(JSON.parse(result.stdout).details.code, 'account_paused');
  const client = new Client({ name: 'policy-test', version: '1.0.0' });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli, 'mcp', '--local'], env, stderr: 'pipe' }));
    const reply = await client.callTool({ name: 'arcapush_prepare_submission', arguments: data });
    assert.equal(reply.isError, true);
    assert.equal(JSON.parse(reply.content[0].text).details.code, 'account_paused');
  } finally { await client.close(); }
  assert.ok(!calls.slice(before).some(call => call.body?.action === 'submit'));
});

test('API errors keep the server message; only bodiless failures fall back', async () => {
  const { request, apiErrorMessage } = await import('../dist/submissions.js');
  const saved = { url: process.env.ARCAPUSH_API_URL, token: process.env.ARCAPUSH_TOKEN };
  process.env.ARCAPUSH_API_URL = base; process.env.ARCAPUSH_TOKEN = 'apc_test';
  try {
    // A missing draft is a missing draft, not an outdated server.
    await assert.rejects(request('/api/v1/cli/submissions?contextId=00000000-0000-4000-8000-000000000000'), { message: 'Submission draft not found.', status: 404 });
    await assert.rejects(request('/api/v1/cli/not-here'), /does not offer that CLI endpoint/);
    process.env.ARCAPUSH_TOKEN = 'apc_revoked';
    await assert.rejects(request('/api/v1/cli/listings/product/x'), (error) => /expired or was revoked\. Run arcapush login\./.test(error.message) && error.details.code === 'token_invalid');
  } finally {
    process.env.ARCAPUSH_API_URL = saved.url; process.env.ARCAPUSH_TOKEN = saved.token;
  }
  assert.equal(apiErrorMessage(403, { error: 'Your account is paused.', code: 'account_paused' }, true), 'Your account is paused.');
  assert.equal(apiErrorMessage(500, {}, true), 'API request failed (500).');
});

test('declaration_required points to the configured origin dashboard and never submits', async () => {
  const data = input('product'); data.payload.name = 'Undeclared account';
  const file = join(temp, 'undeclared.json'); writeFileSync(file, JSON.stringify(data));
  const before = calls.length;
  const result = await run(['submit', '--input', file, '--yes']);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /18 or older/);
  assert.ok(result.stderr.includes(`${base}/dashboard`), result.stderr);
  assert.ok(!calls.slice(before).some(call => call.body?.action === 'submit'));
});

test('MCP configuration defaults to URL and retains explicit local mode', async () => {
  const remote = await run(['mcp-config']);
  assert.equal(remote.code, 0);
  assert.equal(JSON.parse(remote.stdout).mcpServers.arcapush.url, 'https://mcp.arcapush.com/mcp');
  const local = await run(['mcp-config', '--local']);
  assert.equal(local.code, 0);
  assert.deepEqual(JSON.parse(local.stdout).mcpServers.arcapush.args, ['mcp', '--local']);
});
test('ship validates first, needs approval, and posts exactly the reviewed text', async () => {
  let before = calls.length;
  const dry = await run(['ship', 'Shipped dark mode.', '--listing', 'agent:abc_123', '--dry-run', '--json']);
  assert.equal(dry.code, 0, dry.stderr + dry.stdout);
  assert.equal(JSON.parse(dry.stdout).review.body, 'Shipped dark mode.');
  assert.deepEqual(calls.slice(before).map(c => c.body.action), ['validate']);
  before = calls.length;
  const unapproved = await run(['ship', 'Shipped dark mode.', '--listing', 'agent:abc_123', '--json']);
  assert.equal(unapproved.code, 1);
  assert.ok(!calls.slice(before).some(c => c.body?.action === 'post'));
  before = calls.length;
  const posted = await run(['ship', 'Shipped dark mode.', '--listing', 'agent:abc_123', '--link', 'https://example.com/changelog', '--yes', '--json']);
  assert.equal(posted.code, 0, posted.stderr + posted.stdout);
  const sent = calls.slice(before).map(c => c.body);
  assert.deepEqual(sent.map(b => b.action), ['validate', 'post']);
  assert.deepEqual(sent[1], { type: 'agent', id: 'abc_123', body: 'Shipped dark mode.', link: 'https://example.com/changelog', action: 'post' });
  assert.equal((await run(['ship', 'x'.repeat(501), '--listing', 'agent:abc_123', '--yes', '--json'])).code, 1);
  assert.equal((await run(['ship', 'ok', '--listing', 'nope', '--yes', '--json'])).code, 1);
  assert.equal((await run(['ship', 'ok', '--listing', 'agent:abc', '--link', 'http://insecure.test', '--yes', '--json'])).code, 1);
});
test('feature lists packages and listings and builds the checkout URL without buying anything', async () => {
  const before = calls.length;
  const out = await run(['feature', '--listing', 'agent:abc_123', '--package', 'launch', '--json']);
  assert.equal(out.code, 0, out.stderr);
  const data = JSON.parse(out.stdout);
  assert.equal(data.packages.length, 2);
  assert.equal(data.checkoutUrl, `${base}/dashboard/projects/agent/abc_123/boost?package=launch_campaign`);
  assert.equal(data.terms, 'https://arcapush.com/featured-terms');
  assert.ok(calls.slice(before).every(call => call.method === 'GET'));
  const general = JSON.parse((await run(['feature', '--json'])).stdout);
  assert.equal(general.checkoutUrl, `${base}/dashboard/boost`);
  assert.equal((await run(['feature', '--package', 'gold', '--json'])).code, 1);
  assert.equal((await run(['feature', '--listing', 'agent:not_mine', '--json'])).code, 1);
  assert.equal((await run(['feature', '--listing', 'nope', '--json'])).code, 1);
});
test('MCP get featured prepares without paying and purchases only with approval, acceptance and payment', async () => {
  const client = new Client({ name: 'arcapush-test', version: '1.0.0' });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli, 'mcp', '--local'], env, stderr: 'pipe' }));
    const listed = await client.callTool({ name: 'arcapush_get_featured', arguments: { action: 'list' } });
    assert.ok(!listed.isError); assert.equal(JSON.parse(listed.content[0].text).packages[0].key, 'banner_spotlight');
    const prepared = await client.callTool({ name: 'arcapush_get_featured', arguments: { action: 'prepare', listingType: 'agent', listingId: 'abc_123', packageKey: 'banner_spotlight' } });
    assert.equal(prepared.isError, true);
    assert.equal(prepared.structuredContent.x402Version, 2);
    assert.equal(prepared.structuredContent.review.priceUsd, 49);
    const { confirmationId } = prepared.structuredContent;
    const acceptance = { role: 'Founder', termsAccepted: true, adultConfirmed: true, authorityConfirmed: true };
    const before = calls.length;
    assert.equal((await client.callTool({ name: 'arcapush_get_featured', arguments: { action: 'purchase', confirmationId } })).isError, true);
    assert.equal((await client.callTool({ name: 'arcapush_get_featured', arguments: { action: 'purchase', confirmationId, confirmed: true } })).isError, true);
    assert.equal(calls.length, before);
    const unpaid = await client.callTool({ name: 'arcapush_get_featured', arguments: { action: 'purchase', confirmationId, confirmed: true, acceptance } });
    assert.equal(unpaid.isError, true); assert.equal(unpaid.structuredContent.x402Version, 2);
    const paid = await client.callTool({ name: 'arcapush_get_featured', arguments: { action: 'purchase', confirmationId, confirmed: true, acceptance, payment: { x402Version: 2, payload: { signature: '0x1' } } } });
    assert.ok(!paid.isError, JSON.stringify(paid));
    assert.equal(JSON.parse(paid.content[0].text).campaignId, 'camp-1');
    const sent = calls.at(-1);
    assert.equal(sent.body.action, 'purchase'); assert.equal(sent.body.packageKey, 'banner_spotlight'); assert.deepEqual(sent.body.acceptance, acceptance);
    assert.equal((await client.callTool({ name: 'arcapush_get_featured', arguments: { action: 'purchase', confirmationId, confirmed: true, acceptance } })).isError, true);
  } finally { await client.close(); }
});
test('MCP get featured by card returns a checkout link for the person and never sends a payment', async () => {
  const client = new Client({ name: 'arcapush-test', version: '1.0.0' });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli, 'mcp', '--local'], env, stderr: 'pipe' }));
    const prepared = await client.callTool({ name: 'arcapush_get_featured', arguments: { action: 'prepare', listingType: 'agent', listingId: 'abc_123', packageKey: 'banner_spotlight', paymentMethod: 'card' } });
    assert.ok(!prepared.isError, JSON.stringify(prepared));
    const { confirmationId, review } = JSON.parse(prepared.content[0].text);
    assert.equal(review.paymentMethod, 'card');
    assert.equal((await client.callTool({ name: 'arcapush_get_featured', arguments: { action: 'purchase', confirmationId, confirmed: true } })).isError, true);
    const acceptance = { role: 'Founder', termsAccepted: true, adultConfirmed: true, authorityConfirmed: true };
    const opened = await client.callTool({ name: 'arcapush_get_featured', arguments: { action: 'purchase', confirmationId, confirmed: true, acceptance } });
    assert.ok(!opened.isError, JSON.stringify(opened));
    const result = JSON.parse(opened.content[0].text);
    assert.equal(result.checkoutUrl, 'https://whop.com/checkout/ch_test'); assert.equal(result.paid, false);
    assert.equal(calls.at(-1).body.paymentMethod, 'card');
    const status = await client.callTool({ name: 'arcapush_get_featured', arguments: { action: 'status', reference: result.reference } });
    assert.ok(!status.isError); assert.equal(JSON.parse(status.content[0].text).status, 'checkout_pending');
    assert.equal((await client.callTool({ name: 'arcapush_get_featured', arguments: { action: 'purchase', confirmationId, confirmed: true, acceptance } })).isError, true, 'a review is used once');
  } finally { await client.close(); }
});
test('list, search, status and edit work for any listing type; nothing is saved without a yes', async () => {
  const list = await run(['list']); assert.match(list.stdout, /agent:abc_123/); assert.match(list.stdout, /pending review/);
  const found = await run(['search', 'open', 'source', 'invoicing']);
  assert.equal(calls.at(-1).path, '/api/v1/cli/search?q=open%20source%20invoicing'); assert.ok(!found.stdout.includes('\x1b'), 'a listing cannot control the terminal');
  await run(['status', '--listing', 'agent:abc_123', '--json']); assert.equal(calls.at(-1).path, '/api/v1/cli/listings/agent/abc_123');
  const before = calls.length;
  const dry = await run(['edit', '--listing', 'product:abc_123', '--builder-name', 'New team', '--builder-x', '-', '--dry-run', '--json']);
  assert.equal(dry.code, 0, dry.stderr); assert.equal(calls.length, before + 1);
  assert.deepEqual(calls.at(-1).body, { action: 'validate', changes: { builder: { name: 'New team', x: null } } });
  const unapproved = await run(['edit', '--listing', 'product:abc_123', '--tagline', 'Ship more']);
  assert.equal(unapproved.code, 1); assert.match(unapproved.stdout, /before: "old"/); assert.ok(!calls.some(call => call.body?.action === 'apply'));
  await run(['edit', '--listing', 'product:abc_123', '--tagline', 'Ship more', '--yes', '--json']);
  assert.deepEqual(calls.at(-1).body, { action: 'apply', changes: { tagline: 'Ship more' }, fingerprint: 'f'.repeat(64) });
  assert.match((await run(['edit', '--listing', 'product:abc_123'])).stderr, /Say what to change/);
});
test('images on this computer are named in the check before the upload', async () => {
  writeFileSync(join(temp, 'logo.png'), Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.alloc(32)]));
  const data = input('product'); data.payload.media = [{ mediaType: 'LOGO', localPath: 'logo.png' }, { mediaType: 'SCREENSHOT', localPath: 'logo.png' }];
  const file = join(temp, 'local.json'); writeFileSync(file, JSON.stringify(data));
  const result = await run(['submit', '--input', file, '--dry-run', '--json']); assert.equal(result.code, 0, result.stdout);
  assert.deepEqual(calls.at(-1).body.pendingMedia, ['LOGO', 'SCREENSHOT']); assert.deepEqual(calls.at(-1).body.payload.media, []);
});
test('local MCP edits, posts and lists like the hosted server, only after approval', async () => {
  const client = new Client({ name: 'parity', version: '1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli, 'mcp', '--local'], env }));
  try {
    const call = async (name, args = {}) => { const answer = await client.callTool({ name, arguments: args }); return { error: answer.isError === true, ...JSON.parse(answer.content[0].text) }; };
    assert.equal((await call('arcapush_my_listings')).listings[0].id, 'abc_123'); assert.equal((await call('arcapush_my_agents')).count, 0); assert.equal((await call('arcapush_search', { query: 'invoicing' })).count, 1);
    const applied = () => calls.filter(call => call.body?.action === 'apply').length; const before = applied();
    const edit = await call('arcapush_edit_listing', { action: 'prepare', listingType: 'product', listingId: 'abc_123', changes: { builder: { name: 'New team' } } });
    assert.ok((await call('arcapush_edit_listing', { action: 'apply', confirmationId: edit.confirmationId })).error); assert.equal(applied(), before);
    assert.equal((await call('arcapush_edit_listing', { action: 'apply', confirmationId: edit.confirmationId, confirmed: true })).applied, true); assert.equal(applied(), before + 1);
    const post = await call('arcapush_ship_update', { action: 'prepare', listingType: 'product', listingId: 'abc_123', body: 'Shipped it.' });
    assert.ok((await call('arcapush_edit_listing', { action: 'apply', confirmationId: post.confirmationId, confirmed: true })).error, 'a post confirmation cannot apply an edit');
    assert.equal((await call('arcapush_ship_update', { action: 'post', confirmationId: post.confirmationId, confirmed: true })).id, 'post-1');
  } finally { await client.close(); }
});
