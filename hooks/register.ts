/*
## 指令功能概述:
notion-smart 攔截 Notion MCP 的讀取，改用本機快取、段落大綱與摘要回傳，以節省 context；
另外提供 notion_read / notion_grep / notion_diff 三個工具。以下兩個指令用來控制這個攔截行為與快取。

## 所屬 plugin:
notion-smart (v0.1.1，custom-tools marketplace)

## 指令用法:
- 指令抽象格式: /notion-raw | /notion-cache [clear]
- /notion-raw: 切換原文模式；開啟時不攔截、不摘要，直接走原生 Notion MCP（只對本 session 有效）
- /notion-cache: 顯示快取狀態：頁數、上限（300 頁，30 天未用自動清除）、是否熔斷或處於原文模式，並列出最近 15 頁
- /notion-cache clear: 清空所有快取頁面與索引
*/
import type { Register } from 'claude-code'

// ───────── 設定 ─────────
const SERVER = 'claude.ai Notion'
const FETCH = 'mcp__claude_ai_Notion__notion-fetch'
const UPDATE = 'mcp__claude_ai_Notion__notion-update-page'
const T_READ = 'mcp__notion-smart__notion_read'
const T_GREP = 'mcp__notion-smart__notion_grep'
const T_DIFF = 'mcp__notion-smart__notion_diff'

const SHORT_LIMIT = 6000 // 字元數 ≤ 此值直接回傳原文
const SUMMARY_LIMIT = 1500 // 摘要上限字元
const SUMMARY_MODEL = 'haiku'
const FRESH_MS = 10 * 60 * 1000 // 快取 10 分鐘內視為新鮮
const MAX_FAILS = 3 // 連續失敗幾次就熔斷，本 session 退回原生 MCP
const TTL_DAYS = 30 // 超過 30 天沒用的頁面清掉
const MAX_PAGES = 300 // 最多保留頁數（LRU）
const DIFF_LIMIT = 8000
const GREP_MAX = 100
const SPLIT_LIMIT = 6000 // 段落超過此字元數就往下一層切
const SPLIT_DEPTH = 3 // 大綱最多展開幾層
const CODE_INLINE_LIMIT = 800 // 單一程式碼區塊超過此字元數就折疊
const CODE_BUDGET = 1200 // 每次讀取，程式碼累計超過此字元數後的區塊一律折疊
const CODE_HEAVY_RATIO = 0.6 // 程式碼佔比超過此值，大綱標註「多為程式碼」
const FEEDBACK_RE = /(不對|有誤|錯了|不正確|搞錯|不是這樣|wrong|incorrect)/i

// ───────── 型別 ─────────
type Sec = { n: number; title: string; start: number; end: number; chars: number }
type Meta = {
  id: string
  title: string
  chars: number
  hash: string
  fetchedAt: number
  lastAccess: number
  editedAt?: string
  lastSource: 'read' | 'agent'
  changedAt?: number
  pendingUserDiff?: boolean
  summaryHash?: string
}
type Index = Record<string, Meta>

// ───────── session 內狀態（重新載入會歸零，符合預期） ─────────
let fails = 0
let breakerOpen = false
let bypass = false
let allowFullOnce = false
let lastSummaryAt = 0
let cacheEpoch = 0 // 早於此時間抓的快取一律視為過期；每次用戶送出訊息時更新，讓快取只在同一輪內有效
const triedPartial = new Set<string>()
const fullWarned = new Set<string>()

// ───────── 工具函式 ─────────
const pageIdOf = (s: unknown): string | undefined => {
  if (typeof s !== 'string') return undefined
  if (/^(collection|view|notion|discussion):\/\//.test(s)) return undefined
  // 去掉 ?query 與 #區塊ID，只看路徑裡的頁面 ID
  const m = s.replace(/[?#].*$/, '').replace(/-/g, '').match(/([0-9a-f]{32})(?![0-9a-f])/gi)
  return m?.[m.length - 1]?.toLowerCase()
}

const hashOf = (s: string): string => {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(16).padStart(8, '0') + ':' + s.length
}

// 比較前去掉每次都會變的雜訊，避免誤報
const normalize = (s: string): string =>
  s
    .replace(/https?:\/\/[^\s)"']*X-Amz-[^\s)"']*/g, '<signed-url>')
    .replace(/discussion:\/\/[^\s)"'>]+/g, '<discussion>')
    .split('\n')
    .map(l => l.replace(/\s+$/, ''))
    .join('\n')
    .trim()

// notion-fetch 回傳 JSON：{ metadata:{type}, title, text, page_last_edited_at, ... }
type Parsed = { body: string; title: string; edited?: string; type?: string }
const parseFetch = (raw: string): Parsed => {
  try {
    const j = JSON.parse(raw)
    if (j && typeof j.text === 'string') {
      return {
        // 去掉每次都不同的「Here is the result ... as of <時間>:」開頭行
        body: j.text.replace(/^Here is the result of "fetch"[^\n]*\n/, ''),
        title: typeof j.title === 'string' && j.title ? j.title : '(無標題)',
        edited: typeof j.page_last_edited_at === 'string' ? j.page_last_edited_at : undefined,
        type: j.metadata?.type,
      }
    }
  } catch {}
  return {
    body: raw.replace(/^Here is the result of "fetch"[^\n]*\n/, ''),
    title: raw.match(/<page[^>]*\btitle="([^"]+)"/)?.[1] ?? raw.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? '(無標題)',
  }
}
const bodyOf = (raw: string) => normalize(parseFetch(raw).body)

const sectionsOf = (t: string): Sec[] => {
  const lines = t.split('\n')
  const heads: { i: number; title: string }[] = []
  let inFence = false
  lines.forEach((l, i) => {
    // 程式碼區塊內的 # 註解、<h3> 範例都不是標題
    if (/^\s*```/.test(l)) return void (inFence = !inFence)
    if (inFence) return
    // Markdown 標題：# / ## / ###
    const m = l.match(/^\s*#{1,3}\s+(.+?)\s*$/)
    if (m?.[1]) return void heads.push({ i, title: m[1].replace(/<[^>]+>/g, '').replace(/ /g, ' ').slice(0, 60) })
    // Notion 標題：<toggle heading="h1~h3"> 或 <h1~h3>，標題在同行或下一行
    const t = l.match(/^\s*<(?:toggle heading="h[1-3]"[^>]*|h[1-3][^>]*)>\s*(.*?)\s*(?:<\/h[1-3]>)?\s*$/)
    if (t) {
      const title = t[1] || lines.slice(i + 1).find(x => x.trim())?.trim() || '(無標題段落)'
      heads.push({ i, title: title.replace(/<[^>]+>/g, '').slice(0, 60) })
    }
  })
  const secs: Sec[] = []
  const push = (title: string, start: number, end: number) => {
    const chars = lines.slice(start, end).join('\n').length
    if (chars > 0) secs.push({ n: secs.length + 1, title, start, end, chars })
  }
  if ((heads[0]?.i ?? 1) > 0) push('（開頭）', 0, heads[0]?.i ?? lines.length)
  heads.forEach((h, k) => push(h.title, h.i, heads[k + 1]?.i ?? lines.length))
  return secs
}

// ───────── 分層切段 ─────────
type Node = { title: string; start: number; end: number }

const toggleTitle = (lines: string[], i: number): string => {
  const same = (lines[i] ?? '').replace(/^\s*<toggle[^>]*>/, '').trim()
  const t = same || lines.slice(i + 1).find(x => x.trim())?.trim() || '(無標題)'
  return t.replace(/<[^>]+>/g, '').replace(/ /g, ' ').trim().slice(0, 50) || '(無標題)'
}

// 某範圍內「直接子層」的摺疊區塊（略過程式碼區塊）
const childrenOf = (lines: string[], start: number, end: number): Node[] => {
  const out: Node[] = []
  const base = /^\s*<toggle\b/.test(lines[start] ?? '') ? 1 : 0
  let depth = 0
  let inFence = false
  let cur: Node | undefined
  for (let i = start; i < end; i++) {
    const l = lines[i] ?? ''
    if (/^\s*```/.test(l)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    const opens = (l.match(/<toggle\b/g) ?? []).length
    const closes = (l.match(/<\/toggle>/g) ?? []).length
    if (opens && depth === base && !cur) cur = { title: toggleTitle(lines, i), start: i, end }
    depth += opens - closes
    if (cur && closes && depth <= base) {
      cur.end = i + 1
      out.push(cur)
      cur = undefined
    }
  }
  if (cur) out.push(cur)
  return out
}

// 「15.3.2」→ 行範圍
const resolvePath = (lines: string[], secs: Sec[], path: string): Node | undefined => {
  const parts = path.split('.').map(Number)
  const top = secs.find(s => s.n === parts[0])
  let node: Node | undefined = top && { title: top.title, start: top.start, end: top.end }
  for (const p of parts.slice(1)) {
    if (!node) return undefined
    node = childrenOf(lines, node.start, node.end)[p - 1]
  }
  return node
}

// 程式碼統計：總量、最大單塊
const codeStats = (text: string) => {
  let code = 0
  let biggest = 0
  for (const m of text.matchAll(/```[^\n]*\n([\s\S]*?)```/g)) {
    const n = (m[1] ?? '').length
    code += n
    biggest = Math.max(biggest, n)
  }
  return { code, biggest }
}

const codeNote = (text: string): string => {
  const { code } = codeStats(text)
  if (code > CODE_INLINE_LIMIT && code / Math.max(1, text.length) > CODE_HEAVY_RATIO)
    return `〔多為程式碼 ${code} 字元，非必要不載入〕`
  if (code > 2000) return `〔含程式碼 ${code} 字元〕`
  return ''
}

// 程式碼折疊：單塊太大、或本次讀取累計超過額度的區塊，折成一行標記
const foldCode = (text: string): string => {
  let used = 0
  return text.replace(/```([^\n]*)\n([\s\S]*?)```/g, (all, lang: string, body: string) => {
    if (body.length <= CODE_INLINE_LIMIT && used + body.length <= CODE_BUDGET) {
      used += body.length
      return all
    }
    return `\`\`\`${lang}\n〔${lang || '程式碼'}區塊 ${body.split('\n').length} 行、${body.length} 字元，已省略；需要時在 notion_read 加 code: true〕\n\`\`\``
  })
}

const lineOf = (id: string, title: string, text: string, indent: number) =>
  `${'  '.repeat(indent)}§${id} ${title}（${text.length} 字元）${codeNote(text)}`

// 大綱：大段落往下一層展開
const outlineOf = (secs: Sec[], lines?: string[]): string => {
  if (!lines) return secs.map(s => `§${s.n} ${s.title}（${s.chars} 字元）`).join('\n')
  const out: string[] = []
  const walk = (id: string, node: Node, indent: number) => {
    const text = lines.slice(node.start, node.end).join('\n')
    out.push(lineOf(id, node.title, text, indent))
    if (text.length > SPLIT_LIMIT && indent + 1 < SPLIT_DEPTH)
      childrenOf(lines, node.start, node.end).forEach((k, j) => walk(`${id}.${j + 1}`, k, indent + 1))
  }
  secs.forEach(s => walk(String(s.n), s, 0))
  return out.join('\n')
}

const textOfMcp = (r: any): string =>
  (r?.content ?? [])
    .filter((b: any) => b?.type === 'text')
    .map((b: any) => b.text)
    .join('\n')

// ───────── 帶 $ 的輔助函式（必須在最上層） ─────────
  // Windows 預設沒有 HOME，家目錄在 USERPROFILE
  const rootOf = async ($: any) =>
    `${(await $.env.get('HOME')) ?? (await $.env.get('USERPROFILE')) ?? '~'}/.claude/notion-cache`

  // 取代 rm -rf（Windows 沒有 rm）：$.fs.remove 只刪單一檔案或空目錄，所以由內往外逐一刪
  const removeTree = async ($: any, path: string): Promise<void> => {
    if (!(await $.fs.exists(path))) return
    const st = await $.fs.stat(path)
    if (st.kind === 'dir') {
      for (const e of await $.fs.list(path)) await removeTree($, `${path}/${e.name}`)
    }
    await $.fs.remove(path)
  }
  const dirOf = async ($: any, id: string) => `${await rootOf($)}/pages/${id}`

  const loadIndex = async ($: any): Promise<Index> => ((await $.store.get('index')) as Index) ?? {}
  const saveIndex = async ($: any, idx: Index) => $.store.set('index', idx)

  const readFile = async ($: any, p: string) => ((await $.fs.exists(p)) ? $.fs.read(p) : undefined)

  const ok = () => {
    fails = 0
  }
  const fail = ($: any, err: unknown) => {
    fails++
    $.ui.log(`notion-smart 失敗（${fails}/${MAX_FAILS}）：${String(err).slice(0, 200)}`)
    if (fails >= MAX_FAILS && !breakerOpen) {
      breakerOpen = true
      $.ui.toast(`notion-smart 連續失敗 ${MAX_FAILS} 次，本 session 已改回原生 Notion MCP`)
    }
  }

  // 從 Notion 抓最新內容（在 mod 內呼叫，不進 context）
  // 超過 MCP 輸出上限時，Claude Code 會把完整結果存檔、只回一段說明：改讀那個檔
  const resolveSaved = async ($: any, text: string): Promise<string> => {
    // macOS 為 /…，Windows 為 C:\…
    const p = text.match(/Output has been saved to ((?:\/|[A-Za-z]:[\\/])\S+?\.(?:txt|json))/)?.[1]
    return p && text.length < 5000 ? ((await $.fs.read(p)) as string) : text
  }

  const fetchFresh = async ($: any, id: string): Promise<string> => {
    const r = await $.mcp.call(SERVER, 'notion-fetch', { id })
    const text = textOfMcp(r)
    if (r.isError) throw new Error(`notion-fetch 失敗：${text.slice(0, 300)}`)
    return resolveSaved($, text)
  }

  const gitDiff = async ($: any, dir: string, a: string, b: string): Promise<string> => {
    const pa = `${dir}/.a.md`
    const pb = `${dir}/.b.md`
    await $.fs.write(pa, a + '\n')
    await $.fs.write(pb, b + '\n')
    const r = await $.process.run(['git', 'diff', '--no-index', '--no-color', '-U2', '--', pa, pb])
    if (r.exitCode !== 0 && r.exitCode !== 1) throw new Error(`git diff 失敗：${r.stderr}`)
    const body = r.stdout.split('\n').filter((l: string) => !/^(diff --git|index |--- |\+\+\+ )/.test(l)).join('\n')
    return body.length > DIFF_LIMIT ? body.slice(0, DIFF_LIMIT) + `\n…（差異過長，已截斷；共 ${body.length} 字元）` : body
  }

  // 存進快取；回傳是否跟上次不同
  const remember = async ($: any, id: string, raw: string, source: 'read' | 'agent') => {
    const p = parseFetch(raw)
    const text = normalize(p.body)
    const dir = await dirOf($, id)
    const idx = await loadIndex($)
    const old = idx[id]
    const hash = hashOf(text)
    const changed = !!old && old.hash !== hash
    if (changed) {
      const cur = await readFile($, `${dir}/current.md`)
      if (cur !== undefined) await $.fs.write(`${dir}/previous.md`, cur)
    }
    if (!old || changed) await $.fs.write(`${dir}/current.md`, text)
    const now = Date.now()
    idx[id] = {
      ...(old ?? {}),
      id,
      title: p.title,
      chars: text.length,
      hash,
      fetchedAt: now,
      lastAccess: now,
      editedAt: p.edited ?? old?.editedAt,
      lastSource: changed || !old ? source : old.lastSource,
      changedAt: changed ? now : old?.changedAt,
    }
    await saveIndex($, idx)
    return { text, meta: idx[id], changed, prevFetchedAt: old?.fetchedAt }
  }

  // 取得頁面：快取夠新就用快取，否則重抓
  const getPage = async ($: any, id: string) => {
    const idx = await loadIndex($)
    const m = idx[id]
    if (m && !bypass && m.fetchedAt > cacheEpoch && Date.now() - m.fetchedAt < FRESH_MS) {
      const cur = await readFile($, `${await dirOf($, id)}/current.md`)
      if (cur !== undefined) {
        m.lastAccess = Date.now()
        await saveIndex($, idx)
        return { text: cur as string, meta: m, changed: false, prevFetchedAt: m.fetchedAt }
      }
    }
    return remember($, id, await fetchFresh($, id), 'read')
  }

  const summarize = async ($: any, id: string, text: string, meta: Meta, secs: Sec[], purpose?: string) => {
    const dir = await dirOf($, id)
    if (!purpose && meta.summaryHash === meta.hash) {
      const cached = await readFile($, `${dir}/summary.md`)
      if (cached) return cached as string
    }
    const r = await $.model.complete({
      model: SUMMARY_MODEL,
      maxTokens: 2500,
      system:
        `你是文件摘要器。依下列規格輸出繁體中文，不要加其他內容：\n` +
        `## 摘要\n（${SUMMARY_LIMIT} 字元以內，說明頁面目的、重點與結論；每個重點標上來源段落編號，例如 [§3]）\n` +
        `## 關鍵資料（原文照錄）\n（數字、日期、人名、指令、網址、版本號等，逐字照抄原文並標 [§n]，最多 15 條）\n` +
        `## 未涵蓋\n（摘要略過、但可能重要的段落編號與一句說明）\n` +
        `規則：不得推測原文沒寫的內容；沒把握的寫「原文未明」。`,
      prompt:
        `閱讀目的：${purpose || '通用了解'}\n\n段落大綱（編號由程式產生，請沿用）：\n${outlineOf(secs, text.split('\n'))}\n\n` +
        `頁面內容（大段程式碼已折疊，關鍵資料不要照抄折疊標記）：\n${foldCode(text).slice(0, 400000)}`,
    })
    if (!r.isAnswered) throw new Error(`摘要失敗：${r.reason}`)
    if (!purpose) {
      await $.fs.write(`${dir}/summary.md`, r.text)
      const idx = await loadIndex($)
      if (idx[id]) {
        idx[id].summaryHash = meta.hash
        await saveIndex($, idx)
      }
    }
    return r.text as string
  }

  const header = (meta: Meta, secs: Sec[], changed: boolean, prev?: number) =>
    `[notion-smart] 「${meta.title}」（${meta.id}），共 ${meta.chars} 字元、${secs.length} 段` +
    (meta.editedAt ? `，最後編輯 ${meta.editedAt}` : '') +
    (changed && prev ? `\n⚠️ 自上次讀取（${new Date(prev).toISOString()}）後此頁已被修改，可用 notion_diff 查看差異。` : '')

  const footer = (meta: Meta) =>
    `\n\n—\n以上為摘要（原文 ${meta.chars} 字元）。需要原文時請依序使用：\n` +
    `1. notion_grep {page, pattern}：頁內搜尋，列出全部匹配\n` +
    `2. notion_read {page, section: "n" 或 "n.k"}：讀取指定段落（大段程式碼會折疊）\n` +
    `3. notion_read {page, full: true}：全文（需先試過 1 或 2）\n` +
    `標註「多為程式碼」的段落，非必要不要讀；要看完整程式碼時加 code: true`

  // 依長度決定回傳原文或摘要
  const renderPage = async ($: any, id: string, got: any, purpose?: string) => {
    const secs = sectionsOf(got.text)
    const head = header(got.meta, secs, got.changed, got.prevFetchedAt)
    if (bypass) return `${head}\n\n${got.text}`
    if (got.text.length <= SHORT_LIMIT) return `${head}\n\n${foldCode(got.text)}`
    let body: string
    try {
      body = await summarize($, id, got.text, got.meta, secs, purpose)
    } catch (err) {
      fail($, err)
      body = `（摘要失敗，改顯示開頭 2000 字元）\n${got.text.slice(0, 2000)}`
    }
    lastSummaryAt = Date.now()
    return `${head}\n\n## 段落大綱\n${outlineOf(secs, got.text.split('\n'))}\n\n${body}${footer(got.meta)}`
  }

// ───────── 註冊 ─────────
export const register: Register = on => {
  // ───────── session 開始：註冊工具與指令、清理快取 ─────────
  on('session.start', async ($, e, next) => {
    const pageProp = { type: 'string', description: 'Notion 頁面 URL 或 ID' }
    await $.tool.register({
      name: 'notion_read',
      isDeferred: false,
      description:
        '讀取 Notion 頁面（優先於 notion-fetch 使用）。短頁回傳原文；長頁回傳段落大綱與摘要，' +
        '再用 section 讀指定段落。可傳 purpose（閱讀目的）讓摘要聚焦。full:true 取全文，需先試過 section 或 notion_grep。',
      inputSchema: {
        type: 'object',
        properties: {
          page: pageProp,
          section: { type: 'string', description: '段落編號，見大綱的 §n，可用分層編號如 "15.3"' },
          purpose: { type: 'string', description: '閱讀目的，例如「找部署步驟」' },
          full: { type: 'boolean', description: '回傳全文（或搭配 section 回傳整段，不再分層）' },
          code: { type: 'boolean', description: '不折疊程式碼，回傳完整程式碼區塊；非必要不要用' },
        },
        required: ['page'],
      },
    })
    await $.tool.register({
      name: 'notion_grep',
      isDeferred: false,
      description: '在單一 Notion 頁面內搜尋，回傳全部匹配行（含行號與上下文）。pattern 可為文字或正規表達式，不分大小寫。',
      inputSchema: {
        type: 'object',
        properties: {
          page: pageProp,
          pattern: { type: 'string' },
          context: { type: 'integer', description: '上下文行數，預設 1' },
        },
        required: ['page', 'pattern'],
      },
    })
    await $.tool.register({
      name: 'notion_diff',
      isDeferred: false,
      description:
        '檢查 Notion 頁面自 agent 上次讀取後是否被用戶修改；只回傳差異，不回傳全文。確認用戶是否手動修改時一律用這個，不要重讀整頁。',
      inputSchema: { type: 'object', properties: { page: pageProp }, required: ['page'] },
    })
    await $.command.register({ name: 'notion-raw', description: 'notion-smart：切換原文模式（不摘要、不攔截）' })
    await $.command.register({ name: 'notion-cache', description: 'notion-smart：快取狀態；加 clear 清空', argumentHint: '[clear]' })

    // 清理：超過 TTL 或超過頁數上限（LRU）
    try {
      const idx = await loadIndex($)
      const root = await rootOf($)
      const cutoff = Date.now() - TTL_DAYS * 86400000
      const sorted = Object.values(idx).sort((a, b) => b.lastAccess - a.lastAccess)
      const drop = sorted.filter((m, i) => m.lastAccess < cutoff || i >= MAX_PAGES)
      for (const m of drop) {
        if (/^[0-9a-f]{32}$/.test(m.id)) await removeTree($, `${root}/pages/${m.id}`)
        delete idx[m.id]
      }
      if (drop.length) await saveIndex($, idx)
    } catch {}
    return next(e)
  })

  // ───────── 攔截原生 notion-fetch ─────────
  on('tool.call', { tool: FETCH }, async ($, e: any, next) => {
    const id = pageIdOf(e.id)
    // 自己（$.mcp.call）發出的呼叫直接放行，避免重複攔截
    if (next.origin.plugin === $.plugin.name) return next(e)
    if (bypass || breakerOpen || !id) return next(e)
    const ran: any = await next(e)
    if (ran.deny !== undefined || ran.isError || typeof ran.text !== 'string') return ran
    try {
      const raw = await resolveSaved($, ran.text)
      const kind = parseFetch(raw).type
      if (kind ? kind !== 'page' : /<data-source\b/.test(raw.slice(0, 3000))) return ran // 非頁面，不處理
      const got = await remember($, id, raw, 'read')
      const out = await renderPage($, id, got)
      ok()
      return { result: out }
    } catch (err) {
      fail($, err)
      return ran
    }
  }).catch(($, e, next) => (next.called ? { deny: 'notion-smart 內部錯誤，請重試一次 notion-fetch' } : next(e)))

  // ───────── 攔截 notion-update-page：先偵測用戶修改，寫入後更新基準 ─────────
  on('tool.call', { tool: UPDATE }, async ($, e: any, next) => {
    const id = pageIdOf(e.page_id)
    if (breakerOpen || !id) return next(e)
    try {
      const idx = await loadIndex($)
      if (idx[id]) {
        const fresh = bodyOf(await fetchFresh($, id))
        if (hashOf(fresh) !== idx[id].hash) {
          const dir = await dirOf($, id)
          const cur = ((await readFile($, `${dir}/current.md`)) as string) ?? ''
          await $.fs.write(`${dir}/user-change.diff`, await gitDiff($, dir, cur, fresh))
          idx[id].pendingUserDiff = true
          await saveIndex($, idx)
        }
      }
    } catch (err) {
      fail($, err)
    }
    const ran: any = await next(e)
    if (ran.deny === undefined && !ran.isError) {
      try {
        await remember($, id, await fetchFresh($, id), 'agent')
        ok()
      } catch (err) {
        fail($, err)
      }
    }
    return ran
  }).catch(($, e, next) => (next.called ? { deny: 'notion-smart 內部錯誤：頁面可能已更新，請先用 notion_diff 確認' } : next(e)))

  // ───────── notion_read ─────────
  on('tool.call', { tool: T_READ }, async ($, e: any) => {
    const id = pageIdOf(e.page)
    if (!id) return { result: `notion-smart：看不出頁面 ID：${e.page}` }
    try {
      const got = await getPage($, id)
      const secs = sectionsOf(got.text)
      const lines = got.text.split('\n')
      const fold = (t: string) => (e.code || bypass ? t : foldCode(t))
      if (e.section !== undefined && e.section !== null && String(e.section).trim() !== '') {
        triedPartial.add(id)
        const path = String(e.section).replace(/^§/, '').trim()
        const node = resolvePath(lines, secs, path)
        if (!node) return { result: `沒有 §${path}。大綱：\n${outlineOf(secs, lines)}` }
        const raw = lines.slice(node.start, node.end).join('\n')
        const body = fold(raw)
        const kids = childrenOf(lines, node.start, node.end)
        const title = `[notion-smart] 「${got.meta.title}」§${path} ${node.title}`
        // 折疊後還是太大、又有子段落：先給子段落大綱，不整段倒出
        if (body.length > SPLIT_LIMIT && kids.length > 0 && !e.full) {
          const intro = fold(lines.slice(node.start, kids[0]!.start).join('\n')).slice(0, 1500)
          const kidLines = kids.map((k, j) => lineOf(`${path}.${j + 1}`, k.title, lines.slice(k.start, k.end).join('\n'), 0))
          ok()
          return {
            result:
              `${title}（${raw.length} 字元，折疊程式碼後 ${body.length}）\n` +
              `內容較多，請指定子段落（或加 full:true 讀整段）：\n${kidLines.join('\n')}` +
              (intro.trim() ? `\n\n段落開頭：\n${intro}` : ''),
          }
        }
        ok()
        return { result: `${title}\n\n${body}` }
      }
      if (e.full) {
        const gated = got.text.length > SHORT_LIMIT && !bypass && !allowFullOnce && !triedPartial.has(id) && !fullWarned.has(id)
        if (gated) {
          fullWarned.add(id)
          return {
            result:
              `此頁 ${got.text.length} 字元。請先用 notion_grep 或 notion_read {section} 縮小範圍；` +
              `若確定需要全文，再呼叫一次 full:true。\n\n段落大綱：\n${outlineOf(secs, lines)}`,
          }
        }
        allowFullOnce = false
        ok()
        return { result: `${header(got.meta, secs, false)}\n\n${fold(got.text)}` }
      }
      const out = await renderPage($, id, got, e.purpose)
      ok()
      return { result: out }
    } catch (err) {
      fail($, err)
      return { result: `notion-smart 讀取失敗：${String(err).slice(0, 300)}。可改用 notion-fetch。` }
    }
  }).catch(() => ({ result: 'notion-smart 內部錯誤，可改用 notion-fetch。' }))

  // ───────── notion_grep ─────────
  on('tool.call', { tool: T_GREP }, async ($, e: any) => {
    const id = pageIdOf(e.page)
    if (!id) return { result: `notion-smart：看不出頁面 ID：${e.page}` }
    try {
      triedPartial.add(id)
      const got = await getPage($, id)
      let re: RegExp
      try {
        re = new RegExp(e.pattern, 'i')
      } catch {
        re = new RegExp(String(e.pattern).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
      }
      const ctx = Math.max(0, Math.min(5, e.context ?? 1))
      const lines = got.text.split('\n')
      const hits = lines.map((l, i) => (re.test(l) ? i : -1)).filter(i => i >= 0)
      const shown = hits.slice(0, GREP_MAX)
      const blocks: string[] = []
      let last = -99
      let cur: string[] = []
      for (const h of shown) {
        if (h - ctx > last + 1 && cur.length) {
          blocks.push(cur.join('\n'))
          cur = []
        }
        for (let i = Math.max(h - ctx, last + 1); i <= Math.min(h + ctx, lines.length - 1); i++)
          cur.push(`${i === h ? 'L' + (i + 1) + ':' : '  ' + (i + 1) + '-'} ${lines[i]}`)
        last = Math.min(h + ctx, lines.length - 1)
      }
      if (cur.length) blocks.push(cur.join('\n'))
      ok()
      return {
        result:
          `[notion-smart] 「${got.meta.title}」搜尋 /${e.pattern}/：共 ${hits.length} 處` +
          (hits.length > GREP_MAX ? `（只顯示前 ${GREP_MAX} 處）` : '') +
          `\n\n${blocks.join('\n--\n') || '（無匹配）'}`,
      }
    } catch (err) {
      fail($, err)
      return { result: `notion-smart 搜尋失敗：${String(err).slice(0, 300)}` }
    }
  }).catch(() => ({ result: 'notion-smart 內部錯誤，搜尋失敗。' }))

  // ───────── notion_diff ─────────
  on('tool.call', { tool: T_DIFF }, async ($, e: any) => {
    const id = pageIdOf(e.page)
    if (!id) return { result: `notion-smart：看不出頁面 ID：${e.page}` }
    try {
      const idx = await loadIndex($)
      const old = idx[id]
      const dir = await dirOf($, id)
      const parts: string[] = []
      if (old?.pendingUserDiff) {
        const d = await readFile($, `${dir}/user-change.diff`)
        parts.push(`⚠️ agent 上次寫入前，已偵測到用戶修改：\n${d ?? '（差異檔遺失）'}`)
        old.pendingUserDiff = false
        await saveIndex($, idx)
      }
      if (!old) {
        await remember($, id, await fetchFresh($, id), 'read')
        ok()
        return { result: `「${id}」沒有基準版本（agent 沒讀過這頁），已建立基準。之後再呼叫即可比較。` }
      }
      const cur = ((await readFile($, `${dir}/current.md`)) as string) ?? ''
      const fresh = bodyOf(await fetchFresh($, id))
      if (hashOf(fresh) === old.hash) {
        parts.push(`自 ${new Date(old.fetchedAt).toISOString()} 以來沒有新修改。`)
        if (old.lastSource === 'agent') parts.push('（最近一次變更是 agent 自己寫入的。）')
      } else {
        parts.push(`自 ${new Date(old.fetchedAt).toISOString()} 以來有修改：\n${await gitDiff($, dir, cur, fresh)}`)
        await remember($, id, fresh, 'read')
      }
      ok()
      return { result: `[notion-smart] 「${old.title}」\n${parts.join('\n\n')}` }
    } catch (err) {
      fail($, err)
      return { result: `notion-smart 比較失敗：${String(err).slice(0, 300)}` }
    }
  }).catch(() => ({ result: 'notion-smart 內部錯誤，比較失敗。' }))

  // ───────── 用戶回饋「有誤」：提示 agent 回頭核對原文，並放行一次全文 ─────────
  // 每輪開始：快取失效（用戶可能在兩輪之間改過 Notion）
  on('prompt.submit', async ($, e, next) => {
    cacheEpoch = Date.now()
    if (lastSummaryAt && Date.now() - lastSummaryAt < 30 * 60 * 1000 && FEEDBACK_RE.test(e.text)) {
      allowFullOnce = true
      return next({
        ...e,
        text:
          e.text +
          '\n\n（notion-smart 提示：先前回答可能依據 Notion 摘要。請用 notion_grep 或 notion_read {section} 核對原文，必要時可直接 full:true。）',
      })
    }
    return next(e)
  }).catch(($, e, next) => (next.called ? undefined : next(e)))

  // ───────── 指令 ─────────
  on('command.run', { command: 'notion-raw' }, async () => {
    bypass = !bypass
    return { text: `notion-smart 原文模式：${bypass ? '開（不攔截、不摘要）' : '關'}` }
  })

  on('command.run', { command: 'notion-cache' }, async ($, e: any) => {
    const idx = await loadIndex($)
    if (/clear/.test(String(e.args ?? e.text ?? ''))) {
      await removeTree($, `${await rootOf($)}/pages`)
      await saveIndex($, {})
      return { text: 'notion-smart 快取已清空。' }
    }
    const list = Object.values(idx).sort((a, b) => b.lastAccess - a.lastAccess)
    return {
      text:
        `notion-smart 快取：${list.length} 頁（上限 ${MAX_PAGES}，${TTL_DAYS} 天未用自動清除）` +
        `${breakerOpen ? '｜⚠️ 已熔斷' : ''}${bypass ? '｜原文模式' : ''}\n` +
        list.slice(0, 15).map(m => `- ${m.title}（${m.chars} 字元，${new Date(m.lastAccess).toISOString().slice(0, 10)}）`).join('\n'),
    }
  })
}
