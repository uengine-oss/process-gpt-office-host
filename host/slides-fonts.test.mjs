// Run with the IeumOffice submodule and its npm workspace installed.
// Exercise the actual font resolver as an ESM bundle, not a mock font map.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { findForkRoot } from './fork-root.mjs'
import { slidesFonts } from './slides-fonts.mjs'

test('web slides measure Korean runs with the private faces delivered to the canvas', async (t) => {
  const here = dirname(fileURLToPath(import.meta.url))
  const fork = findForkRoot(resolve(here, '..'))
  const dir = await mkdtemp(resolve(here, '.slides-test-'))
  const previous = process.env.IEUM_FORK_ROOT
  t.after(async () => {
    if (previous === undefined) delete process.env.IEUM_FORK_ROOT
    else process.env.IEUM_FORK_ROOT = previous
    await rm(dir, { recursive: true, force: true })
  })
  process.env.IEUM_FORK_ROOT = fork
  const outfile = resolve(dir, 'metrics.mjs')
  await build({
    entryPoints: [resolve(fork, 'apps/slides/src/main/fonts.ts')],
    bundle: true, outfile, platform: 'node', format: 'esm',
    // Match host/build.mjs, and exercise the container fallback even on macOS.
    external: ['opentype.js'],
    define: { 'process.platform': '"linux"' },
    banner: { js: "import { createRequire } from 'node:module'; import { fileURLToPath } from 'node:url'; const require = createRequire(import.meta.url); const __dirname = fileURLToPath(new URL('.', import.meta.url))" },
    loader: { '.ttf': 'file', '.wasm': 'file' },
    plugins: [slidesFonts()],
  })
  const fonts = await import(pathToFileURL(outfile))
  const metrics = fonts.createSystemFontMetrics()
  const style = { fontFamily: 'Gmarket Sans', fontSizePx: 48, bold: true, italic: false }
  assert.equal(metrics.displayFamily(style, 'AX'), 'Pretendard')
  assert.equal(metrics.displayFamily({ ...style, latinOnly: true }, 'School'), 'Pretendard')
  assert.equal(metrics.displayFamily({ ...style, substScript: 'ko' }, '이론'), 'Pretendard')
  assert.equal(metrics.displayFamily({ ...style, fontFamily: 'Gmarket Sans TTF Bold' }, 'Day'), 'Pretendard')
  assert.equal(metrics.displayFamily({ ...style, fontFamily: '바탕', substScript: 'ko' }, '한글'), 'Noto Serif KR')
  assert.equal(metrics.substituted(style), true)
  const regular = { ...style, fontFamily: 'Pretendard', bold: false }
  assert.equal(metrics.substituted(regular), false)
  assert.ok(Math.abs(metrics.measure('AX', style) - 67.36) < 0.1)
  assert.ok(Math.abs(metrics.measure('AX', regular) - 60.38) < 0.1)
  for (const bold of [true, false]) {
    const face = fonts.listPrivateFontFaces().find(f => f.family === 'Pretendard' && f.bold === bold)
    assert.ok(face)
    assert.ok(fonts.getPrivateFontData(face.id)?.byteLength > 0)
  }
  const calibri = { ...regular, fontFamily: 'Calibri' }
  assert.equal(metrics.displayFamily(calibri, 'Day'), 'Carlito GO')
  assert.equal(metrics.displayFamily({ ...calibri, substScript: 'ko' }, '과정'), 'Pretendard')
})
