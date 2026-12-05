# process-gpt-office-host — 이음오피스 편집기를 Process GPT에 붙이는 문서 편집 백엔드

이음오피스(IeumOffice, jinyoung/openoffice)의 편집기 8개를 **포크의 소스를 한 줄도 고치지 않고** 브라우저에서 띄우는 서비스(office-host)와, 이것을 Process GPT 화면과 에이전트에 붙인 변경을 적는다. AI는 사내 LLM 서버의 `frentis-ai-model`을 쓴다.

Process GPT 저장소에서는 `services/office-host` 서브모듈이다. 포크는 이 저장소의 `ieumoffice/` 서브모듈로 들어 있다(시험한 커밋에 고정). 포크를 옆 폴더(`../ieumoffice`)에 따로 받아 두어도 되고, `IEUM_FORK_ROOT`로 위치를 줄 수도 있다(`host/fork-root.mjs`).

## 1. 방식

- 이음오피스의 편집기 화면(React + Vite)은 Electron 없이 브라우저에서 그대로 돈다. Electron에 묶인 것은 preload 다리와 뒷단(main) 코드뿐이다.
- 이 둘을 바꾸지 않고, 둘 사이의 `electron` 모듈만 바꿔 끼운다.
  - 브라우저 쪽에서는 preload의 `ipcRenderer`가 WebSocket으로 간다.
  - 서버 쪽에서는 뒷단 코드를 Node에서 돌리고, `ipcMain`을 WebSocket으로 받는다.
  - 데스크톱 앱의 사용자 정의 스킴(`genoffice-*://`)은 HTTP 경로 `/office/__proto/...`로 내준다.
- 그래서 upstream(GenOffice·이음오피스)의 개선을 그대로 받을 수 있다.
- Process GPT에는 iframe으로 넣는다. Process GPT는 Vue 3.2, 편집기는 React다. 둘은 `postMessage`로 주고받는다.

```
Process GPT (Vue 3)                                   office-host (Node 22, 컨테이너 하나, :5390)
 ArtifactPanel(hwpx·docx 패널)                         GET  /office/<편집기>/     빌드된 화면 + preload
 FileField → HwpxEditorDialog (최대화·전체 화면)        WS   /office/__ipc         연결 1개 = 편집기 탭 1개
   └─ <OfficeEditorFrame> ── iframe ──────────────▶    GET  /office/__proto/…     문서 바이트·그림·글꼴
        ──▶ context(업무 단계·지시·이전 입력)              GET  /office/licenses/     오픈소스 고지
        ◀── ready · saved · agent · error                 POST /office/mcp          에이전트 도구(MCP)
                                                            │
 deepagents (채팅) ── MCP, 사용자 토큰 ────────────────▶    ├─ apps/*/src/main  (원본 그대로, electron → 심)
 Supabase Storage ◀── edited-<이름>_<시각>.<확장자> ─────── ├─ xlsx-sidecar (Rust, 자식 프로세스, stdio)
                  ──▶ ?src= 문서 내려받기 ──────────────── └─ ai:* → 사내 LLM (frentis-ai-model, 키는 서버에만)
```

## 2. 에이전트와의 연결

### 2.1 편집기 도우미가 업무 맥락을 안다

업무 화면(`FormWorkItem`)은 문서를 연 단계의 이름·설명·지시와 이전 단계 입력을 편집기로 넘긴다(`OfficeEditorFrame` → `context` 메시지). host는 그 탭의 AI 요청 시스템 프롬프트 끝에 이것을 붙인다(`host/work-context.mjs`). 그래서 "팀장 요청대로 다듬어 줘"만으로 무엇을 고칠지 안다. 맥락의 문장이 사용자 요청과 부딪히면 사용자 요청을 따르게 적어 두었다.

### 2.2 문서 생성은 office-mcp, 편집은 이 서버

**새 문서를 만드는 일은 기존 office-mcp(스킬 + `store_and_render_hwpx` 경로)가 맡는다. 이 서버의 MCP 도구는 이미 있는 문서를 읽고 고치기만 한다.**

이렇게 나눈 이유는 배경 실행이다.
- 이 서버의 도구는 사용자 토큰으로 돈다. 테넌트 MCP 설정의 헤더가 `Authorization: Bearer {{user_jwt}}`다.
- deepagents는 토큰이 없는 요청에서 `{{user_jwt}}`를 쓰는 서버를 아예 뺀다(`core/llm/mcp.py`의 `resolve_user_placeholders`).
- 업무 단계를 백그라운드로 처리할 때(todolist 폴링)는 사용자 토큰이 없다. 그래서 그때는 이 도구들이 보이지 않는다.
- 문서 생성을 이 서버에 맡기면, 프로세스의 에이전트 단계에서 문서 생성이 조용히 빠진다. office-mcp는 서버 키로 올리므로 백그라운드에서도 돈다.

사람이 있는 곳(채팅, 열린 편집기)에서는 이 서버의 도구로 고친다.

| 도구 | 하는 일 |
|---|---|
| `office_guide` | 형식별 편집 연산(op) 설명서 |
| `office_read_document` | 저장소의 문서를 읽는다(docx·xlsx·pptx·pdf·hwp·hwpx) |
| `office_apply_ops` | 문서를 연산으로 고쳐 원본 옆에 `edited-…`로 올린다(docx·xlsx·pptx) |
| `office_convert` | 다른 형식으로 바꿔 올린다(docx→md·odt, md→docx·html·odt, pdf→docx·pptx·xlsx·md·epub, xlsx→csv 등). PDF로 내보내기는 데스크톱 앱의 숨은 창이 필요해 막아 두었다 |
| `office_live_documents` | 이 사용자가 지금 편집기에 열어 둔 문서 |
| `office_live_read` | 열린 문서의 지금 내용(블록 번호가 붙은 본문, 엑셀은 셀) |
| `office_live_write` / `office_live_replace` | 열린 워드 문서에 넣는다 / 바꾼다. `match_text`로 "(작성 예정)" 같은 자리를 글로 찾아 바꾼다 |
| `office_live_apply_ops` | 열린 문서에 편집 연산 |
| `office_live_save` | 열린 문서를 저장한다. 편집본이 올라가고 업무 화면의 첨부도 바뀐다 |

- 고친 문서는 원본을 두고 옆에 `edited-<원본 객체 이름>_<시각>.<확장자>`로 올린다. 저장소 키는 ASCII여야 해서 원본 객체 이름을 쓴다.
- 결과에 `editor_url`(편집기 주소)을 준다. docx 결과에는 채팅 문서 패널이 읽는 `html_url`·`content_type`도 준다.

### 2.3 에이전트가 쓰는 것을 사람이 지켜본다

- 편집기에는 이미 MCP 다리(`apps/docs|sheets/src/renderer/mcp-bridge.ts`)가 있다. 데스크톱 셸이 `<editor>:mcp-command`를 보내면, 열린 편집기가 내장 AI와 같은 실행기로 명령을 처리하고 `<editor>:mcp-result`로 답한다.
- host가 셸 역할을 한다(`host/live.mjs`). 연결 하나가 세션 하나다. 사용자 토큰의 `sub`가 같은 세션만 그 사용자의 에이전트에게 보인다.
- 에이전트가 쓰기 시작하면 host가 `office:agent`를 보낸다. Process GPT의 `OfficeEditorFrame`은 이것을 "에이전트가 내용을 바꾸는 중 · …" 알림으로 띄운다.
- 저장하면 첨부가 편집본으로 바뀐다(기존 `saved` 흐름).

### 2.4 도우미는 하나: `?assistant=parent`

틀 페이지에 자기 도우미가 있으면(pgpt-pro의 채팅이 `office_live_*`로 열린 문서를 고친다) 편집기 주소에 `assistant=parent`를 붙인다. 그러면 편집기 페이지(`host/electron-renderer-shim.mjs`, 포크 소스는 그대로)가

- 내장 AI 패널(`.ai-dock`·`.copilot`·크기 조절 손잡이)을 숨기고,
- AI 버튼(`AI 도우미`·AI 레일·`AI 요약`·`AI 다듬기`·`AI 서식 정리`·`AI 분석`·`AI 검사` 등 `.ai-entry`)의 클릭을 가로채
- 부모에게 `{ source: 'ieum-office', type: 'assistant', label, prompt, selection }`을 보낸다. `prompt`는 버튼에 맞는 요청 문장(선택한 글이 있으면 선택 기준), `AI 도우미`처럼 "도우미를 열어라"이면 `null`이다.
- 워드에서 글을 고르면 뜨는 「AI 수정 요청」(과 그 창)도 숨긴다. 그 창의 「지금 보내기」·「대기열에 추가」는 숨긴 도크의 AI로만 가서, 틀 페이지의 채팅에는 아무것도 남지 않았다(2026-11-25). 고른 부분은 아래 2.5의 `selection`으로 틀 페이지의 채팅에 간다. 편집기를 따로 열면(이 매개변수 없이) 그대로 있다.

틀 페이지가 그 요청을 자기 채팅으로 보내거나 입력창을 연다. 주소에 없으면 지금처럼 편집기 자체 AI가 뜬다.

### 2.5 가리켜서 말하기, 한글 실시간 편집, 그림 왕복 (`host/page-live.mjs`)

`assistant=parent` 페이지에서는 네 가지가 더 붙는다. 포크 소스는 그대로다(한글 편집기 객체는 `build-web.mjs`의 `exposeRhwpEditor`가 `createEditor` 결과를 창에 알려 준다).

- **가리키기(멘션).** 틀 페이지가 `{source:'process-gpt', type:'mention-mode', on}`을 보내 켜거나, ⌥(Alt)를 누른 채 클릭하면, 누른 대상을 `{type:'mention', mention}`으로 알린다.
  - 워드: 표(번호·행·열·첫 줄), 그림(번호), 문단(블록 번호·글)
  - 엑셀: 이름 상자의 셀 범위
  - 한글: 그림(번호), 표(번호·행·열 — 에이전트 플러그인 `selection`·`readTable`로 찾음), 문단
- **고른 부분(워드 · 마크다운 · 엑셀).** 문서에서 고른 것이 바뀔 때마다 `{type:'selection', selection}`을 보낸다(고른 것이 없으면 `null`). `selection`에는 다음이 들어 있다.
  - `label`: 자리. 「표 1 · 3행 2열」, 「문단」, 「문단 2개」, 「이미지 1」
  - `text`: 고른 글
  - `blockIndex`·`blockEnd`: 맨 위 블록 번호. `office_live_read`의 번호와 같다
  - `table`: 표 번호(1부터)
  - `range {row, col, rowEnd, colEnd}`: 표 칸 범위. 표 연산(`setTableCellFormat` 등)이 세는 0부터의 격자이고 합친 칸도 같다
  - `from`·`to`: 문서 위치. 연산 target 의 `range`에 쓴다(칸 선택이면 첫 칸 하나만 가리킨다 — ProseMirror 의 Selection.from·to)
  - `textRanges [{from, to}]`(표): 고른 칸을 행마다 덮는 문서 위치. 칸 안 글의 문단·글꼴 연산(`setParagraphFormat`·`setFont`)은 이것마다 하나씩 보낸다

  칸 선택(CellSelection)이면 그 칸들만 센다.
  - 마크다운(`markdownSelection`): `editor:'markdown'`, `kind`(`list` · `table` · `text` · `heading` …), `heading`(고른 곳 위의 가장 가까운 제목), `label`(「5. 참고 자료 · 목록 2항목」, 「4. 장비 구분 · 표 1 · 2행 2열」), `text`(편집기 AI 가 보는 글, 2,000자), `blockIndex`·`blockEnd`(편집기 연산의 블록 번호), 표면 `table`·`range`.
  - 엑셀(`sheetsSelection`): `editor:'sheets'`, `kind:'range'`, `cells`(「B2:C3」), `sheet`, `text`(값, 행은 「/」), `label`(「Sheet1!B2:C3」). 편집기의 스프레드시트 API(Univer Facade — `build-web.mjs`의 `exposeSheetsUniver`가 `window.__ieumSheetsUniver()`로 꺼냄)로 읽고, 없으면 이름 상자. 시트를 열 때 놓인 칸(A1)은 고른 것이 아니므로, 셀 하나는 사람이 표를 누르거나 키를 쓴 뒤에만 알린다.

  틀 페이지는 이것을 채팅 입력창의 칩으로 보인다. 에이전트는 그 자리를 `office_live_apply_ops`의 target 으로 쓴다. 예: `{"op":"setTableCellFormat","target":{"nodeType":"table","blockIndexes":[2]},"range":{"row":2,"col":1},"vAlign":"center"}`. 시험은 `node --test host/page-live.test.mjs`다.
- **워드 서식 편집의 후처리(`office_live_apply_ops`, 워드).** 연산을 적용한 뒤 페이지에 두 가지를 요청한다(`docs:page-command`, `live.mjs`의 `runPage`).
  - `cell_align_ops`: 이 배치에서 칸의 세로 정렬(`setTableCellFormat` `vAlign`)을 바꿨으면, 해당 칸의 가장자리 문단 간격(첫 문단의 위 간격 + 마지막 문단의 아래 간격, 화면에 표시된 값)을 정렬에 맞게 재배분하는 `setParagraphFormat` 연산을 만든다. 위쪽 정렬은 모두 아래로, 가운데 정렬은 위아래에 절반씩, 아래쪽 정렬은 모두 위로 배분한다. 간격의 합은 그대로이므로 칸 높이는 바뀌지 않는다. host는 이 연산을 편집기 연산으로 한 번 더 적용하고 결과에 `aligned {cells, paragraphs, summary}`를 붙인다.
    근거: 운영 2026-11-25 12:57. python-docx 기본값으로 작성한 회의록에는 행 높이가 지정되어 있지 않았고, 칸의 각 문단에는 문서 기본 아래 간격(200 twips, 약 13px)이 있었다. 칸 내용이 칸을 꽉 채워 세로 가운데 정렬을 적용해도 글이 움직이지 않았다(Word도 동일하게 표시한다).
  - `format_facts`: 서식 연산마다 문서에 현재 표시된 상태를 결과의 `check`에 담는다. 칸의 경우 `vAlign`·`fill`·`borders` 값, 화면의 `verticalAlign`·`background`, 글 위아래의 여유 공간(`above`·`below`)과 글의 줄 높이(`lines`)다. 문단의 경우 변경한 필드의 값, 화면의 `textAlign`과 위아래 간격이다. 호출하는 쪽(pgpt-pro `lib/officeEdits.js`)은 연산 개수가 아니라 이 정보로 요청이 문서에 반영되었는지 확인한다.
  - 둘 중 하나가 실패해도 편집은 그대로 유지하고 `aligned.error`·`check_error`로 알린다. 테스트는 `node --test host/page-live.test.mjs`(`planCellAlign`·`formatFacts`·`textRanges`)다.
- **AI 표시 숨김.** 편집기 브리지는 외부 편집을 곧바로 받아들이면서 노란 「AI 변경」 표시를 지우지만, 최상위 블록의 표시만 지운다. 따라서 표 칸 안의 문단에는 표시가 계속 남았다. 부모 모드에서는 이 표시를 CSS로 숨긴다(`electron-renderer-shim.mjs`). 포크에 보낼 수정은 `patches/ieumoffice-clear-nested-ai-marks.patch`다.
- **한글 실시간 세션.** 한글 편집기는 자체 MCP 다리가 없어서, 페이지가 host의 `hwp:mcp-command`에 편집기 에이전트 플러그인으로 답한다(`LIVE_EDITORS`에 `hwp`). 도구:
  - `office_live_read`(한글: 본문·표 목록·그림 목록)
  - `office_live_hwp_table`(read·fill·add_rows·remove_rows)
  - `office_live_hwp_text`(replace·insert)
- **마크다운 실시간 세션(`markdownLiveBridge`).** 마크다운 편집기도 자체 MCP 다리가 없어서, 페이지가 host의 `markdown:mcp-command`에 편집기 자신의 AI 연산으로 답한다(`LIVE_EDITORS`에 `markdown`). 연산 모듈(`buildDocContext` · `executeTool` · `runOps` · `validateOps` · `buildOpsGuide` …)은 `build-web.mjs`의 `exposeMarkdownAgent`가 `globalThis.__ieumMarkdownAgent`로 꺼낸다(포크 소스는 그대로, 이름이 바뀌면 빌드가 실패한다).
  - `office_live_read`: 블록 목차와 연산 설명서, `from_block`·`to_block`이면 그 블록들의 마크다운.
  - `office_live_apply_ops`: 편집기 연산(`insertContent` · `replaceBlocks` · `replaceText` · `setLink` · `setStyle` · `editTable` …). 고친 곳은 편집기의 노란 표시로 몇 초 보인다. 묶음 앞뒤로 되돌리기 기록을 닫아(`closeHistory$`) 사람의 입력과 같은 되돌리기 단계로 묶이지 않는다.
  - 사람이 쓰는 중: 잠그지 않는다. 읽을 때(그리고 고친 뒤) 블록마다 「종류|글」 지문을 남기고(`blockPrints`), 번호로 가리킨 블록(`opBlocks`)이 그 사이 바뀌었으면(`staleBlock`) 아무것도 고치지 않고 「그 사이 사람이 문서를 고쳐서 블록 N …」 오류를 돌려준다. 읽은 적 없이 번호로 고치면 먼저 읽으라고 거절한다.
  - `office_live_save`는 마크다운을 거절한다. 저장은 사람이 한다.
  - 시험: `node --test host/page-live-markdown.test.mjs`.
- **여는 번호(`opening`).** 틀 페이지가 편집기 주소에 `opening=<번호>`를 붙이면(문서를 열 때마다 새 번호), host는 그 연결에 번호를 달고 `office_live_documents`의 세션에 싣는다. 같은 사람이 같은 파일을 두 곳에 열었을 때 틀 페이지의 에이전트는 메시지를 보낸 화면의 세션을 고른다.
- **그림 왕복.** 틀 페이지가 `{type:'hwp-picture', n, requestId}`로 그림 N의 바이트를 받고, `{type:'hwp-replace-picture', n, bytes}`로 새 바이트를 넘긴다.
  - 문서를 hwpx로 내보내 `BinData/` 그 그림만 바꾸고, 같은 이름으로 다시 연다. 스크롤 위치는 지킨다.
  - pgpt-pro는 이것으로 "@이미지 1 색을 바꿔 줘"를 포토크래프트에서 고친 뒤 제자리에 넣는다.
- **엑셀 폭.** AI 패널을 숨기면 `.sheet-body` 그리드가 한 칸이 되어 시트가 전체 폭을 쓴다.

`ops`는 연산 객체의 배열이다. 에이전트가 배열을 JSON 문자열로 보내는 일이 있어서 둘 다 받는다(타입 없는 스키마에서는 실제로 문자열로 왔다).

여러 곳을 블록 번호로 바꾸면 앞의 변경이 뒤의 번호를 민다. 실제로 이 때문에 에이전트가 제목을 덮어쓴 일이 있어서, `match_text`를 넣고 도구 설명에 "뒤에서부터 바꾸거나 다시 읽기"를 적었다.

## 3. 확인한 것 (2026-10-23)

| 항목 | 결과 |
|---|---|
| 편집기 8개 | 워드·엑셀·PPT·PDF·한글·마크다운·HTML·마인드맵이 모두 `:5390/office/<편집기>/` 한 출처에서 오류 없이 열림 |
| 사내 LLM | `frentis-ai-model`이 스트리밍 도구 호출을 표준 형식으로 돌려줌. gpt-oss 계열이라 `reasoning_effort: low`를 붙여야 답이 잘리지 않음 |
| 업무 맥락 | 기안 작성 단계에서 "팀장 요청대로 다듬어 줘"로 한글 기안을 다듬음(시연 영상 5~7장면) |
| 실제 에이전트 | process-gpt deepagents(:8888, 채팅)가 테넌트 MCP로 이 서버를 불러, 업무 화면에 열린 워드 초안의 빈칸 3곳을 채우고 저장. 18초. 편집기에 문단이 차례로 들어오고 알림이 뜸. 첨부가 편집본으로 바뀜 |
| 채팅 문서 패널 | 채팅에서 에이전트가 `office_apply_ops`로 고친 워드 문서가 옆 패널의 편집기로 열리고, 다음 요청에서 그 문서의 "(작성 예정)" 세 곳을 실시간으로 채워 저장(실제 deepagents) |
| 배경 실행 | 토큰 없는 요청에서는 deepagents가 이 서버를 빼는 것을 코드로 확인(2.2) |
| Process GPT 컴포넌트 | 실제 화면에서 FileField → 편집 → 최대화 → 저장 → 편집본 카드, 결재자 미리보기(저장해도 업로드 안 함) |
| 저장 충실도 | docx: 31개 부품 중 본문·수정 시각 2개만 바뀜. hwpx: 본문·머리·목록 3개 항목만 바뀜 |
| 한글 단축키 | rhwp iframe 안에서 누른 ⌘S가 뒷단 저장 흐름으로 이어져 `edited-…hwpx` 업로드 |
| 경로 가두기 | 페이지가 `/etc/hosts` 열기, `/tmp/../etc/…` 저장을 요청하면 거절. 정상 호출은 통과 |
| 로컬 Supabase | 사용자 토큰 + anon 키로 실제 업로드(서비스 키 없이) |
| Docker 이미지 | 빌드·실행. 컨테이너에서 리눅스용 xlsx 사이드카로 엑셀, 서버 세션으로 PPT, 한글·워드가 저장소 URL로 열림. 사내 LLM 서버에 닿음 |

## 4. 파일

| 파일 | 하는 일 |
|---|---|
| `host/office-host.mjs` | 진입점. HTTP(화면·`__proto`·`/office/mcp`·`/office/licenses/`·`/healthz`)와 WebSocket(`__ipc`). 연결 때 토큰 확인 → 작업 폴더 → 편집기 뷰 → 실시간 세션 등록. 호출마다 경로 검사, AI 설정 바꿔 끼우기, 업무 맥락 붙이기 |
| `host/editors.mjs` | 편집기 8개를 껍데기 앱(`apps/shell/src/main`)과 같은 순서로 엮는다. 확장자 → 편집기 표 |
| `host/documents.mjs` | 연결마다 작업 폴더. `?src=` 내려받기(허용된 출처만), 저장 감지 → Supabase 업로드 → `office:saved`. 경로 가두기 |
| `host/auth.mjs` | Supabase 토큰(HS256) 확인 |
| `host/ai-settings.mjs` | 사내 LLM 설정. 페이지에는 키를 가린 설정만, 요청의 `settings`는 서버 설정으로 바꿔 끼운다. `reasoning_effort` |
| `host/work-context.mjs` | 업무 맥락 정리·제한·시스템 프롬프트에 붙이기 |
| `host/worker-mcp.mjs` | 에이전트 도구(MCP, Streamable HTTP, 상태 없음). 포크의 CLI 명령층(`packages/cli`의 `runJson`)을 이 프로세스에서 그대로 쓴다 |
| `host/live.mjs` | 실시간 세션: 열린 편집기에 명령 보내고 답 받기, 에이전트 알림 |
| `host/brand.mjs` | 빌드 때 제품 이름·AI 그림·페이지 제목을 Process GPT 오피스로 바꾼다(포크 파일은 그대로) |
| `host/static.mjs` | 빌드된 화면을 `/office/<편집기>/`에서 내주고 preload를 끼운다. 고지 페이지 |
| `host/fork-root.mjs` | 포크 위치 찾기(`IEUM_FORK_ROOT` → 서브모듈 `ieumoffice/` → 옆의 `../ieumoffice` → 상위 폴더, 의존성이 설치된 것만). 포크 소스는 `@ieum/…`로 가져온다 |
| `host/electron-main-shim.mjs` / `electron-renderer-shim.mjs` | 서버용·브라우저용 `electron`. 브라우저 쪽은 부모 알림, 업무 맥락 받기, 단축키 전달도 한다 |
| `host/wire.mjs` | 두 심의 전송 형식(바이너리 표시가 붙은 JSON) |
| `host/build.mjs` / `build-web.mjs` / `build-licenses.mjs` | host·preload 번들 / 편집기 화면 정적 빌드 / 고지 모음과 고지 페이지 |
| `NOTICE.md` | 오픈소스 고지(무엇을 바꿨나, 함께 내는 고지, 한글 공개 문서 조건, 상표, 라이선스의 관계) |
| `Dockerfile` (+ `.dockerignore`) | Rust 사이드카 → 포크 빌드 → 실행 이미지. 이 저장소의 루트에서 빌드한다 |
| `ieumoffice/` | 포크(jinyoung/openoffice) 서브모듈 |
| `vite.web.config.mjs` | 개발용(HMR). 편집기 하나를 띄우고 `__ipc`·`__proto`를 host로 넘긴다 |

Process GPT 쪽(`process-gpt-vue3`)은 다음과 같다. 사용자가 작업 중인 `ChatRoomPage.vue`와 `vite.config.ts`는 건드리지 않았다.

| 파일 | 변경 |
|---|---|
| `src/utils/officeEditor.js` (새 파일) | `VITE_OFFICE_WEB_URL` 읽기, 확장자 → 편집기, 저장소 키 → 공개 URL, iframe 주소(+Supabase 토큰) |
| `src/components/OfficeEditorFrame.vue` (새 파일) | iframe과 메시지 처리. 최대화·전체 화면·닫기 단추, 업무 맥락 보내기, 저장·에이전트·오류 알림 |
| `src/components/ArtifactPanel.vue` | `hwpx`·`docx` 패널에 원본 `fileUrl`이 있으면 프레임으로 연다. 저장되면 패널의 `fileUrl`을 편집본으로 바꾸고 `office-saved` 액션을 낸다 |
| `src/components/ui/field/HwpxEditorDialog.vue` | 열 수 있는 문서면 프레임을 띄운다. 최대화하면 대화 상자가 화면 가득. 저장 → `updated{fileUrl, htmlUrl:''}` |
| `src/components/ui/field/FileField.vue` | 편집기가 켜져 있으면 hwpx 외 docx·xlsx·pptx·pdf·hwp·md·html 첨부도 다운로드·미리보기·편집 카드로 보인다. 편집본이면 "편집본 · 다운로드" |
| `src/components/apps/todolist/FormWorkItem.vue` | 업무 맥락(단계·설명·지시·이전 단계 입력)을 `officeWorkContext`로 내려 준다 |
| `.env.example` | `VITE_OFFICE_WEB_URL=` 추가. 비우면 예전 뷰어 그대로 |

## 5. 사이드카를 마이크로서비스로 떼야 하나?

**서버에서 제공은 해야 한다. 다만 사이드카마다 서비스로 쪼개지 않고, office-host 한 서비스 안의 자식 프로세스로 둔다.**

서버 상태가 필요한 편집기는 둘뿐이다.
- **엑셀**: Rust 엔진이 열린 통합 문서를 쥔다.
- **PPT**: 문서 모델과 실행 취소가 뒷단 세션에 있다.

나머지는 엔진이 브라우저에서 돈다.

떼지 않는 이유:
1. 사이드카의 stdio 프로토콜·세션·저장 순서·충돌 복구를 `sheets-main`이 관리한다. 떼어 내려면 포크를 고쳐야 한다.
2. 셀 편집마다 엔진을 왕복하므로 네트워크 홉만큼 느려진다.
3. 상태가 탭 단위라 어차피 같은 문서는 같은 프로세스로 가야 한다. 실시간 세션(2.3)도 그 프로세스 안에 있다.

늘리는 방법과 나누는 기준:
- office-host를 여러 개 띄우고, WebSocket을 문서 id 기준 스티키 라우팅으로 보낸다. 실시간 도구 호출도 같은 사용자의 세션이 있는 인스턴스로 가야 한다.
- 나눈다면 대화형 편집과 배치 작업(문서 도구, 변환, PDF 내보내기)으로 나눈다. 같은 이미지로 띄울 수 있다.

## 6. 라이선스와 이름

- 포크(IeumOffice·GenOffice)는 Apache-2.0이다. 함께 배포할 수 있다. 조건은 고지를 함께 내는 것이다(§4).
  - `LICENSE`·`NOTICE`·`LICENSE-UNICODE.txt`·`THIRD-PARTY-NOTICES.txt`와 `NOTICE.md`를 `/office/licenses/`와 이미지의 `/app/licenses/`에 둔다.
  - 배포 의존성은 모두 허용 목록 안이다. 카피레프트는 없다. rhwp는 MIT, xlsx 엔진은 Apache-2.0, 글꼴은 OFL이다.
- Apache-2.0 §6은 상표 사용권을 주지 않는다. 그래서 화면의 이름과 AI 그림을 빌드 때 Process GPT 오피스로 바꾼다(`host/brand.mjs`). 포크 파일은 그대로다. 문서 메타데이터(ODT `meta:generator`)는 바꾸지 않는다.
- 한글 편집기는 한글과컴퓨터의 공개 문서 조건에 따라 "본 제품은 한글과컴퓨터의 한글 문서 파일(.hwp) 공개 문서를 참고하여 개발하였습니다."를 밝힌다.
- 포크에서 온 코드는 계속 Apache-2.0이다. Process GPT의 Commons Clause는 UENGINE 코드에만 걸린다.

## 7. 설정

| 변수 | 뜻 | 기본값 |
|---|---|---|
| `CUSTOM_LLM_BASE_URL` (또는 `LLM_PROXY_URL`) | 사내 LLM 주소 (OpenAI 호환) | — 예: `http://<사내 LLM 서버>/v1` |
| `CUSTOM_LLM_API_KEY` (또는 `LLM_PROXY_API_KEY`) | 사내 LLM 키 | — |
| `CUSTOM_LLM_MODEL` (또는 `LLM_MODEL`) / `CUSTOM_LLM_NAME` | 모델 / 화면에 보일 이름 | `frentis-ai-model` / `사내 LLM` |
| `CUSTOM_LLM_REASONING_EFFORT` | 추론 모델에 붙일 `reasoning_effort` | `low` |
| `SUPABASE_URL` / `SUPABASE_PUBLIC_URL` | 업로드할 Supabase(서버에서 닿는 주소) / 브라우저가 보는 주소 | — / `SUPABASE_URL` |
| `SUPABASE_SERVICE_ROLE_KEY` (또는 `SUPABASE_KEY`) | 서비스 키로 업로드 | — |
| `SUPABASE_ANON_KEY` | 서비스 키가 없을 때, 로그인 사용자의 토큰과 이 키로 업로드(사용자 권한 그대로) | — (둘 다 없으면 업로드하지 않음) |
| `SUPABASE_JWT_SECRET` | 연결·MCP 토큰(HS256) 확인. 없으면 인증 없음(로컬 시험 전용) | — |
| `IEUM_ALLOWED_SOURCES` | `src`로 받을 수 있는 출처(쉼표로 구분) | `SUPABASE_URL`의 출처만 |
| `IEUM_PUBLIC_URL` | 도구 결과의 `editor_url`에 쓸 이 서버의 주소 | `http://localhost:5390` |
| `IEUM_NEW_DOC_BUCKET` | 저장소 밖 문서를 고치거나 바꿀 때 올릴 버킷 | `files` |
| `IEUM_BRAND_NAME` / `IEUM_BRAND_NAME_KO` | 화면에 보일 제품 이름(빌드 때) | `Process GPT Office` / `Process GPT 오피스` |
| `IEUM_FORK_ROOT` | 포크 위치 | 옆의 `ieumoffice` → 상위 폴더 |
| `XLSX_SIDECAR_PATH` | Rust 사이드카 실행 파일 | 이미지 안 `/usr/local/bin/xlsx-sidecar` |
| `IEUM_HOST_DATA` / `IEUM_HOST_PORT` / `IEUM_LANG` | 작업 폴더·설정 위치 / 포트 / 화면 언어 | `/data` / `5390` / `ko` |
| `IEUM_WORKSPACE` | 로컬 시험용 샘플 폴더(`?src=sample.docx`). 운영에서는 비운다 | — |
| Process GPT `VITE_OFFICE_WEB_URL` | office-host 주소. `window._env_`로도 줄 수 있다 | — (비우면 예전 뷰어) |

에이전트에게 도구를 주려면 테넌트 MCP 설정(`tenants.mcp.mcpServers`)에 넣는다.

```json
"process-gpt-office": {
  "url": "http://<office-host>/office/mcp",
  "type": "streamable-http",
  "enabled": true,
  "headers": { "Authorization": "Bearer {{user_jwt}}" }
}
```

## 8. 남은 일

1. **채팅 문서 패널은 프론트 쪽에서 풀었다(2026-10-23).**
   - deepagents는 MCP 도구 결과를 `content=[{'type': 'text', …}]` 꼴의 문자열로 채팅에 보낸다. process-gpt-vue3 `main`의 도구 결과 해석(`shared/toolOutput`)은 이미 이 꼴을 읽는다. 그보다 오래된 브랜치에서는 채팅방의 해석에 이 꼴을 더해야 한다.
   - 그래서 에이전트가 고친 워드 문서(`html_url`이 붙은 결과)가 채팅 옆 문서 패널의 편집기로 열리고, 이어서 실시간 도구로 그 문서를 채우는 모습을 채팅 화면 안에서 본다.
   - 패널에서 저장하면 메시지의 문서 카드도 편집본으로 바뀐다(`office-saved`).
   - 근본 원인은 deepagents가 도구 결과 메시지를 통째로 문자열로 바꾸는 데 있다. deepagents 쪽에서 블록의 `text`를 보내게 고치면 다른 소비자도 깔끔해진다. 공유 서비스라 재시작이 필요해 손대지 않았다.
2. **에이전트 단계(백그라운드)의 문서 편집.** 지금 도구는 사용자 토큰이 있어야 해서 백그라운드 업무 실행에는 붙지 않는다(2.2). 백그라운드에서도 고치게 하려면 서비스 토큰과 테넌트·담당자 확인을 붙인 별도 경로가 필요하다.
3. **인증.** 지금은 HS256 비밀키 검증만 한다. Supabase가 비대칭 키(JWKS)를 쓰면 그쪽 검증을 붙인다. 토큰이 iframe 주소의 쿼리에 실리므로, 운영에서는 짧은 일회용 토큰으로 바꾸는 편이 좋다.
4. **저장소.** 지금은 공개 URL로 돌려준다. 비공개 버킷이면 서명 URL을 쓴다.
5. **데스크톱 전용 기능.** 숨은 창으로 하는 PDF 내보내기·인쇄와 altChunk 변환은 헤드리스 Chromium으로 대체한다. 맞춤법·Zotero·Google 드라이브는 끈다. "다른 이름으로 저장" 대화 상자는 지금 취소로 끝난다.
6. **부모 → 편집기 명령.** 폼 제출 때 "지금 저장"을 보내는 메시지는 아직 없다. 사용자가 편집기 안에서 저장해야 한다.
7. **글꼴과 세션.**
   - 한글 글꼴(Noto Sans KR, 나눔)을 이미지에 묶는다. 워드 기본 글꼴(Calibri)은 대체 글꼴로 보인다.
   - 끊긴 세션 폴더는 30분 뒤 지운다. 자동 복구 사본을 둘 곳을 정한다.
   - 스티키 라우팅 Ingress 설정을 만든다.

## 9. 돌려 보기

```bash
# 포크 받기 (한 번)
git submodule update --init
(cd ieumoffice && npm ci && npm run studio -w @genoffice/hwp)    # 의존성, 한글 편집기(rhwp-studio)
cargo build --release --manifest-path ieumoffice/apps/sheets/native/xlsx-engine/Cargo.toml   # 엑셀 사이드카

# 로컬
cd host
node build.mjs && node build-web.mjs && node build-licenses.mjs   # host·preload 번들, 편집기 화면 8개, 고지
CUSTOM_LLM_BASE_URL=… CUSTOM_LLM_API_KEY=… \
SUPABASE_URL=… SUPABASE_ANON_KEY=… SUPABASE_JWT_SECRET=… IEUM_ALLOWED_SOURCES=http://127.0.0.1:54321 \
XLSX_SIDECAR_PATH=… node dist/office-host.mjs
# → http://localhost:5390/office/docs/?src=<저장소 URL>&token=<사용자 토큰>   (healthz: /healthz)

# Process GPT: services/frontend/.env.local 에 VITE_OFFICE_WEB_URL=http://localhost:5390

# Docker (이 저장소의 루트에서, 서브모듈을 받은 뒤)
docker build -t process-gpt-office-host .
docker run -p 5390:5390 -e CUSTOM_LLM_BASE_URL=… -e CUSTOM_LLM_API_KEY=… -e SUPABASE_URL=… \
  -e SUPABASE_SERVICE_ROLE_KEY=… -e SUPABASE_JWT_SECRET=… -e IEUM_ALLOWED_SOURCES=… process-gpt-office-host
# 저장소가 같은 PC에 있으면 --add-host=host.docker.internal:host-gateway 를 붙인다
```

이미지 크기(약 2.5GB)는 포크의 node_modules 전체를 담아서다. host 번들에 npm 패키지까지 넣으면(네이티브·wasm 패키지만 외부로) 크게 줄일 수 있다.
