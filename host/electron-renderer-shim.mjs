// `electron` for an editor's preload when it is bundled into a web page: the
// preload's contextBridge exposes onto window, and its ipcRenderer talks to the
// web host over one WebSocket (invoke = request/response, send = one-way,
// on = pushes from webContents.send on the host).
import { decode, encode } from './wire.mjs'
import { installPageLive } from './page-live.mjs'
import { createLink } from './ipc-link.mjs'

const params = new URLSearchParams(location.search)
// The editor's UI language for this page: the framing page passes its own (`lang=en|ko`, Process GPT
// Lite's English mode), so two people in different languages share one host. The editors ask for it
// through 'app:get-language', answered here; without the parameter the host's IEUM_LANG answers as before.
const pageLang = /^(en|ko)$/.test(params.get('lang') || '') ? params.get('lang') : null
// the host sits one level above the editor page (/office/<editor>/ → /office/);
// in the Vite dev setup the page is at / and this resolves to / as well
const hostBase = new URL('../', location.href)
const wsUrl = (() => {
  if (params.get('ipc')) return params.get('ipc')
  const url = new URL('__ipc', hostBase)
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
  url.searchParams.set('editor', typeof __IEUM_EDITOR__ === 'string' ? __IEUM_EDITOR__ : '')
  // `file` is the local-trial alias of `src`
  for (const [from, to] of [['src', 'src'], ['file', 'src'], ['name', 'name'], ['token', 'token'], ['readonly', 'readonly'], ['opening', 'opening']]) {
    if (params.get(from)) url.searchParams.set(to, params.get(from))
  }
  return url.href
})()

// the desktop app serves document bytes, media and fonts on custom schemes
// (genoffice-docx-media://…); the web host serves the same responders under __proto
const CUSTOM_SCHEME = /^(genoffice-[a-z-]+):\/\/(.*)$/
const protoBase = new URL('__proto/', hostBase).pathname
const toHttp = (url) => {
  const m = typeof url === 'string' && CUSTOM_SCHEME.exec(url)
  return m ? `${protoBase}${m[1]}/${m[2]}` : url
}

// the framing page (process-gpt) hears about the document: ready, saved, errors
const toParent = (type, detail) => {
  if (window.parent !== window) window.parent.postMessage({ source: 'ieum-office', type, ...detail }, '*')
}
const nativeFetch = window.fetch.bind(window)
window.fetch = (input, init) => nativeFetch(typeof input === 'string' ? toHttp(input) : input, init)
const NativeFontFace = window.FontFace
window.FontFace = function (family, source, descriptors) {
  const src = typeof source === 'string' ? source.replace(/genoffice-[a-z-]+:\/\/[^)'"\s]+/g, toHttp) : source
  return new NativeFontFace(family, src, descriptors)
}
const rewrite = (value) => {
  if (typeof value === 'string') return toHttp(value)
  if (Array.isArray(value)) return value.map(rewrite)
  if (value && typeof value === 'object' && !ArrayBuffer.isView(value) && !(value instanceof ArrayBuffer)) {
    for (const k of Object.keys(value)) value[k] = rewrite(value[k])
  }
  return value
}

let socket
let open
let link
const pending = new Map() // id -> { resolve, reject }
const subscribers = new Map() // channel -> Set<listener>
let nextId = 1

function connect() {
  socket = new WebSocket(wsUrl)
  // (a heartbeat keeps it from going idle; a frame for a closed socket is refused at once — host/ipc-link.mjs)
  link = createLink(socket)
  open = link.opened
  // (republish: this host sends the editor's last write up again when the page asks — host/documents.mjs)
  void open.then(() => toParent('ready', { editor: typeof __IEUM_EDITOR__ === 'string' ? __IEUM_EDITOR__ : '', republish: true }), () => {})
  socket.addEventListener('message', (message) => {
    const frame = JSON.parse(message.data)
    if (frame.t === 'reply') {
      const call = pending.get(frame.id)
      pending.delete(frame.id)
      if (!call) return
      if (frame.error) call.reject(new Error(frame.error))
      else call.resolve(rewrite(decode(frame.value)))
    } else if (frame.t === 'event') {
      const args = rewrite(decode(frame.args))
      if (frame.channel.startsWith('office:')) return toParent(frame.channel.slice('office:'.length), args[0])
      subscribers.get(frame.channel)?.forEach((fn) => fn({ sender: ipcRenderer }, ...args))
    }
  })
  socket.addEventListener('close', (event) => {
    for (const call of pending.values()) call.reject(new Error('web host disconnected'))
    pending.clear()
    // (the close code tells the page why: 1006 a connection cut, 1011 the host failed, 1001 the host going away)
    toParent('closed', { code: event.code })
  })
}
connect()

// resolves once sent; rejects when the connection is closed (never sent into a closed socket, where a request would wait for good)
function post(frame) {
  return link.send(frame)
}

// the framing page (process-gpt) sends the work item context for the editor's AI
window.addEventListener('message', (event) => {
  if (event.source !== window.parent || event.data?.source !== 'process-gpt') return
  if (event.data.type === 'context') void post({ t: 'context', context: event.data.context }).catch(() => {})
  // the editor's last write up again (its 저장 is off: it has nothing newer — an upload of it failed, or the page must see a save answered)
  else if (event.data.type === 'republish') void post({ t: 'republish' }).catch(() => {})
})

// One assistant: a framing page with its own (process-gpt's chat, which edits this open
// document through office_live_*) asks for `?assistant=parent`. Then the editor's AI dock stays
// hidden and its AI buttons — the 도우미 entry, its rail, the one-click presets — ask the page
// instead: { type: 'assistant', label, prompt?, selection? }. prompt is null for "open the assistant".
// The 워드 editor's 「AI 수정 요청」 on a selection stays hidden too: the page's chat carries the selection.
const PRESET_PROMPTS = [
  [/요약/, (sel) => (sel ? '선택한 내용을 요약해 주세요' : '이 문서의 주요 내용과 핵심 사항을 요약해 주세요')],
  [/다듬/, (sel) => (sel ? '선택한 내용을 다듬어 더 명확하고 매끄럽게 만들어 주세요' : '문서 전체를 다듬어 더 명확하고 매끄럽게 만들어 주세요')],
  [/서식\s*정리/, () => '문서 전체 서식을 정리해 주세요(제목 수준, 목록 형식 통일, 불필요한 굵게·기울임 제거). 본문 글은 바꾸지 마세요'],
  [/분석/, () => '이 시트의 데이터를 분석하고 주요 발견 사항, 추세, 이상값을 요약해 주세요'],
  [/검사/, () => '이 시트의 문제(수식 오류, 형식 혼용, 합계 불일치)를 검사하고 수정 방안을 알려 주세요'],
  [/핵심/, () => '이 문서의 핵심 내용을 뽑아 주세요'],
]
const AI_ENTRY = '.ai-entry, .ai-rail, .expand-copilot, .copilot-badge, .stage-ai-btn'
function useParentAssistant() {
  const style = document.createElement('style')
  style.id = 'ieum-parent-assistant'
  // the sheets editor lays its AI panel out as the first column of .sheet-body's grid: one column without it
  style.textContent =
    '.ai-dock, .copilot, .ai-panel-resizer, .expand-copilot { display: none !important; }' +
    // the 워드 editor's floating 「AI 수정 요청」 on a selection (and its popover) ran the hidden dock's AI: the
    // selection goes to the page's chat instead (page-live.mjs 'selection'), so the request is made there
    ' .ai-ask-trigger, .ai-ask-pop { display: none !important; }' +
    // the editor's bridge takes a live edit as accepted at once and clears its yellow 「AI changed」 mark — on top-level blocks
    // only, so a paragraph inside a table cell kept it for good (production 11-25: one cell of 회의록_템플릿.docx stayed yellow).
    // The page's chat says what changed; no mark here (upstream fix: patches/ieumoffice-clear-nested-ai-marks.patch)
    ' .doc-page .ai-changed { background: none !important; box-shadow: none !important; }' +
    ' .sheet-body { grid-template-columns: minmax(0, 1fr) !important; } .sheet-body > .sheet-main { margin-left: 0 !important; }'
  ;(document.head || document.documentElement).appendChild(style)
  window.addEventListener(
    'click',
    (e) => {
      const button = e.target instanceof Element ? e.target.closest(AI_ENTRY) : null
      if (!button || button.disabled) return
      e.preventDefault()
      e.stopImmediatePropagation()
      const label = (button.textContent || button.getAttribute('data-tip') || button.title || '').replace(/\s+/g, ' ').trim()
      const selection = String(window.getSelection?.() || '').trim().slice(0, 2000)
      const preset = /도우미|assistant/i.test(label) || button.matches('.ai-rail, .expand-copilot, .copilot-badge') ? null : PRESET_PROMPTS.find(([re]) => re.test(label))
      const prompt = preset ? preset[1](selection) : /도우미|assistant/i.test(label) || !label ? null : `${label.replace(/^AI\s*/, '')} — 이 문서에 해 주세요`
      toParent('assistant', { label, prompt, selection })
    },
    true,
  )
}
if (params.get('assistant') === 'parent' && window.parent !== window) useParentAssistant()

// The text editor (a .txt · .json in apps/markdown, CodeMirror) paints the line under the caret in an opaque colour above its selection,
// which it draws behind the text: a selection on that line — Shift+→, Shift+End — was made (typing replaced it) but could not be seen
// (Process GPT Lite, 2026-11-27). The line's colour is made see-through, in either theme; the fork's own fix is
// patches/ieumoffice-plain-text-selection.patch.
{
  const style = document.createElement('style')
  style.id = 'ieum-text-selection'
  style.textContent = '.cm-editor .cm-line.cm-activeLine { background-color: rgba(127, 127, 127, .08) !important; }'
  ;(document.head || document.documentElement).appendChild(style)
}

// The desktop app takes some shortcuts in the main process (before-input-event: the HWP
// editor's Ctrl/⌘+S and +P, which its inner iframe would otherwise swallow). Forward
// them, from this page and from same-origin frames inside it. The server's platform
// is not the user's, so either modifier counts as both.
const SHORTCUT_CODES = new Set(['KeyS', 'KeyP'])
const forwardShortcuts = (win) => {
  win.addEventListener(
    'keydown',
    (e) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.repeat || !SHORTCUT_CODES.has(e.code)) return
      if (e.code === 'KeyS') e.preventDefault() // never the browser's "save page"
      const input = { type: 'keyDown', code: e.code, key: e.key, shift: e.shiftKey, control: true, meta: true, alt: false, isAutoRepeat: false }
      void post({ t: 'input', input }).catch(() => {})
    },
    true,
  )
}
forwardShortcuts(window)
const watchFrame = (frame) => {
  const attach = () => {
    try {
      if (frame.contentWindow && !frame.contentWindow.__ieumKeys) {
        frame.contentWindow.__ieumKeys = true
        forwardShortcuts(frame.contentWindow)
      }
    } catch {
      // another origin: nothing to forward
    }
  }
  frame.addEventListener('load', attach)
  attach()
}
new MutationObserver((records) => {
  for (const r of records) for (const n of r.addedNodes) if (n.tagName === 'IFRAME') watchFrame(n)
}).observe(document.documentElement, { childList: true, subtree: true })

export const ipcRenderer = {
  invoke(channel, ...args) {
    if (pageLang && channel === 'app:get-language') return Promise.resolve(pageLang)
    const id = nextId++
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject })
      // (the connection gone: the caller hears it now — the editor's save says it failed instead of 「저장 중…」 for good)
      post({ t: 'invoke', id, channel, args: encode(args) }).catch((err) => { if (pending.delete(id)) reject(err) })
    })
  },
  send(channel, ...args) {
    void post({ t: 'send', channel, args: encode(args) }).catch(() => {})
  },
  // a page cannot block on a socket; the few sync calls are fire-and-forget here
  sendSync(channel, ...args) {
    ipcRenderer.send(channel, ...args)
    return undefined
  },
  on(channel, listener) {
    if (!subscribers.has(channel)) subscribers.set(channel, new Set())
    subscribers.get(channel).add(listener)
    return ipcRenderer
  },
  once(channel, listener) {
    const wrapped = (...args) => {
      ipcRenderer.removeListener(channel, wrapped)
      listener(...args)
    }
    return ipcRenderer.on(channel, wrapped)
  },
  removeListener(channel, listener) {
    subscribers.get(channel)?.delete(listener)
    return ipcRenderer
  },
  removeAllListeners(channel) {
    subscribers.delete(channel)
    return ipcRenderer
  },
}

// click-to-mention, the 한글 live session and picture round trips (page-live.mjs)
installPageLive({
  editor: typeof __IEUM_EDITOR__ === 'string' ? __IEUM_EDITOR__ : '',
  ipcRenderer,
  toParent,
  assistantParent: params.get('assistant') === 'parent' && window.parent !== window,
  pageLang,
})

export const contextBridge = {
  exposeInMainWorld(key, api) {
    window[key] = api
  },
}

export const webUtils = { getPathForFile: () => '' }

export default { ipcRenderer, contextBridge, webUtils }
