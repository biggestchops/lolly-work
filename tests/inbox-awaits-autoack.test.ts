// SPDX-License-Identifier: MPL-2.0
/**
 * Inbox `awaits` wire field and server-side self-clearing auto-acknowledgement
 * for shared projects, approval steps/decisions/withdrawals, and finished
 * render batches (plan 397 M5).
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../server/src/api/app.ts';
import { parseConfig } from '../server/src/config/instance.ts';
import { createMemoryStore } from '../server/src/store/memory.ts';
import { createMemoryBlobStore } from '../server/src/blobs/memory.ts';
import type { Message } from '../server/src/inbox/target.ts';
import type { RenderRunner } from '../server/src/renders/runner.ts';

let pack: string;
const servers: Server[] = [];

before(async () => {
  pack = await mkdtemp(join(tmpdir(), 'lw-inbox-autoack-'));
  await mkdir(join(pack, 'catalog', 'tools'), { recursive: true });
  await mkdir(join(pack, 'catalog', 'assets'), { recursive: true });
  await mkdir(join(pack, 'tools', 'card'), { recursive: true });
  await writeFile(join(pack, 'catalog', 'tools', 'index.json'), JSON.stringify({ version: 1, tools: [{ id: 'card' }] }));
  await writeFile(join(pack, 'catalog', 'assets', 'index.json'), JSON.stringify({ version: 1, assets: [] }));
  await writeFile(join(pack, 'tools', 'card', 'tool.json'), JSON.stringify({
    id: 'card', name: 'Card', version: '1.0.0', engineVersion: '^1.0.0', status: 'official',
    render: { width: 100, height: 100, formats: ['svg'] },
    inputs: [{ id: 'bg', type: 'color', label: 'Background', default: '#112233' }],
  }));
  await writeFile(join(pack, 'tools', 'card', 'template.html'), '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100" viewBox="0 0 100 100"><rect width="100" height="100" fill="{{bg}}"/></svg>');
});

after(async () => {
  for (const s of servers) s.close();
  await rm(pack, { recursive: true, force: true });
});

async function boot() {
  const store = { ...createMemoryStore(), storageKind: 'postgres' as const };
  const blobs = createMemoryBlobStore();
  let runner!: RenderRunner;
  const config = parseConfig(JSON.stringify({
    instance: { name: 'Connected World', baseUrl: 'http://localhost', pack },
    rateLimit: { enabled: false },
    policy: {
      defaultAccessMode: 'open',
      projectFiles: { enabled: true },
      submit: { chain: 'asset-review' },
    },
    idp: { roleGroups: { owner: ['owner'], admin: ['admin'], approver: ['brand', 'legal'] } },
    dev: {
      enabled: true,
      users: [
        { email: 'owner@test', name: 'Owner', groups: ['owner'] },
        { email: 'admin@test', name: 'Admin', groups: ['admin', 'brand'] },
        { email: 'brand2@test', name: 'BrandTwo', groups: ['brand'] },
        { email: 'legal@test', name: 'Legal', groups: ['legal'] },
        { email: 'alice@test', name: 'Alice', groups: ['author'] },
        { email: 'bob@test', name: 'Bob', groups: ['author'] },
        { email: 'carol@test', name: 'Carol', groups: ['author'] },
      ],
    },
  }));
  await store.putChain({
    id: 'single-step',
    name: 'Single step',
    steps: [{ name: 'Brand', approvers: { groups: ['brand'] }, rule: 'any' }],
    onReject: 'return-to-submitter',
  });
  await store.putChain({
    id: 'two-step',
    name: 'Two step',
    steps: [
      { name: 'Brand', approvers: { groups: ['brand'] }, rule: { quorum: 2 } },
      { name: 'Legal', approvers: { groups: ['legal'] }, rule: 'any' },
    ],
    onReject: 'return-to-submitter',
  });
  await store.putChain({
    id: 'asset-review',
    name: 'Asset review',
    steps: [{ name: 'Brand', approvers: { groups: ['brand'] }, rule: 'any' }],
    onReject: 'return-to-submitter',
  });
  await store.putGrant({ principal: 'group:author', action: 'catalog.submit', resource: '*', effect: 'allow' });
  await store.putGrant({ principal: 'group:brand', action: 'catalog.read', resource: '*', effect: 'allow' });

  const app = buildApp({
    config,
    store,
    blobs,
    secrets: { session: 's-autoack', link: 'l-autoack' },
    onRenderRunner: (r: RenderRunner) => { runner = r; r.kick = () => {}; },
  });
  const server = createServer((req, res) => void app(req, res));
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;
  const cookies = new Map<string, string>();
  const login = async (email: string) => {
    const cached = cookies.get(email);
    if (cached) return cached;
    const res = await fetch(`${base}/api/auth/dev?email=${encodeURIComponent(email)}`, { redirect: 'manual' });
    const cookie = res.headers.getSetCookie().find((c) => c.startsWith('lw_session='))!.split(';')[0]!;
    cookies.set(email, cookie);
    return cookie;
  };
  for (const email of ['owner@test', 'admin@test', 'brand2@test', 'legal@test', 'alice@test', 'bob@test', 'carol@test']) {
    await login(email);
  }
  const userId = async (email: string) => (await store.findUsersByEmail(email))[0]!.id;
  const call = async (email: string, method: string, path: string, body?: unknown) => {
    const cookie = await login(email);
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { cookie, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return res;
  };
  const inbox = async (email: string): Promise<Array<Message & { awaits: 'you' | null }>> => {
    const res = await call(email, 'GET', '/api/v1/inbox');
    assert.equal(res.status, 200);
    return ((await res.json()) as { messages: Array<Message & { awaits: 'you' | null }> }).messages;
  };
  return {
    base,
    store,
    runner,
    login,
    userId,
    call,
    inbox,
    close: async () => {
      await runner.stop();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

test('GET /api/v1/inbox and GET /api/v1/messages attach explicit awaits on every message', async () => {
  const env = await boot();
  try {
    const bobId = await env.userId('bob@test');
    await env.call('admin@test', 'POST', '/api/v1/messages', {
      title: 'Quarterly brand update',
      kind: 'announcement',
      severity: 'info',
      audience: { users: [bobId] },
    });
    const created = await (await env.call('alice@test', 'POST', '/api/v1/projects', { name: 'Campaign Alpha' })).json() as { id: string };
    await env.call('alice@test', 'POST', `/api/v1/projects/${created.id}/invite`, { emails: ['bob@test'], role: 'editor' });

    const bobInbox = await env.inbox('bob@test');
    const shareMsg = bobInbox.find((m) => m.kind === 'share');
    const broadcastMsg = bobInbox.find((m) => m.kind === 'announcement');
    assert.equal(shareMsg?.awaits, 'you');
    assert.equal(broadcastMsg?.awaits, null);

    const adminList = await (await env.call('admin@test', 'GET', '/api/v1/messages')).json() as {
      messages: Array<Message & { awaits: 'you' | null; acks: number }>;
    };
    assert.equal(adminList.messages.find((m) => m.id === shareMsg!.id)?.awaits, 'you');
    assert.equal(adminList.messages.find((m) => m.id === broadcastMsg!.id)?.awaits, null);
  } finally {
    await env.close();
  }
});

test('opening a shared project via sessions, folders or files clears its share notice while preserving dismissal', async () => {
  const env = await boot();
  try {
    const routes = [
      (id: string) => `/api/v1/projects/${id}/sessions`,
      (id: string) => `/api/v1/projects/${id}/folders`,
      (id: string) => `/api/v1/projects/${id}/files`,
    ];
    for (const [idx, routeOf] of routes.entries()) {
      const proj = await (await env.call('alice@test', 'POST', '/api/v1/projects', { name: `Shared ${idx}` })).json() as { id: string };
      await env.call('alice@test', 'POST', `/api/v1/projects/${proj.id}/invite`, { emails: ['bob@test'], role: 'viewer' });
      assert.ok((await env.inbox('bob@test')).some((m) => m.kind === 'share' && m.data?.['projectId'] === proj.id));

      const openRes = await env.call('bob@test', 'GET', routeOf(proj.id));
      assert.equal(openRes.status, 200);
      assert.ok(!(await env.inbox('bob@test')).some((m) => m.kind === 'share' && m.data?.['projectId'] === proj.id));

      // Removing and re-adding Bob preserves dismissal semantics from projects/sharing.ts.
      const bobId = await env.userId('bob@test');
      assert.equal((await env.call('alice@test', 'DELETE', `/api/v1/projects/${proj.id}/members/${bobId}`)).status, 204);
      assert.equal((await env.call('alice@test', 'POST', `/api/v1/projects/${proj.id}/invite`, { emails: ['bob@test'], role: 'editor' })).status, 200);
      assert.ok(!(await env.inbox('bob@test')).some((m) => m.kind === 'share' && m.data?.['projectId'] === proj.id));
    }

    // Opening a general-access project before any explicit share does not pre-dismiss a later direct share.
    const general = await (await env.call('alice@test', 'POST', '/api/v1/projects', { name: 'Workspace Wide' })).json() as { id: string };
    assert.equal((await env.call('alice@test', 'PUT', `/api/v1/projects/${general.id}/sharing`, { general: { audience: 'instance', role: 'viewer' } })).status, 200);
    assert.equal((await env.call('carol@test', 'GET', `/api/v1/projects/${general.id}/sessions`)).status, 200);
    assert.equal((await env.call('alice@test', 'PUT', `/api/v1/projects/${general.id}/sharing`, { general: { audience: 'restricted' } })).status, 200);
    assert.equal((await env.call('alice@test', 'POST', `/api/v1/projects/${general.id}/invite`, { emails: ['carol@test'], role: 'editor' })).status, 200);
    assert.ok((await env.inbox('carol@test')).some((m) => m.kind === 'share' && m.data?.['projectId'] === general.id));
  } finally {
    await env.close();
  }
});

test('acting on or withdrawing approvals retires open reviewer messages across steps and catalog submissions', async () => {
  const env = await boot();
  try {
    const adminId = await env.userId('admin@test');
    const brand2Id = await env.userId('brand2@test');

    // 1. Multi-step quorum(2) advance and terminal decision
    const created = await (await env.call('alice@test', 'POST', '/api/v1/approvals', {
      subjectType: 'tool-change',
      subjectRef: 'card@v2',
      title: 'Card layout update',
      chainId: 'two-step',
      nominees: [adminId, brand2Id],
    })).json() as { id: string };

    assert.equal((await env.inbox('admin@test')).find((m) => m.data?.['approvalId'] === created.id)?.awaits, 'you');
    assert.equal((await env.inbox('brand2@test')).find((m) => m.data?.['approvalId'] === created.id)?.awaits, 'you');

    // First quorum reviewer approves step 0: cleared for admin, still open for brand2.
    assert.equal((await env.call('admin@test', 'POST', `/api/v1/approvals/${created.id}/act`, { action: 'approve' })).status, 200);
    assert.equal((await env.inbox('admin@test')).find((m) => m.data?.['approvalId'] === created.id), undefined);
    assert.equal((await env.inbox('brand2@test')).find((m) => m.data?.['approvalId'] === created.id)?.awaits, 'you');

    // Second quorum reviewer approves step 0 -> advances to step 1, retiring step 0 notice.
    assert.equal((await env.call('brand2@test', 'POST', `/api/v1/approvals/${created.id}/act`, { action: 'approve' })).status, 200);
    assert.equal((await env.inbox('brand2@test')).find((m) => m.data?.['approvalId'] === created.id), undefined);

    // Legal rejects step 1 -> requester gets terminal outcome receipt with awaits: null.
    assert.equal((await env.call('legal@test', 'POST', `/api/v1/approvals/${created.id}/act`, { action: 'reject', comment: 'Update disclaimer' })).status, 200);
    const aliceReceipt = (await env.inbox('alice@test')).find((m) => m.data?.['approvalId'] === created.id);
    assert.ok(aliceReceipt);
    assert.equal(aliceReceipt.awaits, null);

    // 2. Withdraw retires open reviewer request immediately
    const withdrawn = await (await env.call('alice@test', 'POST', '/api/v1/approvals', {
      subjectType: 'config',
      subjectRef: 'palette',
      title: 'Palette lock',
      chainId: 'single-step',
      nominees: [adminId],
    })).json() as { id: string };
    assert.ok((await env.inbox('admin@test')).some((m) => m.data?.['approvalId'] === withdrawn.id));
    assert.equal((await env.call('alice@test', 'POST', `/api/v1/approvals/${withdrawn.id}/withdraw`, {})).status, 200);
    assert.ok(!(await env.inbox('admin@test')).some((m) => m.data?.['approvalId'] === withdrawn.id));

    // 3. Catalog submission review queue act retires matching open approval notice
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>';
    const subRes = await fetch(`${env.base}/api/v1/catalog/submit?name=Mark&type=logo`, {
      method: 'POST',
      headers: { cookie: await env.login('alice@test'), 'content-type': 'image/svg+xml' },
      body: svg,
    });
    assert.equal(subRes.status, 201);
    const subBody = await subRes.json() as { assetId: string; approvalId: string };
    await env.store.putMessage({
      id: `msg_sub_${subBody.approvalId}`,
      kind: 'approval',
      severity: 'action',
      audience: { users: [adminId] },
      title: 'Approval requested: Mark',
      data: { approvalId: subBody.approvalId, stepIndex: '0' },
      dismissible: true,
    });
    assert.ok((await env.inbox('admin@test')).some((m) => m.data?.['approvalId'] === subBody.approvalId));
    const bareId = subBody.assetId.replace(/^inst\//, '');
    assert.equal((await env.call('admin@test', 'POST', `/api/v1/catalog/submissions/${bareId}/act`, { action: 'approve' })).status, 200);
    assert.ok(!(await env.inbox('admin@test')).some((m) => m.data?.['approvalId'] === subBody.approvalId));
    const subOutcome = (await env.inbox('alice@test')).find((m) => m.data?.['assetId'] === subBody.assetId);
    assert.ok(subOutcome);
    assert.equal(subOutcome.awaits, null);
  } finally {
    await env.close();
  }
});

test('finished human render batches post a batch-ready inbox notice and clear on archive download', async () => {
  const env = await boot();
  try {
    const createRes = await env.call('owner@test', 'POST', '/api/v1/render-batches', {
      toolId: 'card',
      format: 'svg',
      rows: [{ key: 'one', inputs: { bg: '#224466' } }, { key: 'two', inputs: { bg: '#664422' } }],
    });
    assert.equal(createRes.status, 202);
    const batch = await createRes.json() as { id: string; archiveUrl: string };

    for (let i = 0; i < 100; i++) {
      await env.runner.tick();
      const status = await (await env.call('owner@test', 'GET', `/api/v1/render-batches/${batch.id}`)).json() as { progress: { done: number; total: number } };
      if (status.progress.done === status.progress.total) break;
      await new Promise((r) => setTimeout(r, 10));
    }

    const beforeDownload = await env.inbox('owner@test');
    const ready = beforeDownload.find((m) => m.id === `msg_batch_${batch.id}`);
    assert.ok(ready, 'human creator receives batch-ready notice');
    assert.equal(ready.kind, 'notice');
    assert.equal(ready.severity, 'action');
    assert.equal(ready.awaits, 'you');
    assert.equal(ready.cta?.url, `/api/v1/render-batches/${batch.id}/archive`);
    assert.equal(ready.data?.['kind'], 'batch-ready');
    assert.equal(ready.data?.['batchId'], batch.id);

    const downloadRes = await env.call('owner@test', 'GET', batch.archiveUrl);
    assert.equal(downloadRes.status, 200);
    await downloadRes.arrayBuffer();

    const afterDownload = await env.inbox('owner@test');
    assert.equal(afterDownload.find((m) => m.id === `msg_batch_${batch.id}`), undefined, 'downloading archive acknowledges batch-ready notice');

    // Service-token batches do not create human inbox notices.
    const minted = await (await env.call('owner@test', 'POST', '/api/v1/tokens', { label: 'batch-bot', role: 'admin', scopes: ['render'] })).json() as { token: string };
    const svcRes = await fetch(`${env.base}/api/v1/render-batches`, {
      method: 'POST',
      headers: { authorization: `Bearer ${minted.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ toolId: 'card', format: 'svg', rows: [{ key: 'svc', inputs: { bg: '#000000' } }] }),
    });
    assert.equal(svcRes.status, 202);
    const svcBatch = await svcRes.json() as { id: string };
    for (let i = 0; i < 100; i++) {
      await env.runner.tick();
      const st = await (await fetch(`${env.base}/api/v1/render-batches/${svcBatch.id}`, { headers: { authorization: `Bearer ${minted.token}` } })).json() as { progress: { done: number; total: number } };
      if (st.progress.done === st.progress.total) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal((await env.store.listMessages()).find((m) => m.id === `msg_batch_${svcBatch.id}`), undefined);
  } finally {
    await env.close();
  }
});
