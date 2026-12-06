// SPDX-License-Identifier: MPL-2.0
/** One console source tree; builds minified, code-split ESM + CSS into
 *  console/dist/ with precompressed .br/.gz siblings and stamps one shared
 *  revision URL in console/index.html. The revision algorithm lives in
 *  server/src/lib/console-revision.ts, which the server also uses before it
 *  calls an entry immutable. */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, brotliDecompressSync, constants, gunzipSync, gzipSync } from 'node:zlib';
import { consoleAssetPlan as planOf } from '../server/src/lib/console-revision.ts';

export const CONSOLE_DIR = fileURLToPath(new URL('../console/', import.meta.url));

function loadEsbuild(): typeof import('esbuild') | null {
  try {
    return createRequire(import.meta.url)('esbuild') as typeof import('esbuild');
  } catch {
    return null;
  }
}

function renderBundle(dir: string): Map<string, Buffer> {
  const esbuild = loadEsbuild();
  if (!esbuild) throw new Error('esbuild is required to bundle console assets');
  const distDir = join(dir, 'dist');
  const outputs = new Map<string, Buffer>();
  const js = esbuild.buildSync({
    // Paths are given from the console directory, so chunk names do not change
    // with where the directory sits (a packaged copy must check the same).
    absWorkingDir: resolve(dir),
    entryPoints: ['app.js'],
    bundle: true,
    splitting: true,
    minify: true,
    format: 'esm',
    target: ['es2022'],
    outdir: 'dist',
    entryNames: '[name]',
    chunkNames: '[name]-[hash]',
    write: false,
    logLevel: 'warning',
  });
  for (const out of js.outputFiles ?? []) {
    outputs.set(basename(out.path), Buffer.from(out.contents));
  }
  const css = esbuild.buildSync({
    absWorkingDir: resolve(dir),
    entryPoints: ['styles.css'],
    bundle: true,
    minify: true,
    external: ['/admin/*', '*.woff2', '*.woff', '*.ttf', '*.png', '*.svg', '*.ico'],
    outfile: 'dist/styles.css',
    write: false,
    logLevel: 'warning',
  });
  for (const out of css.outputFiles ?? []) {
    outputs.set(basename(out.path), Buffer.from(out.contents));
  }
  for (const [name, raw] of [...outputs.entries()]) {
    if (raw.length <= 1024 || (!name.endsWith('.js') && !name.endsWith('.css'))) continue;
    const br = brotliCompressSync(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 6 } });
    if (br.length < raw.length) outputs.set(`${name}.br`, br);
    const gz = gzipSync(raw, { level: 9 });
    if (gz.length < raw.length) outputs.set(`${name}.gz`, gz);
  }
  return outputs;
}

function shouldBundle(dir: string, explicit?: boolean): boolean {
  if (explicit !== undefined) return explicit;
  if (existsSync(join(dir, 'dist'))) return true;
  return resolve(dir) === resolve(CONSOLE_DIR) && loadEsbuild() !== null;
}

export function consoleAssetPlan(dir = CONSOLE_DIR): { revision: string; html: string; files: string[] } {
  return planOf(dir);
}

export function checkConsoleAssets(dir = CONSOLE_DIR): string {
  const plan = consoleAssetPlan(dir);
  if (readFileSync(join(dir, 'index.html'), 'utf8') !== plan.html) {
    throw new Error('Console asset revision is stale; run pnpm console:build and commit console/index.html');
  }
  if (existsSync(join(dir, 'dist')) && loadEsbuild()) {
    const expected = renderBundle(dir);
    const actualNames = readdirSync(join(dir, 'dist')).sort();
    const expectedNames = [...expected.keys()].sort();
    if (actualNames.join('|') !== expectedNames.join('|')) {
      throw new Error('Console dist bundle is stale; run pnpm console:build and commit console/dist');
    }
    // A compressed copy is compared by what it expands to: zlib's output for
    // the same input and level differs between processor architectures.
    const expand = (name: string, bytes: Buffer): Buffer =>
      name.endsWith('.gz') ? gunzipSync(bytes) : name.endsWith('.br') ? brotliDecompressSync(bytes) : bytes;
    for (const [name, content] of expected) {
      if (!expand(name, readFileSync(join(dir, 'dist', name))).equals(expand(name, content))) {
        throw new Error(`Console dist bundle is stale (${name}); run pnpm console:build and commit console/dist`);
      }
    }
  }
  return plan.revision;
}

export function buildConsoleAssets(dir = CONSOLE_DIR, options?: { bundle?: boolean }): string {
  // An image build installs production packages only, so esbuild is absent there. The
  // committed bundle is the one to ship: check that index.html states its revision and
  // leave the files alone. CI's test job rebuilds the bundle and fails on any difference.
  if (options?.bundle === undefined && existsSync(join(dir, 'dist')) && !loadEsbuild()) return checkConsoleAssets(dir);
  if (shouldBundle(dir, options?.bundle)) {
    const outputs = renderBundle(dir);
    const distDir = join(dir, 'dist');
    rmSync(distDir, { recursive: true, force: true });
    mkdirSync(distDir, { recursive: true });
    for (const [name, content] of outputs) {
      writeFileSync(join(distDir, name), content);
    }
  }
  const plan = consoleAssetPlan(dir);
  if (readFileSync(join(dir, 'index.html'), 'utf8') !== plan.html) writeFileSync(join(dir, 'index.html'), plan.html);
  return plan.revision;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.slice(2).some(arg => arg !== '--check')) throw new Error('Usage: node scripts/console-assets.ts [--check]');
  const revision = process.argv.includes('--check') ? checkConsoleAssets() : buildConsoleAssets();
  console.log(`PASS console asset revision ${revision}`);
}
