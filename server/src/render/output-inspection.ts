import { sha256Hex } from '../lib/crypto.ts';
import { bytesProbeSource, probeVideoContainer } from '../../../vendor/@lolly/engine/src/video-container-probe.ts';

export const OUTPUT_PROFILE = 'work/output-v1' as const;
export const MAX_BYTES = 32 * 1024 * 1024;
export const MAX_SVG_BYTES = 2 * 1024 * 1024;
export const MAX_PIXELS = 16_000_000;
const MIME: Record<string, string> = {
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  pdf: 'application/pdf',
  mp4: 'video/mp4',
  webm: 'video/webm',
};
const IDS = ['format', 'mime', 'readability', 'width', 'height'] as const;
type CheckId = typeof IDS[number];
type State = 'pass' | 'fail' | 'undetermined' | 'not-applicable';

export interface OutputTarget { format: string; widthPx: number | null; heightPx: number | null }
export interface OutputVerification { profile: 'output-v1'; widthPx?: number; heightPx?: number }

export function parseOutputVerification(value: unknown): OutputVerification | undefined {
  if (value === undefined) return undefined;
  if (value === 'output-v1') return { profile: 'output-v1' };
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('verification must name output-v1');
  const spec = value as Record<string, unknown>;
  if (spec.profile !== 'output-v1' || Object.keys(spec).some(key => !['profile', 'widthPx', 'heightPx'].includes(key))) throw new Error('unsupported verification profile or field');
  const out: OutputVerification = { profile: 'output-v1' };
  for (const key of ['widthPx', 'heightPx'] as const) {
    if (spec[key] === undefined) continue;
    if (typeof spec[key] !== 'number' || !Number.isFinite(spec[key]) || spec[key] <= 0 || spec[key] > 100_000) throw new Error(`${key} must be a positive number no greater than 100000`);
    out[key] = spec[key];
  }
  return out;
}

export function verificationTarget(target: OutputTarget, verification?: OutputVerification): OutputTarget {
  return { ...target, widthPx: verification?.widthPx ?? target.widthPx, heightPx: verification?.heightPx ?? target.heightPx };
}
export interface OutputInspection {
  profile: typeof OUTPUT_PROFILE;
  detector: 'work-output-inspector/1';
  outputSha256: string;
  target: OutputTarget;
  mime: string;
  measured: { format: string | null; widthPx: number | null; heightPx: number | null };
  method: 'xml-parser' | 'pixel-decoder' | 'container-parser' | 'signature-only' | 'none';
  checks: { id: CheckId; state: State; required: boolean; reason: string }[];
  limitations: string[];
}

interface PixelFacts { format: string; width: number; height: number; pages: number }
export interface InspectionCollectors {
  pixels(bytes: Uint8Array): Promise<PixelFacts>;
  svg(text: string): Promise<{ width: string | null; height: string | null }>;
  motion?(bytes: Uint8Array, format: 'mp4' | 'webm'): Promise<{ width: number; height: number }>;
}
export class InspectionGap extends Error {}

const defaults: InspectionCollectors = {
  async svg(text) {
    const specifier: string = 'jsdom';
    type XmlDom = { window: { document: { documentElement: {
      localName: string; namespaceURI: string | null; getAttribute(name: string): string | null;
    } }; close(): void } };
    let JSDOM: new (text: string, opts: { contentType: string }) => XmlDom;
    try { ({ JSDOM } = await import(specifier)); }
    catch { throw new InspectionGap('xml-parser-unavailable'); }
    const dom = new JSDOM(text, { contentType: 'image/svg+xml' });
    try {
      const root = dom.window.document.documentElement;
      if (root.localName !== 'svg' || root.namespaceURI !== 'http://www.w3.org/2000/svg') throw new Error('invalid-svg-root');
      return { width: root.getAttribute('width'), height: root.getAttribute('height') };
    } finally { dom.window.close(); }
  },
  async pixels(bytes) {
    let sharp: typeof import('sharp').default;
    try { sharp = (await import('sharp')).default; }
    catch { throw new InspectionGap('pixel-decoder-unavailable'); }
    const input = Buffer.from(bytes);
    const meta = await sharp(input, { limitInputPixels: false, failOn: 'warning' }).metadata();
    const width = meta.width, height = meta.height;
    if (!width || !height) throw new Error('missing-dimensions');
    if (width * height > MAX_PIXELS) throw new InspectionGap('pixel-budget-exceeded');
    if ((meta.pages ?? 1) > 1) throw new InspectionGap('multiple-frames-unsupported');
    // Metadata alone cannot establish that compressed pixel data is readable.
    try {
      await sharp(input, { limitInputPixels: MAX_PIXELS, failOn: 'warning' }).timeout({ seconds: 10 }).stats();
    } catch (error) {
      if (error instanceof Error && /timeout|timed out/i.test(error.message)) throw new InspectionGap('pixel-decode-time-budget-exceeded');
      throw error;
    }
    return { format: meta.format === 'jpeg' ? 'jpg' : meta.format ?? '', width, height, pages: meta.pages ?? 1 };
  },
};

function absolutePixels(value: string | null): number | null {
  if (!value) return null;
  const m = /^\s*(\d+(?:\.\d*)?|\.\d+)(?:e([+-]?\d+))?(px|in|cm|mm|pt|pc|q)?\s*$/i.exec(value);
  if (!m) return null;
  const scale: Record<string, number> = { px: 1, in: 96, cm: 96 / 2.54, mm: 96 / 25.4, pt: 96 / 72, pc: 16, q: 96 / 101.6 };
  const n = Number(m[1]) * 10 ** Number(m[2] ?? 0) * scale[(m[3] ?? 'px').toLowerCase()]!;
  return Number.isFinite(n) && n > 0 ? n : null;
}

function sameDimension(wanted: number, actual: number): boolean {
  return Number.isFinite(actual) && actual > 0
    && Math.abs(wanted - actual) <= Number.EPSILON * 8 * Math.max(wanted, actual);
}

const IMAGE_FTYP_BRANDS = new Set([
  'avif', 'avis', 'heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'mif1', 'msf1', 'miaf',
]);

interface EbmlNode { id: number; data: number; end: number; unknownSize: boolean }

function parseEbmlNodes(b: Uint8Array, start: number, end: number, maxNodes = 4096): EbmlNode[] | null {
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

function isWebmEbml(b: Uint8Array): boolean {
  if (b.length < 8 || b[0] !== 0x1a || b[1] !== 0x45 || b[2] !== 0xdf || b[3] !== 0xa3) return false;
  const top = parseEbmlNodes(b, 0, Math.min(b.length, 4096), 8);
  const header = top?.[0];
  if (!header || header.id !== 0x1a45dfa3 || header.unknownSize) return false;
  const kids = parseEbmlNodes(b, header.data, header.end, 64);
  if (!kids) return false;
  const docType = kids.find(k => k.id === 0x4282);
  if (!docType) return false;
  const text = Buffer.from(b.buffer, b.byteOffset + docType.data, docType.end - docType.data).toString('ascii').replace(/\0+$/, '');
  return text === 'webm';
}

function isMp4Bmff(b: Uint8Array): boolean {
  if (b.length < 12 || Buffer.from(b.buffer, b.byteOffset + 4, 4).toString('ascii') !== 'ftyp') return false;
  const boxSize = Buffer.from(b.buffer, b.byteOffset, 4).readUInt32BE(0);
  const actualSize = boxSize === 0 ? b.length : boxSize;
  if (actualSize < 12 || actualSize > b.length) return false;
  const end = Math.min(actualSize, 64);
  for (let off = 8; off + 4 <= end; off += 4) {
    if (off === 12) continue;
    const brand = Buffer.from(b.buffer, b.byteOffset + off, 4).toString('ascii').toLowerCase();
    if (IMAGE_FTYP_BRANDS.has(brand)) return false;
  }
  return true;
}

interface BmffSpan { type: string; data: number; end: number }

function walkBmff(b: Uint8Array, start: number, end: number): BmffSpan[] | null {
  const out: BmffSpan[] = [];
  let at = start;
  while (at < end) {
    if (at + 8 > end || out.length >= 4096) return null;
    const rawSize = ((b[at]! << 24) | (b[at + 1]! << 16) | (b[at + 2]! << 8) | b[at + 3]!) >>> 0;
    const type = String.fromCharCode(b[at + 4]!, b[at + 5]!, b[at + 6]!, b[at + 7]!);
    let size = rawSize;
    let hdr = 8;
    if (rawSize === 1) {
      if (at + 16 > end) return null;
      const hi = ((b[at + 8]! << 24) | (b[at + 9]! << 16) | (b[at + 10]! << 8) | b[at + 11]!) >>> 0;
      const lo = ((b[at + 12]! << 24) | (b[at + 13]! << 16) | (b[at + 14]! << 8) | b[at + 15]!) >>> 0;
      size = hi * 4294967296 + lo;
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

async function probeMp4Dimensions(bytes: Uint8Array): Promise<{ width: number; height: number }> {
  const probed = await probeVideoContainer(bytesProbeSource(bytes)).catch(() => null);
  const track = probed && (probed.container === 'mp4' || probed.container === 'mov') ? probed.video[0] : undefined;
  if (track && Number.isSafeInteger(track.width) && track.width > 0 && Number.isSafeInteger(track.height) && track.height > 0) {
    return { width: track.width, height: track.height };
  }
  const top = walkBmff(bytes, 0, bytes.length);
  const moov = top?.find(x => x.type === 'moov');
  if (!moov) throw new Error('missing-moov');
  const moovKids = walkBmff(bytes, moov.data, moov.end);
  if (!moovKids) throw new Error('malformed-moov');
  for (const trak of moovKids.filter(x => x.type === 'trak')) {
    const trakKids = walkBmff(bytes, trak.data, trak.end);
    if (!trakKids) throw new Error('malformed-trak');
    const mdia = trakKids.find(x => x.type === 'mdia');
    if (mdia) {
      const mdiaKids = walkBmff(bytes, mdia.data, mdia.end);
      const hdlr = mdiaKids?.find(x => x.type === 'hdlr');
      if (hdlr && hdlr.end - hdlr.data >= 12) {
        const handler = String.fromCharCode(bytes[hdlr.data + 8]!, bytes[hdlr.data + 9]!, bytes[hdlr.data + 10]!, bytes[hdlr.data + 11]!);
        if (handler !== 'vide') continue;
      }
    }
    const tkhd = trakKids.find(x => x.type === 'tkhd');
    if (!tkhd) continue;
    const version = bytes[tkhd.data];
    const off = tkhd.data + (version === 1 ? 88 : 76);
    if ((version !== 0 && version !== 1) || off + 8 > tkhd.end) throw new Error('malformed-tkhd');
    const wFixed = (((bytes[off]! << 24) | (bytes[off + 1]! << 16) | (bytes[off + 2]! << 8) | bytes[off + 3]!) >>> 0) / 65536;
    const hFixed = (((bytes[off + 4]! << 24) | (bytes[off + 5]! << 16) | (bytes[off + 6]! << 8) | bytes[off + 7]!) >>> 0) / 65536;
    const width = Math.round(wFixed);
    const height = Math.round(hFixed);
    if (width > 0 && height > 0 && Math.abs(wFixed - width) < 1e-3 && Math.abs(hFixed - height) < 1e-3) {
      return { width, height };
    }
  }
  throw new Error('missing-mp4-dimensions');
}

function probeWebmDimensions(bytes: Uint8Array): { width: number; height: number } {
  const top = parseEbmlNodes(bytes, 0, bytes.length, 32);
  const segment = top?.find(n => n.id === 0x18538067);
  if (!segment) throw new Error('missing-webm-segment');
  const children = parseEbmlNodes(bytes, segment.data, segment.end, 10_000);
  if (!children) throw new Error('malformed-webm-segment');
  const tracks = children.find(n => n.id === 0x1654ae6b);
  if (!tracks) throw new Error('missing-webm-tracks');
  const entries = parseEbmlNodes(bytes, tracks.data, tracks.end, 128);
  if (!entries) throw new Error('malformed-webm-tracks');
  for (const entry of entries.filter(n => n.id === 0xae)) {
    const fields = parseEbmlNodes(bytes, entry.data, entry.end, 128);
    if (!fields) throw new Error('malformed-webm-track-entry');
    const video = fields.find(n => n.id === 0xe0);
    if (!video) continue;
    const videoFields = parseEbmlNodes(bytes, video.data, video.end, 64);
    if (!videoFields) throw new Error('malformed-webm-video');
    const pw = videoFields.find(n => n.id === 0xb0);
    const ph = videoFields.find(n => n.id === 0xba);
    const width = pw ? ebmlUint(bytes, pw) : null;
    const height = ph ? ebmlUint(bytes, ph) : null;
    if (width && width > 0 && height && height > 0) return { width, height };
  }
  throw new Error('missing-webm-dimensions');
}

async function defaultMotionCollector(bytes: Uint8Array, format: 'mp4' | 'webm'): Promise<{ width: number; height: number }> {
  return format === 'mp4' ? probeMp4Dimensions(bytes) : probeWebmDimensions(bytes);
}

function signature(bytes: Uint8Array): string | null {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'png';
  if (b[0] === 255 && b[1] === 216 && b[2] === 255) return 'jpg';
  if (b.subarray(0, 5).toString('ascii') === '%PDF-') return 'pdf';
  if (isWebmEbml(bytes)) return 'webm';
  if (isMp4Bmff(bytes)) return 'mp4';
  return null;
}

function animatedPng(bytes: Uint8Array): boolean {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let offset = 8; offset + 12 <= b.length;) {
    const length = b.readUInt32BE(offset);
    if (b.toString('ascii', offset + 4, offset + 8) === 'acTL') return true;
    offset += length + 12;
  }
  return false;
}

/** Passive readback of final bytes. No document code or linked resource is executed. */
export async function inspectOutput(bytes: Uint8Array, mime: string, target: OutputTarget,
  collectors: InspectionCollectors = defaults): Promise<OutputInspection> {
  const requested = target.format.toLowerCase() === 'jpeg' ? 'jpg' : target.format.toLowerCase();
  const report: OutputInspection = {
    profile: OUTPUT_PROFILE, detector: 'work-output-inspector/1', outputSha256: sha256Hex(bytes),
    target: { ...target, format: requested }, mime,
    measured: { format: signature(bytes), widthPx: null, heightPx: null }, method: 'signature-only', checks: [],
    limitations: ['appearance-not-compared', 'protected-content-not-checked', 'resource-identity-not-checked', 'design-acceptance-not-evaluated'],
  };
  let readable: State = 'undetermined';
  let reason = 'unsupported-format';
  if (bytes.length > MAX_BYTES) reason = 'byte-budget-exceeded';
  else if (report.measured.format === 'pdf') reason = 'pdf-decoder-unavailable';
  else if (report.measured.format === 'mp4' || report.measured.format === 'webm') {
    report.method = 'container-parser';
    try {
      const decoded = await (collectors.motion ?? defaultMotionCollector)(bytes, report.measured.format);
      if (!Number.isSafeInteger(decoded.width) || decoded.width <= 0 || !Number.isSafeInteger(decoded.height) || decoded.height <= 0) {
        throw new Error('invalid-container-dimensions');
      }
      if (decoded.width * decoded.height > MAX_PIXELS) throw new InspectionGap('pixel-budget-exceeded');
      report.measured.widthPx = decoded.width;
      report.measured.heightPx = decoded.height;
      readable = 'pass';
      reason = 'container-parsed';
    } catch (error) {
      readable = error instanceof InspectionGap ? 'undetermined' : 'fail';
      reason = error instanceof InspectionGap ? error.message : 'container-parse-failed';
    }
  } else if (report.measured.format === 'png' || report.measured.format === 'jpg') {
    report.method = 'pixel-decoder';
    try {
      if (report.measured.format === 'png' && animatedPng(bytes)) throw new InspectionGap('multiple-frames-unsupported');
      const decoded = await collectors.pixels(bytes);
      if (!['png', 'jpg'].includes(decoded.format) || decoded.format !== report.measured.format
        || !Number.isSafeInteger(decoded.width) || decoded.width <= 0 || !Number.isSafeInteger(decoded.height) || decoded.height <= 0) throw new Error('invalid-decoder-facts');
      if (decoded.width * decoded.height > MAX_PIXELS) throw new InspectionGap('pixel-budget-exceeded');
      if (decoded.pages !== 1) throw new InspectionGap('multiple-frames-unsupported');
      report.measured.widthPx = decoded.width; report.measured.heightPx = decoded.height;
      readable = 'pass'; reason = 'pixels-decoded';
    } catch (error) {
      readable = error instanceof InspectionGap ? 'undetermined' : 'fail';
      reason = error instanceof InspectionGap ? error.message : 'pixel-decode-failed';
    }
  } else if (bytes.length <= MAX_SVG_BYTES) {
    report.method = 'xml-parser';
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      if (/<!DOCTYPE|<!ENTITY/i.test(text)) throw new InspectionGap('xml-declarations-unsupported');
      const svg = await collectors.svg(text);
      report.measured.format = 'svg';
      report.measured.widthPx = absolutePixels(svg.width); report.measured.heightPx = absolutePixels(svg.height);
      readable = 'pass'; reason = 'xml-parsed';
    } catch (error) {
      readable = error instanceof InspectionGap ? 'undetermined' : 'fail';
      reason = error instanceof InspectionGap ? error.message : 'svg-parse-failed';
    }
  } else { report.method = 'none'; reason = 'svg-byte-budget-exceeded'; }
  const add = (id: CheckId, state: State, required: boolean, explanation: string): void => {
    report.checks.push({ id, state, required, reason: explanation });
  };
  add('format', report.measured.format === null ? 'undetermined' : report.measured.format === requested ? 'pass' : 'fail', true, 'container-format');
  add('mime', MIME[requested] && mime.toLowerCase().split(';')[0]!.trim() === MIME[requested] ? 'pass' : 'fail', true, 'declared-content-type');
  add('readability', readable, true, reason);
  for (const [id, wanted, actual] of [['width', target.widthPx, report.measured.widthPx], ['height', target.heightPx, report.measured.heightPx]] as const) {
    const valid = wanted !== null && Number.isFinite(wanted) && wanted > 0;
    add(id, wanted === null ? 'not-applicable' : !valid ? 'fail' : actual === null ? 'undetermined'
      : sameDimension(wanted, actual) ? 'pass' : 'fail', wanted !== null,
    wanted === null ? 'dimension-not-requested' : actual === null ? 'dimension-unavailable' : 'absolute-output-dimension');
  }
  if (readable !== 'pass') report.limitations.push(reason);
  if (report.measured.format === 'svg') report.limitations.push('svg-visibility-and-linked-resources-not-checked');
  if (report.measured.format === 'mp4' || report.measured.format === 'webm') report.limitations.push('video-bitstream-not-decoded');
  return report;
}

/** Reconstruct required coverage; never trust an aggregate success flag. */
export function outputVerificationProblems(report: OutputInspection | undefined, bytes: Uint8Array, mime: string, target: OutputTarget): string[] {
  if (!report || report.profile !== OUTPUT_PROFILE || report.detector !== 'work-output-inspector/1') return ['inspection-missing-or-unsupported'];
  const problems: string[] = [];
  if (report.outputSha256 !== sha256Hex(bytes)) problems.push('output-digest-mismatch');
  if (report.mime !== mime || report.target.format !== target.format || report.target.widthPx !== target.widthPx || report.target.heightPx !== target.heightPx) problems.push('inspection-target-mismatch');
  if (report.measured.format !== target.format || mime.toLowerCase().split(';')[0]!.trim() !== MIME[target.format]) problems.push('output-format-mismatch');
  const expectedMethod = target.format === 'svg'
    ? 'xml-parser'
    : target.format === 'mp4' || target.format === 'webm'
      ? 'container-parser'
      : 'pixel-decoder';
  if (report.method !== expectedMethod || !['svg', 'png', 'jpg', 'mp4', 'webm'].includes(target.format)) problems.push('decoder-not-supported');
  for (const key of ['widthPx', 'heightPx'] as const) {
    const wanted = target[key], actual = report.measured[key];
    if (wanted !== null && (!Number.isFinite(wanted) || wanted <= 0 || actual === null || !sameDimension(wanted, actual))) problems.push(`${key}-mismatch`);
  }
  if (!Array.isArray(report.checks) || report.checks.length !== IDS.length) return [...problems, 'check-coverage-incomplete'];
  for (const id of IDS) {
    const rows = report.checks.filter((check) => check.id === id);
    const required = id === 'width' ? target.widthPx !== null : id === 'height' ? target.heightPx !== null : true;
    if (rows.length !== 1 || rows[0]!.required !== required || rows[0]!.state !== (required ? 'pass' : 'not-applicable')) problems.push(`${id}-not-verified`);
  }
  return problems;
}

export class OutputVerificationError extends Error {
  readonly code = 'OUTPUT_VERIFICATION_FAILED';
  readonly status = 422;
  readonly inspection?: OutputInspection;
  constructor(problems: string[], inspection?: OutputInspection) {
    super(`Output verification did not complete: ${problems.join(', ')}.`);
    this.inspection = inspection;
  }
}
