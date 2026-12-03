// SPDX-License-Identifier: MPL-2.0
// Shared DTCG theme and font mapping for the console and public landing page.
const clamp01 = (v) => Math.max(0, Math.min(1, v));
const srgbToLin = (c) => {
  const sign = c < 0 ? -1 : 1;
  const a = Math.abs(c);
  return sign * (a <= 0.04045 ? a / 12.92 : ((a + 0.055) / 1.055) ** 2.4);
};
const linToSrgb = (c) => {
  const sign = c < 0 ? -1 : 1;
  const a = Math.abs(c);
  return sign * (a <= 0.0031308 ? 12.92 * a : 1.055 * (a ** (1 / 2.4)) - 0.055);
};
const toByte = (v) => Math.max(0, Math.min(255, Math.round(v)));

function srgbToOklab({ r, g, b }) {
  const rl = srgbToLin(r / 255), gl = srgbToLin(g / 255), bl = srgbToLin(b / 255);
  const l = Math.cbrt(0.4122214708 * rl + 0.5363325363 * gl + 0.0514459929 * bl);
  const m = Math.cbrt(0.2119034982 * rl + 0.6806995451 * gl + 0.1073969566 * bl);
  const s = Math.cbrt(0.0883024619 * rl + 0.2817188376 * gl + 0.6299787005 * bl);
  return {
    L: 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
    a: 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
    b: 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s,
  };
}
function oklabToSrgb(L, a, b, alpha = 1) {
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.2914855480 * b;
  const l = l_ * l_ * l_, m = m_ * m_ * m_, s = s_ * s_ * s_;
  const rl = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const gl = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const bl = -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s;
  return {
    r: toByte(linToSrgb(clamp01(rl)) * 255),
    g: toByte(linToSrgb(clamp01(gl)) * 255),
    b: toByte(linToSrgb(clamp01(bl)) * 255),
    a: alpha,
  };
}

const NUM_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;
function parseAlpha(tok) {
  if (tok === undefined) return 1;
  if (tok === 'none') return 0;
  if (tok.endsWith('%')) {
    const n = tok.slice(0, -1);
    return NUM_RE.test(n) ? clamp01(Number(n) / 100) : null;
  }
  return NUM_RE.test(tok) ? clamp01(Number(tok)) : null;
}
function parseScaled(tok, pctScale) {
  if (tok === 'none') return 0;
  if (tok.endsWith('%')) {
    const n = tok.slice(0, -1);
    return NUM_RE.test(n) ? (Number(n) / 100) * pctScale : null;
  }
  return NUM_RE.test(tok) ? Number(tok) : null;
}
function parseAngleDeg(tok) {
  if (tok === 'none') return 0;
  const m = tok.match(/^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(deg|rad|grad|turn)?$/i);
  if (!m) return null;
  const v = Number(m[1]);
  const unit = (m[2] || 'deg').toLowerCase();
  if (unit === 'rad') return (v * 180) / Math.PI;
  if (unit === 'grad') return v * 0.9;
  if (unit === 'turn') return v * 360;
  return v;
}
function splitColorArgs(body) {
  const slashParts = body.split('/');
  if (slashParts.length > 2) return null;
  const main = slashParts[0].trim().split(/\s+/).filter(Boolean);
  const alphaTok = slashParts.length === 2 ? slashParts[1].trim() : undefined;
  if (slashParts.length === 2 && (!alphaTok || /\s/.test(alphaTok))) return null;
  return { main, alphaTok };
}
function parseCssColor4(input) {
  const s = input.trim();
  const hex = s.match(/^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i);
  if (hex) {
    const h = hex[1];
    if (h.length <= 4) {
      return {
        r: parseInt(h[0] + h[0], 16), g: parseInt(h[1] + h[1], 16), b: parseInt(h[2] + h[2], 16),
        a: h.length === 4 ? parseInt(h[3] + h[3], 16) / 255 : 1,
      };
    }
    return {
      r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16),
      a: h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1,
    };
  }
  const fn = s.match(/^([a-z-]+)\(([^()]+)\)$/i);
  if (!fn) return null;
  const name = fn[1].toLowerCase(), body = fn[2].trim();
  if (name === 'rgb' || name === 'rgba') {
    if (body.includes(',')) {
      const parts = body.split(',').map((p) => p.trim());
      if (parts.length !== 3 && parts.length !== 4) return null;
      const r = parseScaled(parts[0], 255), g = parseScaled(parts[1], 255), b = parseScaled(parts[2], 255);
      const a = parseAlpha(parts[3]);
      if (r === null || g === null || b === null || a === null) return null;
      return { r: toByte(r), g: toByte(g), b: toByte(b), a };
    }
    const args = splitColorArgs(body);
    if (!args || args.main.length !== 3) return null;
    const r = parseScaled(args.main[0], 255), g = parseScaled(args.main[1], 255), b = parseScaled(args.main[2], 255);
    const a = parseAlpha(args.alphaTok);
    if (r === null || g === null || b === null || a === null) return null;
    return { r: toByte(r), g: toByte(g), b: toByte(b), a };
  }
  if (name === 'oklab') {
    const args = splitColorArgs(body);
    if (!args || args.main.length !== 3) return null;
    const L = parseScaled(args.main[0], 1), a = parseScaled(args.main[1], 0.4), b = parseScaled(args.main[2], 0.4);
    const alpha = parseAlpha(args.alphaTok);
    if (L === null || a === null || b === null || alpha === null) return null;
    return oklabToSrgb(clamp01(L), a, b, alpha);
  }
  if (name === 'oklch') {
    const args = splitColorArgs(body);
    if (!args || args.main.length !== 3) return null;
    const L = parseScaled(args.main[0], 1), C = parseScaled(args.main[1], 0.4), H = parseAngleDeg(args.main[2]);
    const alpha = parseAlpha(args.alphaTok);
    if (L === null || C === null || H === null || alpha === null) return null;
    const chroma = Math.max(0, C);
    const rad = (H * Math.PI) / 180;
    return oklabToSrgb(clamp01(L), chroma * Math.cos(rad), chroma * Math.sin(rad), alpha);
  }
  if (name === 'color') {
    const args = splitColorArgs(body);
    if (!args || args.main.length !== 4) return null;
    const space = args.main[0].toLowerCase();
    const c1 = parseScaled(args.main[1], 1), c2 = parseScaled(args.main[2], 1), c3 = parseScaled(args.main[3], 1);
    const alpha = parseAlpha(args.alphaTok);
    if (c1 === null || c2 === null || c3 === null || alpha === null) return null;
    if (space === 'srgb') {
      return { r: toByte(clamp01(c1) * 255), g: toByte(clamp01(c2) * 255), b: toByte(clamp01(c3) * 255), a: alpha };
    }
    if (space === 'srgb-linear') {
      return {
        r: toByte(linToSrgb(clamp01(c1)) * 255),
        g: toByte(linToSrgb(clamp01(c2)) * 255),
        b: toByte(linToSrgb(clamp01(c3)) * 255),
        a: alpha,
      };
    }
    if (space === 'display-p3') {
      const rp = srgbToLin(c1), gp = srgbToLin(c2), bp = srgbToLin(c3);
      const rl = 1.2249401762805588 * rp - 0.2249401762805588 * gp;
      const gl = -0.0420569547096882 * rp + 1.0420569547096882 * gp;
      const bl = -0.0196375545903344 * rp - 0.0786360455506323 * gp + 1.0982736001409667 * bp;
      return {
        r: toByte(linToSrgb(clamp01(rl)) * 255),
        g: toByte(linToSrgb(clamp01(gl)) * 255),
        b: toByte(linToSrgb(clamp01(bl)) * 255),
        a: alpha,
      };
    }
  }
  return null;
}

let _colorCanvasCtx = null;
function canvasReadbackColor(cssColor) {
  if (typeof document === 'undefined') return null;
  try {
    if (!_colorCanvasCtx) {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 1;
      _colorCanvasCtx = canvas.getContext('2d', { willReadFrequently: true });
    }
    if (!_colorCanvasCtx) return null;
    _colorCanvasCtx.clearRect(0, 0, 1, 1);
    _colorCanvasCtx.fillStyle = '#000000';
    _colorCanvasCtx.fillStyle = cssColor;
    _colorCanvasCtx.fillRect(0, 0, 1, 1);
    const d = _colorCanvasCtx.getImageData(0, 0, 1, 1).data;
    return { r: d[0], g: d[1], b: d[2], a: d[3] / 255 };
  } catch {
    return null;
  }
}

function resolveCssColor(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const direct = parseCssColor4(raw);
  if (direct) return direct;
  if (typeof document === 'undefined' || !document.body) return null;
  const probe = document.createElement('span');
  probe.style.color = raw;
  if (!probe.style.color) return null; // rejected outright - not a color string
  document.body.append(probe);
  const computed = getComputedStyle(probe).color;
  probe.remove();
  return parseCssColor4(computed) ?? canvasReadbackColor(computed);
}
function relativeLuminance({ r, g, b }) {
  const lin = (c) => ((c /= 255) <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}
function contrastRatio(a, b) {
  const [l1, l2] = [relativeLuminance(a), relativeLuminance(b)].sort((x, y) => y - x);
  return (l1 + 0.05) / (l2 + 0.05);
}
// Walk OKLCH lightness (holding hue and chroma) until the accent reads at >= floor
// against `ground`. Keeps `rgb` untouched when it already clears `floor`.
function walkAccentForText(rgb, ground, floor = 4.5) {
  if (contrastRatio(rgb, ground) >= floor) return rgb;
  const { L, a, b } = srgbToOklab(rgb);
  const darken = relativeLuminance(ground) > 0.5;
  let lo = darken ? 0 : L;
  let hi = darken ? L : 1;
  let best = darken ? { r: 0, g: 0, b: 0, a: 1 } : { r: 255, g: 255, b: 255, a: 1 };
  for (let i = 0; i < 18; i++) {
    const mid = (lo + hi) / 2;
    const candidate = oklabToSrgb(mid, a, b, 1);
    if (contrastRatio(candidate, ground) >= floor) {
      best = candidate;
      if (darken) lo = mid;
      else hi = mid;
    } else if (darken) {
      hi = mid;
    } else {
      lo = mid;
    }
  }
  return best;
}
function toHex({ r, g, b }) {
  return `#${[r, g, b].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('')}`;
}

/** Flatten one DTCG token set to {"a.b.c": {raw, type}}, letting $type
 *  inherit down through groups (per the DTCG spec) and skipping $-metadata
 *  keys ($description, $extensions, …). */
function flattenTokenSet(node, path = [], inheritedType = null, out = {}) {
  if (!node || typeof node !== 'object') return out;
  const type = node.$type ?? inheritedType;
  if (Object.prototype.hasOwnProperty.call(node, '$value')) {
    out[path.join('.')] = { raw: node.$value, type };
    return out;
  }
  for (const [k, v] of Object.entries(node)) {
    if (!k.startsWith('$')) flattenTokenSet(v, [...path, k], type, out);
  }
  return out;
}

/** Resolve `{a.b.c}` alias values within a flattened set map, in place. */
function resolveAliases(map) {
  const resolve = (key, seen) => {
    const entry = map[key];
    if (!entry) return undefined;
    if (entry.resolved !== undefined) return entry.resolved;
    const m = typeof entry.raw === 'string' && entry.raw.match(/^\{([^}]+)\}$/);
    if (!m || seen.has(key)) return (entry.resolved = entry.raw);
    seen.add(key);
    entry.resolved = resolve(m[1], seen) ?? entry.raw;
    return entry.resolved;
  };
  for (const key of Object.keys(map)) resolve(key, new Set());
}

/** Build {light, dark} flattened+resolved token maps, honouring the file's
 *  $themes/selectedTokenSets when present (so `{color.brand.spearmint}` aliases
 *  from a shared "base" set resolve inside each theme); a pack with no
 *  $themes gets one merged map used for both — the "pack gives one accent,
 *  use it for both" case. */
function buildThemeMaps(tokens) {
  const setNames = Object.keys(tokens).filter((k) => !k.startsWith('$'));
  const flat = Object.fromEntries(setNames.map((n) => [n, flattenTokenSet(tokens[n])]));
  // Each theme owns its alias cache. Shared entries would retain the light
  // theme's resolved value when an alias points at a dark override.
  const copyEntries = (map) => Object.fromEntries(Object.entries(map).map(([key, value]) => [key, { ...value }]));
  const maps = {};
  // A design system with axes (Lolly Demo: modes x colourways) names its colourway themes
  // with a `com.suse.lolly` axis of kind "colourway". Those are not modes: each mode theme
  // reads with the canonical colourway's sets on top, because the mode sets alias into
  // them (`{color.colourway.light.primary}`). A file with no colourway axis reads as before.
  const themes = Array.isArray(tokens.$themes) ? tokens.$themes : [];
  const axisOf = (t) => t?.$extensions?.['com.suse.lolly']?.axis;
  const colourways = themes.filter((t) => axisOf(t)?.kind === 'colourway');
  const colourway = colourways.find((t) => axisOf(t)?.canonical === true) ?? colourways[0];
  const on = (state) => state === 'enabled' || state === 'source';
  // Only the colourway's ENABLED sets join a mode: a colourway that lists a mode set as
  // disabled must not switch it off.
  const colourwaySets = Object.entries(colourway?.selectedTokenSets ?? {}).filter(([, state]) => on(state));
  for (const t of themes) {
    if (axisOf(t)?.kind === 'colourway') continue;
    const merged = {};
    for (const [setName, state] of [...Object.entries(t.selectedTokenSets ?? {}), ...colourwaySets]) {
      if (on(state) && flat[setName]) Object.assign(merged, flat[setName]);
    }
    maps[/dark/i.test(t.name ?? '') ? 'dark' : 'light'] = copyEntries(merged);
  }
  if (!maps.light && !maps.dark) {
    maps.light = maps.dark = Object.assign({}, ...setNames.map((n) => flat[n]));
  } else {
    maps.light ??= maps.dark;
    maps.dark ??= maps.light;
  }
  resolveAliases(maps.light);
  if (maps.dark !== maps.light) resolveAliases(maps.dark);
  return maps;
}

const CHROME_ROLE_SCORE = (seg) => {
  if (/^on-|foreground|-text$/i.test(seg)) return -1; // "on-primary" etc — not a chrome fill
  if (seg === 'primary') return 3;
  if (seg === 'accent') return 2.5;
  if (seg === 'brand') return 2;
  if (seg.includes('primary')) return 1.5;
  if (seg.includes('accent')) return 1;
  if (seg.includes('brand')) return 0.5;
  return 0;
};

/** Best chrome-accent candidate: an opaque, resolvable color whose OWN name
 *  reads as primary/accent/brand — never a series/status/secondary token,
 *  never a group container, only a leaf value. */
function pickAccent(map) {
  let best = null;
  for (const [path, entry] of Object.entries(map)) {
    if (entry.type && entry.type !== 'color') continue;
    const score = CHROME_ROLE_SCORE(path.split('.').pop().toLowerCase());
    if (score <= 0 || (best && score <= best.score)) continue;
    const rgb = resolveCssColor(entry.resolved ?? entry.raw);
    if (!rgb || rgb.a < 0.99) continue;
    best = { score, rgb };
  }
  return best?.rgb ?? null;
}

/** A surface candidate only when the map names one explicitly — gates the
 *  optional tint; a surface is never inferred from an arbitrary color. */
function pickSurface(map) {
  for (const [path, entry] of Object.entries(map)) {
    if (entry.type && entry.type !== 'color') continue;
    if (!['surface', 'background', 'plane', 'canvas'].includes(path.split('.').pop().toLowerCase())) continue;
    const rgb = resolveCssColor(entry.resolved ?? entry.raw);
    if (rgb && rgb.a >= 0.99) return rgb;
  }
  return null;
}

const NEUTRAL_PLANE = { light: { r: 0xff, g: 0xff, b: 0xff }, dark: { r: 0x03, g: 0x07, b: 0x11 } };

// ── brand fonts ──────────────────────────────────────────────────────────────
// The pack names its families in tokens (e.g. base.font.brand = "SUSE",
// base.font.mono = "SUSE Mono"); the webfont files live under the served
// /catalog/fonts/webfonts/. We read the family names from the same token maps,
// resolve each to a woff2 by the standard webfont naming convention (a variable
// "<Family>[wght].woff2" first, else "<Family>-Regular.woff2"), load it via the
// FontFace API, and set --font-sans / --font-mono. Every step is best-effort:
// a pack that names no fonts, or whose files aren't there, silently keeps the
// system stack (styles.css var() fallbacks). No @font-face string-building, so
// the bracketed variable-font filenames need no CSS-url escaping — only the
// fetch URL is percent-encoded.
function findFontFamily(maps, leaf) {
  const re = new RegExp(`(^|\\.)font\\.${leaf}$`, 'i');
  for (const map of [maps.light, maps.dark]) {
    for (const [key, entry] of Object.entries(map)) {
      if (!re.test(key)) continue;
      const val = entry.resolved ?? entry.raw;
      if (typeof val === 'string' && val.trim()) return val.trim();
    }
  }
  return null;
}

const packFaces = new Set();
async function loadPackFont(family, cssVar, fontUrlFor) {
  if (!family || typeof document.fonts?.add !== 'function' || typeof FontFace !== 'function') return;
  const base = family.replace(/\s+/g, '');
  const candidates = [
    { file: `${base}-Variable.woff2`, weight: '100 900' },
    { file: `${base}[wght].woff2`, weight: '100 900' }, // variable — full weight range
    { file: `${base}-Regular.woff2`, weight: '400' },   // static fallback
  ];
  for (const c of candidates) {
    try {
      const res = await fetch(fontUrlFor(c.file), { credentials: 'same-origin' });
      if (!res.ok) continue;
      const face = new FontFace(family, await res.arrayBuffer(), { weight: c.weight, style: 'normal', display: 'swap' });
      await face.load();
      document.fonts.add(face);
      packFaces.add(face);
      const fallback = cssVar === '--font-mono' ? 'var(--font-mono-sys)' : 'var(--font-sys)';
      document.documentElement.style.setProperty(cssVar, `"${family}", ${fallback}`);
      return;
    } catch { /* try the next candidate, else keep the system stack */ }
  }
}

async function applyPackFonts(maps, fontUrlFor) {
  await Promise.allSettled([
    loadPackFont(findFontFamily(maps, 'brand') || findFontFamily(maps, 'sans'), '--font-sans', fontUrlFor),
    loadPackFont(findFontFamily(maps, 'mono'), '--font-mono', fontUrlFor),
  ]);
}

// Apply fonts + chrome accent from a resolved DTCG token object. `fontUrlFor`
// builds the fetch URL for a webfont filename — different per source (the
// authenticated catalog path vs the unauthenticated /api/brand path used by the
// sign-in gate), but the parsing, contrast guard, and mapping are identical.
async function themeFromTokens(tokens, fontUrlFor) {
  for (const face of packFaces) document.fonts?.delete(face);
  packFaces.clear();
  for (const property of ['--font-sans', '--font-mono', '--pack-accent-light', '--pack-accent-text-light', '--pack-on-accent-light', '--pack-accent-dark', '--pack-accent-text-dark', '--pack-on-accent-dark', '--pack-plane-light', '--pack-surface-light', '--pack-plane-dark', '--pack-surface-dark']) {
    document.documentElement.style.removeProperty(property);
  }
  if (!tokens || typeof tokens !== 'object') return;
  let maps;
  try { maps = buildThemeMaps(tokens); } catch { return; }

  // Fonts are independent of the accent contrast guard below — a pack with a
  // brand font but no chrome-shaped colour still gets its typeface. A font that
  // fails to load must NEVER short-circuit the colour theming that follows.
  await applyPackFonts(maps, fontUrlFor).catch(() => {});

  const accentLight = pickAccent(maps.light);
  const accentDark = pickAccent(maps.dark) ?? accentLight;
  const finalLight = accentLight ?? accentDark;
  const finalDark = accentDark ?? accentLight;
  if (!finalLight && !finalDark) return; // nothing chrome-shaped in this pack

  // Contrast guard: only apply an accent in a mode where it actually reads
  // against that mode's plane; if it fails in both, skip theming entirely
  // rather than ship an illegible accent.
  const okLight = !!finalLight && contrastRatio(finalLight, NEUTRAL_PLANE.light) >= 3;
  const okDark = !!finalDark && contrastRatio(finalDark, NEUTRAL_PLANE.dark) >= 3;
  if (!okLight && !okDark) return;

  // Primary buttons paint white text over --accent (styles.css); a light-
  // toned accent (e.g. a mid green) reads better with black text —
  // pick whichever wins, per mode, off the same contrast math as the guard.
  const BLACK = { r: 0, g: 0, b: 0 };
  const WHITE = { r: 255, g: 255, b: 255 };
  const onAccentFor = (rgb) => (contrastRatio(rgb, BLACK) >= contrastRatio(rgb, WHITE) ? '#000' : '#fff');

  const root = document.documentElement.style;
  if (okLight) {
    root.setProperty('--pack-accent-light', toHex(finalLight));
    root.setProperty('--pack-accent-text-light', toHex(walkAccentForText(finalLight, NEUTRAL_PLANE.light, 4.5)));
    root.setProperty('--pack-on-accent-light', onAccentFor(finalLight));
  }
  if (okDark) {
    root.setProperty('--pack-accent-dark', toHex(finalDark));
    root.setProperty('--pack-accent-text-dark', toHex(walkAccentForText(finalDark, NEUTRAL_PLANE.dark, 4.5)));
    root.setProperty('--pack-on-accent-dark', onAccentFor(finalDark));
  }

  // Optional subtle surface tint — only when the pack clearly gives BOTH a
  // light and a dark surface color; otherwise --plane/--surface stay neutral.
  const surfaceLight = pickSurface(maps.light);
  const surfaceDark = pickSurface(maps.dark);
  if (surfaceLight && surfaceDark) {
    const tint = (hex, base) => `color-mix(in oklab, ${hex} 6%, ${base})`;
    // Bases mirror styles.css's neutral plane/surface per theme (shell palette).
    root.setProperty('--pack-plane-light', tint(toHex(surfaceLight), '#ffffff'));
    root.setProperty('--pack-surface-light', tint(toHex(surfaceLight), '#fcfcfc'));
    root.setProperty('--pack-plane-dark', tint(toHex(surfaceDark), '#030711'));
    root.setProperty('--pack-surface-dark', tint(toHex(surfaceDark), '#0a101f'));
  }
}


export { buildThemeMaps, themeFromTokens, resolveCssColor, contrastRatio, walkAccentForText };
