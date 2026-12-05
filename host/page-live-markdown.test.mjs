// The 마크다운 editor's half of the live session (page-live.mjs): what the page tells of a selection (markdownSelection — the chip a
// framing page shows and the place its agent edits), and the check before an index-addressed batch lands while a person is typing
// (blockPrints · opBlocks · staleBlock). Built on the editor's own ProseMirror packages (the fork's node_modules), with nodes named
// as the markdown editor names them (tiptap StarterKit + its tables).
// 2026-12-05 recording: two items of a .md's 「5. 참고 자료」 list selected, 「이 부분도 링크를 걸어줘」 — no chip, and the agent
// took 「이 부분」 for the table it had just made.
//   node --test host/page-live-markdown.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { Schema } from '@tiptap/pm/model'
import { EditorState, TextSelection } from '@tiptap/pm/state'
import { markdownSelection, blockPrints, opBlocks, staleBlock, rangeText, sheetsSelection, SELECTION_EDITORS, MENTION_EDITORS } from './page-live.mjs'

const schema = new Schema({
  nodes: {
    doc: { content: 'block+' },
    text: { group: 'inline' },
    paragraph: { group: 'block', content: 'inline*' },
    heading: { group: 'block', content: 'inline*', attrs: { level: { default: 1 } } },
    bulletList: { group: 'block', content: 'listItem+' },
    orderedList: { group: 'block', content: 'listItem+' },
    listItem: { content: 'paragraph block*' },
    table: { group: 'block', content: 'tableRow+', tableRole: 'table', isolating: true },
    tableRow: { content: 'tableCell+', tableRole: 'row' },
    tableCell: { content: 'paragraph+', tableRole: 'cell', isolating: true, attrs: { colspan: { default: 1 }, rowspan: { default: 1 }, colwidth: { default: null } } },
  },
  marks: { redaction: { attrs: { label: { default: 'private' } } } },
})
const p = (t) => schema.node('paragraph', null, t ? [schema.text(t)] : [])
const h = (level, t) => schema.node('heading', { level }, [schema.text(t)])
const li = (t) => schema.node('listItem', null, [p(t)])
const cell = (t) => schema.node('tableCell', null, [p(t)])
const row = (...ts) => schema.node('tableRow', null, ts.map(cell))

// a syllabus as the recording had it: a heading, a table, a heading and a reference list
const doc = schema.node('doc', null, [
  h(1, '강의 계획서'), // 0
  p('이 강의는 열 주 동안 진행한다.'), // 1
  h(2, '4. 장비 구분'), // 2
  schema.node('table', null, [row('구분', '장비'), row('실습', '노트북'), row('발표', '프로젝터')]), // 3
  h(2, '5. 참고 자료'), // 4
  schema.node('bulletList', null, [li('공식 문서 안내서'), li('온라인 강의 A'), li('온라인 강의 B')]), // 5
  p('끝.'), // 6
])
const editorWith = (selection) => ({ state: EditorState.create({ doc, selection }) })
const posOf = (text) => { let at = -1; doc.descendants((n, pos) => { if (at < 0 && n.isText && n.text.includes(text)) at = pos + n.text.indexOf(text) }); return at }
const select = (a, b) => editorWith(TextSelection.create(doc, a, b))

test('the editors that tell their selection and take a click to mention include 마크다운', () => {
  assert.ok(SELECTION_EDITORS.includes('markdown') && SELECTION_EDITORS.includes('sheets') && SELECTION_EDITORS.includes('docs'))
  assert.ok(MENTION_EDITORS.includes('markdown'))
})

test('markdownSelection: the last two items of the reference list → 「5. 참고 자료 · 목록 2항목」, block 5', () => {
  const from = posOf('온라인 강의 A')
  const to = posOf('온라인 강의 B') + '온라인 강의 B'.length
  const s = markdownSelection(select(from, to))
  assert.equal(s.editor, 'markdown')
  assert.equal(s.kind, 'list')
  assert.equal(s.heading, '5. 참고 자료')
  assert.equal(s.label, '5. 참고 자료 · 목록 2항목')
  assert.equal(s.text, '온라인 강의 A 온라인 강의 B')
  assert.deepEqual([s.blockIndex, s.blockEnd, s.from, s.to], [5, 5, from, to])
})

test('markdownSelection: words in a table → 표 1 · its rows and columns (as the table ops count them, from 1 in the label)', () => {
  const from = posOf('노트북')
  const s = markdownSelection(select(from, from + 3))
  assert.equal(s.kind, 'table')
  assert.equal(s.table, 1)
  assert.deepEqual(s.range, { row: 1, col: 1, rowEnd: 1, colEnd: 1 })
  assert.equal(s.label, '4. 장비 구분 · 표 1 · 2행 2열')
  assert.equal(s.blockIndex, 3)
})

test('markdownSelection: words of a paragraph, of a heading itself, across blocks; nothing selected', () => {
  const one = markdownSelection(select(posOf('열 주'), posOf('열 주') + 3))
  assert.deepEqual([one.kind, one.label, one.text, one.blockIndex], ['text', '강의 계획서 · 문단', '열 주', 1])
  // a heading selected on its own is not its own place: the heading above it is
  const head = markdownSelection(select(posOf('참고 자료'), posOf('참고 자료') + 5))
  assert.deepEqual([head.kind, head.label, head.blockIndex], ['heading', '4. 장비 구분 · 제목', 4])
  // from the heading into the list: the heading is the place (blocks 4–5)
  const both = markdownSelection(select(posOf('5. 참고'), posOf('공식 문서') + 2))
  assert.deepEqual([both.label, both.blockIndex, both.blockEnd], ['5. 참고 자료 · 블록 2개', 4, 5])
  assert.equal(markdownSelection(select(posOf('끝'), posOf('끝'))), null)
  assert.equal(markdownSelection(null), null)
})

test('markdownSelection: a selection ending at the very start of the next block does not reach into it', () => {
  // triple-click a paragraph: the selection ends at the start of the next block
  const start = posOf('이 강의는')
  const nextStart = posOf('4. 장비') // inside block 2 (heading), offset 0
  const s = markdownSelection(select(start, nextStart))
  assert.deepEqual([s.blockIndex, s.blockEnd], [1, 1])
})

test('blockPrints: each top-level block as its kind and its words', () => {
  const prints = blockPrints(doc)
  assert.equal(prints.length, 7)
  assert.equal(prints[4], 'heading|5. 참고 자료')
  assert.equal(prints[5], 'bulletList|공식 문서 안내서온라인 강의 A온라인 강의 B')
  // what the editor's own AI may see: a text function in its place (withheld words stay markers)
  assert.equal(blockPrints(doc, (n) => n.type.name)[0], 'heading|heading')
})

test('opBlocks: the blocks an op addresses by number (its target range and a numeric anchor); find-addressed ops none', () => {
  assert.deepEqual(opBlocks({ op: 'replaceBlocks', target: { start: 5, end: 6 }, markdown: '-' }), [5, 6])
  assert.deepEqual(opBlocks({ op: 'setLink', target: { start: 5, end: 5 }, find: '온라인 강의 A', href: 'https://example.com/a' }), [5])
  assert.deepEqual(opBlocks({ op: 'insertContent', after: 3, markdown: 'x' }), [3])
  assert.deepEqual(opBlocks({ op: 'insertContent', after: 'end', markdown: 'x' }), [])
  assert.deepEqual(opBlocks({ op: 'replaceText', find: 'a', replace: 'b' }), [])
})

test('staleBlock: a batch lands when the blocks it names are what the agent read; refused when the person changed one of them', () => {
  const seen = blockPrints(doc)
  const ops = [{ op: 'setLink', target: { start: 5, end: 5 }, find: '온라인 강의 A', href: 'https://example.com/a' }]
  // the person typed in another block (block 1): the batch still lands
  const typedElsewhere = [...seen]
  typedElsewhere[1] = 'paragraph|이 강의는 열두 주 동안 진행한다.'
  assert.equal(staleBlock(ops, seen, typedElsewhere), null)
  // the person changed the list itself: refused with what was there and what is there now
  const typedThere = [...seen]
  typedThere[5] = 'bulletList|공식 문서 안내서온라인 강의 C'
  assert.deepEqual(staleBlock(ops, seen, typedThere), { index: 5, was: seen[5], now: typedThere[5] })
  // the person inserted a paragraph above: block 5 is no longer the list — refused, not written into the wrong block
  const shifted = [...seen.slice(0, 2), 'paragraph|새 문단', ...seen.slice(2)]
  assert.equal(staleBlock(ops, seen, shifted).index, 5)
  // nothing read yet: no check here (the bridge asks for a read first)
  assert.equal(staleBlock(ops, null, seen), null)
})

test('rangeText: a sheet range\'s values row by row, empty cells left out', () => {
  assert.equal(rangeText([['구분', '1월'], ['매출', 120], [null, '']]), '구분 1월 / 매출 120')
  assert.equal(rangeText(undefined), '')
  assert.equal(rangeText([['a'.repeat(30)]], 10), 'aaaaaaaaaa')
})

test('markdownSelection: words withheld from AI go through the editor\'s own redacting reader; other selections are the document\'s words', () => {
  const seen = []
  globalThis.__ieumMarkdownAgent = { redactTextBetween: (json, from, to) => { seen.push([from, to]); return '[private]' } }
  try {
    // no withheld span: the document's words (two list items parted by a space — the reader would run them together)
    const from = posOf('온라인 강의 A')
    const to = posOf('온라인 강의 B') + '온라인 강의 B'.length
    assert.equal(markdownSelection(select(from, to)).text, '온라인 강의 A 온라인 강의 B')
    assert.deepEqual(seen, [])
    // a withheld span inside: the editor's reader (a marker, never the words)
    const secret = schema.node('doc', null, [p('연락처'), schema.node('paragraph', null, [schema.text('010-0000-0000', [schema.marks.redaction.create()])])])
    const st = EditorState.create({ doc: secret, selection: TextSelection.create(secret, 1, secret.content.size - 1) })
    const s = markdownSelection({ state: st, getJSON: () => secret.toJSON() })
    assert.equal(s.text, '[private]')
    assert.equal(seen.length, 1)
  } finally { delete globalThis.__ieumMarkdownAgent }
})

test('sheetsSelection: the range, its sheet and values from the editor\'s Univer API — a whole column is read only as far as its first rows', () => {
  const asked = []
  const rangeOf = (a1, g, values) => ({ getA1Notation: () => a1, getRange: () => g, getValues: () => { asked.push(a1); return values } })
  let active = rangeOf('B2:C3', { startRow: 1, endRow: 2, startColumn: 1, endColumn: 2 }, [[120, 130], [80, 90]])
  const ws = { getSheetName: () => '1월', getActiveRange: () => active, getRange: (r, c, nr, nc) => rangeOf(`head ${r},${c} ${nr}x${nc}`, { startRow: r, endRow: r + nr - 1, startColumn: c, endColumn: c + nc - 1 }, [['매출', 120]]) }
  globalThis.window = { __ieumSheetsUniver: () => ({ getActiveWorkbook: () => ({ getActiveSheet: () => ws }) }) }
  try {
    assert.deepEqual(sheetsSelection(), { editor: 'sheets', kind: 'range', cells: 'B2:C3', sheet: '1월', text: '120 130 / 80 90', label: '1월!B2:C3' })
    // a whole column (a million rows): its values are read from its first rows only
    active = rangeOf('A:A', { startRow: 0, endRow: 1048575, startColumn: 0, endColumn: 0 }, null)
    const col = sheetsSelection()
    assert.equal(col.cells, 'A:A')
    assert.equal(col.text, '매출 120')
    assert.ok(!asked.includes('A:A'))
    assert.ok(asked.includes('head 0,0 40x1'))
  } finally { delete globalThis.window }
})
