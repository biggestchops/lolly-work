// SPDX-License-Identifier: MPL-2.0
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { IncomingMessage, type ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { Duplex } from 'node:stream';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CANVAS_OP_VERSION } from '@lolly-tools/core/canvas-op-v1';
import { BROWSE_PRESENCE_VERSION } from '@lolly-tools/core/collab-browse-v1';
import { cachePolicy } from '@lolly-tools/core/delivery-v1';
import { ACCOUNT_TOOLS, classifyAccountRoute } from '../server/src/agents/account.ts';
import { createAgentEventsHub } from '../server/src/agents/events-hub.ts';
import { createWorkspacePresenceRegistry } from '../server/src/agents/presence-bridge.ts';
import { appRouteDescriptions, buildApp } from '../server/src/api/app.ts';
import { createMemoryBlobStore } from '../server/src/blobs/memory.ts';
import { createCollabGateway } from '../server/src/collab/gateway.ts';
import { createWorkspaceGateway } from '../server/src/collab/workspace-gateway.ts';
import { parseConfig } from '../server/src/config/instance.ts';
import { deriveAuditMacKey } from '../server/src/audit/chain.ts';
import { mintSessionCookie } from '../server/src/iam/sessions.ts';
import { TOKEN_SCOPES, routeScopes } from '../server/src/iam/token-scopes.ts';
import { createMemoryStore } from '../server/src/store/memory.ts';
import { createPostgresSocialStore } from '../server/src/comments/social-store.ts';
import type { Store, UserRecord } from '../server/src/store/types.ts';

function createDuplexPair(): [Duplex, Duplex] {
  let peerA!: Duplex;
  let peerB!: Duplex;
  peerA = new Duplex({
    read() {},
    write(chunk, _enc, cb) {
      peerB.push(chunk);
      cb();
    },
    final(cb) {
      peerB.push(null);
      cb();
    },
  });
  peerB = new Duplex({
    read() {},
    write(chunk, _enc, cb) {
      peerA.push(chunk);
      cb();
    },
    final(cb) {
      peerA.push(null);
      cb();
    },
  });
  return [peerA, peerB];
}

class InProcessResponse extends EventEmitter {
  statusCode = 200;
  headersSent = false;
  writableEnded = false;
  private readonly headerMap = new Map<string, string | number | string[]>();
  readonly chunks: Buffer[] = [];

  setHeader(name: string, value: string | number | string[]) {
    this.headerMap.set(name.toLowerCase(), value);
    return this;
  }
  getHeader(name: string) {
    return this.headerMap.get(name.toLowerCase());
  }
  getHeaders() {
    return Object.fromEntries(this.headerMap);
  }
  removeHeader(name: string) {
    this.headerMap.delete(name.toLowerCase());
  }
  flushHeaders() {
    this.headersSent = true;
    this.emit('headers');
  }
  writeHead(status: number, arg1?: unknown, arg2?: unknown) {
    this.statusCode = status;
    const rawHeaders = (typeof arg1 === 'string' ? arg2 : arg1) as Record<string, string | number | string[]> | undefined;
    if (rawHeaders) {
      for (const [k, v] of Object.entries(rawHeaders)) {
        if (v !== undefined) this.setHeader(k, v);
      }
    }
    this.headersSent = true;
    this.emit('headers');
    return this;
  }
  write(chunk: Buffer | string, arg1?: unknown, arg2?: unknown) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    this.chunks.push(buf);
    this.emit('chunk', buf);
    const cb = typeof arg1 === 'function' ? arg1 : typeof arg2 === 'function' ? arg2 : undefined;
    (cb as (() => void) | undefined)?.();
    return true;
  }
  end(chunk?: unknown, arg1?: unknown, arg2?: unknown) {
    if (chunk !== undefined && typeof chunk !== 'function') {
      this.write(chunk as Buffer | string);
    }
    this.writableEnded = true;
    const cb = typeof chunk === 'function' ? chunk : typeof arg1 === 'function' ? arg1 : typeof arg2 === 'function' ? arg2 : undefined;
    (cb as (() => void) | undefined)?.();
    this.emit('finish');
    this.emit('close');
    return this;
  }
}

function encodeClientWsFrame(opcode: number, payload: Buffer): Buffer {
  const mask = randomBytes(4);
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(6);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | len;
    mask.copy(header, 2);
  } else if (len < 65536) {
    header = Buffer.alloc(8);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
    mask.copy(header, 4);
  } else {
    header = Buffer.alloc(14);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
    mask.copy(header, 10);
  }
  const masked = Buffer.alloc(len);
  for (let i = 0; i < len; i++) masked[i] = payload[i]! ^ mask[i & 3]!;
  return Buffer.concat([header, masked]);
}

interface InProcessWsClient {
  status: number;
  statusText: string;
  frames: Record<string, unknown>[];
  closed: { code?: number; reason?: string } | null;
  send(frame: Record<string, unknown>): void;
  nextFrame(predicate: (f: Record<string, unknown>) => boolean, timeoutMs?: number): Promise<Record<string, unknown>>;
  waitForClose(timeoutMs?: number): Promise<{ code?: number; reason?: string }>;
  close(): void;
}

async function openInProcessWs(
  handleUpgrade: (req: IncomingMessage, socket: Duplex, head: Buffer) => boolean,
  path: string,
  headers: Record<string, string> = {},
): Promise<InProcessWsClient> {
  const [clientStream, serverStream] = createDuplexPair();
  const req = new IncomingMessage(new Socket());
  req.method = 'GET';
  req.url = path;
  req.httpVersion = '1.1';
  req.httpVersionMajor = 1;
  req.httpVersionMinor = 1;
  req.headers = {
    host: 'work.local.test',
    upgrade: 'websocket',
    connection: 'Upgrade',
    'sec-websocket-version': '13',
    'sec-websocket-key': randomBytes(16).toString('base64'),
    ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])),
  };

  let rawBuffer = Buffer.alloc(0);
  let upgraded = false;
  let status = 0;
  let statusText = '';
  const frames: Record<string, unknown>[] = [];
  const waiters: Array<{ pred: (f: Record<string, unknown>) => boolean; resolve: (f: Record<string, unknown>) => void }> = [];
  let closedInfo: { code?: number; reason?: string } | null = null;
  const closeWaiters: Array<(c: { code?: number; reason?: string }) => void> = [];

  const markClosed = (info: { code?: number; reason?: string }) => {
    if (closedInfo) return;
    closedInfo = info;
    for (const w of closeWaiters.splice(0)) w(info);
  };

  const parseWsFrames = () => {
    while (rawBuffer.length >= 2) {
      const b0 = rawBuffer[0]!;
      const b1 = rawBuffer[1]!;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (rawBuffer.length < 4) return;
        len = rawBuffer.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (rawBuffer.length < 10) return;
        len = Number(rawBuffer.readBigUInt64BE(2));
        offset = 10;
      }
      const maskBytes = masked ? 4 : 0;
      if (rawBuffer.length < offset + maskBytes + len) return;
      let payload = rawBuffer.subarray(offset + maskBytes, offset + maskBytes + len);
      if (masked) {
        const m = rawBuffer.subarray(offset, offset + 4);
        const out = Buffer.alloc(len);
        for (let i = 0; i < len; i++) out[i] = payload[i]! ^ m[i & 3]!;
        payload = out;
      }
      rawBuffer = rawBuffer.subarray(offset + maskBytes + len);

      if (opcode === 0x01) {
        const parsed = JSON.parse(payload.toString('utf8')) as Record<string, unknown>;
        const idx = waiters.findIndex((w) => w.pred(parsed));
        if (idx >= 0) {
          const [matched] = waiters.splice(idx, 1);
          matched!.resolve(parsed);
        } else {
          frames.push(parsed);
        }
      } else if (opcode === 0x09) {
        clientStream.write(encodeClientWsFrame(0x0a, payload));
      } else if (opcode === 0x08) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
        const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
        markClosed({ code, reason });
        clientStream.end();
      }
    }
  };

  const handshakeReady = new Promise<void>((resolve) => {
    clientStream.on('data', (chunk: Buffer) => {
      rawBuffer = Buffer.concat([rawBuffer, chunk]);
      if (!upgraded) {
        const sep = rawBuffer.indexOf('\r\n\r\n');
        if (sep < 0) return;
        const headText = rawBuffer.subarray(0, sep).toString('utf8');
        rawBuffer = rawBuffer.subarray(sep + 4);
        const firstLine = headText.split('\r\n')[0] ?? '';
        const match = /^HTTP\/1\.1\s+(\d+)\s*(.*)$/.exec(firstLine);
        status = match ? Number(match[1]) : 0;
        statusText = match?.[2] ?? '';
        upgraded = status === 101;
        resolve();
        if (upgraded) parseWsFrames();
      } else {
        parseWsFrames();
      }
    });
    clientStream.on('end', () => {
      if (!upgraded) resolve();
      markClosed(closedInfo ?? {});
    });
    clientStream.on('close', () => {
      if (!upgraded) resolve();
      markClosed(closedInfo ?? {});
    });
  });

  const handled = handleUpgrade(req, serverStream, Buffer.alloc(0));
  if (!handled) {
    serverStream.destroy();
    return {
      status: 404,
      statusText: 'NOT_HANDLED',
      frames,
      closed: { code: 1006 },
      send() {},
      nextFrame: () => Promise.reject(new Error('not upgraded')),
      waitForClose: async () => ({ code: 1006 }),
      close() {},
    };
  }
  await handshakeReady;

  return {
    status,
    statusText,
    frames,
    get closed() {
      return closedInfo;
    },
    send(frame) {
      clientStream.write(encodeClientWsFrame(0x01, Buffer.from(JSON.stringify(frame), 'utf8')));
    },
    nextFrame(predicate, timeoutMs = 4000) {
      const existingIdx = frames.findIndex(predicate);
      if (existingIdx >= 0) {
        return Promise.resolve(frames.splice(existingIdx, 1)[0]!);
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const i = waiters.findIndex((w) => w.resolve === wrappedResolve);
          if (i >= 0) waiters.splice(i, 1);
          reject(new Error(`Timed out waiting for WS frame; queued=${JSON.stringify(frames)}`));
        }, timeoutMs);
        const wrappedResolve = (f: Record<string, unknown>) => {
          clearTimeout(timer);
          resolve(f);
        };
        waiters.push({ pred: predicate, resolve: wrappedResolve });
      });
    },
    waitForClose(timeoutMs = 4000) {
      if (closedInfo) return Promise.resolve(closedInfo);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out waiting for WS close')), timeoutMs);
        closeWaiters.push((info) => {
          clearTimeout(timer);
          resolve(info);
        });
      });
    },
    close() {
      if (!clientStream.destroyed) {
        try {
          clientStream.write(encodeClientWsFrame(0x08, Buffer.from([0x03, 0xe8])));
          clientStream.end();
        } catch {
          clientStream.destroy();
        }
      }
    },
  };
}

async function createTestHarness(opts: { idleTtlMs?: number; pingIntervalMs?: number } = {}) {
  const pack = await mkdtemp(join(tmpdir(), 'lw-social-125-'));
  await mkdir(join(pack, 'catalog/tools'), { recursive: true });
  await mkdir(join(pack, 'catalog/assets'), { recursive: true });
  await mkdir(join(pack, 'tools/design'), { recursive: true });
  await mkdir(join(pack, 'tools/card'), { recursive: true });
  await writeFile(join(pack, 'catalog/assets/index.json'), JSON.stringify({ version: 1, assets: [] }));
  const designTool = {
    id: 'design',
    name: 'Design',
    version: '1.0.0',
    engineVersion: '^1.0.0',
    status: 'official',
    render: { width: 100, height: 100, formats: ['svg'] },
    inputs: [
      { id: 'title', type: 'text' },
      { id: 'boxes', type: 'blocks' },
    ],
  };
  const cardTool = {
    id: 'card',
    name: 'Social Card',
    version: '1.0.0',
    engineVersion: '^1.0.0',
    status: 'official',
    render: { width: 100, height: 100, formats: ['svg'] },
    inputs: [
      { id: 'headline', type: 'text' },
      { id: 'legal', type: 'text' },
      { id: 'highlights', type: 'blocks' },
    ],
  };
  await writeFile(join(pack, 'catalog/tools/index.json'), JSON.stringify({ version: 1, tools: [designTool, cardTool] }));
  await writeFile(join(pack, 'tools/design/tool.json'), JSON.stringify(designTool));
  await writeFile(join(pack, 'tools/design/template.html'), '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"/>');
  await writeFile(join(pack, 'tools/card/tool.json'), JSON.stringify(cardTool));
  await writeFile(join(pack, 'tools/card/template.html'), '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"/>');

  const base = 'http://work.local.test';
  const secrets = { session: 'social-session-secret-test', link: 'social-link-secret-test' };
  const store: Store = createMemoryStore();
  store.setAuditMacKey?.(deriveAuditMacKey(secrets.session));
  const blobs = createMemoryBlobStore();
  const config = parseConfig(
    JSON.stringify({
      instance: { name: 'Social Test', baseUrl: base, pack },
      rateLimit: { enabled: false },
      policy: { comments: { enabled: true }, activity: { mode: 'delegated', auditSessionUpdates: true } },
      dev: { enabled: true, users: [{ email: 'owner@local.test', groups: ['owner'] }] },
      idp: { additional: [{ id: 'email', kind: 'password' }] },
    }),
  );

  const presence = createWorkspacePresenceRegistry({ idleTtlMs: opts.idleTtlMs ?? 5 * 60_000 });
  const eventsHub = createAgentEventsHub();
  const collab = createCollabGateway({ config, store, secrets, pingIntervalMs: opts.pingIntervalMs });
  const workspace = createWorkspaceGateway({
    config,
    store,
    secrets,
    presence,
    projectPresence: (id) => collab.projectPresence(id),
    pingIntervalMs: opts.pingIntervalMs,
  });
  const app = buildApp({
    config,
    store,
    secrets,
    blobs,
    agentRooms: collab.agents,
    roomEvents: (id, frame) => collab.notifyComment(id, frame),
    versionRooms: collab.versions,
    collabSocketTicket: (cookie, id) => collab.issueSocketTicket(cookie, id),
    projectPresence: (id) => collab.projectPresence(id),
    listCollabRooms: () => collab.snapshot(),
    workspacePresence: presence,
    agentEventsHub: eventsHub,
  });

  const cookieOf = (user: UserRecord) =>
    mintSessionCookie(
      {
        sub: user.sub,
        email: user.email,
        name: [user.firstname, user.lastname].filter(Boolean).join(' ') || user.sub,
        groups: user.groups,
        role: user.role,
        epoch: user.sessionEpoch,
      },
      secrets.session,
      false,
    ).split(';')[0]!;

  const callHttp = async (
    method: string,
    path: string,
    options: { cookie?: string; bearer?: string; body?: unknown; headers?: Record<string, string> } = {},
  ) => {
    const req = new IncomingMessage(new Socket());
    req.method = method;
    req.url = path;
    const rawBody = options.body !== undefined ? Buffer.from(JSON.stringify(options.body), 'utf8') : Buffer.alloc(0);
    req.headers = {
      host: 'work.local.test',
      'accept-encoding': 'identity',
      ...(options.cookie ? { cookie: options.cookie } : {}),
      ...(options.bearer ? { authorization: `Bearer ${options.bearer}` } : {}),
      ...(options.body !== undefined ? { 'content-type': 'application/json', 'content-length': String(rawBody.length) } : {}),
      ...Object.fromEntries(Object.entries(options.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])),
    };
    req.push(rawBody);
    req.push(null);
    const res = new InProcessResponse();
    const finished = new Promise<void>((resolve) => res.once('finish', resolve));
    await app(req, res as unknown as ServerResponse);
    await finished;
    const text = Buffer.concat(res.chunks).toString('utf8');
    return {
      status: res.statusCode,
      headers: res.getHeaders(),
      text,
      json: <T = Record<string, unknown>>() => JSON.parse(text) as T,
    };
  };

  const openSse = async (path: string, bearer: string) => {
    const req = new IncomingMessage(new Socket());
    req.method = 'GET';
    req.url = path;
    req.headers = {
      host: 'work.local.test',
      origin: base,
      authorization: `Bearer ${bearer}`,
      accept: 'text/event-stream',
    };
    req.push(null);
    const res = new InProcessResponse();
    const headersReady = new Promise<void>((resolve) => {
      res.once('headers', resolve);
      res.once('finish', resolve);
    });
    void app(req, res as unknown as ServerResponse);
    await headersReady;

    const events: Record<string, unknown>[] = [];
    const waiters: Array<(ev: Record<string, unknown>) => void> = [];
    let buffer = Buffer.concat(res.chunks).toString('utf8');

    const drainSse = () => {
      for (;;) {
        const sep = buffer.indexOf('\n\n');
        if (sep < 0) break;
        const block = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        const dataLine = block.split('\n').find((line) => line.startsWith('data: '));
        if (dataLine) {
          const parsed = JSON.parse(dataLine.slice(6)) as Record<string, unknown>;
          const waiter = waiters.shift();
          if (waiter) waiter(parsed);
          else events.push(parsed);
        }
      }
    };
    drainSse();
    res.on('chunk', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      drainSse();
    });

    return {
      status: res.statusCode,
      get ended() {
        return res.writableEnded;
      },
      nextNotification(timeoutMs = 4000): Promise<Record<string, unknown>> {
        if (events.length > 0) return Promise.resolve(events.shift()!);
        return new Promise((resolve, reject) => {
          const t = setTimeout(() => reject(new Error('Timed out waiting for SSE notification')), timeoutMs);
          waiters.push((ev) => {
            clearTimeout(t);
            resolve(ev);
          });
        });
      },
      waitForEnd(timeoutMs = 4000): Promise<void> {
        if (res.writableEnded) return Promise.resolve();
        return new Promise((resolve, reject) => {
          const t = setTimeout(() => reject(new Error('Timed out waiting for SSE close')), timeoutMs);
          res.once('finish', () => {
            clearTimeout(t);
            resolve();
          });
        });
      },
      close() {
        req.emit('close');
        res.end();
      },
    };
  };

  const handleUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) =>
    collab.handleUpgrade(req, socket, head) || workspace.handleUpgrade(req, socket, head);

  const cleanup = async () => {
    await callHttp('GET', '/readyz').catch(() => {});
    eventsHub.close();
    workspace.close();
    presence.close();
    await collab.drain();
    collab.close();
    await rm(pack, { recursive: true, force: true });
  };

  await callHttp('GET', '/api/brand');
  return { app, store, config, presence, eventsHub, collab, workspace, base, cookieOf, callHttp, openSse, handleUpgrade, cleanup };
}

test('/ws/workspace upgrade security, socket tickets, BrowsePresence relay, per-recipient fencing and MCP agent live presence', async () => {
  const h = await createTestHarness({ idleTtlMs: 80 });
  try {
    const now = new Date().toISOString();
    const alice = await h.store.upsertUserBySub({
      sub: 'alice',
      email: 'alice@secret-mail.invalid',
      firstname: 'Alice',
      lastname: 'Chen',
      groups: ['team'],
      role: 'member',
    });
    const bob = await h.store.upsertUserBySub({
      sub: 'bob',
      email: 'bob@secret-mail.invalid',
      firstname: 'Bob',
      lastname: 'Rivera',
      groups: ['team'],
      role: 'member',
    });
    const carol = await h.store.upsertUserBySub({
      sub: 'carol',
      email: 'carol@secret-mail.invalid',
      firstname: 'Carol',
      lastname: 'Out',
      groups: [],
      role: 'member',
    });

    await h.store.putProject({ id: 'proj_shared', name: 'Shared Launch', ownerId: alice.id, visibility: 'private', createdAt: now });
    await h.store.putProjectMember({ projectId: 'proj_shared', userId: bob.id, role: 'editor', addedBy: alice.id, addedAt: now });
    await h.store.putSession({
      id: 'ses_shared',
      projectId: 'proj_shared',
      toolId: 'card',
      toolVersion: '1.0.0',
      inputs: { headline: 'Hello' },
      meta: {},
      createdBy: alice.id,
      updatedBy: alice.id,
      rev: 1,
      updatedAt: now,
    });
    await h.store.putSession({
      id: 'ses_restricted',
      projectId: 'proj_shared',
      toolId: 'card',
      toolVersion: '1.0.0',
      inputs: {},
      meta: {},
      createdBy: alice.id,
      updatedBy: alice.id,
      rev: 1,
      updatedAt: now,
    });
    await h.store.putGrant({ principal: `user:${bob.id}`, action: 'session.view', resource: 'session:ses_restricted', effect: 'deny' });

    await h.store.putProject({ id: 'proj_private_alice', name: 'Secret M&A', ownerId: alice.id, visibility: 'private', createdAt: now });
    await h.store.putSession({
      id: 'ses_secret',
      projectId: 'proj_private_alice',
      toolId: 'card',
      toolVersion: '1.0.0',
      inputs: {},
      meta: {},
      createdBy: alice.id,
      updatedBy: alice.id,
      rev: 1,
      updatedAt: now,
    });

    // Refusals: anonymous, foreign Origin, and view-as upgrade
    const anonWs = await openInProcessWs(h.handleUpgrade, '/ws/workspace');
    assert.equal(anonWs.status, 401);

    const cswshWs = await openInProcessWs(h.handleUpgrade, '/ws/workspace', {
      cookie: h.cookieOf(alice),
      origin: 'https://evil.example',
    });
    assert.equal(cswshWs.status, 403);
    assert.equal(cswshWs.statusText, 'FORBIDDEN_ORIGIN');

    const viewAsWs = await openInProcessWs(h.handleUpgrade, '/ws/workspace?view-as=1', {
      cookie: h.cookieOf(alice),
      origin: h.base,
    });
    assert.equal(viewAsWs.status, 403);
    assert.equal(viewAsWs.statusText, 'VIEWING_AS');

    // One-use 30s socket ticket for native clients
    const ticketRes = await h.callHttp('POST', '/api/v1/collab/workspace/socket-ticket', { cookie: h.cookieOf(alice) });
    assert.equal(ticketRes.status, 200);
    const { ticket } = ticketRes.json<{ ticket: string }>();
    assert.match(ticket, /^[0-9a-f]{64}$/);

    const aliceWs = await openInProcessWs(h.handleUpgrade, '/ws/workspace', {
      'sec-websocket-protocol': `lolly-workspace-v1, lolly-ticket.${ticket}`,
      origin: 'tauri://localhost',
    });
    assert.equal(aliceWs.status, 101);

    // Replaying the consumed ticket is refused
    const replayWs = await openInProcessWs(h.handleUpgrade, '/ws/workspace', {
      'sec-websocket-protocol': `lolly-workspace-v1, lolly-ticket.${ticket}`,
    });
    assert.equal(replayWs.status, 401);

    const bobWs = await openInProcessWs(h.handleUpgrade, '/ws/workspace', {
      cookie: h.cookieOf(bob),
      origin: h.base,
    });
    const carolWs = await openInProcessWs(h.handleUpgrade, '/ws/workspace', {
      cookie: h.cookieOf(carol),
      origin: h.base,
    });
    assert.equal(bobWs.status, 101);
    assert.equal(carolWs.status, 101);

    aliceWs.send({ t: 'join', v: 1 });
    const aliceWelcome = await aliceWs.nextFrame((f) => f.t === 'welcome');
    assert.equal((aliceWelcome.you as { id: string; name: string }).id, alice.id);
    assert.equal(JSON.stringify(aliceWelcome).includes('secret-mail.invalid'), false, 'raw emails never appear in presence');
    await aliceWs.nextFrame((f) => f.t === 'inbox-badge');

    bobWs.send({ t: 'join', v: 1 });
    const bobWelcome = await bobWs.nextFrame((f) => f.t === 'welcome');
    assert.equal((bobWelcome.peers as Array<{ id: string }>).some((p) => p.id === alice.id), true);

    carolWs.send({ t: 'join', v: 1 });
    const carolWelcome = await carolWs.nextFrame((f) => f.t === 'welcome');
    assert.deepEqual(carolWelcome.peers, [], 'stranger sharing zero projects sees no peers');

    // Ping/pong
    aliceWs.send({ t: 'ping' });
    await aliceWs.nextFrame((f) => f.t === 'pong');

    // BrowsePresence relay in shared project
    aliceWs.send({
      t: 'browse',
      presence: {
        v: BROWSE_PRESENCE_VERSION,
        projectId: 'proj_shared',
        folderId: null,
        open: { kind: 'session', id: 'ses_shared', mode: 'edit' },
        pointer: { itemId: 'ses_shared', fx: 0.4, fy: 0.6 },
        selection: ['ses_shared'],
      },
    });
    const bobSawShared = await bobWs.nextFrame(
      (f) => f.t === 'peer-update' && (f.peer as { id: string }).id === alice.id && !!(f.peer as { browse?: unknown }).browse,
    );
    const relayedBrowse = (bobSawShared.peer as { browse: { projectId: string; pointer: { fx: number } } }).browse;
    assert.equal(relayedBrowse.projectId, 'proj_shared');
    assert.equal(relayedBrowse.pointer.fx, 0.4);

    // Per-recipient fencing: Alice moves into her private project -> Bob sees Alice with browse stripped, Carol sees nothing!
    aliceWs.send({
      t: 'browse',
      presence: {
        v: BROWSE_PRESENCE_VERSION,
        projectId: 'proj_private_alice',
        folderId: null,
        open: { kind: 'session', id: 'ses_secret', mode: 'edit' },
      },
    });
    const bobSawStripped = await bobWs.nextFrame(
      (f) => f.t === 'peer-update' && (f.peer as { id: string }).id === alice.id && (f.peer as { browse?: unknown }).browse === undefined,
    );
    assert.equal(JSON.stringify(bobSawStripped).includes('proj_private_alice'), false);
    assert.equal(JSON.stringify(bobSawStripped).includes('ses_secret'), false);
    assert.equal(carolWs.frames.some((f) => f.t === 'peer-update'), false);

    // Per-recipient session.view fence inside shared project
    aliceWs.send({
      t: 'browse',
      presence: {
        v: BROWSE_PRESENCE_VERSION,
        projectId: 'proj_shared',
        folderId: null,
        open: { kind: 'session', id: 'ses_restricted', mode: 'edit' },
      },
    });
    const bobHttpPresence = await h.callHttp('GET', '/api/v1/workspace/presence', { cookie: h.cookieOf(bob) });
    assert.equal(bobHttpPresence.status, 200);
    assert.equal(JSON.stringify(bobHttpPresence.json()).includes('ses_restricted'), false, 'denied session id never leaks');

    // Live MCP agent presence: report_agent_activity, HTTP snapshots, idle expiry and immediate revoke
    const invRes = await h.callHttp('POST', '/api/v1/me/agents', {
      cookie: h.cookieOf(alice),
      body: { label: 'Poster Bot', role: 'editor', hours: 24 },
    });
    assert.equal(invRes.status, 201);
    const inv = invRes.json<{ secret: string; agent: { id: string } }>();

    const reportRes = await h.callHttp('POST', '/api/workspace/mcp', {
      bearer: inv.secret,
      headers: { origin: h.base },
      body: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'report_agent_activity',
          arguments: {
            phase: 'working',
            activity: 'Polishing launch headline',
            projectId: 'proj_shared',
            open: { kind: 'session', id: 'ses_shared', mode: 'edit' },
          },
        },
      },
    });
    assert.equal(reportRes.status, 200);

    const bobSawAgent = await bobWs.nextFrame(
      (f) => f.t === 'peer-update' && (f.peer as { id: string }).id === `agent:${inv.agent.id}`,
    );
    const agentPeer = bobSawAgent.peer as { kind: string; sponsorId: string; agentPhase: string; activity: string };
    assert.equal(agentPeer.kind, 'agent');
    assert.equal(agentPeer.sponsorId, alice.id);
    assert.equal(agentPeer.agentPhase, 'working');
    assert.equal(agentPeer.activity, 'Polishing launch headline');

    // Verify GET /api/v1/projects/:id/presence includes the active MCP agent
    const projPres = await h.callHttp('GET', '/api/v1/projects/proj_shared/presence', { cookie: h.cookieOf(bob) });
    assert.equal(projPres.status, 200);
    const projPresBody = projPres.json<{ peers: Array<{ id: string }>; sessions: Array<{ sessionId: string; peers: Array<{ id: string }> }> }>();
    assert.equal(projPresBody.peers.some((p) => p.id === `agent:${inv.agent.id}`), true);
    assert.equal(projPresBody.sessions.find((s) => s.sessionId === 'ses_shared')?.peers.some((p) => p.id === `agent:${inv.agent.id}`), true);

    // Immediate removal on DELETE /api/v1/me/agents/:id
    const delRes = await h.callHttp('DELETE', `/api/v1/me/agents/${inv.agent.id}`, { cookie: h.cookieOf(alice) });
    assert.equal(delRes.status, 204);
    const agentLeft = await bobWs.nextFrame((f) => f.t === 'peer-leave' && f.seatId === `ags_${inv.agent.id}`);
    assert.ok(agentLeft);

    aliceWs.close();
    bobWs.close();
    carolWs.close();
  } finally {
    await h.cleanup();
  }
});

test('all-tool agent room co-editing works on non-design sessions (card scalar + blocks inputs) for document, project and account agents', async () => {
  const h = await createTestHarness();
  try {
    const now = new Date().toISOString();
    const owner = await h.store.upsertUserBySub({
      sub: 'owner-card',
      email: 'owner-card@local.test',
      firstname: 'Dana',
      groups: ['brand'],
      role: 'member',
    });
    const colleague = await h.store.upsertUserBySub({
      sub: 'colleague-card',
      email: 'colleague-card@local.test',
      firstname: 'Eli',
      groups: ['brand'],
      role: 'member',
    });
    await h.store.putProject({ id: 'proj_cards', name: 'Campaign Cards', ownerId: owner.id, visibility: 'private', createdAt: now });
    await h.store.putProjectMember({ projectId: 'proj_cards', userId: colleague.id, role: 'editor', addedBy: owner.id, addedAt: now });
    await h.store.putSession({
      id: 'ses_card_1',
      projectId: 'proj_cards',
      toolId: 'card',
      toolVersion: '1.0.0',
      inputs: {
        headline: 'Initial headline',
        legal: 'Do not touch',
        highlights: [{ id: 'row_1', label: 'Fast' }],
      },
      meta: {},
      createdBy: owner.id,
      updatedBy: owner.id,
      rev: 1,
      updatedAt: now,
    });
    await h.store.putOverlay({
      toolId: 'card',
      version: 1,
      inputAccess: { legal: [{ groups: ['brand'], level: 'locked', value: 'Do not touch' }] },
    });

    // Open human collab room seat on the non-design `card` session
    const humanRoom = await openInProcessWs(h.handleUpgrade, '/ws/collab/ses_card_1', {
      cookie: h.cookieOf(owner),
      origin: h.base,
    });
    assert.equal(humanRoom.status, 101);
    humanRoom.send({ t: 'join', opVersion: CANVAS_OP_VERSION, presenceVersion: 1, interactionVersion: 1 });
    await humanRoom.nextFrame((f) => f.t === 'join-ack');

    // 1. Document agent on non-design `card` session
    const docInvRes = await h.callHttp('POST', '/api/v1/sessions/ses_card_1/agents', {
      cookie: h.cookieOf(owner),
      body: { label: 'Card Doc Agent', role: 'editor', hours: 4 },
    });
    assert.equal(docInvRes.status, 201);
    const docInv = docInvRes.json<{ secret: string }>();

    // 2. Project agent on proj_cards
    const projInvRes = await h.callHttp('POST', '/api/v1/projects/proj_cards/agents', {
      cookie: h.cookieOf(owner),
      body: { label: 'Card Proj Agent', role: 'editor', hours: 4 },
    });
    assert.equal(projInvRes.status, 201);
    const projInv = projInvRes.json<{ secret: string }>();

    // 3. Account agent for editor colleague (so WRITER_CAP_PER_USER = 3 on owner is respected)
    const accInvRes = await h.callHttp('POST', '/api/v1/me/agents', {
      cookie: h.cookieOf(colleague),
      body: { label: 'Card Account Agent', role: 'editor', hours: 4 },
    });
    assert.equal(accInvRes.status, 201);
    const accInv = accInvRes.json<{ secret: string }>();

    const mcpTool = async (secret: string, name: string, args: Record<string, unknown>) => {
      const res = await h.callHttp('POST', '/api/workspace/mcp', {
        bearer: secret,
        headers: { origin: h.base },
        body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
      });
      assert.equal(res.status, 200, res.text);
      const body = res.json<{ result: { isError?: boolean; structuredContent: Record<string, unknown> } }>();
      assert.equal(body.result.isError, undefined, res.text);
      return body.result.structuredContent;
    };

    const docRead = await mcpTool(docInv.secret, 'read_document', {});
    assert.equal((docRead.docState as { params: Record<string, unknown> }).params.headline, 'Initial headline');

    const docApplied = await mcpTool(docInv.secret, 'apply_document_ops', {
      expectedRevision: docRead.revision,
      batchId: 'doc_b1',
      ops: [{ k: 'param', key: 'headline', value: 'Edited by document agent' }],
    });
    assert.equal((docApplied.docState as { params: Record<string, unknown> }).params.headline, 'Edited by document agent');

    const projApplied = await mcpTool(projInv.secret, 'apply_document_ops', {
      sessionId: 'ses_card_1',
      expectedRevision: docApplied.revision,
      batchId: 'proj_b1',
      ops: [{ k: 'add', col: 'highlights', id: 'row_2', orderKey: 'b', row: { label: 'Governed' } }],
    });
    const cols = (projApplied.docState as { collections: Record<string, { boxes: Record<string, unknown> }> }).collections;
    assert.deepEqual(cols.highlights?.boxes.row_2, { label: 'Governed' });

    // Account agent edits headline AND gets vetoed on locked `legal` input
    const accApplied = await mcpTool(accInv.secret, 'apply_document_ops', {
      sessionId: 'ses_card_1',
      expectedRevision: projApplied.revision,
      batchId: 'acc_b1',
      ops: [
        { k: 'param', key: 'headline', value: 'Edited by account agent' },
        { k: 'param', key: 'legal', value: 'Tampered' },
      ],
    });
    assert.equal((accApplied.docState as { params: Record<string, unknown> }).params.headline, 'Edited by account agent');
    assert.equal((accApplied.docState as { params: Record<string, unknown> }).params.legal, 'Do not touch');
    assert.equal((accApplied.rejectedIds as string[]).length, 1);

    humanRoom.close();
  } finally {
    await h.cleanup();
  }
});

test('unified threads (General Chat, input/file/cell anchors, workRefs, colleague & agent DMs) and member project activity', async () => {
  const h = await createTestHarness();
  try {
    const now = new Date().toISOString();
    const alice = await h.store.upsertUserBySub({
      sub: 'alice-soc',
      email: 'alice-private@corp.invalid',
      firstname: 'Alice',
      groups: [],
      role: 'member',
    });
    const bob = await h.store.upsertUserBySub({
      sub: 'bob-soc',
      email: 'bob-private@corp.invalid',
      firstname: 'Bob',
      groups: [],
      role: 'member',
    });
    const outsider = await h.store.upsertUserBySub({
      sub: 'outsider-soc',
      email: 'outsider@corp.invalid',
      firstname: 'Outsider',
      groups: [],
      role: 'member',
    });

    await h.store.putProject({ id: 'proj_team', name: 'Autumn Launch', ownerId: alice.id, visibility: 'private', createdAt: now });
    await h.store.putProjectMember({ projectId: 'proj_team', userId: bob.id, role: 'editor', addedBy: alice.id, addedAt: now });
    await h.store.putSession({
      id: 'ses_launch',
      projectId: 'proj_team',
      toolId: 'card',
      toolVersion: '1.0.0',
      inputs: { headline: 'Autumn' },
      meta: {},
      createdBy: alice.id,
      updatedBy: alice.id,
      rev: 1,
      updatedAt: now,
    });

    const bobWs = await openInProcessWs(h.handleUpgrade, '/ws/workspace', {
      cookie: h.cookieOf(bob),
      origin: h.base,
    });
    bobWs.send({ t: 'join', v: 1 });
    await bobWs.nextFrame((f) => f.t === 'welcome');

    // 1. Project General Chat with workRefs chips
    const generalRes = await h.callHttp('POST', '/api/v1/projects/proj_team/threads', {
      cookie: h.cookieOf(alice),
      body: {
        subjectKind: 'project',
        subjectId: 'proj_team',
        anchor: { kind: 'general', channel: 'project' },
        body: 'Kickoff notes for the launch card!',
        mentions: [bob.id],
        workRefs: [
          { kind: 'session', id: 'ses_launch', projectId: 'proj_team', label: 'Autumn Card', routeHash: '#/team/ses_launch' },
        ],
      },
    });
    assert.equal(generalRes.status, 201, generalRes.text);
    const generalThread = generalRes.json<{ thread: { id: string; messages: Array<{ workRefs: Array<{ label: string }> }> } }>().thread;
    assert.equal(generalThread.messages[0]?.workRefs[0]?.label, 'Autumn Card');

    // Bob receives live thread-event and activity-event over /ws/workspace
    const wsThreadEv = await bobWs.nextFrame((f) => f.t === 'thread-event' && f.threadId === generalThread.id);
    assert.equal(wsThreadEv.projectId, 'proj_team');
    const wsActEv = await bobWs.nextFrame((f) => f.t === 'activity-event' && f.projectId === 'proj_team');
    assert.equal(wsActEv.action, 'social.thread.create');

    // Reject >8 workRefs
    const tooManyRefs = await h.callHttp('POST', '/api/v1/projects/proj_team/threads', {
      cookie: h.cookieOf(alice),
      body: {
        body: 'Too many refs',
        workRefs: Array.from({ length: 9 }, (_, i) => ({ kind: 'tool', id: `t_${i}`, label: `Tool ${i}` })),
      },
    });
    assert.equal(tooManyRefs.status, 400);

    // 2. Widened session comment with `input` anchor via /api/v1/sessions/:id/comments
    const inputCommentRes = await h.callHttp('POST', '/api/v1/sessions/ses_launch/comments', {
      cookie: h.cookieOf(bob),
      body: {
        id: 'thr_input_1',
        messageId: 'msg_input_1',
        anchor: { kind: 'input', surface: 'inspector', inputId: 'headline', field: 'text', label: 'Headline' },
        body: 'Tighten the headline verb.',
      },
    });
    assert.equal(inputCommentRes.status, 201, inputCommentRes.text);

    // 3. Anchored `file` (page + timeSec) and `cell` threads
    const fileRes = await h.callHttp('POST', '/api/v1/projects/proj_team/threads', {
      cookie: h.cookieOf(alice),
      body: {
        id: 'thr_file_1',
        subjectKind: 'file',
        subjectId: 'asset_reel_mp4',
        anchor: { kind: 'file', surface: 'video', page: 2, timeSec: 14.25, x: 0.5, y: 0.5 },
        body: 'Check the transition at 14.25s.',
      },
    });
    assert.equal(fileRes.status, 201, fileRes.text);

    const cellRes = await h.callHttp('POST', '/api/v1/projects/proj_team/threads', {
      cookie: h.cookieOf(bob),
      body: {
        id: 'thr_cell_1',
        subjectKind: 'campaign-cell',
        subjectId: 'cmp_edition_1:ig_de',
        anchor: { kind: 'cell', surface: 'matrix', cellCoordinate: 'instagram:de-DE', stepId: 'copy' },
        body: 'German copy fits cleanly.',
      },
    });
    assert.equal(cellRes.status, 201, cellRes.text);

    // Unified GET /api/v1/projects/:id/threads merges social_threads + canvas_comment_threads
    const listAll = await h.callHttp('GET', '/api/v1/projects/proj_team/threads', { cookie: h.cookieOf(alice) });
    assert.equal(listAll.status, 200);
    const listedIds = listAll.json<{ threads: Array<{ id: string }> }>().threads.map((t) => t.id);
    for (const expectedId of [generalThread.id, 'thr_input_1', 'thr_file_1', 'thr_cell_1']) {
      assert.ok(listedIds.includes(expectedId), `merged threads includes ${expectedId}`);
    }

    // Reply and resolve on session thread through unified project endpoint, plus thread-reads
    const replyUnified = await h.callHttp('POST', '/api/v1/projects/proj_team/threads/thr_input_1', {
      cookie: h.cookieOf(alice),
      body: { action: 'reply', revision: 1, body: 'Updated the verb!' },
    });
    assert.equal(replyUnified.status, 200);
    const resolvedUnified = await h.callHttp('POST', '/api/v1/projects/proj_team/threads/thr_input_1', {
      cookie: h.cookieOf(alice),
      body: { action: 'resolve', revision: 2 },
    });
    assert.equal(resolvedUnified.status, 200);
    assert.ok(resolvedUnified.json<{ thread: { resolvedAt?: string } }>().thread.resolvedAt);

    const readRes = await h.callHttp('POST', '/api/v1/projects/proj_team/thread-reads', {
      cookie: h.cookieOf(bob),
      body: { threadIds: [generalThread.id, 'thr_input_1'] },
    });
    assert.equal(readRes.status, 200);
    assert.equal(readRes.json<{ count: number }>().count, 2);

    // 4. 1:1 Colleague DM (/api/v1/me/threads) - shared project allowed, outsider refused 403
    const outsiderDm = await h.callHttp('POST', '/api/v1/me/threads', {
      cookie: h.cookieOf(alice),
      body: { targetUserId: outsider.id, body: 'Should be refused' },
    });
    assert.equal(outsiderDm.status, 403);

    const bobDm = await h.callHttp('POST', '/api/v1/me/threads', {
      cookie: h.cookieOf(alice),
      body: { targetUserId: bob.id, body: 'Hey Bob, ready for review?' },
    });
    assert.equal(bobDm.status, 201);
    const dmId = bobDm.json<{ thread: { id: string } }>().thread.id;
    await bobWs.nextFrame((f) => f.t === 'thread-event' && f.threadId === dmId);
    const badgeFrame = await bobWs.nextFrame((f) => f.t === 'inbox-badge' && Number(f.unread) >= 1);
    assert.ok(Number(badgeFrame.unread) >= 1);

    const bobMeThreads = await h.callHttp('GET', '/api/v1/me/threads', { cookie: h.cookieOf(bob) });
    assert.equal(bobMeThreads.status, 200);
    assert.equal(bobMeThreads.json<{ threads: Array<{ id: string }> }>().threads[0]?.id, dmId);

    const bobMeRead = await h.callHttp('POST', '/api/v1/me/thread-reads', {
      cookie: h.cookieOf(bob),
      body: { threadIds: [dmId] },
    });
    assert.equal(bobMeRead.status, 200);
    assert.equal(bobMeRead.json<{ count: number }>().count, 1);

    // 5. Member-scoped GET /api/v1/projects/:id/activity
    assert.equal((await h.callHttp('GET', '/api/v1/projects/proj_team/activity', { cookie: h.cookieOf(outsider) })).status, 403);
    const actRes = await h.callHttp('GET', '/api/v1/projects/proj_team/activity', { cookie: h.cookieOf(bob) });
    assert.equal(actRes.status, 200);
    const actText = actRes.text;
    assert.equal(actText.includes('alice-private@corp.invalid'), false, 'raw email scrubbed');
    assert.equal(actText.includes('Kickoff notes for the launch card!'), false, 'message body never logged in audit/activity');
    assert.ok(actRes.json<{ items: Array<{ action: string }> }>().items.some((i) => i.action === 'social.thread.create'));

    bobWs.close();
  } finally {
    await h.cleanup();
  }
});

test('dual MCP agent wakeup (SSE notifications/resources/updated + wait_for_events), viewer DM vs project write fence, and mid-wait 401 AGENT_REVOKED', async () => {
  const h = await createTestHarness();
  try {
    const now = new Date().toISOString();
    const alice = await h.store.upsertUserBySub({
      sub: 'alice-wake',
      email: 'alice-wake@local.test',
      firstname: 'Alice',
      groups: [],
      role: 'member',
    });
    await h.store.putProject({ id: 'proj_wake', name: 'Wake Project', ownerId: alice.id, visibility: 'private', createdAt: now });

    // Invite an editor account agent and a viewer account agent
    const editorInv = (
      await h.callHttp('POST', '/api/v1/me/agents', {
        cookie: h.cookieOf(alice),
        body: { label: 'LaunchHelper', role: 'editor', hours: 24 },
      })
    ).json<{ secret: string; agent: { id: string } }>();

    const viewerInv = (
      await h.callHttp('POST', '/api/v1/me/agents', {
        cookie: h.cookieOf(alice),
        body: { label: 'ReadHelper', role: 'viewer', hours: 24 },
      })
    ).json<{ secret: string; agent: { id: string } }>();

    const mcp = (secret: string, method: string, params?: unknown) =>
      h.callHttp('POST', '/api/workspace/mcp', {
        bearer: secret,
        headers: { origin: h.base },
        body: { jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) },
      });

    // Subscribe to lolly-work://agent/events and open SSE stream GET /api/workspace/mcp
    const initRes = await mcp(editorInv.secret, 'initialize', { protocolVersion: '2025-11-25' });
    assert.equal(initRes.status, 200);
    assert.equal(
      (initRes.json<{ result: { capabilities: { resources: { subscribe: boolean } } } }>().result.capabilities.resources.subscribe),
      true,
    );
    assert.equal((await mcp(editorInv.secret, 'resources/subscribe', { uri: 'lolly-work://agent/events' })).status, 200);

    const sse = await h.openSse('/api/workspace/mcp', editorInv.secret);
    assert.equal(sse.status, 200);

    // Start long-poll wait_for_events concurrently BEFORE posting the @mention!
    const waitPromise = mcp(editorInv.secret, 'tools/call', {
      name: 'wait_for_events',
      arguments: { sinceSeq: 0, timeoutMs: 10_000 },
    });
    await new Promise((r) => setTimeout(r, 40));

    // Alice posts an @LaunchHelper mention in Project General Chat
    const mentionPost = await h.callHttp('POST', '/api/v1/projects/proj_wake/threads', {
      cookie: h.cookieOf(alice),
      body: {
        subjectKind: 'project',
        subjectId: 'proj_wake',
        body: 'Hey @LaunchHelper please draft three taglines!',
      },
    });
    assert.equal(mentionPost.status, 201);
    const mentionedThreadId = mentionPost.json<{ thread: { id: string } }>().thread.id;

    // 1. Both SSE push AND wait_for_events wake immediately!
    const [ssePush, waitRes] = await Promise.all([sse.nextNotification(), waitPromise]);
    assert.equal(ssePush.method, 'notifications/resources/updated');
    assert.deepEqual(ssePush.params, { uri: 'lolly-work://agent/events' });

    assert.equal(waitRes.status, 200);
    const waitValue = waitRes.json<{
      result: { structuredContent: { timedOut: boolean; latestSeq: number; events: Array<{ kind: string; threadId: string }> } };
    }>().result.structuredContent;
    assert.equal(waitValue.timedOut, false);
    assert.equal(waitValue.events.length, 1);
    assert.equal(waitValue.events[0]?.kind, 'mention');
    assert.equal(waitValue.events[0]?.threadId, mentionedThreadId);
    assert.equal(JSON.stringify(waitValue).includes('draft three taglines'), false, 'wakeup events are IDs-only');

    // resources/read returns the same ID-only event
    const resRead = await mcp(editorInv.secret, 'resources/read', { uri: 'lolly-work://agent/events?sinceSeq=0' });
    assert.equal(resRead.status, 200);
    const resContents = JSON.parse(
      resRead.json<{ result: { contents: Array<{ text: string }> } }>().result.contents[0]!.text,
    ) as { events: Array<{ threadId: string }> };
    assert.equal(resContents.events[0]?.threadId, mentionedThreadId);

    // Editor agent reads thread and replies via post_thread_message
    const agentReply = await mcp(editorInv.secret, 'tools/call', {
      name: 'post_thread_message',
      arguments: { threadId: mentionedThreadId, body: 'Here are three launch taglines!' },
    });
    assert.equal(agentReply.status, 200);
    const updatedThread = agentReply.json<{
      result: { structuredContent: { thread: { messages: Array<{ authorId: string; authorKind: string }> } } };
    }>().result.structuredContent.thread;
    assert.equal(updatedThread.messages.at(-1)?.authorId, `agent:${editorInv.agent.id}`);
    assert.equal(updatedThread.messages.at(-1)?.authorKind, 'agent');

    // Project activity includes the attributed agent reply
    const projActivity = await h.callHttp('GET', '/api/v1/projects/proj_wake/activity', { cookie: h.cookieOf(alice) });
    assert.equal(projActivity.status, 200);
    assert.ok(
      projActivity
        .json<{ items: Array<{ actor: { kind: string; id: string }; action: string }> }>()
        .items.some((i) => i.actor.kind === 'agent' && i.actor.id === editorInv.agent.id && i.action === 'social.thread.reply'),
    );

    // 2. 1:1 Agent DM wakeup + viewer agent DM reply allowed while project thread reply refused!
    const dmRes = await h.callHttp('POST', '/api/v1/me/threads', {
      cookie: h.cookieOf(alice),
      body: { targetAgentId: viewerInv.agent.id, body: 'Summarize my open threads please.' },
    });
    assert.equal(dmRes.status, 201);
    const viewerDmThreadId = dmRes.json<{ thread: { id: string } }>().thread.id;

    const viewerWake = await mcp(viewerInv.secret, 'tools/call', {
      name: 'wait_for_events',
      arguments: { sinceSeq: 0, timeoutMs: 2000 },
    });
    assert.equal(viewerWake.status, 200);
    assert.equal(
      viewerWake.json<{ result: { structuredContent: { events: Array<{ kind: string }> } } }>().result.structuredContent.events[0]?.kind,
      'dm',
    );

    // Viewer agent CAN reply in its own inviter DM
    const viewerDmReply = await mcp(viewerInv.secret, 'tools/call', {
      name: 'post_thread_message',
      arguments: { threadId: viewerDmThreadId, body: 'You have 1 active thread in Wake Project.' },
    });
    assert.equal(viewerDmReply.status, 200);
    assert.equal(viewerDmReply.json<{ result: { isError?: boolean } }>().result.isError, undefined);

    // Viewer agent CANNOT reply in a project thread (READ_ONLY)
    const viewerProjRefused = await mcp(viewerInv.secret, 'tools/call', {
      name: 'post_thread_message',
      arguments: { threadId: mentionedThreadId, body: 'Trying to write to project thread' },
    });
    assert.equal(viewerProjRefused.status, 200);
    assert.equal(viewerProjRefused.json<{ result: { isError?: boolean } }>().result.isError, true);
    assert.match(viewerProjRefused.text, /READ_ONLY/);

    // 3. Mid-wait revocation aborts wait_for_events with 401 AGENT_REVOKED and closes SSE stream!
    const midWaitPromise = mcp(editorInv.secret, 'tools/call', {
      name: 'wait_for_events',
      arguments: { sinceSeq: waitValue.latestSeq, timeoutMs: 20_000 },
    });
    await new Promise((r) => setTimeout(r, 40));

    const revokeRes = await h.callHttp('DELETE', `/api/v1/me/agents/${editorInv.agent.id}`, {
      cookie: h.cookieOf(alice),
    });
    assert.equal(revokeRes.status, 204);

    const abortedWait = await midWaitPromise;
    assert.equal(abortedWait.status, 401);
    assert.equal(abortedWait.json<{ error: { code: string } }>().error.code, 'AGENT_REVOKED');
    await sse.waitForEnd();
    assert.equal(sse.ended, true);
  } finally {
    await h.cleanup();
  }
});

test('route delivery classes, scoped service token guard, and account-agent route classifications conform', async () => {
  const h = await createTestHarness();
  try {
    const descriptions = appRouteDescriptions(h.app);
    const getRoutes = descriptions.filter((r) => r.method === 'GET' || r.method === 'HEAD');
    const newDeclaredGets = [
      'GET /api/v1/workspace/presence',
      'GET /api/v1/projects/:id/threads',
      'GET /api/v1/me/threads',
      'GET /api/v1/projects/:id/activity',
    ];
    for (const key of newDeclaredGets) {
      const found = getRoutes.find((r) => `${r.method} ${r.path}` === key);
      assert.ok(found, `${key} is registered`);
      assert.equal(found.declared, true, `${key} explicitly declares its delivery class`);
      assert.equal(found.delivery, 'person-private', `${key} is person-private`);
    }

    const privateControl = cachePolicy('person-private').cacheControl;
    for (const samplePath of [
      '/api/v1/workspace/presence',
      '/api/v1/projects/proj_none/threads',
      '/api/v1/me/threads',
      '/api/v1/projects/proj_none/activity',
    ]) {
      const res = await h.callHttp('GET', samplePath);
      assert.equal(res.headers['cache-control'], privateControl, samplePath);
      assert.equal(res.headers['cdn-cache-control'], 'no-store', samplePath);
    }

    // Mint a scoped service token and verify all new social routes refuse it with 403 TOKEN_SCOPE
    const ownerLogin = await h.callHttp('GET', '/api/auth/dev?email=owner@local.test');
    assert.equal(ownerLogin.status, 302);
    const setCookies = ownerLogin.headers['set-cookie'];
    const cookieList = Array.isArray(setCookies) ? setCookies : [String(setCookies ?? '')];
    const ownerCookie = cookieList.find((c) => c.startsWith('lw_session='))!.split(';')[0]!;
    const minted = await h.callHttp('POST', '/api/v1/tokens', {
      cookie: ownerCookie,
      body: { label: 'ci', scopes: [...TOKEN_SCOPES] },
    });
    assert.equal(minted.status, 201, minted.text);
    const serviceBearer = minted.json<{ token: string }>().token;

    for (const [method, path] of [
      ['GET', '/api/v1/workspace/presence'],
      ['POST', '/api/v1/collab/workspace/socket-ticket'],
      ['GET', '/api/v1/projects/p1/threads'],
      ['POST', '/api/v1/projects/p1/threads'],
      ['POST', '/api/v1/projects/p1/threads/t1'],
      ['POST', '/api/v1/projects/p1/thread-reads'],
      ['GET', '/api/v1/me/threads'],
      ['POST', '/api/v1/me/threads'],
      ['POST', '/api/v1/me/thread-reads'],
      ['GET', '/api/v1/projects/p1/activity'],
    ] as const) {
      assert.equal(routeScopes(method, path), null);
      const res = await h.callHttp(method, path, {
        bearer: serviceBearer,
        ...(method === 'POST' ? { body: {} } : {}),
      });
      assert.equal(res.status, 403, `${method} ${path}`);
      assert.equal(res.json<{ error: { code: string } }>().error.code, 'TOKEN_SCOPE', `${method} ${path}`);
    }

    // Account agent tool invariants
    assert.equal(new Set(ACCOUNT_TOOLS.map((t) => t.name)).size, ACCOUNT_TOOLS.length);
    for (const tool of ACCOUNT_TOOLS) {
      assert.notEqual(classifyAccountRoute(tool.route.method, tool.route.path), 'never', tool.name);
      assert.equal(
        'path' in tool.inputSchema.properties ||
          'method' in tool.inputSchema.properties ||
          'url' in tool.inputSchema.properties,
        false,
        `${tool.name} takes no raw address`,
      );
    }
    assert.deepEqual(
      ACCOUNT_TOOLS.filter((t) => classifyAccountRoute(t.route.method, t.route.path) !== 'open').map((t) => t.name),
      ['deliver_render'],
    );
  } finally {
    await h.cleanup();
  }
});

test('createPostgresSocialStore SQL operations and 5-minute agent idle expiry conform', async () => {
  // Verify idle expiry transitions working -> idle -> removed
  const reg = createWorkspacePresenceRegistry({ idleTtlMs: 30 });
  const seen: string[] = [];
  reg.onAgentChange((c) => seen.push(c.type === 'leave' ? 'leave' : `update:${c.snapshot.agentPhase}`));
  reg.beginAgentWork({
    agentId: 'aag_idle_1',
    label: 'IdleTester',
    sponsorId: 'usr_1',
    scope: 'account',
    activity: 'Checking threads',
  });
  reg.endAgentWork('aag_idle_1');
  assert.deepEqual(seen, ['update:working', 'update:idle']);
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(seen, ['update:working', 'update:idle', 'leave']);
  assert.equal(reg.listAgents().length, 0);
  reg.close();

  // Verify createPostgresSocialStore SQL queries against a deterministic mock pool
  const socialRows = new Map<string, { data: unknown; dm_key: string | null; project_id: string | null; subject_kind: string; subject_id: string; participant_a: string | null; participant_b: string | null; revision: number }>();
  const eventRows: Array<Record<string, unknown>> = [];
  let seq = 1;
  const query = async (sql: string, params: unknown[] = []) => {
    const norm = sql.replace(/\s+/g, ' ').trim().toLowerCase();
    if (norm === 'begin' || norm === 'commit' || norm === 'rollback') return { rows: [], rowCount: 0 };
    if (norm.startsWith('select id from projects')) return { rows: [{ id: params[0] }], rowCount: 1 };
    if (norm.startsWith('select count(*)::int as n from social_threads')) return { rows: [{ n: socialRows.size }], rowCount: 1 };
    if (norm.startsWith('select id from social_threads where id = $1')) {
      const hit = [...socialRows.entries()].find(([id, r]) => id === params[0] || (params[1] && r.dm_key === params[1]));
      return { rows: hit ? [{ id: hit[0] }] : [], rowCount: hit ? 1 : 0 };
    }
    if (norm.startsWith('insert into social_threads')) {
      const id = String(params[0]);
      socialRows.set(id, {
        subject_kind: String(params[1]),
        subject_id: String(params[2]),
        project_id: (params[3] as string | null) ?? null,
        dm_key: (params[4] as string | null) ?? null,
        participant_a: (params[5] as string | null) ?? null,
        participant_b: (params[6] as string | null) ?? null,
        revision: Number(params[8]),
        data: JSON.parse(String(params[9])),
      });
      return { rows: [], rowCount: 1 };
    }
    if (norm.startsWith('select data from social_threads where id = $1')) {
      const row = socialRows.get(String(params[0]));
      return { rows: row ? [{ data: row.data }] : [], rowCount: row ? 1 : 0 };
    }
    if (norm.startsWith('update social_threads')) {
      const row = socialRows.get(String(params[0]));
      if (!row || row.revision !== Number(params[4])) return { rows: [], rowCount: 0 };
      row.revision = Number(params[1]);
      row.data = JSON.parse(String(params[2]));
      return { rows: [], rowCount: 1 };
    }
    if (norm.startsWith('insert into social_agent_events')) {
      const dup = eventRows.some((e) => e.agent_id === params[0] && e.thread_id === params[5] && e.message_id === params[6]);
      if (dup) return { rows: [], rowCount: 0 };
      const row = {
        seq: seq++,
        agent_id: params[0],
        kind: params[1],
        project_id: params[2],
        subject_kind: params[3],
        subject_id: params[4],
        thread_id: params[5],
        message_id: params[6],
        actor_id: params[7],
        created_at: params[8],
      };
      eventRows.push(row);
      return { rows: [row], rowCount: 1 };
    }
    if (norm.startsWith('select * from social_agent_events')) {
      const matched = eventRows.filter((e) => e.agent_id === params[0] && Number(e.seq) > Number(params[1]));
      return { rows: matched, rowCount: matched.length };
    }
    if (norm.startsWith('select coalesce(max(seq)')) {
      const agentEvents = eventRows.filter((e) => e.agent_id === params[0]);
      const latest = agentEvents.reduce((m, e) => Math.max(m, Number(e.seq)), 0);
      return { rows: [{ latest }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  };
  const pgStore = createPostgresSocialStore({
    query,
    connect: async () => ({ query, release() {} }),
  });

  const now = new Date().toISOString();
  const thread = {
    id: 'thr_pg_1',
    subjectKind: 'project' as const,
    subjectId: 'proj_1',
    projectId: 'proj_1',
    anchor: { kind: 'general' as const, channel: 'project' as const },
    authorId: 'usr_1',
    authorName: 'Alice',
    revision: 1,
    createdAt: now,
    updatedAt: now,
    messages: [{ id: 'msg_pg_1', authorId: 'usr_1', authorName: 'Alice', body: 'Hello PG', createdAt: now }],
  };
  assert.equal(await pgStore.createSocialThread(thread), 'created');
  assert.equal(await pgStore.createSocialThread(thread), 'exists');
  assert.equal((await pgStore.getSocialThread('thr_pg_1'))?.id, 'thr_pg_1');
  assert.equal(await pgStore.casSocialThread({ ...thread, revision: 2 }, 1), true);
  assert.equal(await pgStore.casSocialThread({ ...thread, revision: 3 }, 1), false);

  const ev = await pgStore.enqueueSocialAgentEvent({
    agentId: 'aag_1',
    kind: 'mention',
    projectId: 'proj_1',
    subjectKind: 'project',
    subjectId: 'proj_1',
    threadId: 'thr_pg_1',
    messageId: 'msg_pg_1',
    actorId: 'usr_1',
    createdAt: now,
  });
  assert.equal(ev?.seq, 1);
  assert.equal(
    await pgStore.enqueueSocialAgentEvent({
      agentId: 'aag_1',
      kind: 'mention',
      projectId: 'proj_1',
      subjectKind: 'project',
      subjectId: 'proj_1',
      threadId: 'thr_pg_1',
      messageId: 'msg_pg_1',
      actorId: 'usr_1',
      createdAt: now,
    }),
    null,
    'duplicate wakeup event is deduplicated',
  );
  const listed = await pgStore.listSocialAgentEvents('aag_1', { sinceSeq: 0 });
  assert.equal(listed.events.length, 1);
  assert.equal(listed.latestSeq, 1);
});

