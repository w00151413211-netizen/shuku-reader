// 从 ECDICT 生成内建离线词库（核心词 + 词形还原表）。
// 用法：node tools/build-dict.cjs [topN]
// 依赖：npm i ecdict csv-parse（已装在 /tmp/dictpkg，脚本会自动定位该包内的 ecdict.csv 与 lemma.json）
const fs = require('fs')
const path = require('path')

const TOP_N = Number(process.argv[2] || 30000)
const ROOT = '/tmp/dictpkg/node_modules/ecdict'
const CSV = process.env.ECDICT_CSV || path.join(ROOT, 'assets/ecdict.csv')
const LEMMA = process.env.ECDICT_LEMMA || path.join(ROOT, 'data/lemma.json')
const OUT_CORE = path.join(__dirname, '..', 'js', 'core-dict.js')
const OUT_LEMMA = path.join(__dirname, '..', 'js', 'lemma-map.js')

// 轻量 CSV 解析（支持引号内逗号/换行），避免引入第三方依赖
function parseCSV(text) {
  const rows = []
  let row = [], field = '', i = 0, n = text.length, inQ = false
  while (i < n) {
    const c = text[i]
    if (inQ) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 2; continue }
        inQ = false; i++; continue
      }
      field += c; i++; continue
    }
    if (c === '"') { inQ = true; i++; continue }
    if (c === ',') { row.push(field); field = ''; i++; continue }
    if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; i++; continue }
    if (c === '\r') { i++; continue }
    field += c; i++
  }
  if (field.length || row.length) { row.push(field); rows.push(row) }
  return rows
}

function loadParse() {
  return { parse: parseCSV }
}

const isWord = w => /^[a-z][a-z'’.\-]*$/i.test(w)
// 仅保留「真实屈折词形」（≥3 字母、纯字母），跳过 's 'm 're 等易歧义的小品词/缩写
const isCleanVariant = w => /^[a-z]{3,}$/i.test(w)

function firstSense(t) {
  if (!t) return ''
  // ECDICT 用字面 "\n" 作为义项分隔，需按真实换行或字面 \n 拆分
  const lines = String(t).split(/\r?\n|\\n/)
  let s = (lines.find(l => l.trim()) || '').trim()
  // 去掉 [网络]/[医]/[计] 等来源标签（保留释义主体）
  s = s.replace(/\r/g, '').replace(/\[[^\]]*\]/g, '').trim()
  return s
}

async function main() {
  const { parse } = loadParse()
  console.log('读取 ECDICT CSV:', CSV)
  const raw = fs.readFileSync(CSV, 'utf8')
  const matrix = parse(raw)
  const header = matrix[0].map(h => h.trim())
  const idx = name => header.indexOf(name)
  const iWord = idx('word'), iPh = idx('phonetic'), iTrans = idx('translation'),
        iPos = idx('pos'), iFrq = idx('frq')
  console.log('列:', header.join(','), '数据行:', matrix.length - 1)

  const scored = []
  for (let k = 1; k < matrix.length; k++) {
    const r = matrix[k]
    const word = (r[iWord] || '').trim()
    const trans = (r[iTrans] || '').trim()
    if (!word || !trans) continue
    if (!isWord(word)) continue
    const frq = parseInt(r[iFrq], 10)
    if (!frq || frq <= 0) continue          // 仅收录「有词频排名」的词（即真实常用词）
    scored.push({ word: word.toLowerCase(), phonetic: (r[iPh] || '').replace(/^"|"$/g, ''), pos: (r[iPos] || '').trim(), def: firstSense(trans), frq })
  }
  scored.sort((a, b) => a.frq - b.frq)        // frq 越小越常用
  const top = scored.slice(0, TOP_N)
  console.log('合格候选:', scored.length, '→ 取前', top.length)

  // 去重（同名不同词性合并，保留第一个）
  const core = {}
  for (const e of top) {
    if (core[e.word]) continue
    core[e.word] = [e.phonetic, e.pos, e.def].join('\t')
  }
  const keys = Object.keys(core).sort()
  const coreOut =
    '// 自动生成 —— 来自 ECDICT 的高频英→中核心离线词库（词形还原后查此表，毫秒级本地命中）\n' +
    '// 值格式：音标 \\t 词性 \\t 释义首义。请勿手改，改后由 tools/build-dict.cjs 重新生成。\n' +
    'export const CORE_DICT = ' + JSON.stringify(core) + '\n' +
    `export const CORE_SIZE = ${keys.length}\n`
  fs.writeFileSync(OUT_CORE, coreOut)
  console.log('写出', OUT_CORE, '词条数', keys.length, '体积', (fs.statSync(OUT_CORE).size / 1024 / 1024).toFixed(2), 'MB')

  // ---- 词形还原映射：只取高频 lemma 的「干净屈折形」 ----
  console.log('读取 lemma.json:', LEMMA)
  const lemma = JSON.parse(fs.readFileSync(LEMMA, 'utf8'))
  const byFreq = [...lemma].sort((a, b) => (b.frequency || 0) - (a.frequency || 0)).slice(0, 3000)
  const lmap = {}
  for (const ent of byFreq) {
    const base = (ent.word || '').toLowerCase()
    if (!isWord(base)) continue
    for (const v of (ent.variations || [])) {
      const lv = String(v).toLowerCase()
      if (lv === base) continue
      if (!isCleanVariant(lv)) continue      // 跳过 's 'm 等
      if (lmap[lv]) continue
      lmap[lv] = base
    }
  }
  const lout =
    '// 自动生成 —— 高频词的不规则屈折 → 原形的还原映射（如 went→go, children→child）。\n' +
    '// 查询离线词典前先做词形还原，保证点 went/running 也能命中 go/run。\n' +
    'export const LEMMA_MAP = ' + JSON.stringify(lmap) + '\n' +
    `export const LEMMA_SIZE = ${Object.keys(lmap).length}\n`
  fs.writeFileSync(OUT_LEMMA, lout)
  console.log('写出', OUT_LEMMA, '映射数', Object.keys(lmap).length, '体积', (fs.statSync(OUT_LEMMA).size / 1024).toFixed(1), 'KB')
}

main().catch(e => { console.error(e); process.exit(1) })
