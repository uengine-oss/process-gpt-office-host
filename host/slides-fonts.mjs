// The slides layout runs on the host; the canvas lives in the browser. Keep both
// on the same font bytes. Adapt the pinned desktop module only in the Node build,
// leaving its embedded-font priority and private-face IPC/redraw path intact.
import { readFile } from 'node:fs/promises'

export function adaptSlidesFonts(source) {
  const replace = (marker, replacement) => {
    if (source.split(marker).length !== 2) throw new Error(`slides-fonts: check fonts.ts near ${marker}`)
    source = source.replace(marker, replacement)
  }

  // npm packages stay external in the Node ESM bundle. This CommonJS
  // module exposes parse on the default export, not its namespace.
  replace("import * as opentype from 'opentype.js'", "import opentype from 'opentype.js'")

  // app.getAppPath() is the host cwd, not <fork>/apps/slides. office-host.mjs
  // resolves the actual checkout once, including the slim runtime image.
  replace('return templateFontDir?.() ?? null', `return process.env.IEUM_FORK_ROOT
      ? join(process.env.IEUM_FORK_ROOT, 'packages/ui/template-fonts')
      : templateFontDir?.() ?? null`)

  // esbuild emits the bundled Carlito files beside the bundle. The import
  // strings are relative URLs including ?asset; fs needs absolute file paths.
  replace('this.index.set(norm(name), path)', "this.index.set(norm(name), join(__dirname, basename(path).split('?')[0]))")

  // Gmarket Sans often arrives without an East Asian language tag (or
  // split into Latin-only words). Keep those words on the same Korean face.
  // Try these OFL faces only after the requested font, embeds and aliases.
  replace('if (!script) return SUBSTITUTES[classifyFamily(family)]', `if (/^gmarketsans(?:ttf|otf)?(?:light|medium|bold|regular)?$/.test(norm(family))) return ['Pretendard']
  if (!script) return SUBSTITUTES[classifyFamily(family)]`)
  replace("['Batang', 'Malgun Gothic']", "['Batang', 'Malgun Gothic', 'Noto Serif KR']")
  replace("['Malgun Gothic', 'Gulim']", "['Malgun Gothic', 'Gulim', 'Pretendard']")
  return source
}

export function slidesFonts() {
  return {
    name: 'slides-fonts',
    setup(build) {
      build.onLoad({ filter: /[\\/]apps[\\/]slides[\\/]src[\\/]main[\\/]fonts\.ts$/ }, async ({ path }) => ({
        contents: adaptSlidesFonts(await readFile(path, 'utf8')),
        loader: 'ts',
      }))
    },
  }
}
