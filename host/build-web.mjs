// Builds each editor's renderer from the fork with that editor's own
// vite.renderer.config.ts into dist/web/<editor>, with relative asset paths so the
// pages work under any prefix (the host serves them at /office/<editor>/).
//   EDITORS=docs,sheets node build-web.mjs      (default: all eight)
import { createRequire } from 'node:module'
import { dirname, isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { viteBrand } from './brand.mjs'
import { findForkRoot } from './fork-root.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const fork = findForkRoot(resolve(here, '..'))
const out = resolve(here, '../dist/web')
const ALL = ['docs', 'sheets', 'slides', 'pdf', 'markdown', 'html', 'mindmap', 'hwp']
const editors = process.env.EDITORS ? process.env.EDITORS.split(',') : ALL

// The 한글 editor (@rhwp/editor) lives in the app's React state; the host page's live tools and
// click-to-mention (electron-renderer-shim.mjs) need the same object. Every editor createEditor()
// makes is also announced on the window ('ieum-rhwp-editor'). The fork's source is untouched.
function exposeRhwpEditor() {
  return {
    name: 'ieum-expose-rhwp-editor',
    transform(code, id) {
      if (!/[\\/]@rhwp[\\/]editor[\\/]index\.js$/.test(id)) return null
      const marker = 'export async function createEditor('
      if (!code.includes(marker)) throw new Error('expose-rhwp-editor: @rhwp/editor createEditor changed')
      return code.replace(marker, 'async function __ieumCreateEditor(') +
        `\nexport async function createEditor(...args) {
  const editor = await __ieumCreateEditor(...args)
  try { (globalThis.__ieumRhwpEditors ||= []).push(editor); globalThis.dispatchEvent(new CustomEvent('ieum-rhwp-editor', { detail: editor })) } catch {}
  return editor
}\n`
    },
  }
}

// The 마크다운 editor's own agent tools (apps/markdown ai/tools.ts: the numbered block outline, the blocks as markdown,
// its op catalogue and runner — what its built-in AI panel uses) are handed to the page as window.__ieumMarkdownAgent, so
// the host's live session (page-live.mjs markdownLiveBridge) edits an open .md with the same operations, in front of the
// person, with the editor's own undo and AI-change wash. The fork's source is untouched.
// (modelTextOf · redactTextBetween: the words the person withheld from AI 「AI 에게 숨기기」 stay hidden in what the page tells, too)
const MARKDOWN_AGENT = ['buildDocContext', 'executeTool', 'runOps', 'validateOps', 'buildOpsGuide', 'blockIndexRange', 'modelTextOf', 'redactTextBetween']
function exposeMarkdownAgent() {
  return {
    name: 'ieum-expose-markdown-agent',
    transform(code, id) {
      if (!/[\\/]apps[\\/]markdown[\\/]src[\\/]renderer[\\/]ai[\\/]tools\.ts$/.test(id)) return null
      for (const name of MARKDOWN_AGENT) {
        if (!new RegExp(`\\b${name}\\b`).test(code)) throw new Error(`expose-markdown-agent: ${name} is gone from apps/markdown ai/tools.ts`)
      }
      return `${code}\ntry { globalThis.__ieumMarkdownAgent = { ${MARKDOWN_AGENT.join(', ')} } } catch {}\n`
    },
  }
}

// The 엑셀 editor's Univer API (its Facade — the active workbook, sheet and range) is handed to the page as
// window.__ieumSheetsUniver() — the current runtime's, read when asked — so the page tells what range the person selected and
// its values (page-live.mjs sheetsSelection) without the editor's dev-only e2e hook (__genofficeDebugHooks). The fork's source
// is untouched.
function exposeSheetsUniver() {
  return {
    name: 'ieum-expose-sheets-univer',
    enforce: 'pre',
    transform(code, id) {
      if (!/[\\/]apps[\\/]sheets[\\/]src[\\/]renderer[\\/]App\.tsx$/.test(id)) return null
      const marker = /const univerRef = useRef(?:<[^>\n]*>)?\(null\);?\r?\n/
      if (!marker.test(code)) throw new Error('expose-sheets-univer: apps/sheets App.tsx univerRef changed')
      return code.replace(marker, (m) => `${m}  try { globalThis.__ieumSheetsUniver = () => univerRef.current?.univerAPI ?? null } catch {}\n`)
    },
  }
}

for (const editor of editors) {
  const appDir = resolve(fork, 'apps', editor)
  const require = createRequire(resolve(appDir, 'package.json'))
  const { build, loadConfigFromFile, mergeConfig } = await import(require.resolve('vite'))
  const { config } = await loadConfigFromFile(
    { command: 'build', mode: 'production' },
    resolve(appDir, 'vite.renderer.config.ts'),
  )
  config.root = isAbsolute(config.root ?? '') ? config.root : resolve(appDir, config.root ?? 'src/renderer')
  delete config.server
  const started = Date.now()
  await build(
    mergeConfig(config, {
      configFile: false,
      base: './',
      logLevel: 'warn',
      build: { outDir: resolve(out, editor), emptyOutDir: true, reportCompressedSize: false },
      plugins: [viteBrand(), exposeRhwpEditor(), exposeMarkdownAgent(), exposeSheetsUniver()],
    }),
  )
  console.log(`built ${editor} in ${((Date.now() - started) / 1000).toFixed(1)}s`)
}
