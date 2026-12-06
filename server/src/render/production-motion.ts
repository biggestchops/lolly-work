// SPDX-License-Identifier: MPL-2.0
/** Bounded motion container and optional decoded readback for lolly/production-motion-v1. */
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { ProductionFacts, ProductionMotionContract } from '@lolly/engine/production/types';
import { bytesProbeSource, probeVideoContainer } from '../../../vendor/@lolly/engine/src/video-container-probe.ts';
import { createLoudnessMeter, LOUDNESS_RATE } from '../../../vendor/@lolly/engine/src/audio-loudness.ts';

const exec = promisify(execFile);
const MAX_MOTION_BYTES = 32 * 1024 * 1024;
const MAX_MOTION_PIXELS = 4_000_000;
const MAX_MOTION_SAMPLE_PIXELS = 16_000_000;
const MAX_MOTION_DECODED_PIXELS = 1_000_000_000;
const MAX_AUDIO_PCM_BYTES = 48_000 * 2 * 4 * 120 + 4096;
const FRAME_LOG_ARGS = ['-map_metadata', '-1', '-map_chapters', '-1'] as const;

const IMAGE_FTYP_BRANDS = new Set([
  'avif', 'avis', 'heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'mif1', 'msf1', 'miaf',
]);

interface BmffSpan { type: string; data: number; end: number }
interface EbmlNode { id: number; data: number; end: number; unknownSize: boolean }
export interface MotionDecoderBinaries { probe: string; decode: string }

interface StreamInfo {
  codec_type?: string;
  width?: number;
  height?: number;
  avg_frame_rate?: string;
  r_frame_rate?: string;
  duration?: string;
  pix_fmt?: string;
  color_transfer?: string;
  sample_aspect_ratio?: string;
  side_data_list?: { rotation?: number }[];
}

function u32be(b: Uint8Array, o: number): number {
  return (((b[o] ?? 0) << 24) | ((b[o + 1] ?? 0) << 16) | ((b[o + 2] ?? 0) << 8) | (b[o + 3] ?? 0)) >>> 0;
}

function walkBmff(b: Uint8Array, start: number, end: number): BmffSpan[] | null {
  const out: BmffSpan[] = [];
  let at = start;
  while (at < end) {
    if (at + 8 > end || out.length >= 4096) return null;
    const rawSize = u32be(b, at);
    const type = String.fromCharCode(b[at + 4] ?? 0, b[at + 5] ?? 0, b[at + 6] ?? 0, b[at + 7] ?? 0);
    let size = rawSize;
    let hdr = 8;
    if (rawSize === 1) {
      if (at + 16 > end) return null;
      size = u32be(b, at + 8) * 4294967296 + u32be(b, at + 12);
      hdr = 16;
    } else if (rawSize === 0) {
      size = end - at;
    }
    if (!Number.isSafeInteger(size) || size < hdr || at + size > end) return null;
    out.push({ type, data: at + hdr, end: at + size });
    at += size;
  }
  return out;
}

function parseEbmlNodes(b: Uint8Array, start: number, end: number, maxNodes = 10_000): EbmlNode[] | null {
  const out: EbmlNode[] = [];
  let at = start;
  while (at < end) {
    if (out.length >= maxNodes) return null;
    const first = b[at];
    if (!first) return null;
    let idw = 1;
    while (idw <= 4 && !(first & (0x80 >> (idw - 1)))) idw++;
    if (idw > 4 || at + idw > end) return null;
    let id = 0;
    for (let i = 0; i < idw; i++) id = id * 256 + (b[at + i] ?? 0);
    const s = at + idw;
    const sf = b[s];
    if (!sf) return null;
    let sw = 1;
    while (sw <= 8 && !(sf & (0x80 >> (sw - 1)))) sw++;
    if (sw > 8 || s + sw > end) return null;
    let size = sf & (0xff >> sw);
    let allOnes = size === (0xff >> sw);
    for (let i = 1; i < sw; i++) {
      size = size * 256 + (b[s + i] ?? 0);
      allOnes = allOnes && b[s + i] === 0xff;
    }
    const data = s + sw;
    if (!allOnes && data + size > end) return null;
    const stop = allOnes ? end : data + size;
    out.push({ id, data, end: stop, unknownSize: allOnes });
    if (allOnes) break;
    at = stop;
  }
  return out;
}

function ebmlUint(b: Uint8Array, node: EbmlNode): number | null {
  const len = node.end - node.data;
  if (len < 1 || len > 8) return null;
  let v = 0;
  for (let i = node.data; i < node.end; i++) v = v * 256 + (b[i] ?? 0);
  return Number.isSafeInteger(v) ? v : null;
}

function ebmlFloat(b: Uint8Array, node: EbmlNode): number | null {
  const len = node.end - node.data;
  if (len !== 4 && len !== 8) return null;
  const view = new DataView(b.buffer, b.byteOffset + node.data, len);
  const v = len === 4 ? view.getFloat32(0) : view.getFloat64(0);
  return Number.isFinite(v) ? v : null;
}

function detectContainer(b: Uint8Array): 'mp4' | 'webm' | null {
  if (b.length >= 8 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) {
    const top = parseEbmlNodes(b, 0, Math.min(b.length, 4096), 8);
    const header = top?.[0];
    if (!header || header.id !== 0x1a45dfa3 || header.unknownSize) return null;
    const kids = parseEbmlNodes(b, header.data, header.end, 64);
    const docType = kids?.find(k => k.id === 0x4282);
    if (!docType) return null;
    const label = Buffer.from(b.buffer, b.byteOffset + docType.data, docType.end - docType.data).toString('ascii').replace(/\0+$/, '');
    return label === 'webm' ? 'webm' : null;
  }
  if (b.length >= 12 && Buffer.from(b.buffer, b.byteOffset + 4, 4).toString('ascii') === 'ftyp') {
    const boxSize = u32be(b, 0);
    const actualSize = boxSize === 0 ? b.length : boxSize;
    if (actualSize < 12 || actualSize > b.length) return null;
    const end = Math.min(actualSize, 64);
    for (let off = 8; off + 4 <= end; off += 4) {
      if (off === 12) continue;
      const brand = Buffer.from(b.buffer, b.byteOffset + off, 4).toString('ascii').toLowerCase();
      if (IMAGE_FTYP_BRANDS.has(brand)) return null;
    }
    return 'mp4';
  }
  return null;
}

interface ContainerFacts {
  width?: number;
  height?: number;
  seconds?: number;
  fps?: number;
  frameCount?: number;
  audio?: boolean;
}

async function probeMp4ContainerFacts(bytes: Uint8Array): Promise<ContainerFacts> {
  const out: ContainerFacts = {};
  const probed = await probeVideoContainer(bytesProbeSource(bytes)).catch(() => null);
  if (probed && (probed.container === 'mp4' || probed.container === 'mov')) {
    const v = probed.video[0];
    if (v && v.width > 0 && v.height > 0) {
      out.width = v.width;
      out.height = v.height;
    }
    if (v?.frameRate && v.frameRate > 0) out.fps = v.frameRate;
    if (probed.durationSeconds && probed.durationSeconds > 0) out.seconds = probed.durationSeconds;
    out.audio = probed.audio.length > 0;
  }
  const top = walkBmff(bytes, 0, bytes.length);
  const moov = top?.find(x => x.type === 'moov');
  if (!moov) return out;
  const moovKids = walkBmff(bytes, moov.data, moov.end);
  if (!moovKids) return out;
  const mvhd = moovKids.find(x => x.type === 'mvhd');
  if (out.seconds === undefined && mvhd && mvhd.end - mvhd.data >= 20) {
    const v1 = bytes[mvhd.data] === 1;
    const scale = u32be(bytes, mvhd.data + (v1 ? 20 : 12));
    const dur = v1 ? u32be(bytes, mvhd.data + 24) * 4294967296 + u32be(bytes, mvhd.data + 28) : u32be(bytes, mvhd.data + 16);
    if (scale > 0 && dur > 0 && dur < 0xffffffff) out.seconds = dur / scale;
  }
  let sawAudio = false;
  for (const trak of moovKids.filter(x => x.type === 'trak')) {
    const trakKids = walkBmff(bytes, trak.data, trak.end);
    if (!trakKids) continue;
    const mdia = trakKids.find(x => x.type === 'mdia');
    const mdiaKids = mdia ? walkBmff(bytes, mdia.data, mdia.end) : null;
    const hdlr = mdiaKids?.find(x => x.type === 'hdlr');
    const handler = hdlr && hdlr.end - hdlr.data >= 12
      ? String.fromCharCode(bytes[hdlr.data + 8] ?? 0, bytes[hdlr.data + 9] ?? 0, bytes[hdlr.data + 10] ?? 0, bytes[hdlr.data + 11] ?? 0)
      : '';
    if (handler === 'soun') {
      sawAudio = true;
      continue;
    }
    if (handler && handler !== 'vide') continue;
    const tkhd = trakKids.find(x => x.type === 'tkhd');
    if ((out.width === undefined || out.height === undefined) && tkhd) {
      const version = bytes[tkhd.data];
      const off = tkhd.data + (version === 1 ? 88 : 76);
      if ((version === 0 || version === 1) && off + 8 <= tkhd.end) {
        const w = Math.round(u32be(bytes, off) / 65536);
        const h = Math.round(u32be(bytes, off + 4) / 65536);
        if (w > 0 && h > 0) {
          out.width = w;
          out.height = h;
        }
      }
    }
    const mdhd = mdiaKids?.find(x => x.type === 'mdhd');
    let trackScale = 0;
    if (mdhd && mdhd.end - mdhd.data >= 20) {
      const v1 = bytes[mdhd.data] === 1;
      trackScale = u32be(bytes, mdhd.data + (v1 ? 20 : 12));
      const trackDur = v1 ? u32be(bytes, mdhd.data + 24) * 4294967296 + u32be(bytes, mdhd.data + 28) : u32be(bytes, mdhd.data + 16);
      if (out.seconds === undefined && trackScale > 0 && trackDur > 0 && trackDur < 0xffffffff) {
        out.seconds = trackDur / trackScale;
      }
    }
    const minf = mdiaKids?.find(x => x.type === 'minf');
    const stbl = minf ? walkBmff(bytes, minf.data, minf.end)?.find(x => x.type === 'stbl') : undefined;
    const stblKids = stbl ? walkBmff(bytes, stbl.data, stbl.end) : null;
    const stsz = stblKids?.find(x => x.type === 'stsz');
    if (stsz && stsz.end - stsz.data >= 12) {
      const count = u32be(bytes, stsz.data + 8);
      if (count > 0 && count <= 14_400) out.frameCount = count;
    }
    const stts = stblKids?.find(x => x.type === 'stts');
    if (stts && stts.end - stts.data >= 8) {
      const entries = Math.min(u32be(bytes, stts.data + 4), 100_000, Math.floor((stts.end - stts.data - 8) / 8));
      let samples = 0;
      let ticks = 0;
      for (let i = 0; i < entries; i++) {
        const c = u32be(bytes, stts.data + 8 + i * 8);
        const d = u32be(bytes, stts.data + 12 + i * 8);
        samples += c;
        ticks += c * d;
      }
      if (out.frameCount === undefined && samples > 0 && samples <= 14_400) out.frameCount = samples;
      if (out.fps === undefined && trackScale > 0 && samples > 0 && ticks > 0) {
        out.fps = Math.round(((trackScale * samples) / ticks) * 1000) / 1000;
      }
    }
    if (out.fps === undefined && out.frameCount && out.seconds && out.seconds > 0) {
      out.fps = Math.round((out.frameCount / out.seconds) * 1000) / 1000;
    }
  }
  if (out.audio === undefined) out.audio = sawAudio;
  return out;
}

function probeWebmContainerFacts(bytes: Uint8Array): ContainerFacts {
  const out: ContainerFacts = {};
  const top = parseEbmlNodes(bytes, 0, bytes.length, 32);
  const segment = top?.find(n => n.id === 0x18538067);
  if (!segment) return out;
  const children = parseEbmlNodes(bytes, segment.data, segment.end, 20_000);
  if (!children) return out;
  let scale = 1_000_000;
  let rawDuration: number | null = null;
  let videoTrackNum: number | null = null;
  let sawAudio = false;
  let blockCount = 0;
  for (const el of children) {
    if (el.id === 0x1549a966) {
      const info = parseEbmlNodes(bytes, el.data, el.end, 128) ?? [];
      for (const field of info) {
        if (field.id === 0x2ad7b1) scale = ebmlUint(bytes, field) || scale;
        else if (field.id === 0x4489) rawDuration = ebmlFloat(bytes, field);
      }
    } else if (el.id === 0x1654ae6b) {
      const entries = parseEbmlNodes(bytes, el.data, el.end, 128) ?? [];
      for (const entry of entries.filter(x => x.id === 0xae)) {
        const fields = parseEbmlNodes(bytes, entry.data, entry.end, 128) ?? [];
        const trackNum = fields.find(x => x.id === 0xd7);
        const trackType = fields.find(x => x.id === 0x83);
        const tType = trackType ? ebmlUint(bytes, trackType) : null;
        if (tType === 2) {
          sawAudio = true;
          continue;
        }
        const video = fields.find(x => x.id === 0xe0);
        if (!video && tType !== 1) continue;
        if (videoTrackNum === null && trackNum) videoTrackNum = ebmlUint(bytes, trackNum);
        const defDur = fields.find(x => x.id === 0x23e383);
        const defNs = defDur ? ebmlUint(bytes, defDur) : null;
        if (defNs && defNs > 0) out.fps = Math.round((1_000_000_000 / defNs) * 1000) / 1000;
        if (video) {
          const vf = parseEbmlNodes(bytes, video.data, video.end, 64) ?? [];
          const pw = vf.find(x => x.id === 0xb0);
          const ph = vf.find(x => x.id === 0xba);
          const fr = vf.find(x => x.id === 0x2383e3);
          const w = pw ? ebmlUint(bytes, pw) : null;
          const h = ph ? ebmlUint(bytes, ph) : null;
          if (w && w > 0 && h && h > 0) {
            out.width = w;
            out.height = h;
          }
          const rate = fr ? ebmlFloat(bytes, fr) : null;
          if (out.fps === undefined && rate && rate > 0) out.fps = Math.round(rate * 1000) / 1000;
        }
      }
    } else if (el.id === 0x1f43b675 && !el.unknownSize) {
      const blocks = parseEbmlNodes(bytes, el.data, el.end, 20_000) ?? [];
      for (const b of blocks) {
        if (b.id === 0xa3 && b.end > b.data) {
          const first = bytes[b.data] ?? 0;
          const trackNo = first & 0x80 ? first & 0x7f : null;
          if (videoTrackNum === null || trackNo === videoTrackNum) blockCount++;
        } else if (b.id === 0xa0) {
          const group = parseEbmlNodes(bytes, b.data, b.end, 32) ?? [];
          const blk = group.find(g => g.id === 0xa1);
          if (blk && blk.end > blk.data) {
            const first = bytes[blk.data] ?? 0;
            const trackNo = first & 0x80 ? first & 0x7f : null;
            if (videoTrackNum === null || trackNo === videoTrackNum) blockCount++;
          }
        }
      }
    }
  }
  if (rawDuration !== null && rawDuration > 0) {
    out.seconds = (rawDuration * scale) / 1_000_000_000;
  }
  if (blockCount > 0 && blockCount <= 14_400) out.frameCount = blockCount;
  if (out.fps === undefined && out.frameCount && out.seconds && out.seconds > 0) {
    out.fps = Math.round((out.frameCount / out.seconds) * 1000) / 1000;
  }
  out.audio = sawAudio;
  return out;
}

function parseRate(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const [n, d = '1'] = value.split('/');
  const out = Number(n) / Number(d);
  return Number.isFinite(out) && out > 0 ? out : undefined;
}

function videoFrameRate(video: Pick<StreamInfo, 'avg_frame_rate' | 'r_frame_rate'> | undefined, formatName: string | undefined): number | undefined {
  const avg = parseRate(video?.avg_frame_rate);
  const real = parseRate(video?.r_frame_rate);
  const matroska = /(^|,)(matroska|webm)(,|$)/.test(formatName ?? '');
  if (matroska && avg && real && Math.abs(1 / avg - 1 / real) <= 0.0005) return real;
  return avg ?? real;
}

function afterInputSummary(log: string): string {
  if (log.startsWith('Stream mapping:')) return log;
  const at = log.indexOf('\nStream mapping:');
  return at < 0 ? log : log.slice(at + 1);
}

function lastNumber(text: string, pattern: RegExp): number | null | undefined {
  const raw = [...text.matchAll(pattern)].at(-1)?.[1];
  if (raw === undefined) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function measurePcmLoudness(pcmBytes: Buffer): { loudness: number | null; truePeak: number | null } {
  const sampleCount = Math.floor(pcmBytes.byteLength / 8);
  if (sampleCount <= 0) return { loudness: null, truePeak: null };
  const view = new DataView(pcmBytes.buffer, pcmBytes.byteOffset, sampleCount * 8);
  const left = new Float32Array(sampleCount);
  const right = new Float32Array(sampleCount);
  let peak = 0;
  for (let i = 0; i < sampleCount; i++) {
    const l = view.getFloat32(i * 8, true);
    const r = view.getFloat32(i * 8 + 4, true);
    left[i] = Number.isFinite(l) ? l : 0;
    right[i] = Number.isFinite(r) ? r : 0;
    const al = Math.abs(left[i]!);
    const ar = Math.abs(right[i]!);
    if (al > peak) peak = al;
    if (ar > peak) peak = ar;
  }
  const meter = createLoudnessMeter(LOUDNESS_RATE);
  meter.push(left, right);
  const loudness = meter.integrated();
  const truePeak = peak > 0 ? Math.round(20 * Math.log10(peak) * 100) / 100 : null;
  return { loudness, truePeak };
}

export async function collectWorkMotion(
  bytes: Uint8Array,
  contract: ProductionMotionContract,
  signal?: AbortSignal,
  binaries: MotionDecoderBinaries = { probe: 'ffprobe', decode: 'ffmpeg' },
): Promise<ProductionFacts> {
  signal?.throwIfAborted();
  const facts: ProductionFacts = {
    limitations: [
      'motion-appearance-between-samples-unmeasured',
      'decoded-rgb8-not-hdr-or-cross-device-conformance',
      'encoded-pixels-do-not-prove-text-or-chart-semantics',
    ],
  };
  if (!bytes.length || bytes.length > MAX_MOTION_BYTES) {
    facts.limitations.push('motion-byte-budget');
    return facts;
  }
  const container = detectContainer(bytes);
  if (!container) {
    facts.readable = false;
    facts.limitations.push('unsupported-motion-container');
    return facts;
  }
  facts.format = container;

  const probedContainer = container === 'mp4' ? await probeMp4ContainerFacts(bytes) : probeWebmContainerFacts(bytes);
  if (probedContainer.width && probedContainer.height
    && probedContainer.width <= 4096 && probedContainer.height <= 4096
    && probedContainer.width * probedContainer.height <= MAX_MOTION_PIXELS) {
    facts.width = probedContainer.width;
    facts.height = probedContainer.height;
  }
  facts.motion = {
    ...(probedContainer.seconds !== undefined && probedContainer.seconds > 0 && probedContainer.seconds <= 120 ? { seconds: probedContainer.seconds } : {}),
    ...(probedContainer.fps !== undefined && probedContainer.fps >= 1 && probedContainer.fps <= 120 ? { fps: probedContainer.fps } : {}),
    ...(probedContainer.frameCount !== undefined && probedContainer.frameCount >= 1 && probedContainer.frameCount <= 14_400 ? { frameCount: probedContainer.frameCount } : {}),
    ...(probedContainer.audio !== undefined ? { audio: probedContainer.audio } : {}),
  };

  const dir = await mkdtemp(join(tmpdir(), 'lolly-production-motion-'));
  const filePath = join(dir, container === 'mp4' ? 'delivery.mp4' : 'delivery.webm');
  const env = { ...process.env, LC_ALL: 'C' };
  try {
    await writeFile(filePath, bytes);
    const { stdout } = await exec(
      binaries.probe,
      ['-v', 'error', '-protocol_whitelist', 'file,pipe', '-show_streams', '-show_format', '-of', 'json', filePath],
      { encoding: 'utf8', timeout: 30_000, maxBuffer: 2 * 1024 * 1024, signal, env },
    );
    const parsed = JSON.parse(stdout) as { streams?: StreamInfo[]; format?: { duration?: string; format_name?: string } };
    const streams = parsed.streams ?? [];
    const videoStreams = streams.filter(s => s.codec_type === 'video');
    const audioStreams = streams.filter(s => s.codec_type === 'audio');
    if (videoStreams.length !== 1 || audioStreams.length > 1 || streams.length !== videoStreams.length + audioStreams.length) {
      facts.limitations.push('motion-stream-layout-unsupported');
      return facts;
    }
    const v = videoStreams[0]!;
    const fps = videoFrameRate(v, parsed.format?.format_name);
    const seconds = Number(v.duration ?? parsed.format?.duration ?? probedContainer.seconds);
    const width = v.width;
    const height = v.height;
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || !width || !height || width * height > MAX_MOTION_PIXELS
      || !fps || !Number.isFinite(fps) || fps < 1 || fps > 120
      || !Number.isFinite(seconds) || seconds <= 0 || seconds > 120
      || width * height * Math.ceil(seconds * fps) > MAX_MOTION_DECODED_PIXELS) {
      facts.limitations.push('motion-duration-frame-or-pixel-budget');
      return facts;
    }
    const allowedPixFmts = ['yuv420p', 'yuv422p', 'yuv444p', 'yuvj420p', 'yuvj422p', 'yuvj444p', 'yuva420p', 'rgb24', 'rgba', 'gbrp'];
    if (!allowedPixFmts.includes(v.pix_fmt ?? '')
      || ['smpte2084', 'arib-std-b67'].includes(v.color_transfer ?? '')
      || v.side_data_list?.some(s => s.rotation)
      || (v.sample_aspect_ratio && !['1:1', 'N/A', '0:1'].includes(v.sample_aspect_ratio))) {
      facts.limitations.push('motion-colour-depth-rotation-or-aspect-unsupported');
      return facts;
    }
    const formatNames = (parsed.format?.format_name ?? '').split(',');
    if (container === 'mp4' ? !formatNames.includes('mp4') : !(formatNames.includes('webm') || formatNames.includes('matroska'))) {
      facts.readable = false;
      facts.limitations.push('motion-container-readback-mismatch');
      return facts;
    }
    facts.width = width;
    facts.height = height;

    const times = contract.motion.comparison?.times ?? [];
    const sampleBudget = times.length * width * height <= MAX_MOTION_SAMPLE_PIXELS;
    const indices = sampleBudget ? [...new Set(times.map(t => Math.round(t * contract.motion.fps)))] : [];
    if (!sampleBudget) facts.limitations.push('motion-sample-pixel-budget');
    const selection = indices.length ? `,select='${indices.map(n => `eq(n,${n})`).join('+')}'` : '';
    const videoArgs = [
      '-hide_banner', '-nostdin', '-nostats', '-xerror', '-err_detect', 'explode',
      '-protocol_whitelist', 'file,pipe', '-threads', '1', '-noautorotate', '-i', filePath,
      '-map', '0:v:0', ...FRAME_LOG_ARGS, '-filter_threads', '1', '-vf', `showinfo${selection}`, '-fps_mode', 'passthrough',
      ...(indices.length ? ['-pix_fmt', 'rgba', '-f', 'rawvideo', 'pipe:1'] : ['-f', 'null', '-']),
    ];
    const decodedVideo = await exec(binaries.decode, videoArgs, {
      encoding: 'buffer',
      timeout: 60_000,
      maxBuffer: Math.max(8 * 1024 * 1024, indices.length * width * height * 4 + 1024),
      signal,
      env,
    });
    const videoLog = afterInputSummary(decodedVideo.stderr.toString('utf8'));
    const frames = [...videoLog.matchAll(/n:\s*(\d+)\s+pts:\s*[-\d]+\s+pts_time:([-\d.e+]+).*?\bs:(\d+)x(\d+)/g)]
      .map(m => ({ index: Number(m[1]), time: Number(m[2]), width: Number(m[3]), height: Number(m[4]) }));
    if (!frames.length || frames.length > 14_400 || frames.length * width * height > MAX_MOTION_DECODED_PIXELS
      || frames.some((f, i) => f.index !== i || !Number.isFinite(f.time) || f.width !== width || f.height !== height || (i > 0 && f.time <= frames[i - 1]!.time))) {
      facts.limitations.push('decoded-frame-sequence-unavailable-or-inconsistent');
      return facts;
    }
    const first = frames[0]!.time;
    const last = frames.at(-1)!.time;
    const decodedFps = frames.length > 1 ? (frames.length - 1) / (last - first) : fps;
    const timestampError = Math.max(...frames.map((f, i) => Math.abs(f.time - i / contract.motion.fps)));
    facts.motion = {
      seconds: last + 1 / decodedFps,
      fps: decodedFps,
      frameCount: frames.length,
      timestampError,
      audio: audioStreams.length === 1,
    };

    const frameBytes = width * height * 4;
    if (indices.length && decodedVideo.stdout.length === indices.length * frameBytes) {
      facts.motion.samples = times.flatMap(time => {
        const index = Math.round(time * contract.motion.fps);
        const pos = indices.indexOf(index);
        const frame = frames[index];
        return frame && pos >= 0
          ? [{
            time,
            timestamp: frame.time,
            pixels: { width, height, rgba: new Uint8Array(decodedVideo.stdout.subarray(pos * frameBytes, (pos + 1) * frameBytes)) },
          }]
          : [];
      });
    }

    let audioDecodedOk = audioStreams.length === 0;
    if (audioStreams.length === 1) {
      const audioArgs = [
        '-hide_banner', '-nostdin', '-nostats', '-xerror', '-err_detect', 'explode', '-abort_on', 'empty_output_stream',
        '-protocol_whitelist', 'file,pipe', '-i', filePath, '-vn', '-map', '0:a:0', ...FRAME_LOG_ARGS,
        '-af', 'ashowinfo,ebur128=peak=true', '-ar', String(LOUDNESS_RATE), '-ac', '2', '-f', 'f32le', 'pipe:1',
      ];
      try {
        const decodedAudio = await exec(binaries.decode, audioArgs, {
          encoding: 'buffer',
          timeout: 60_000,
          maxBuffer: MAX_AUDIO_PCM_BYTES,
          signal,
          env,
        });
        const audioLog = afterInputSummary(decodedAudio.stderr.toString('utf8'));
        const audioFrames = [...audioLog.matchAll(/n:\s*(\d+)\s+pts:\s*[-\d]+\s+pts_time:([-\d.e+]+).*?rate:(\d+)\s+nb_samples:(\d+)/g)];
        let audioSec = 0;
        let audioDrift = 0;
        const consistent = audioFrames.length > 0 && audioFrames.every((frame, idx) => {
          const t = Number(frame[2]);
          const r = Number(frame[3]);
          const count = Number(frame[4]);
          if (Number(frame[1]) !== idx || !Number.isFinite(t) || r <= 0 || count <= 0) return false;
          audioDrift = Math.max(audioDrift, Math.abs(t - audioSec));
          audioSec += count / r;
          return Number.isFinite(audioSec);
        });
        if (consistent) {
          facts.motion.audioSeconds = audioSec;
          facts.motion.audioTimestampError = audioDrift;
          audioDecodedOk = true;
        }
        const eburLoudness = lastNumber(audioLog, /Integrated loudness:\s+I:\s+([-\w.]+)/g);
        const eburTruePeak = lastNumber(audioLog, /True peak:\s+Peak:\s+([-\w.]+)/g);
        const fallback = measurePcmLoudness(decodedAudio.stdout);
        facts.motion.loudness = eburLoudness !== undefined ? eburLoudness : fallback.loudness;
        facts.motion.truePeak = eburTruePeak !== undefined ? eburTruePeak : fallback.truePeak;
      } catch (audioErr) {
        signal?.throwIfAborted();
        const fallbackArgs = [
          '-hide_banner', '-nostdin', '-nostats', '-xerror', '-err_detect', 'explode', '-abort_on', 'empty_output_stream',
          '-protocol_whitelist', 'file,pipe', '-i', filePath, '-vn', '-map', '0:a:0', ...FRAME_LOG_ARGS,
          '-af', 'ashowinfo', '-ar', String(LOUDNESS_RATE), '-ac', '2', '-f', 'f32le', 'pipe:1',
        ];
        try {
          const decodedAudio = await exec(binaries.decode, fallbackArgs, {
            encoding: 'buffer',
            timeout: 60_000,
            maxBuffer: MAX_AUDIO_PCM_BYTES,
            signal,
            env,
          });
          const audioLog = afterInputSummary(decodedAudio.stderr.toString('utf8'));
          const audioFrames = [...audioLog.matchAll(/n:\s*(\d+)\s+pts:\s*[-\d]+\s+pts_time:([-\d.e+]+).*?rate:(\d+)\s+nb_samples:(\d+)/g)];
          let audioSec = 0;
          let audioDrift = 0;
          const consistent = audioFrames.length > 0 && audioFrames.every((frame, idx) => {
            const t = Number(frame[2]);
            const r = Number(frame[3]);
            const count = Number(frame[4]);
            if (Number(frame[1]) !== idx || !Number.isFinite(t) || r <= 0 || count <= 0) return false;
            audioDrift = Math.max(audioDrift, Math.abs(t - audioSec));
            audioSec += count / r;
            return Number.isFinite(audioSec);
          });
          if (consistent) {
            facts.motion.audioSeconds = audioSec;
            facts.motion.audioTimestampError = audioDrift;
            audioDecodedOk = true;
          }
          const fallback = measurePcmLoudness(decodedAudio.stdout);
          facts.motion.loudness = fallback.loudness;
          facts.motion.truePeak = fallback.truePeak;
        } catch {
          void audioErr;
          facts.limitations.push('motion-audio-decode-failed');
        }
      }
    }

    facts.readable = audioDecodedOk ? true : undefined;
    facts.records = {
      motionCoverage: {
        decodedFrames: frames.length,
        firstTimestamp: first,
        lastTimestamp: last,
        appearanceSamples: facts.motion.samples?.map(s => ({ requested: s.time, measured: s.timestamp })) ?? [],
        appearanceBetweenSamples: 'unmeasured',
        audio: !audioStreams.length ? 'no-track' : audioDecodedOk ? 'full-decoded-track-analysis' : 'unmeasured',
      },
    };
    return facts;
  } catch (error) {
    signal?.throwIfAborted();
    const e = error as { code?: string; killed?: boolean };
    const unavailable = e.code === 'ENOENT' || e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' || e.killed === true;
    if (!unavailable) facts.readable = false;
    facts.limitations.push(unavailable ? 'motion-decoder-unavailable-or-budget' : 'motion-readback-failed');
    return facts;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
