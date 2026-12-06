// SPDX-License-Identifier: MPL-2.0
/**
 * Bounded motion render worker (`mp4` / `webm`), `lolly/production-motion-v1`
 * verification, output inspection, and control-plane video C2PA signing.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, webcrypto } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import {
  RENDER_TIER, WORKER_RASTER_FORMATS, WORKER_MOTION_FORMATS,
  renderCapabilities, toolServerFormats,
} from '../server/src/render/capabilities.ts';
import { parseRenderSpec } from '../server/src/renders/request.ts';
import { renderMotion, signBody, verifyBody, WorkerError } from '../server/src/render/worker-client.ts';
import { inspectOutput, outputVerificationProblems } from '../server/src/render/output-inspection.ts';
import { renderTool, RenderError, type RenderDeps, type RenderRequest } from '../server/src/render/pipeline.ts';
import { parseConfig } from '../server/src/config/instance.ts';
import { buildSigner } from '../server/src/render/c2pa-signer.ts';
import { parseProductionRequest, inspectWorkProduction, verifyProductionReport, productionApi } from '../server/src/render/production.ts';
import { collectWorkMotion } from '../server/src/render/production-motion.ts';
import { sha256Hex } from '../server/src/lib/crypto.ts';

const exec = promisify(execFile);
const engineSpecifier: string = '@lolly/engine';

// ── Pure-TS Synthetic Minimal MP4 & WebM Builders ────────────────────────────

const u16be = (n: number): Uint8Array => Uint8Array.of((n >>> 8) & 0xff, n & 0xff);
const u32be = (n: number): Uint8Array => Uint8Array.of((n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff);
const ascii = (s: string): Uint8Array => Uint8Array.from(s, c => c.charCodeAt(0) & 0xff);
const concat = (...parts: Uint8Array[]): Uint8Array => {
  const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.byteLength; }
  return out;
};
const box = (type: string, ...parts: Uint8Array[]): Uint8Array => {
  const body = concat(...parts);
  return concat(u32be(8 + body.byteLength), ascii(type), body);
};

/**
 * Valid minimal ISO BMFF MP4 (`ftyp` + `moov` with `mvhd` and `trak`/`tkhd` +
 * `mdia`/`mdhd`/`hdlr`/`minf`/`stbl` + `mdat`) so both `probeVideoContainer`
 * and `embedC2pa(..., 'mp4')` / `embedMp4Meta` walk and verify it cleanly.
 */
function buildSyntheticMp4(opts: { width?: number; height?: number; fps?: number; frameCount?: number; tkhdOnly?: boolean } = {}): Uint8Array {
  const width = opts.width ?? 320;
  const height = opts.height ?? 180;
  const fps = opts.fps ?? 24;
  const frameCount = opts.frameCount ?? 24;
  const timescale = fps * 1000;
  const sampleDelta = 1000;
  const duration = frameCount * sampleDelta;

  const ftyp = box('ftyp', ascii('isom'), u32be(0x200), ascii('isomiso2avc1mp41'));

  const mvhdBody = new Uint8Array(100);
  mvhdBody.set(u32be(timescale), 12);
  mvhdBody.set(u32be(duration), 16);
  mvhdBody.set(u32be(0x00010000), 20); // rate 1.0
  mvhdBody.set(u16be(0x0100), 24);     // volume 1.0
  mvhdBody.set(u32be(0x00010000), 36); // unity matrix [0]
  mvhdBody.set(u32be(0x00010000), 52); // unity matrix [4]
  mvhdBody.set(u32be(0x40000000), 68); // unity matrix [8]
  mvhdBody.set(u32be(2), 96);          // next_track_ID
  const mvhd = box('mvhd', mvhdBody);

  const tkhdBody = new Uint8Array(84);
  tkhdBody[3] = 0x03; // track_enabled | track_in_movie
  tkhdBody.set(u32be(1), 12); // track_ID
  tkhdBody.set(u32be(duration), 20);
  tkhdBody.set(u32be(0x00010000), 40);
  tkhdBody.set(u32be(0x00010000), 56);
  tkhdBody.set(u32be(0x40000000), 72);
  tkhdBody.set(u32be(width * 65536), 76);
  tkhdBody.set(u32be(height * 65536), 80);
  const tkhd = box('tkhd', tkhdBody);

  if (opts.tkhdOnly) {
    const moov = box('moov', mvhd, box('trak', tkhd));
    const mdat = box('mdat', new Uint8Array([0x00, 0x00, 0x00, 0x04, 0x65, 0x88, 0x84, 0x00]));
    return concat(ftyp, moov, mdat);
  }

  const mdhdBody = new Uint8Array(24);
  mdhdBody.set(u32be(timescale), 12);
  mdhdBody.set(u32be(duration), 16);
  mdhdBody.set(u16be(0x55c4), 20); // 'und'
  const mdhd = box('mdhd', mdhdBody);

  const hdlr = box('hdlr', u32be(0), u32be(0), ascii('vide'), new Uint8Array(12), ascii('VideoHandler\0'));
  const vmhd = box('vmhd', Uint8Array.of(0, 0, 0, 1), new Uint8Array(8));
  const dref = box('dref', u32be(0), u32be(1), box('url ', Uint8Array.of(0, 0, 0, 1)));
  const dinf = box('dinf', dref);

  // 78-byte VisualSampleEntry ('avc1') + minimal avcC configuration box.
  const avc1Body = new Uint8Array(78);
  avc1Body.set(u16be(1), 6); // data_reference_index
  avc1Body.set(u16be(width), 24);
  avc1Body.set(u16be(height), 26);
  avc1Body.set(u32be(0x00480000), 28); // horizresolution 72 dpi
  avc1Body.set(u32be(0x00480000), 32); // vertresolution 72 dpi
  avc1Body.set(u16be(1), 40); // frame_count
  avc1Body.set(u16be(0x0018), 74); // depth 24
  avc1Body.set(u16be(0xffff), 76); // pre_defined = -1
  const avcC = box('avcC', Uint8Array.of(1, 0x42, 0xc0, 0x1e, 0xff, 0xe1, 0x00, 0x00, 0x01, 0x00, 0x00));
  const avc1 = box('avc1', avc1Body, avcC);
  const stsd = box('stsd', u32be(0), u32be(1), avc1);
  const stts = box('stts', u32be(0), u32be(1), u32be(frameCount), u32be(sampleDelta));
  const stsc = box('stsc', u32be(0), u32be(1), u32be(1), u32be(frameCount), u32be(1));
  const stsz = box('stsz', u32be(0), u32be(8), u32be(frameCount));
  // Placeholder chunk offset patched once moov length is known.
  const stcoPlaceholder = box('stco', u32be(0), u32be(1), u32be(0));
  const stbl = box('stbl', stsd, stts, stsc, stsz, stcoPlaceholder);
  const minf = box('minf', vmhd, dinf, stbl);
  const mdia = box('mdia', mdhd, hdlr, minf);
  const trak = box('trak', tkhd, mdia);
  const moovDraft = box('moov', mvhd, trak);

  const mdatOffset = ftyp.byteLength + moovDraft.byteLength + 8;
  const stco = box('stco', u32be(0), u32be(1), u32be(mdatOffset));
  const moov = box('moov', mvhd, box('trak', tkhd, box('mdia', mdhd, hdlr, box('minf', vmhd, dinf, box('stbl', stsd, stts, stsc, stsz, stco)))));
  const mdatPayload = new Uint8Array(frameCount * 8);
  for (let i = 0; i < frameCount; i++) mdatPayload.set([0, 0, 0, 4, 0x65, 0x88, 0x84, i & 0xff], i * 8);
  const mdat = box('mdat', mdatPayload);
  return concat(ftyp, moov, mdat);
}

function vint(value: number, width?: number): Uint8Array {
  let w = width ?? 1;
  if (width === undefined) while (w < 8 && value > 2 ** (7 * w) - 2) w++;
  const out = new Uint8Array(w);
  let v = value;
  for (let i = w - 1; i >= 0; i--) { out[i] = v & 0xff; v = Math.floor(v / 256); }
  out[0] = (out[0] ?? 0) | (0x80 >> (w - 1));
  return out;
}

function ebmlUintBytes(n: number): Uint8Array {
  const bytes: number[] = [];
  let v = n;
  do { bytes.unshift(v & 0xff); v = Math.floor(v / 256); } while (v > 0);
  return new Uint8Array(bytes);
}

function ebmlFloat64Bytes(n: number): Uint8Array {
  const buf = new Uint8Array(8);
  new DataView(buf.buffer).setFloat64(0, n, false);
  return buf;
}

const ebmlEl = (id: number[], payload: Uint8Array, sizeWidth?: number): Uint8Array =>
  concat(new Uint8Array(id), vint(payload.byteLength, sizeWidth), payload);

/**
 * Valid minimal WebM (`EBML` header with DocType `'webm'` + 4-byte-sized
 * `Segment` with `Info`, `Tracks` (`PixelWidth`/`PixelHeight`/`DefaultDuration`),
 * and `Cluster` with `SimpleBlock` frames) so EBML inspection, `embedWebmMeta`,
 * and `embedC2pa(..., 'webm')` all operate cleanly.
 */
function buildSyntheticWebm(opts: { width?: number; height?: number; fps?: number; frameCount?: number } = {}): Uint8Array {
  const width = opts.width ?? 480;
  const height = opts.height ?? 270;
  const fps = opts.fps ?? 30;
  const frameCount = opts.frameCount ?? 30;
  const defaultDurationNs = Math.round(1_000_000_000 / fps);
  const durationMs = (frameCount / fps) * 1000;

  const ebmlHeader = ebmlEl([0x1a, 0x45, 0xdf, 0xa3], concat(
    ebmlEl([0x42, 0x86], ebmlUintBytes(1)),     // EBMLVersion
    ebmlEl([0x42, 0xf7], ebmlUintBytes(1)),     // EBMLReadVersion
    ebmlEl([0x42, 0xf2], ebmlUintBytes(4)),     // EBMLMaxIDLength
    ebmlEl([0x42, 0xf3], ebmlUintBytes(8)),     // EBMLMaxSizeLength
    ebmlEl([0x42, 0x82], ascii('webm')),        // DocType
    ebmlEl([0x42, 0x87], ebmlUintBytes(4)),     // DocTypeVersion
    ebmlEl([0x42, 0x85], ebmlUintBytes(2)),     // DocTypeReadVersion
  ));

  const info = ebmlEl([0x15, 0x49, 0xa9, 0x66], concat(
    ebmlEl([0x2a, 0xd7, 0xb1], ebmlUintBytes(1_000_000)), // TimecodeScale = 1ms
    ebmlEl([0x44, 0x89], ebmlFloat64Bytes(durationMs)),   // Duration in ms
    ebmlEl([0x4d, 0x80], ascii('lolly-test')),            // MuxingApp
    ebmlEl([0x57, 0x41], ascii('lolly-test')),            // WritingApp
  ));

  const videoSettings = ebmlEl([0xe0], concat(
    ebmlEl([0xb0], ebmlUintBytes(width)),
    ebmlEl([0xba], ebmlUintBytes(height)),
  ));
  const trackEntry = ebmlEl([0xae], concat(
    ebmlEl([0xd7], ebmlUintBytes(1)),                     // TrackNumber = 1
    ebmlEl([0x73, 0xc5], ebmlUintBytes(1)),               // TrackUID = 1
    ebmlEl([0x83], ebmlUintBytes(1)),                     // TrackType = 1 (video)
    ebmlEl([0x86], ascii('V_VP9')),                       // CodecID
    ebmlEl([0x23, 0xe3, 0x83], ebmlUintBytes(defaultDurationNs)), // DefaultDuration
    videoSettings,
  ));
  const tracks = ebmlEl([0x16, 0x54, 0xae, 0x6b], trackEntry);

  const blocks: Uint8Array[] = [ebmlEl([0xe7], ebmlUintBytes(0))]; // Cluster Timestamp = 0
  for (let i = 0; i < frameCount; i++) {
    const tc = Math.round((i * 1000) / fps);
    // SimpleBlock: track 1 (0x81), int16be timecode, flags (0x80 keyframe on frame 0), 4 payload bytes.
    const sb = concat(Uint8Array.of(0x81), u16be(tc), Uint8Array.of(i === 0 ? 0x80 : 0x00, 0x90, 0x49, 0x83, 0x42));
    blocks.push(ebmlEl([0xa3], sb));
  }
  const cluster = ebmlEl([0x1f, 0x43, 0xb6, 0x75], concat(...blocks));

  // 4-byte Segment size VINT leaves room up to 256 MiB for Tags and C2PA Attachments.
  const segment = ebmlEl([0x18, 0x53, 0x80, 0x67], concat(info, tracks, cluster), 4);
  return concat(ebmlHeader, segment);
}

async function mintTestSigner(org = 'Motion Test Org') {
  const eng = await import(engineSpecifier) as {
    generateCaRoot: (o: object) => Promise<{ certDer: Uint8Array; pkcs8Der: Uint8Array }>;
    issueLeafCert: (o: object) => Promise<Uint8Array>;
    derToPem: (der: Uint8Array, label: string) => string;
  };
  const root = await eng.generateCaRoot({ commonName: `${org} Root`, organization: org, days: 3650 });
  const pair = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']) as {
    publicKey: Parameters<typeof webcrypto.subtle.exportKey>[1];
    privateKey: Parameters<typeof webcrypto.subtle.exportKey>[1];
  };
  const spkiDer = new Uint8Array(await webcrypto.subtle.exportKey('spki', pair.publicKey));
  const keyDer = new Uint8Array(await webcrypto.subtle.exportKey('pkcs8', pair.privateKey));
  const leaf = await eng.issueLeafCert({
    caCertDer: root.certDer,
    caPrivateKey: root.pkcs8Der,
    spkiDer,
    email: 'motion@test.invalid',
    organization: org,
    days: 365,
  });
  const certPem = eng.derToPem(leaf, 'CERTIFICATE') + eng.derToPem(root.certDer, 'CERTIFICATE');
  const keyPem = eng.derToPem(keyDer, 'PRIVATE KEY');
  return buildSigner(certPem, keyPem, 'Lolly Work Motion Test');
}

// ── Worker Server Harness ────────────────────────────────────────────────────

const WORKER_SECRET = 'motion-worker-secret';
const workerModuleSpec: string = '../workers/render/src/server.ts';
type WorkerJobReply = { status: number; headers: Record<string, string>; body: string };
let workerBase = '';
let workerServer: Server;
let runWorkerJob: (
  path: '/render' | '/rasterise',
  raw: string,
  sig: unknown,
  signal: AbortSignal,
  permit: () => Promise<(() => void) | null>,
) => Promise<WorkerJobReply>;
let setBrowserGetter: (fn: (() => Promise<any>) | null) => void;
let setMotionTimeouts: (opts: { idleMs: number; hardMs: number } | null) => void;

before(async () => {
  process.env.LW_RENDER_WORKER_SECRET = WORKER_SECRET;
  process.env.LOLLY_WEB_BASE = 'https://web.motion.test';
  process.env.LW_RENDER_MAX_CONCURRENT = '2';
  process.env.PORT = '0';
  const mod = await import(workerModuleSpec) as {
    server: Server;
    runJob: typeof runWorkerJob;
    __setBrowserGetterForTests: typeof setBrowserGetter;
    __setMotionTimeoutsForTests: typeof setMotionTimeouts;
  };
  workerServer = mod.server;
  runWorkerJob = mod.runJob;
  setBrowserGetter = mod.__setBrowserGetterForTests;
  setMotionTimeouts = mod.__setMotionTimeoutsForTests;
  await new Promise<void>(resolve => {
    if (workerServer.listening) return resolve();
    workerServer.once('listening', () => resolve());
  });
  const addr = workerServer.address() as AddressInfo;
  workerBase = `http://127.0.0.1:${addr.port}`;
});

const workerFetch: typeof fetch = async (input, init) => {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  const path = url.pathname as '/render' | '/rasterise';
  const headers = (init?.headers ?? {}) as Record<string, string>;
  const sig = headers['x-lw-render-sig'];
  const raw = String(init?.body ?? '');
  const signal = init?.signal ?? new AbortController().signal;
  const reply = await runWorkerJob(path, raw, sig, signal, async () => () => {});
  return new Response(reply.body, { status: reply.status, headers: reply.headers });
};

after(() => {
  setMotionTimeouts(null);
  setBrowserGetter(null);
  workerServer.close();
});

// ── 1. Capabilities & Format Validation ─────────────────────────────────────

test('capabilities keep workerless formats at [svg, png] and add [mp4, webm] only when a worker is configured', () => {
  assert.deepEqual(RENDER_TIER, ['svg', 'png']);
  assert.deepEqual(WORKER_RASTER_FORMATS, ['jpg', 'pdf']);
  assert.deepEqual(WORKER_MOTION_FORMATS, ['mp4', 'webm']);
  assert.deepEqual(renderCapabilities(false).formats, ['svg', 'png']);
  assert.deepEqual(renderCapabilities(true).formats, ['svg', 'png', 'jpg', 'pdf', 'mp4', 'webm']);

  const motionTool = { formats: ['svg', 'png'], export: { formats: ['mp4', 'webm'] }, hooks: true, svgTemplate: true };
  const withoutWorker = toolServerFormats(motionTool, { caps: renderCapabilities(false), allowHooksInFastPath: true, tokens: false });
  assert.deepEqual(withoutWorker.formats, ['svg', 'png']);
  assert.deepEqual(withoutWorker.unavailable.map(u => [u.format, u.code]), [
    ['mp4', 'WORKER_NOT_CONFIGURED'],
    ['webm', 'WORKER_NOT_CONFIGURED'],
  ]);

  const withWorker = toolServerFormats(motionTool, { caps: renderCapabilities(true), allowHooksInFastPath: false, tokens: false });
  assert.equal(withWorker.renderer, 'chromium-worker');
  assert.deepEqual(withWorker.formats, ['svg', 'png', 'mp4', 'webm']);

  const motionFlagTool = { formats: [], motion: true, hooks: false, svgTemplate: false };
  assert.deepEqual(
    toolServerFormats(motionFlagTool, { caps: renderCapabilities(true), allowHooksInFastPath: false, tokens: false }).formats,
    ['mp4', 'webm'],
  );

  for (const format of ['mp4', 'webm'] as const) {
    const spec = parseRenderSpec({ toolId: 'mesh-gradient', format, inputs: { speed: 12 } });
    assert.equal(spec.format, format);
  }
});

// ── 2. Chromium Render Worker & Worker Client ───────────────────────────────

test('Chromium worker /render exports mp4 and webm with c2pa=off, _keepinlinedc2pa=1, imprint flag, progress idle reset, and signed evidence', async t => {
  const mp4Bytes = buildSyntheticMp4({ width: 320, height: 180 });
  const webmBytes = buildSyntheticWebm({ width: 480, height: 270 });
  const navigatedUrls: string[] = [];
  const inputDigest = 'b'.repeat(64);

  setMotionTimeouts({ idleMs: 60, hardMs: 1_000 });
  t.after(() => {
    setMotionTimeouts(null);
    setBrowserGetter(null);
  });

  setBrowserGetter(async () => ({
    newContext: async () => ({
      addInitScript: async () => {},
      route: async () => {},
      close: async () => {},
      newPage: async () => {
        const exposed = new Map<string, (...args: unknown[]) => unknown>();
        let currentUrl = '';
        return {
          on: () => {},
          off: () => {},
          exposeFunction: async (name: string, fn: (...args: unknown[]) => unknown) => {
            exposed.set(name, fn);
          },
          addInitScript: async () => {},
          goto: async (url: string) => {
            currentUrl = url;
            navigatedUrls.push(url);
          },
          waitForEvent: async () => {
            // Advance frame encoding across 3 intervals totaling > 60ms idleMs so only progress resets keep it alive.
            await new Promise(r => setTimeout(r, 35));
            exposed.get('__lollyExportProgress')?.({ phase: 'start' });
            await new Promise(r => setTimeout(r, 35));
            exposed.get('__lollyExportProgress')?.({ phase: 'progress', done: 1, total: 2 });
            await new Promise(r => setTimeout(r, 35));
            exposed.get('__lollyExportProgress')?.({ phase: 'progress', done: 2, total: 2 });
            const fmt = new URL(currentUrl).searchParams.get('format');
            const out = fmt === 'mp4' ? mp4Bytes : webmBytes;
            exposed.get('__lollyProductionEvidence')?.({
              version: 1,
              toolId: 'motion-card',
              artifactSha256: createHash('sha256').update(out).digest('hex'),
              inputs: { headline: inputDigest },
            });
            return {
              createReadStream: async () => (async function* () { yield Buffer.from(out); })(),
              delete: async () => {},
            };
          },
        };
      },
    }),
  }));

  const cfg = { url: workerBase, secret: WORKER_SECRET, timeoutMs: 5_000 };
  let observedMp4Inputs: Record<string, string> | undefined;
  const mp4Result = await renderMotion(cfg, {
    toolId: 'motion-card',
    query: 'headline=Launch&seconds=4',
    overrides: {},
    format: 'mp4',
    watermark: true,
    maxDurationSec: 10,
    evidence: true,
    inputIds: ['headline'],
    profile: {},
  }, { fetchImpl: workerFetch, onEvidence: e => { observedMp4Inputs = e.inputs; } });

  assert.equal(mp4Result.mime, 'video/mp4');
  assert.deepEqual(mp4Result.bytes, mp4Bytes);
  assert.deepEqual(observedMp4Inputs, { headline: inputDigest });

  const webmResult = await renderMotion(cfg, {
    toolId: 'motion-card',
    query: 'headline=Launch',
    overrides: {},
    format: 'webm',
    watermark: false,
    profile: {},
  }, { fetchImpl: workerFetch });
  assert.equal(webmResult.mime, 'video/webm');
  assert.deepEqual(webmResult.bytes, webmBytes);

  assert.equal(navigatedUrls.length, 2);
  const firstUrl = new URL(navigatedUrls[0]!);
  assert.equal(firstUrl.pathname, '/t/motion-card');
  assert.equal(firstUrl.searchParams.get('format'), 'mp4');
  assert.equal(firstUrl.searchParams.get('export'), '1');
  assert.equal(firstUrl.searchParams.get('c2pa'), 'off');
  assert.equal(firstUrl.searchParams.get('_keepinlinedc2pa'), '1');
  assert.equal(firstUrl.searchParams.get('imprint'), '1');

  const secondUrl = new URL(navigatedUrls[1]!);
  assert.equal(secondUrl.searchParams.get('format'), 'webm');
  assert.equal(secondUrl.searchParams.get('c2pa'), 'off');
  assert.equal(secondUrl.searchParams.get('_keepinlinedc2pa'), '1');
  assert.equal(secondUrl.searchParams.get('imprint'), '0');
});

test('Chromium worker enforces stalled idle timeout, hard motion ceiling, maxDurationSec <= 120, and unsigned output rejection', async t => {
  const cfg = { url: workerBase, secret: WORKER_SECRET, timeoutMs: 5_000 };
  t.after(() => {
    setMotionTimeouts(null);
    setBrowserGetter(null);
  });

  // 1. Duration ceiling validation (> 120s rejected).
  const overMaxBody = JSON.stringify({ toolId: 'motion-card', query: '', overrides: {}, format: 'mp4', maxDurationSec: 121, ts: Date.now() });
  const overRes = await workerFetch(`${workerBase}/render`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-lw-render-sig': signBody(overMaxBody, WORKER_SECRET) },
    body: overMaxBody,
  });
  assert.equal(overRes.status, 400);

  // 2. Hard ceiling triggers even when __lollyExportProgress keeps firing.
  setMotionTimeouts({ idleMs: 40, hardMs: 90 });
  setBrowserGetter(async () => ({
    newContext: async () => ({
      addInitScript: async () => {},
      route: async () => {},
      close: async () => {},
      newPage: async () => {
        let onProgress: ((r: unknown) => void) | undefined;
        let interval: ReturnType<typeof setInterval> | undefined;
        return {
          exposeFunction: async (name: string, fn: (r: unknown) => void) => {
            if (name === '__lollyExportProgress') onProgress = fn;
          },
          goto: async () => {},
          waitForEvent: () => new Promise((_resolve, reject) => {
            let frame = 0;
            interval = setInterval(() => {
              frame++;
              onProgress?.({ phase: 'progress', done: frame, total: 10_000 });
            }, 15);
            setTimeout(() => { clearInterval(interval); reject(new Error('closed')); }, 500);
          }),
        };
      },
    }),
  }));

  await assert.rejects(
    renderMotion(cfg, { toolId: 'motion-card', query: '', overrides: {}, format: 'mp4', profile: {} }, { fetchImpl: workerFetch }),
    (err: WorkerError) => err instanceof WorkerError && /maximum duration ceiling/.test(err.message),
  );

  // 3. Missing x-lw-output-sig is rejected by renderMotion.
  const validMp4 = buildSyntheticMp4();
  await assert.rejects(
    renderMotion(cfg, { toolId: 'motion-card', query: '', overrides: {}, format: 'mp4', profile: {} }, {
      fetchImpl: async () => new Response(JSON.stringify({ bytesB64: Buffer.from(validMp4).toString('base64'), mime: 'video/mp4' }), { status: 200 }),
    }),
    /signature/,
  );

  // 4. Tampered outputSha256 is rejected even with a valid HMAC header.
  await assert.rejects(
    renderMotion(cfg, { toolId: 'motion-card', query: '', overrides: {}, format: 'mp4', profile: {} }, {
      fetchImpl: async () => {
        const raw = JSON.stringify({
          bytesB64: Buffer.from(validMp4).toString('base64'),
          mime: 'video/mp4',
          outputSha256: '0'.repeat(64),
        });
        assert.ok(verifyBody(raw, WORKER_SECRET, signBody(raw, WORKER_SECRET)));
        return new Response(raw, { status: 200, headers: { 'x-lw-output-sig': signBody(raw, WORKER_SECRET) } });
      },
    }),
    /digest/,
  );
});

// ── 3. Output Inspection on MP4 & WebM ──────────────────────────────────────

test('output-inspection detects MP4 (ftyp + probeVideoContainer / tkhd) and WebM (EBML + PixelWidth/PixelHeight)', async () => {
  const mp4Full = buildSyntheticMp4({ width: 640, height: 360 });
  const mp4Minimal = buildSyntheticMp4({ width: 400, height: 300, tkhdOnly: true });
  const webm = buildSyntheticWebm({ width: 1280, height: 720 });

  const mp4Report = await inspectOutput(mp4Full, 'video/mp4', { format: 'mp4', widthPx: 640, heightPx: 360 });
  assert.deepEqual(mp4Report.measured, { format: 'mp4', widthPx: 640, heightPx: 360 });
  assert.equal(mp4Report.method, 'container-parser');
  assert.deepEqual(outputVerificationProblems(mp4Report, mp4Full, 'video/mp4', { format: 'mp4', widthPx: 640, heightPx: 360 }), []);

  const mp4MinReport = await inspectOutput(mp4Minimal, 'video/mp4', { format: 'mp4', widthPx: 400, heightPx: 300 });
  assert.deepEqual(mp4MinReport.measured, { format: 'mp4', widthPx: 400, heightPx: 300 });
  assert.deepEqual(outputVerificationProblems(mp4MinReport, mp4Minimal, 'video/mp4', { format: 'mp4', widthPx: 400, heightPx: 300 }), []);

  const webmReport = await inspectOutput(webm, 'video/webm', { format: 'webm', widthPx: 1280, heightPx: 720 });
  assert.deepEqual(webmReport.measured, { format: 'webm', widthPx: 1280, heightPx: 720 });
  assert.equal(webmReport.method, 'container-parser');
  assert.deepEqual(outputVerificationProblems(webmReport, webm, 'video/webm', { format: 'webm', widthPx: 1280, heightPx: 720 }), []);

  // Dimension mismatch fails verification.
  const wrongSize = await inspectOutput(webm, 'video/webm', { format: 'webm', widthPx: 640, heightPx: 720 });
  assert.equal(wrongSize.checks.find(c => c.id === 'width')?.state, 'fail');
  assert.ok(outputVerificationProblems(wrongSize, webm, 'video/webm', { format: 'webm', widthPx: 640, heightPx: 720 }).includes('widthPx-mismatch'));

  // Truncated MP4 without moov fails readability.
  const truncatedMp4 = mp4Full.subarray(0, 24);
  const badMp4Report = await inspectOutput(truncatedMp4, 'video/mp4', { format: 'mp4', widthPx: 640, heightPx: 360 });
  assert.equal(badMp4Report.checks.find(c => c.id === 'readability')?.state, 'fail');

  // AVIF image ftyp is never mistaken for MP4 video.
  const avif = box('ftyp', ascii('avif'), u32be(0), ascii('avifmif1'));
  const avifReport = await inspectOutput(avif, 'video/mp4', { format: 'mp4', widthPx: null, heightPx: null });
  assert.notEqual(avifReport.measured.format, 'mp4');
});

// ── 4. Pipeline End-to-End + Video C2PA Signing & Verification ──────────────

test('pipeline requires worker for mp4/webm (501 WORKER_NOT_CONFIGURED) and signs MP4 and WebM with verifiable C2PA credentials', async t => {
  const pack = await mkdtemp(join(tmpdir(), 'lw-motion-pipeline-'));
  t.after(() => rm(pack, { recursive: true, force: true }));
  await mkdir(join(pack, 'tools', 'promo-loop'), { recursive: true });
  await mkdir(join(pack, 'catalog', 'tools'), { recursive: true });
  await mkdir(join(pack, 'catalog', 'assets'), { recursive: true });

  const manifest = {
    id: 'promo-loop',
    name: 'Promo Loop',
    version: '1.0.0',
    engineVersion: '^1.0.0',
    status: 'official',
    render: { width: 320, height: 180, formats: ['svg', 'png', 'mp4', 'webm'], video: { wait: 0, duration: 2 } },
    inputs: [{ id: 'headline', label: 'Headline', type: 'text', default: 'Hello Motion' }],
    hooks: { onInit: true },
  };
  await writeFile(join(pack, 'tools', 'promo-loop', 'tool.json'), JSON.stringify(manifest));
  await writeFile(join(pack, 'tools', 'promo-loop', 'template.html'), '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><text>{{headline}}</text></svg>');
  await writeFile(join(pack, 'tools', 'promo-loop', 'hooks.js'), 'function onInit() { return {}; }\n');
  await writeFile(join(pack, 'catalog', 'tools', 'index.json'), JSON.stringify({ version: 1, tools: [{ id: 'promo-loop' }] }));
  await writeFile(join(pack, 'catalog', 'assets', 'index.json'), JSON.stringify({ assets: [] }));

  const config = parseConfig(JSON.stringify({
    instance: { name: 'Motion Suite', baseUrl: 'https://work.example.test', pack },
    dev: { enabled: true },
  }));
  const baseReq: RenderRequest = {
    toolId: 'promo-loop',
    format: 'mp4',
    query: 'headline=Launch&fps=24&seconds=1',
    principal: { groups: ['admin'] },
    profile: {},
    overlays: new Map(),
  };

  // Without a worker, mp4 and webm fail cleanly with 501 WORKER_NOT_CONFIGURED.
  for (const format of ['mp4', 'webm'] as const) {
    await assert.rejects(
      renderTool({ config }, { ...baseReq, format }),
      (err: unknown) => err instanceof RenderError && err.code === 'WORKER_NOT_CONFIGURED' && err.status === 501,
    );
  }

  const signer = await mintTestSigner('Acme Motion');
  const eng = await import(engineSpecifier) as {
    verifyC2pa: (bytes: Uint8Array, format?: string) => Promise<{ found: boolean; state: string; madeWithLolly: boolean; format: string | null }>;
    inspectOutput: (bytes: Uint8Array) => { metadata: { known: boolean; value?: boolean }; credential: { known: boolean; value?: boolean } };
  };

  const mp4Raw = buildSyntheticMp4({ width: 320, height: 180, fps: 24, frameCount: 24 });
  const webmRaw = buildSyntheticWebm({ width: 320, height: 180, fps: 24, frameCount: 24 });
  const seenJobs: Array<{ format: string; query: string; watermark?: boolean; maxDurationSec?: number }> = [];

  const mockWorker: NonNullable<RenderDeps['worker']> = {
    url: 'http://127.0.0.1:9',
    secret: 'unused-with-direct-mock',
    timeoutMs: 5_000,
    renderMotion: async job => {
      seenJobs.push({ format: job.format, query: job.query, watermark: job.watermark, maxDurationSec: job.maxDurationSec });
      return job.format === 'mp4'
        ? { bytes: mp4Raw, mime: 'video/mp4' }
        : { bytes: webmRaw, mime: 'video/webm' };
    },
  };

  // End-to-end MP4 render + container metadata + C2PA signing + output-v1 verification.
  const mp4Rendered = await renderTool(
    { config, worker: mockWorker, signer, captureEvidence: true },
    { ...baseReq, format: 'mp4', verification: { profile: 'output-v1', widthPx: 320, heightPx: 180 } },
  );
  assert.equal(mp4Rendered.mime, 'video/mp4');
  assert.ok(mp4Rendered.bytes.byteLength > mp4Raw.byteLength);
  assert.equal(mp4Rendered.evidence?.context.renderer, 'chromium-worker');
  const mp4Verified = await eng.verifyC2pa(mp4Rendered.bytes, 'mp4');
  assert.equal(mp4Verified.found, true);
  assert.equal(mp4Verified.state, 'valid');
  assert.equal(mp4Verified.madeWithLolly, true);
  assert.equal(mp4Verified.format, 'mp4');
  assert.equal(eng.inspectOutput(mp4Rendered.bytes).metadata.value, true);

  // Strip-metadata MP4 omits descriptive udta container tags while still carrying C2PA.
  const mp4Stripped = await renderTool(
    { config, worker: mockWorker, signer },
    { ...baseReq, format: 'mp4', stripMetadata: true },
  );
  assert.equal(eng.inspectOutput(mp4Stripped.bytes).metadata.value, false);
  assert.equal((await eng.verifyC2pa(mp4Stripped.bytes, 'mp4')).state, 'valid');

  // End-to-end WebM render + Matroska Tags + C2PA Attachments + output-v1 verification.
  const webmRendered = await renderTool(
    { config, worker: mockWorker, signer, captureEvidence: true },
    { ...baseReq, format: 'webm', watermarkPreview: true, verification: { profile: 'output-v1', widthPx: 320, heightPx: 180 } },
  );
  assert.equal(webmRendered.mime, 'video/webm');
  assert.ok(webmRendered.bytes.byteLength > webmRaw.byteLength);
  const webmVerified = await eng.verifyC2pa(webmRendered.bytes, 'webm');
  assert.equal(webmVerified.found, true);
  assert.equal(webmVerified.state, 'valid');
  assert.equal(webmVerified.madeWithLolly, true);
  assert.equal(webmVerified.format, 'webm');
  assert.equal(Buffer.from(webmRendered.bytes).includes(Buffer.from([0x12, 0x54, 0xc3, 0x67])), true);

  const webmStripped = await renderTool(
    { config, worker: mockWorker, signer },
    { ...baseReq, format: 'webm', stripMetadata: true },
  );
  assert.equal(Buffer.from(webmStripped.bytes).includes(Buffer.from([0x12, 0x54, 0xc3, 0x67])), false);
  assert.equal((await eng.verifyC2pa(webmStripped.bytes, 'webm')).state, 'valid');

  assert.equal(seenJobs[0]?.watermark, false);
  assert.equal(seenJobs[2]?.watermark, true);
  assert.match(seenJobs[0]?.query ?? '', /fps=24/);
  assert.match(seenJobs[0]?.query ?? '', /seconds=1/);
});

// ── 5. lolly/production-motion-v1 Verification & ENOENT Fallback ────────────

test('collectWorkMotion gracefully falls back on ENOENT while preserving pure-TS container dimensions, duration, FPS, and frameCount', async () => {
  const mp4 = buildSyntheticMp4({ width: 320, height: 180, fps: 24, frameCount: 48 });
  const webm = buildSyntheticWebm({ width: 480, height: 270, fps: 25, frameCount: 50 });

  const mp4Contract = parseProductionRequest({
    contract: {
      profile: 'lolly/production-motion-v1',
      id: 'clip-mp4',
      revision: '1',
      format: 'mp4',
      width: 320,
      height: 180,
      requirements: [],
      motion: { seconds: 2, secondsTolerance: 0.05, fps: 24, fpsTolerance: 0.1, frameCount: 48, timestampTolerance: 0.02, audio: false },
    },
  })!;
  assert.equal(mp4Contract.contract.profile, 'lolly/production-motion-v1');

  const missingBinaries = { probe: '/nonexistent-dir/ffprobe-absent', decode: '/nonexistent-dir/ffmpeg-absent' };
  const mp4Facts = await collectWorkMotion(mp4, mp4Contract.contract as any, undefined, missingBinaries);
  assert.equal(mp4Facts.format, 'mp4');
  assert.equal(mp4Facts.width, 320);
  assert.equal(mp4Facts.height, 180);
  assert.equal(mp4Facts.readable, undefined);
  assert.equal(mp4Facts.motion?.seconds, 2);
  assert.equal(mp4Facts.motion?.fps, 24);
  assert.equal(mp4Facts.motion?.frameCount, 48);
  assert.equal(mp4Facts.motion?.audio, false);
  assert.ok(mp4Facts.limitations.includes('motion-decoder-unavailable-or-budget'));

  const webmContract = parseProductionRequest({
    contract: {
      profile: 'lolly/production-motion-v1',
      id: 'clip-webm',
      revision: '1',
      format: 'webm',
      width: 480,
      height: 270,
      requirements: [],
      motion: { seconds: 2, secondsTolerance: 0.05, fps: 25, fpsTolerance: 0.1, frameCount: 50, timestampTolerance: 0.02, audio: false },
    },
  })!;
  const webmFacts = await collectWorkMotion(webm, webmContract.contract as any, undefined, missingBinaries);
  assert.equal(webmFacts.format, 'webm');
  assert.equal(webmFacts.width, 480);
  assert.equal(webmFacts.height, 270);
  assert.equal(webmFacts.readable, undefined);
  assert.equal(webmFacts.motion?.seconds, 2);
  assert.equal(webmFacts.motion?.fps, 25);
  assert.equal(webmFacts.motion?.frameCount, 50);
  assert.equal(webmFacts.motion?.audio, false);
  assert.ok(webmFacts.limitations.includes('motion-decoder-unavailable-or-budget'));
});

test('collectWorkMotion and verifyProductionReport verify decoded frames, timestamps, loudness, and sampled RGBA frames', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'lw-motion-mock-bins-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const probeScript = join(dir, 'mock-ffprobe.mjs');
  const decodeScript = join(dir, 'mock-ffmpeg.mjs');
  const nodeShebang = `#!${process.execPath}\n`;

  await writeFile(probeScript, `${nodeShebang}
process.stdout.write(JSON.stringify({
  streams: [
    { codec_type: 'video', width: 16, height: 16, avg_frame_rate: '24/1', r_frame_rate: '24/1', duration: '1.000000', pix_fmt: 'yuv420p', sample_aspect_ratio: '1:1' },
    { codec_type: 'audio', duration: '1.000000' }
  ],
  format: { format_name: 'mov,mp4,m4a,3gp,3g2,mj2', duration: '1.000000' }
}));
`);
  await chmod(probeScript, 0o755);

  await writeFile(decodeScript, `${nodeShebang}
const args = process.argv.slice(2);
if (args.includes('-vn')) {
  process.stderr.write('Stream mapping:\\n  Stream #0:1 -> #0:0\\n');
  for (let i = 0; i < 48; i++) {
    const t = (i * 1000 / 48000).toFixed(6);
    process.stderr.write('[Parsed_ashowinfo_0 @ 0x1] n:' + i + ' pts:' + (i * 1000) + ' pts_time:' + t + ' fmt:fltp chlayout:stereo rate:48000 nb_samples:1000\\n');
  }
  process.stderr.write('[Parsed_ebur128_1 @ 0x2] Summary:\\n  Integrated loudness:\\n    I:         -16.2 LUFS\\n  True peak:\\n    Peak:       -1.5 dBFS\\n');
  const pcm = Buffer.alloc(48000 * 2 * 4);
  process.stdout.write(pcm);
} else {
  process.stderr.write('Stream mapping:\\n  Stream #0:0 -> #0:0\\n');
  for (let i = 0; i < 24; i++) {
    const t = (i / 24).toFixed(6);
    process.stderr.write('[Parsed_showinfo_0 @ 0x1] n:   ' + i + ' pts:   ' + (i * 1000) + ' pts_time:' + t + ' fmt:yuv420p s:16x16\\n');
  }
  if (args.includes('rawvideo')) {
    const frame = Buffer.alloc(16 * 16 * 4, 200);
    process.stdout.write(Buffer.concat([frame, frame]));
  }
}
`);
  await chmod(decodeScript, 0o755);

  const mp4 = buildSyntheticMp4({ width: 16, height: 16, fps: 24, frameCount: 24 });
  const req = parseProductionRequest({
    contract: {
      profile: 'lolly/production-motion-v1',
      id: 'promo-audio-video',
      revision: '1',
      format: 'mp4',
      width: 16,
      height: 16,
      requirements: [],
      motion: {
        seconds: 1,
        secondsTolerance: 0.02,
        fps: 24,
        fpsTolerance: 0.05,
        frameCount: 24,
        timestampTolerance: 0.005,
        audio: true,
        audioSecondsTolerance: 0.02,
        loudness: { min: -18, max: -14 },
        truePeakMax: -1,
        comparison: {
          referenceSha256: sha256Hex(mp4),
          times: [0, 0.5],
          channelTolerance: 2,
          maxChangedFraction: 0.01,
          regions: [{ id: 'full', x: 0, y: 0, width: 16, height: 16, minSsim: 0.99, maxInkDelta: 0.01 }],
        },
      },
    },
    referenceBase64: Buffer.from(mp4).toString('base64'),
  })!;

  const binaries = { probe: probeScript, decode: decodeScript };
  const report = await productionApi.inspectProduction(
    mp4,
    req.contract,
    (bytes, contract, signal) => collectWorkMotion(bytes, contract as any, signal, binaries),
    { reference: mp4 },
  );
  await verifyProductionReport(report, mp4, req);
  assert.ok(report.checks.every(c => c.state === 'pass'));
});

test('inspectWorkProduction passes end-to-end on real ffmpeg-encoded MP4 when ffmpeg and ffprobe are installed', async t => {
  try {
    await exec('ffprobe', ['-version'], { timeout: 5_000 });
    await exec('ffmpeg', ['-version'], { timeout: 5_000 });
  } catch {
    t.skip('ffmpeg/ffprobe not installed on this host');
    return;
  }
  const dir = await mkdtemp(join(tmpdir(), 'lw-motion-real-ffmpeg-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const mp4Path = join(dir, 'sample.mp4');
  await exec('ffmpeg', [
    '-hide_banner', '-nostdin', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'color=c=#30ba78:s=160x120:r=24:d=1',
    '-pix_fmt', 'yuv420p', '-y', mp4Path,
  ], { timeout: 15_000 });
  const { readFile } = await import('node:fs/promises');
  const mp4Bytes = new Uint8Array(await readFile(mp4Path));

  const req = parseProductionRequest({
    contract: {
      profile: 'lolly/production-motion-v1',
      id: 'real-mp4-check',
      revision: '1',
      format: 'mp4',
      width: 160,
      height: 120,
      requirements: [],
      motion: {
        seconds: 1,
        secondsTolerance: 0.05,
        fps: 24,
        fpsTolerance: 0.1,
        frameCount: 24,
        timestampTolerance: 0.02,
        audio: false,
      },
    },
  })!;

  const report = await inspectWorkProduction(mp4Bytes, req, {});
  await verifyProductionReport(report, mp4Bytes, req);
  assert.ok(report.checks.every(c => c.state === 'pass'));
});
