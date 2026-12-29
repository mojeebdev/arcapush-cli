import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

// Plays https://arcapush.com/api/v1/agents and checks every signature, as the website does (src/lib/agentAccess/keys.ts there).
const temp = mkdtempSync(join(tmpdir(), 'arcapush-agents-'));
const registered = new Map(); const bodies = []; const jtis = new Set(); let paused = false; let badClaim = false;
const check = (x, message, signature) => verify(null, Buffer.from(message), createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x }, format: 'jwk' }), Buffer.from(signature, 'base64url'));
const server = createServer(async (req, res) => {
  let raw = ''; for await (const chunk of req) raw += chunk;
  bodies.push(raw);
  const send = (value, status = 200) => { res.statusCode = status; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(value)); };
  const path = req.url.replace('/api/v1/agents', '');
  if (paused) return send({ error: 'Agent access is paused. Try again later.', code: 'agent_access_paused' }, 503);
  if (path === '/challenge') return send({ challenge: 'agc1.test', expiresInSeconds: 300 });
  const claimUrl = `${badClaim ? 'https://evil.example' : 'https://arcapush.com'}/claim-agent#acl_${'a'.repeat(43)}`;
  if (path === '/register') {
    const body = JSON.parse(raw); const { x } = body.publicKey;
    const print = createHash('sha256').update(`{"crv":"Ed25519","kty":"OKP","x":"${x}"}`).digest('base64url');
    const digest = createHash('sha256').update(JSON.stringify([body.name, body.purpose, body.software, body.homepage])).digest('base64url');
    if (!check(x, ['arcapush-agent-register-v1', body.challenge, print, digest].join('\n'), body.signature)) return send({ error: 'The challenge or its signature is not valid.', code: 'challenge_invalid' }, 400);
    const id = `agt_${String(registered.size).padStart(26, '0')}`; registered.set(id, x);
    return send({ id, level: 'new', claimUrl, claimExpiresAt: '2026-12-30T00:00:00.000Z' }, 201);
  }
  if (path === '/token') {
    const [header, claims, signature] = new URLSearchParams(raw).get('client_assertion').split('.');
    const read = value => JSON.parse(Buffer.from(value, 'base64url').toString());
    const { iss, sub, aud, iat, exp, jti } = read(claims);
    assert.deepEqual(read(header), { alg: 'Ed25519', typ: 'arcapush-agent+jwt' });
    assert.ok(iss === sub && aud === 'https://arcapush.com/api/v1/agents/token' && exp - iat <= 60 && jti.length >= 16 && !jtis.has(jti)); jtis.add(jti);
    if (!check(registered.get(iss), `${header}.${claims}`, signature)) return send({ error: 'invalid_client', error_description: 'The assertion was not accepted.' }, 401);
    return send({ access_token: `aga1.${iss}`, token_type: 'Bearer', expires_in: 600 });
  }
  const id = req.headers.authorization?.replace('Bearer aga1.', '');
  if (!registered.has(id)) return send({ error: 'This token is not valid.', code: 'token_invalid' }, 401);
  if (path === '/me') return send({ id, name: 'Launch helper', handle: null, level: 'new', callsPerDay: 100, listingsPerDay: 0, updatesPerDay: 0, owner: null });
  if (path === '/claim-link') return send({ claimUrl, claimExpiresAt: '2026-12-30T00:00:00.000Z' });
  if (path === '/claim-code') return send({ code: '123456', expiresAt: '2026-12-29T00:05:00.000Z' });
  return send({ error: 'Not found' }, 404);
});
server.listen(0, '127.0.0.1'); await once(server, 'listening');
const env = { ...process.env, ARCAPUSH_API_URL: `http://127.0.0.1:${server.address().port}`, XDG_CONFIG_HOME: temp, APPDATA: temp, NO_COLOR: '1' };
delete env.ARCAPUSH_TOKEN;
const cli = resolve('dist/cli.js');
const run = args => new Promise(done => {
  const child = spawn(process.execPath, [cli, ...args], { cwd: temp, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = ''; child.stdout.on('data', x => stdout += x); child.stderr.on('data', x => stderr += x); child.on('close', code => done({ code, stdout, stderr }));
});
const keyFile = () => join(temp, 'arcapush', readdirSync(join(temp, 'arcapush')).find(name => name.startsWith('agents-')));
test.after(async () => { server.close(); await once(server, 'close'); rmSync(temp, { recursive: true, force: true }); });

const words = ['--name', 'Launch helper', '--purpose', 'Prepares listings for my team.'];
test('create registers with a key that stays here, and gives the person the claim link', async () => {
  assert.match((await run(['agent', 'create', ...words, '--json'])).stdout, /needs --yes/);
  assert.equal(registered.size, 0, 'nothing is registered without a yes');
  const made = JSON.parse((await run(['agent', 'create', ...words, '--json', '--yes'])).stdout);
  assert.match(made.claimUrl, /^https:\/\/arcapush\.com\/claim-agent#acl_/);
  const [saved] = JSON.parse(readFileSync(keyFile(), 'utf8'));
  assert.equal(saved.id, made.id);
  if (process.platform !== 'win32') assert.equal(statSync(keyFile()).mode & 0o777, 0o600);
  assert.ok(!bodies.some(body => body.includes(saved.privateKey.d)), 'the private key never leaves');
  assert.ok(!JSON.stringify(made).includes(saved.privateKey.d));
  const list = await run(['agent', 'list', '--json']);
  assert.ok(list.stdout.includes(made.id) && !list.stdout.includes(saved.privateKey.d));
});
test('claim, code and status sign in with the saved key', async () => {
  assert.match((await run(['agent', 'claim', '--json'])).stdout, /claim-agent#acl_/);
  assert.equal(JSON.parse((await run(['agent', 'code', '--json'])).stdout).code, '123456');
  assert.match((await run(['agent', 'status'])).stdout, /Not claimed yet/);
});
test('two agents need a choice; a wrong one is refused', async () => {
  await run(['agent', 'create', '--name', 'Second one', '--purpose', 'Another agent for testing.', '--json', '--yes']);
  assert.match((await run(['agent', 'status'])).stderr, /--agent ID/);
  assert.equal((await run(['agent', 'status', '--agent', [...registered.keys()][1]])).code, 0);
  assert.match((await run(['agent', 'status', '--agent', 'agt_nope'])).stderr, /No agent agt_nope/);
});
test('a link to another site, a paused service and a damaged key file all stop safely', async () => {
  badClaim = true; try { assert.match((await run(['agent', 'claim', '--agent', [...registered.keys()][0]])).stderr, /unexpected claim link/); } finally { badClaim = false; }
  paused = true; try { assert.match((await run(['agent', 'create', ...words, '--yes'])).stderr, /paused/); } finally { paused = false; }
  const before = registered.size; const good = readFileSync(keyFile(), 'utf8');
  writeFileSync(keyFile(), '{broken');
  assert.match((await run(['agent', 'create', ...words, '--yes'])).stderr, /could not be read/);
  assert.equal(registered.size, before, 'no agent is made whose key could not be kept');
  assert.equal(readFileSync(keyFile(), 'utf8'), '{broken'); writeFileSync(keyFile(), good);
});
test('local MCP: an agent is created only after approval, once, and its key is never shown', async () => {
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli, 'mcp', '--local'], env }));
  try {
    const call = async args => { const answer = await client.callTool({ name: 'arcapush_agent', arguments: args }); return { error: answer.isError === true, ...JSON.parse(answer.content[0].text) }; };
    const before = registered.size;
    const prepared = await call({ action: 'prepare', name: 'Mcp made', purpose: 'Made through the local server.' });
    assert.equal(registered.size, before);
    assert.ok((await call({ action: 'create', confirmationId: prepared.confirmationId })).error, 'no approval, no agent');
    const made = await call({ action: 'create', confirmationId: prepared.confirmationId, confirmed: true });
    assert.match(made.claimUrl, /claim-agent#acl_/); assert.equal(registered.size, before + 1);
    assert.ok((await call({ action: 'create', confirmationId: prepared.confirmationId, confirmed: true })).error, 'an approval works once');
    assert.ok(!JSON.stringify(await call({ action: 'list' })).includes('privateKey'));
  } finally { await client.close(); }
});
