// SPDX-License-Identifier: MPL-2.0
/**
 * Account agent invitations: an agent acts for one person across the instance,
 * with that person's current permissions, and never past the routes kept from agents.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../server/src/api/app.ts';
import { parseConfig } from '../server/src/config/instance.ts';
import { createMemoryStore } from '../server/src/store/memory.ts';
import { createMemoryBlobStore } from '../server/src/blobs/memory.ts';
import { mintSessionCookie } from '../server/src/iam/sessions.ts';
import type { Store, UserRecord } from '../server/src/store/types.ts';
import { classifyAccountRoute, matchAccountRoute, withholdCredentials, WITHHELD } from '../server/src/agents/account.ts';
import { withFreshPostgres } from './pg-test-schema.ts';

type Invitation = { secret: string; endpoint: string; agent: { id: string } };
type Result = { isError?: boolean; tools?: { name: string }[]; structuredContent?: Record<string, unknown>; content?: { text: string }[] };
type Refusal = { code: string; message: string; status?: number };

test('routes kept from an agent, and the routes behind each switch', () => {
  const cls = classifyAccountRoute;
  for (const [method, path] of [
    ['POST', '/api/auth/login'], ['GET', '/scim/v2/Users'], ['POST', '/api/workspace/mcp'], ['POST', '/api/v1/mcp'],
    ['POST', '/api/v1/tokens'], ['DELETE', '/api/v1/tokens/:id'], ['PUT', '/api/v1/tokens/:id/limits'], ['POST', '/api/v1/scim/tokens'],
    ['POST', '/api/v1/me/agents'], ['DELETE', '/api/v1/me/agents/:agentId'], ['POST', '/api/v1/projects/:id/agents'], ['DELETE', '/api/v1/sessions/:id/agents/:agentId'],
    ['POST', '/api/v1/me/revoke-sessions'], ['DELETE', '/api/v1/me/identities/:idp/:subjectHash'], ['DELETE', '/api/v1/users/:id/identities/:idp/:subjectHash'],
    ['POST', '/api/v1/users/:id/password/unlock'], ['POST', '/api/v1/admin/password-links'], ['POST', '/api/v1/auth/device'], ['GET', '/api/v1/auth/device/pending'],
    ['POST', '/api/v1/system/setup/configuration'],
    // A credential under any resource, not only the instance's own token routes.
    ['POST', '/api/v1/programmes/:id/tokens'], ['PUT', '/api/v1/programmes/:id/tokens/:tokenId'], ['DELETE', '/api/v1/programmes/:id/tokens/:tokenId'],
    ['PUT', '/api/v1/catalog/providers/:id/credential'], ['DELETE', '/api/v1/edge/providers/:id/credential'], ['PUT', '/api/v1/tokens/:id/programme'],
    ['POST', '/api/v1/users/:id/revoke-sessions'], ['POST', '/api/v1/programmes/:id/view-as'], ['POST', '/api/v1/view-as/end'], ['GET', '/api/v1/config/export'],
    ['POST', '/api/v1/some/future/resource/:id/tokens'],
  ] as const) assert.equal(cls(method, path), 'never', `${method} ${path}`);
  assert.equal(cls('POST', '/api/v1/catalog/submissions/:id/act'), 'approve', 'a decision under any resource');
  assert.equal(cls('POST', '/api/v1/access-requests/:id/decline'), 'approve');
  for (const [method, path] of [['POST', '/api/v1/programmes/:id/people'], ['PUT', '/api/v1/projects/:id/sharing'], ['PUT', '/api/v1/projects/:id/members/:userId/expiry'],
    ['GET', '/api/v1/projects/:id/invite-links'], ['GET', '/api/v1/links'], ['POST', '/api/v1/links/:id/revoke'], ['POST', '/api/v1/invitations/:id/link']] as const) {
    assert.equal(cls(method, path), 'invite', `${method} ${path}`);
  }
  assert.equal(cls('POST', '/api/v1/approvals/:id/act'), 'approve');
  assert.equal(cls('POST', '/api/v1/access-requests/:id/approve'), 'approve');
  assert.equal(cls('POST', '/api/v1/approvals'), 'open', 'asking for an approval is not deciding one');
  for (const path of ['/api/v1/destinations/:id/deliveries', '/api/v1/renders/:id/deliveries', '/api/v1/jobs/:id/deliveries', '/api/v1/deliveries/:id/retry']) assert.equal(cls('POST', path), 'deliver', path);
  for (const [method, path] of [['POST', '/api/v1/invitations'], ['POST', '/api/v1/projects/:id/invite'], ['POST', '/api/v1/projects/:id/invite-links'],
    ['PATCH', '/api/v1/projects/:id/members/:userId'], ['POST', '/api/v1/links'], ['POST', '/api/v1/collab/invites']] as const) assert.equal(cls(method, path), 'invite', path);
  for (const [method, path] of [['GET', '/api/v1/approvals/:id'], ['GET', '/api/v1/deliveries'], ['GET', '/api/v1/projects/:id/members'], ['GET', '/api/v1/tokens'],
    ['GET', '/api/v1/me/agents'], ['POST', '/api/v1/projects'], ['POST', '/api/v1/grants'], ['PUT', '/api/v1/users/:id/local-groups'], ['POST', '/api/v1/render'],
    ['GET', '/api/v1/agents/activity']] as const) assert.equal(cls(method, path), 'open', `${method} ${path}`);

  // A bearer that would outlive the invitation never reaches the agent.
  assert.deepEqual(withholdCredentials({ jobId: 'j1', resultToken: 'lwj_abc', nested: [{ secret: 's', name: 'kept' }], tokens: [{ id: 't1', label: 'Script' }],
    resultUrl: '/api/v1/jobs/j1/result?token=lwj_abc&page=2', download: 'https://files.example/x?X-Amz-Signature=abc&ok=1', plain: 'a?b' }),
  { jobId: 'j1', resultToken: WITHHELD, nested: [{ secret: WITHHELD, name: 'kept' }], tokens: [{ id: 't1', label: 'Script' }],
    resultUrl: '/api/v1/jobs/j1/result?token=withheld&page=2', download: 'https://files.example/x?X-Amz-Signature=withheld&ok=1', plain: 'a?b' });

  const routes = [{ method: 'GET', path: '/api/v1/users/:id', delivery: 'person-private' as const, declared: false },
    { method: 'DELETE', path: '/api/v1/scim/tokens/*', delivery: 'person-private' as const, declared: false }];
  assert.equal(matchAccountRoute(routes, 'GET', '/api/v1/users/usr_1')?.path, '/api/v1/users/:id');
  assert.equal(matchAccountRoute(routes, 'GET', '/api/v1/users/usr_1/extra'), null);
  assert.equal(matchAccountRoute(routes, 'POST', '/api/v1/users/usr_1'), null);
  assert.equal(matchAccountRoute(routes, 'DELETE', '/api/v1/scim/tokens/a/b')?.path, '/api/v1/scim/tokens/*');
});

async function exercise(store: Store) {
  const pack = await mkdtemp(join(tmpdir(), 'lw-account-agents-'));
  await mkdir(join(pack, 'catalog/tools'), { recursive: true });
  await writeFile(join(pack, 'catalog/tools/index.json'), JSON.stringify({ version: 1, tools: [] }));
  const member = await store.upsertUserBySub({ sub: 'member', email: 'member@example.invalid', groups: [], role: 'member' });
  const other = await store.upsertUserBySub({ sub: 'other', email: 'other@example.invalid', groups: [], role: 'member' });
  const admin = await store.upsertUserBySub({ sub: 'admin', email: 'admin@example.invalid', groups: ['admin'], role: 'admin' });
  const now = new Date().toISOString();
  await store.putProject({ id: 'mine', name: 'Mine', ownerId: member.id, visibility: 'private', createdAt: now });
  await store.putProject({ id: 'theirs', name: 'Theirs', ownerId: other.id, visibility: 'private', createdAt: now });
  let app: ReturnType<typeof buildApp>;
  const server = createServer((req, res) => void app(req, res));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert.ok(address && typeof address === 'object'); const base = `http://127.0.0.1:${address.port}`;
  const config = parseConfig(JSON.stringify({ instance: { name: 'Accounts', baseUrl: base, pack }, rateLimit: { enabled: false }, idp: { additional: [{ id: 'email', kind: 'password' }] } }));
  app = buildApp({ config, store, blobs: createMemoryBlobStore(), secrets: { session: 'test-session', link: 'test-link' } });
  const cookie = (user: UserRecord) => mintSessionCookie({ sub: user.sub, email: user.email, name: user.sub, groups: user.groups, role: user.role, epoch: user.sessionEpoch }, 'test-session', false).split(';')[0]!;
  const http = (user: UserRecord, method: string, path: string, body?: unknown) => fetch(base + path, { method, headers: { cookie: cookie(user), connection: 'close', ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const invite = async (user: UserRecord, role = 'editor') => {
    const response = await http(user, 'POST', '/api/v1/me/agents', { label: `${user.sub} helper`, role, hours: 24 });
    assert.equal(response.status, 201); return await response.json() as Invitation;
  };
  const rpc = async (invitation: Invitation, method: string, params?: unknown, origin = base) => {
    // The agent's own rate limit (24 calls, refilled at 4 a second) is real here, so a refused call waits and asks again.
    for (let attempt = 0; ; attempt++) {
      const response = await fetch(base + '/api/workspace/mcp', { method: 'POST', headers: { authorization: `Bearer ${invitation.secret}`, origin, 'content-type': 'application/json', connection: 'close' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) }) });
      if (response.status !== 429 || attempt === 8) return { status: response.status, body: await response.json() as { result: Result } };
      await response.arrayBuffer(); await new Promise(resolve => setTimeout(resolve, 400));
    }
  };
  const call = async (invitation: Invitation, name: string, args: Record<string, unknown> = {}) => (await rpc(invitation, 'tools/call', { name, arguments: args })).body.result;
  const api = async (invitation: Invitation, method: string, path: string, body?: Record<string, unknown>) => {
    const result = await call(invitation, 'call_api', { method, path, ...(body ? { body } : {}) });
    assert.equal(result.isError, undefined, result.content?.[0]?.text ?? 'call_api failed');
    return (result.structuredContent as { route: string; result: Record<string, unknown> });
  };
  const refused = async (invitation: Invitation, method: string, path: string, body?: Record<string, unknown>): Promise<Refusal> => {
    const result = await call(invitation, 'call_api', { method, path, ...(body ? { body } : {}) });
    assert.equal(result.isError, true, `${method} ${path} should be refused`);
    return JSON.parse(result.content![0]!.text) as Refusal;
  };
  try {
    const a = await invite(member), readOnly = await invite(member, 'viewer'), boss = await invite(admin);

    // The person's own list never shows a secret, and a credential is not a REST login.
    const listingText = await (await http(member, 'GET', '/api/v1/me/agents')).text();
    assert.equal(listingText.includes(a.secret), false); assert.equal(listingText.includes('tokenHash'), false);
    const listing = JSON.parse(listingText) as { enabled: boolean; mayAct: Record<string, boolean>; agents: { id: string }[] };
    assert.equal(listing.enabled, true); assert.deepEqual(listing.mayAct, { approve: false, deliver: false, invite: false });
    assert.deepEqual(listing.agents.map(row => row.id).sort(), [a.agent.id, readOnly.agent.id].sort());
    assert.equal((await fetch(base + '/api/v1/projects', { headers: { authorization: `Bearer ${a.secret}` } })).status, 401, 'an account credential does not grant REST access');
    assert.equal((await rpc(a, 'ping', {}, 'https://elsewhere.invalid')).status, 403);

    assert.deepEqual((await rpc(a, 'tools/list')).body.result.tools!.map(tool => tool.name), ['read_profile', 'list_api', 'call_api']);
    const profile = (await call(a, 'read_profile')).structuredContent as { invitation: { id: string; mayWrite: boolean }; mayAct: Record<string, boolean>; profile: Record<string, unknown> };
    assert.equal(profile.invitation.id, a.agent.id); assert.equal(profile.invitation.mayWrite, true); assert.ok(profile.profile);

    // The route list is what this invitation may call: nothing kept from agents, no writes for a viewer.
    const routesOf = async (invitation: Invitation) => ((await call(invitation, 'list_api', { limit: 200 })).structuredContent as { total: number; routes: { method: string; path: string }[] });
    const listed = await routesOf(a), has = (rows: { method: string; path: string }[], method: string, path: string) => rows.some(row => row.method === method && row.path === path);
    const everyRoute = [...listed.routes, ...((await call(a, 'list_api', { limit: 200, offset: 200 })).structuredContent as { routes: { method: string; path: string }[] }).routes,
      ...((await call(a, 'list_api', { limit: 200, offset: 400 })).structuredContent as { routes: { method: string; path: string }[] }).routes];
    assert.equal(everyRoute.length, listed.total);
    assert.ok(has(everyRoute, 'GET', '/api/v1/projects')); assert.ok(has(everyRoute, 'POST', '/api/v1/projects')); assert.ok(has(everyRoute, 'GET', '/api/v1/users'));
    assert.equal(has(everyRoute, 'POST', '/api/v1/tokens'), false); assert.equal(has(everyRoute, 'POST', '/api/v1/me/agents'), false);
    assert.equal(has(everyRoute, 'POST', '/api/v1/projects/:id/invite-links'), false, 'behind a switch that is off');
    assert.ok(everyRoute.every(row => row.path.startsWith('/api/v1/')));
    assert.ok((await routesOf(readOnly)).routes.every(row => row.method === 'GET'));
    const filtered = (await call(a, 'list_api', { query: 'catalog' })).structuredContent as { routes: { path: string }[] };
    assert.ok(filtered.routes.length > 0 && filtered.routes.every(row => row.path.includes('catalog')));

    // A call answers as the person: their projects and no one else's.
    const projects = await api(a, 'GET', '/api/v1/projects');
    assert.equal(projects.route, 'GET /api/v1/projects');
    const names = JSON.stringify(projects.result); assert.ok(names.includes('Mine')); assert.equal(names.includes('Theirs'), false);
    assert.equal((await refused(a, 'GET', '/api/v1/projects/theirs/sessions')).status, (await http(member, 'GET', '/api/v1/projects/theirs/sessions')).status, 'another person’s private project answers the agent as it answers the person');

    // A write is the person's write, recorded as the agent's.
    const created = await api(a, 'POST', '/api/v1/projects', { name: 'Made by the agent' });
    const createdId = (created.result.project as { id: string } | undefined)?.id ?? (created.result as { id?: string }).id;
    assert.ok(createdId, JSON.stringify(created.result));
    assert.equal((await store.getProject(createdId!))?.ownerId, member.id);
    const audit = await store.listAudit();
    const made = audit.find(event => event.action === 'project.create' && event.subject === `project:${createdId}`);
    assert.equal(made?.actor, `agent:${a.agent.id}`); assert.equal(made?.payload?.invitedBy, `user:${member.id}`); assert.equal(made?.payload?.scope, 'account');
    assert.ok(audit.some(event => event.action === 'agent.tool-call' && event.actor === `agent:${a.agent.id}` && event.subject === `user:${member.id}`
      && event.payload?.tool === 'call_api' && event.payload?.method === 'POST' && event.payload?.path === '/api/v1/projects' && event.payload?.outcome === 'succeeded'));

    // A viewer invitation reads and does not write.
    assert.ok(JSON.stringify((await api(readOnly, 'GET', '/api/v1/projects')).result).includes('Mine'));
    assert.equal((await refused(readOnly, 'POST', '/api/v1/projects', { name: 'No' })).code, 'READ_ONLY');

    // Credentials, sign-in and agent invitations stay with the person, whatever their role.
    for (const who of [a, boss]) {
      for (const [method, path] of [['POST', '/api/v1/tokens'], ['POST', '/api/v1/me/agents'], ['POST', '/api/v1/projects/mine/agents'], ['POST', '/api/v1/me/revoke-sessions']] as const) {
        assert.equal((await refused(who, method, path, { label: 'x', role: 'editor', hours: 1 })).code, 'FORBIDDEN', `${method} ${path}`);
      }
    }
    for (const path of ['/api/auth/login', '/api/workspace/mcp', 'https://elsewhere.invalid/api/v1/projects', '//elsewhere.invalid/api/v1/projects', '/api/v1/../auth/login', '/api/v1/projects#access_token=SECRET']) {
      const answer = await refused(a, 'POST', path, {}); assert.ok(['INVALID_INPUT', 'NOT_FOUND', 'FORBIDDEN'].includes(answer.code), `${path}: ${answer.code}`);
    }
    assert.equal((await call(a, 'call_api', { method: 'GET', path: '/api/v1/projects', extra: true })).isError, true);
    assert.equal((await store.listAccountAgents(member.id)).length, 2, 'no invitation was minted by an agent');
    // The audit trail holds the route's pattern, never the path, query or fragment as sent.
    await api(a, 'GET', '/api/v1/projects/mine/sessions?note=PRIVATE-NOTE');
    const trail = JSON.stringify((await store.listAudit()).filter(event => event.action === 'agent.tool-call'));
    assert.equal(trail.includes('PRIVATE-NOTE'), false); assert.equal(trail.includes('SECRET'), false); assert.ok(trail.includes('/api/v1/projects/:id/sessions'));

    // Administration follows the person's role: refused for a member by the route itself, open to an administrator's agent.
    const denied = await refused(a, 'GET', '/api/v1/users'); assert.equal(denied.code, 'FORBIDDEN'); assert.equal(denied.status, 403);
    assert.ok(JSON.stringify((await api(boss, 'GET', '/api/v1/users')).result).includes('member@example.invalid'));

    // The three switches are off until an administrator turns one on.
    const off = await refused(a, 'POST', '/api/v1/projects/mine/invite-links', {});
    assert.equal(off.code, 'FORBIDDEN'); assert.match(off.message, /administrator has not allowed/);
    assert.match((await refused(boss, 'POST', '/api/v1/approvals/apr_none/act', { action: 'approve' })).message, /administrator has not allowed/);
    assert.match((await refused(readOnly, 'GET', '/api/v1/projects/mine/invite-links')).message, /administrator has not allowed/, 'a link that lets someone in is not read without the switch');
    await store.putFlagGovernance({ id: 'agents-account-invite', default: 'on', updatedAt: now });
    const on = await call(a, 'call_api', { method: 'POST', path: '/api/v1/projects/mine/invite-links', body: {} });
    assert.doesNotMatch(on.content?.[0]?.text ?? '', /administrator has not allowed/, 'the route itself now answers');
    assert.ok(has((await routesOf(a)).routes.concat(((await call(a, 'list_api', { limit: 200, offset: 200 })).structuredContent as { routes: { method: string; path: string }[] }).routes), 'POST', '/api/v1/projects/:id/invite-links'));

    // Revoking, turning invitations off, and a disabled inviter.
    assert.equal((await http(other, 'DELETE', `/api/v1/me/agents/${a.agent.id}`)).status, 404, 'only the inviter revokes');
    assert.equal((await http(member, 'DELETE', `/api/v1/me/agents/${readOnly.agent.id}`)).status, 204);
    assert.equal((await rpc(readOnly, 'ping')).status, 401);
    await store.putFlagGovernance({ id: 'agents-account', default: 'off', updatedAt: now });
    const stopped = await http(member, 'POST', '/api/v1/me/agents', { label: 'Later', role: 'viewer', hours: 1 });
    assert.equal(stopped.status, 403); assert.equal(((await stopped.json()) as { error: { code: string } }).error.code, 'AGENT_INVITES_OFF');
    assert.equal((await rpc(a, 'ping')).status, 200, 'an invitation already made keeps working');
    await store.setUserDisabled(member.id, new Date().toISOString());
    assert.equal((await rpc(a, 'ping')).status, 401);
    assert.equal((await rpc(boss, 'ping')).status, 200);
  } finally {
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(pack, { recursive: true, force: true });
  }
}

test('an account agent acts with its inviter’s permissions and never past them (memory)', () => exercise(Object.assign(createMemoryStore(), { storageKind: 'postgres' as const })));
test('an account agent acts with its inviter’s permissions and never past them (Postgres)', { skip: !process.env.LW_TEST_DATABASE_URL }, () => withFreshPostgres(process.env.LW_TEST_DATABASE_URL!, exercise));
