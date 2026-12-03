// SPDX-License-Identifier: MPL-2.0
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const { JSDOM } = createRequire(import.meta.url)('jsdom');
const brandThemeSource = readFileSync(new URL('../console/brand-theme.js', import.meta.url), 'utf8')
  .replace(/^export \{[^}]+\};$/m, '');

function setupDom() {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    url: 'https://work.test/admin',
    runScripts: 'outside-only',
  });
  dom.window.eval(
    `${brandThemeSource}\nwindow.brandTheme = { resolveCssColor, contrastRatio, walkAccentForText, themeFromTokens };`,
  );
  return { dom, w: dom.window, api: dom.window.brandTheme };
}

test('resolveCssColor parses CSS Color 4 oklch, oklab, color(display-p3), color(srgb), rgb, hex and named colors', () => {
  const { dom, api } = setupDom();
  try {
    // SUSE Jungle (#30ba78) in OKLCH round-trips to (48, 186, 120).
    const jungle = api.resolveCssColor('oklch(0.7008 0.1512 157.2)');
    assert.ok(jungle);
    assert.ok(Math.abs(jungle.r - 48) <= 1, `r=${jungle.r}`);
    assert.ok(Math.abs(jungle.g - 186) <= 1, `g=${jungle.g}`);
    assert.ok(Math.abs(jungle.b - 120) <= 1, `b=${jungle.b}`);
    assert.equal(jungle.a, 1);

    // Percentage L/C, turn angle, and slash alpha in oklch().
    const oklchTurn = api.resolveCssColor('oklch(70.08% 37.8% 0.43667turn / 50%)');
    assert.ok(oklchTurn);
    assert.ok(Math.abs(oklchTurn.r - jungle.r) <= 1);
    assert.ok(Math.abs(oklchTurn.g - jungle.g) <= 1);
    assert.ok(Math.abs(oklchTurn.b - jungle.b) <= 1);
    assert.ok(Math.abs(oklchTurn.a - 0.5) < 1e-6);

    // oklab() with negative a/b and alpha.
    const lab = api.resolveCssColor('oklab(0.65 -0.12 0.08 / 0.75)');
    assert.ok(lab);
    assert.ok(lab.g > lab.r && lab.g > lab.b);
    assert.ok(Math.abs(lab.a - 0.75) < 1e-6);

    // Achromatic oklab/oklch with none keyword.
    assert.deepEqual({ ...api.resolveCssColor('oklab(100% none none)') }, { r: 255, g: 255, b: 255, a: 1 });
    assert.deepEqual({ ...api.resolveCssColor('oklch(0 0 none)') }, { r: 0, g: 0, b: 0, a: 1 });

    // color(display-p3 ...) white, black, saturated green, and alpha.
    assert.deepEqual({ ...api.resolveCssColor('color(display-p3 1 1 1)') }, { r: 255, g: 255, b: 255, a: 1 });
    assert.deepEqual({ ...api.resolveCssColor('color(display-p3 0 0 0)') }, { r: 0, g: 0, b: 0, a: 1 });
    const p3 = api.resolveCssColor('color(display-p3 0.2 0.7 0.4 / 80%)');
    assert.ok(p3);
    assert.equal(p3.r, 0);
    assert.ok(p3.g >= 178 && p3.g <= 186, `p3.g=${p3.g}`);
    assert.ok(p3.b >= 90 && p3.b <= 98, `p3.b=${p3.b}`);
    assert.ok(Math.abs(p3.a - 0.8) < 1e-6);

    // color(srgb ...) and color(srgb-linear ...).
    assert.deepEqual({ ...api.resolveCssColor('color(srgb 0.2 0.4 0.6)') }, { r: 51, g: 102, b: 153, a: 1 });
    assert.deepEqual({ ...api.resolveCssColor('color(srgb 100% 0% 50% / 0.25)') }, { r: 255, g: 0, b: 128, a: 0.25 });
    const linMid = api.resolveCssColor('color(srgb-linear 0.214 0.214 0.214)');
    assert.ok(linMid && Math.abs(linMid.r - 127) <= 2);

    // Space-separated rgb() with percentage channels and slash alpha, hex, and named DOM probe.
    assert.deepEqual({ ...api.resolveCssColor('rgb(100% 50% 0% / 40%)') }, { r: 255, g: 128, b: 0, a: 0.4 });
    assert.deepEqual({ ...api.resolveCssColor('#0c322c') }, { r: 12, g: 50, b: 44, a: 1 });
    assert.deepEqual({ ...api.resolveCssColor('rebeccapurple') }, { r: 102, g: 51, b: 153, a: 1 });

    // Negative chroma in oklch() clamps to 0 per CSS Color 4.
    assert.deepEqual({ ...api.resolveCssColor('oklch(0.5 -0.1 120)') }, { r: 99, g: 99, b: 99, a: 1 });

    // Invalid inputs return null.
    for (const bad of ['', '   ', 'not-a-color', 'oklch(0.5 0.1)', 'oklch(0.5 0.1 120 / 0.5 / 0.5)', 'color(unknown 1 0 0)']) {
      assert.equal(api.resolveCssColor(bad), null, `expected null for ${JSON.stringify(bad)}`);
    }
  } finally {
    dom.window.close();
  }
});

test('themeFromTokens resolves oklch/display-p3 accents and walks text accents to >= 4.5:1 contrast', async () => {
  const { dom, w, api } = setupDom();
  try {
    const tokens = {
      $themes: [
        { name: 'Light', selectedTokenSets: { light: 'enabled' } },
        { name: 'Dark', selectedTokenSets: { dark: 'enabled' } },
      ],
      light: {
        color: {
          $type: 'color',
          // Medium green (~3.3:1 on white): passes 3:1 fill guard, must darken for 4.5:1 text.
          primary: { $value: 'oklch(0.62 0.14 155)' },
        },
      },
      dark: {
        color: {
          $type: 'color',
          // Deep blue (~3.4:1 on #030711): passes 3:1 fill guard, must lighten for 4.5:1 text.
          primary: { $value: 'color(display-p3 0.24 0.36 0.92)' },
        },
      },
    };
    await api.themeFromTokens(tokens, (f: string) => `/api/brand/font/${f}`);
    const root = w.document.documentElement.style;
    const fillLight = root.getPropertyValue('--pack-accent-light');
    const textLight = root.getPropertyValue('--pack-accent-text-light');
    const fillDark = root.getPropertyValue('--pack-accent-dark');
    const textDark = root.getPropertyValue('--pack-accent-text-dark');

    assert.match(fillLight, /^#[0-9a-f]{6}$/);
    assert.match(textLight, /^#[0-9a-f]{6}$/);
    assert.match(fillDark, /^#[0-9a-f]{6}$/);
    assert.match(textDark, /^#[0-9a-f]{6}$/);

    const white = { r: 255, g: 255, b: 255 };
    const darkPlane = { r: 3, g: 7, b: 17 };
    assert.ok(api.contrastRatio(api.resolveCssColor(fillLight), white) >= 3);
    assert.ok(api.contrastRatio(api.resolveCssColor(textLight), white) >= 4.5, 'light text accent clears 4.5:1');
    assert.notEqual(textLight, fillLight, 'sub-4.5 light fill is walked darker for text');

    assert.ok(api.contrastRatio(api.resolveCssColor(fillDark), darkPlane) >= 3);
    assert.ok(api.contrastRatio(api.resolveCssColor(textDark), darkPlane) >= 4.5, 'dark text accent clears 4.5:1');
    assert.notEqual(textDark, fillDark, 'sub-4.5 dark fill is walked lighter for text');

    // A high-contrast accent keeps its exact color for text.
    const highContrast = api.resolveCssColor('#0c322c');
    assert.deepEqual(api.walkAccentForText(highContrast, white, 4.5), highContrast);
  } finally {
    dom.window.close();
  }
});

test('console stylesheets harmonize radii, OS-dark checkbox contrast, dark muted floor, and status dots', () => {
  const themeCss = readFileSync(new URL('../console/theme.css', import.meta.url), 'utf8');
  const controlsCss = readFileSync(new URL('../console/shell-controls.css', import.meta.url), 'utf8');
  const stylesCss = readFileSync(new URL('../console/styles.css', import.meta.url), 'utf8');

  assert.match(controlsCss, /@media \(prefers-color-scheme: dark\)[\s\S]*:root:not\(\[data-theme="light"\]\)[\s\S]*--field-tick:[\s\S]*%230d131a/);
  assert.match(controlsCss, /\.field-input,\n\.field-select \{[\s\S]*border-radius: var\(--ui-radius-control\);/);
  assert.match(controlsCss, /--ui-color-text-accent: var\(--accent-text\);/);

  assert.match(themeCss, /--radius-sm: calc\(var\(--radius\) \* \.5\);/);
  assert.match(themeCss, /--radius-pill: calc\(var\(--radius\) \* 999\);/);
  assert.equal((themeCss.match(/--muted: hsl\(215 20% 76%\);/g) ?? []).length, 2, 'both OS-dark and explicit dark blocks use 76% muted');
  assert.match(themeCss, /SUSE-Italic\[wght\]\.woff2/);
  assert.match(themeCss, /SUSEMono-Italic\[wght\]\.woff2/);

  assert.doesNotMatch(stylesCss, /var\(--(?:ok|warn|danger)\b/);
  assert.match(stylesCss, /\.vchk\.ok \.vchk-dot \{ background: var\(--good\); \}/);
  assert.match(stylesCss, /\.vchk\.note \.vchk-dot \{ background: var\(--warning\); \}/);
  assert.match(stylesCss, /\.vchk\.bad \.vchk-dot \{ background: var\(--critical\); \}/);
  assert.match(stylesCss, /\.card \{[\s\S]*box-shadow: var\(--ui-edge-default\), var\(--ui-elevation-control\);/);
});
