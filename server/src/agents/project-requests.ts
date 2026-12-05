// SPDX-License-Identifier: MPL-2.0
/** Trusted internal calls reuse project handlers without granting the bearer access to REST. */
import { AsyncLocalStorage } from 'node:async_hooks';
import { IncomingMessage, type ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { Writable } from 'node:stream';
import type { createRouter } from '../api/router.ts';
import type { AccountAgentRecord, ProjectAgentRecord, UserRecord } from '../store/types.ts';

export interface AgentSessionCreation { agentId: string; requestId: string; digest: string; sessionId: string }
/** The invitation a delegated request runs under: one project's, or a person's whole account. */
export type DelegatingAgent = ProjectAgentRecord | AccountAgentRecord;
export type ProjectRequestRunner = (user: UserRecord, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string,
  body?: Record<string, unknown> | Buffer, creation?: AgentSessionCreation, agent?: DelegatingAgent) => Promise<Record<string, unknown>>;

/** What a delegated route wrote: for tools that return a file or read a response header. */
export type DelegatedAnswerRunner = (user: UserRecord, method: string, path: string, body: Record<string, unknown> | undefined,
  agent: DelegatingAgent, headers?: Record<string, string>) => Promise<{ status: number; bytes: Buffer; header(name: string): unknown }>;

export class ResponseCapture extends Writable {
  statusCode = 200;
  headersSent = false;
  readonly chunks: Buffer[] = [];
  private bytes = 0;
  private readonly headers = new Map<string, unknown>();
  writeHead(status: number, headers: Record<string, unknown> = {}) { this.statusCode = status; this.headersSent = true; for (const [key, value] of Object.entries(headers)) this.setHeader(key, value); return this; }
  setHeader(key: string, value: unknown) { this.headers.set(key.toLowerCase(), value); return this; }
  getHeader(key: string) { return this.headers.get(key.toLowerCase()); }
  getHeaders() { return Object.fromEntries(this.headers); }
  override _write(chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void) {
    this.bytes += chunk.length;
    if (this.bytes > 4 * 1024 * 1024) { done(new Error('PROJECT_RESPONSE_TOO_LARGE')); return; }
    this.chunks.push(Buffer.from(chunk)); done();
  }
}

export function createProjectRequests(router: ReturnType<typeof createRouter>) {
  const context = new AsyncLocalStorage<DelegatingAgent>();
  const principals = new WeakMap<IncomingMessage, { userId: string; creation?: AgentSessionCreation; agent?: DelegatingAgent }>();
  /** Run one route as `user` and hand back what it wrote, whatever its status or type. */
  const dispatch = async (user: UserRecord, method: string, path: string, body: Record<string, unknown> | Buffer | undefined,
    creation: AgentSessionCreation | undefined, agent: DelegatingAgent | undefined, headers: Record<string, string> = {}) => {
    const req = new IncomingMessage(new Socket()); req.method = method; req.url = path;
    const bytes = Buffer.isBuffer(body) ? body : Buffer.from(body ? JSON.stringify(body) : '');
    req.headers = { ...headers, 'content-type': Buffer.isBuffer(body) ? 'application/octet-stream' : 'application/json', 'content-length': String(bytes.length) };
    req.push(bytes); req.push(null);
    principals.set(req, { userId: user.id, ...(creation ? { creation } : {}), ...(agent ? { agent } : {}) });
    const res = new ResponseCapture();
    const completed = new Promise<void>((resolve, reject) => { res.once('finish', resolve); res.once('error', reject); });
    void completed.catch(() => {});
    try {
      const run = () => router.dispatch(req, res as unknown as ServerResponse);
      const route = await (agent ? context.run(agent, run) : run());
      if (!route) throw new Error('PROJECT_TOOL_UNAVAILABLE');
      await completed;
      return { status: res.statusCode, bytes: Buffer.concat(res.chunks), header: (name: string) => res.getHeader(name) };
    } finally { principals.delete(req); req.destroy(); res.destroy(); }
  };
  const run: ProjectRequestRunner = async (user, method, path, body, creation, agent) => {
    const answer = await dispatch(user, method, path, body, creation, agent);
    const text = answer.bytes.toString('utf8');
    const value = text ? JSON.parse(text) as Record<string, unknown> : { ok: true };
    if (answer.status >= 400) {
      const error = value.error as { code?: string; message?: string } | undefined;
      throw Object.assign(new Error(error?.code ?? 'PROJECT_REQUEST_FAILED'), { detail: error?.message, status: answer.status });
    }
    return value;
  };
  /** The same delegated dispatch, for a caller that reads the status, the bytes and the headers itself. */
  const answer: DelegatedAnswerRunner = (user, method, path, body, agent, headers) => dispatch(user, method, path, body, undefined, agent, headers);
  return { run, answer, attribution: () => context.getStore(), principal: (req: IncomingMessage) => principals.get(req) };
}
