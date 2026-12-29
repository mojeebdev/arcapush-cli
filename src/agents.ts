// Copyright 2026 BlindspotLab Limited
// SPDX-License-Identifier: Apache-2.0
/**
 * AI agents with their own Arcapush identity: https://arcapush.com/api/v1/agents
 *
 * The agent's private key is made here, saved in this computer's Arcapush folder and never sent anywhere. Creating one
 * gives a claim link. Only a signed-in person can use it, in their browser: nothing here can claim an agent.
 */
import { createHash, generateKeyPairSync, randomUUID, sign, type JsonWebKey } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { apiBase, CLI_VERSION, configDir } from './lib.js';
import { ApiError, type Payload } from './submissions.js';

export interface AgentWords { name: string; purpose: string; software: string | null; homepage: string | null }
interface SavedAgent { id: string; name: string; createdAt: string; privateKey: JsonWebKey }
/** The server accepts assertions for this address only, whichever origin answers. */
const TOKEN_AUDIENCE = 'https://arcapush.com/api/v1/agents/token';

function agentsPath(): string { return join(configDir(), `agents-${createHash('sha256').update(apiBase()).digest('hex').slice(0, 16)}.json`); }
function readAgents(): SavedAgent[] {
  let text: string;
  try { text = readFileSync(agentsPath(), 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
  // A damaged file is never treated as empty: the next save would lose every key in it.
  try { const value = JSON.parse(text); if (Array.isArray(value)) return value; } catch { /* below */ }
  throw new Error(`Your saved agents could not be read. Fix or move ${agentsPath()} first.`);
}
function saveAgents(agents: SavedAgent[]): void {
  mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  const next = `${agentsPath()}.${process.pid}.tmp`;
  writeFileSync(next, `${JSON.stringify(agents, null, 2)}\n`, { mode: 0o600 });
  try { chmodSync(next, 0o600); } catch { /* Windows uses account ACLs. */ }
  renameSync(next, agentsPath());
}
/** What is saved here, without the keys. */
export function savedAgents(): Array<{ id: string; name: string; createdAt: string }> {
  return readAgents().map(({ id, name, createdAt }) => ({ id, name, createdAt }));
}
function pick(id?: string): SavedAgent {
  const agents = readAgents();
  if (!agents.length) throw new Error('No agent is saved on this computer. Create one: arcapush agent create');
  if (id) {
    const found = agents.find(agent => agent.id === id);
    if (!found) throw new Error(`No agent ${id} is saved on this computer. Run arcapush agent list.`);
    return found;
  }
  if (agents.length > 1) throw new Error(`Say which agent with --agent ID:\n${agents.map(agent => `  ${agent.id}  ${agent.name}`).join('\n')}`);
  return agents[0];
}

async function call(path: string, method = 'GET', body?: string, headers: Record<string, string> = {}): Promise<Payload> {
  const response = await fetch(`${apiBase()}/api/v1/agents${path}`, {
    method, body, redirect: 'error', signal: AbortSignal.timeout(30_000),
    headers: { accept: 'application/json', 'user-agent': `arcapush-cli/${CLI_VERSION}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
  });
  const data = await response.json().catch(() => ({})) as Payload;
  if (!response.ok) {
    const message = [data.error_description, data.error].find(value => typeof value === 'string' && value !== 'Not found');
    throw new ApiError(String(message ?? (response.status === 404 ? 'This Arcapush server does not offer agent access.' : `Agent request failed (${response.status}).`)), response.status, data);
  }
  return data;
}

/** Checks the words before a key is made. The server checks them again, more strictly. */
export function agentWords(input: Payload): AgentWords {
  const text = (key: string, min: number, max: number, required: boolean): string | null => {
    const value = typeof input[key] === 'string' ? (input[key] as string).trim().normalize('NFC') : '';
    if (!value && !required) return null;
    if ([...value].length < min || [...value].length > max) throw new Error(`${key} must be ${min} to ${max} characters.`);
    return value;
  };
  return { name: text('name', 2, 60, true)!, purpose: text('purpose', 10, 280, true)!, software: text('software', 1, 60, false), homepage: text('homepage', 10, 200, false) };
}

/** Makes a key, registers the agent and saves both. Answers its id and the link its owner opens. */
export async function createAgent(words: AgentWords): Promise<{ id: string; name: string; claimUrl: string; claimExpiresAt: string }> {
  // Read first: an unreadable file must stop us before an agent exists whose key we cannot keep.
  const saved = readAgents();
  mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const x = String(publicKey.export({ format: 'jwk' }).x);
  const { challenge } = await call('/challenge');
  if (typeof challenge !== 'string') throw new Error('Arcapush did not answer with a challenge.');
  const thumbprint = createHash('sha256').update(`{"crv":"Ed25519","kty":"OKP","x":"${x}"}`).digest('base64url');
  const digest = createHash('sha256').update(JSON.stringify([words.name, words.purpose, words.software, words.homepage])).digest('base64url');
  const signature = sign(null, Buffer.from(['arcapush-agent-register-v1', challenge, thumbprint, digest].join('\n')), privateKey).toString('base64url');
  const result = await call('/register', 'POST', JSON.stringify({ ...words, publicKey: { kty: 'OKP', crv: 'Ed25519', x }, challenge, signature }));
  if (typeof result.id !== 'string') throw new Error('Arcapush did not confirm the agent. Nothing was saved.');
  saveAgents([...saved, { id: result.id, name: words.name, createdAt: new Date().toISOString(), privateKey: privateKey.export({ format: 'jwk' }) }]);
  return { id: result.id, name: words.name, claimUrl: claimAddress(result.claimUrl), claimExpiresAt: String(result.claimExpiresAt ?? '') };
}

/** The claim link is shown and opened, so it must be Arcapush's own page. */
function claimAddress(value: unknown): string {
  const url = typeof value === 'string' && URL.canParse(value) ? new URL(value) : null;
  if (!url || ![apiBase(), 'https://arcapush.com'].includes(url.origin) || url.pathname !== '/claim-agent') throw new Error('Arcapush answered with an unexpected claim link.');
  return url.href;
}

/** A ten-minute access token, from a one-minute statement signed with the agent's key. */
async function signIn(agent: SavedAgent): Promise<Record<string, string>> {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${part({ alg: 'Ed25519', typ: 'arcapush-agent+jwt' })}.${part({ iss: agent.id, sub: agent.id, aud: TOKEN_AUDIENCE, iat: now, exp: now + 60, jti: randomUUID() })}`;
  const assertion = `${unsigned}.${sign(null, Buffer.from(unsigned), { key: agent.privateKey, format: 'jwk' }).toString('base64url')}`;
  const form = new URLSearchParams({ grant_type: 'client_credentials', client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer', client_assertion: assertion });
  const token = await call('/token', 'POST', form.toString(), { 'content-type': 'application/x-www-form-urlencoded' });
  if (typeof token.access_token !== 'string') throw new Error('Arcapush did not sign the agent in.');
  return { authorization: `Bearer ${token.access_token}` };
}

export async function agentStatus(id?: string): Promise<Payload> { return call('/me', 'GET', undefined, await signIn(pick(id))); }
/** A new link for the owner. The old one stops working. */
export async function agentClaimLink(id?: string): Promise<{ id: string; name: string; claimUrl: string; claimExpiresAt: string }> {
  const agent = pick(id);
  const result = await call('/claim-link', 'POST', undefined, await signIn(agent));
  return { id: agent.id, name: agent.name, claimUrl: claimAddress(result.claimUrl), claimExpiresAt: String(result.claimExpiresAt ?? '') };
}
/** Six digits for an owner without a passkey. They type it on the page the claim link opens. */
export async function agentClaimCode(id?: string): Promise<{ id: string; name: string; code: string; expiresAt: string }> {
  const agent = pick(id);
  const result = await call('/claim-code', 'POST', undefined, await signIn(agent));
  return { id: agent.id, name: agent.name, code: String(result.code ?? ''), expiresAt: String(result.expiresAt ?? '') };
}
