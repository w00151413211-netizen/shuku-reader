// 生成「扩展离线词库」纯文本：data/offline-dict-full.txt
// 覆盖 ECDICT 中全部有词频排名的词（含生僻词/专有名词），由 js/dict-worker.js 在后台载入 IndexedDB。
// 用法：node tools/build-dict-full.cjs
const fs = require('fs')
const path = require('path')
const ROOT = '/tmp/dictpkg/node_modules/ecdict'
const CSV = process.env.ECDICT_CSV || path.join(ROOT, 'assets/ecdict.csv')
const OUT = path.join(__dirname, '..', 'data', 'offline-dict-full.txt')

function parseCSV(text) {
  const rows = []
  let row = [], field = '', i = 0, n = text.length, inQ = false
  while (i < n) {
    const c = text[i]
    if (inQ) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i += 2; continue } inQ = false; i++; continue }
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

const isWord = w => /^[a-z][a-z'’.\-]*$/i.test(w)
function firstSense(t) {
  if (!t) return ''
  const lines = String(t).split(/\r?\n|\\n/)
  let s = (lines.find(l => l.trim()) || '').trim()
  return s.replace(/\[[^\]]*\]/g, '').trim()
}

const raw = fs.readFileSync(CSV, 'utf8')
const matrix = parseCSV(raw)
const header = matrix[0].map(h => h.trim())
const I = name => header.indexOf(name)
const iWord = I('word'), iPh = I('phonetic'), iTrans = I('translation'), iPos = I('pos'), iFrq = I('frq')

const lines = []
for (let k = 1; k < matrix.length; k++) {
  const r = matrix[k]
  const word = (r[iWord] || '').trim().toLowerCase()
  const trans = (r[iTrans] || '').trim()
  if (!word || !trans || !isWord(word)) continue
  const frq = parseInt(r[iFrq], 10)
  if (!frq || frq <= 0) continue
  const def = firstSense(trans)
  if (!def) continue
  // 紧凑格式：word\tphonetic\tpos\tdef（清理 \r/\t，避免破坏行结构）
  lines.push([word, (r[iPh] || '').replace(/["\r]/g, ''), (r[iPos] || '').trim().replace(/\r/g, ''), def.replace(/[\r\t]/g, ' ')].join('\t'))
}
fs.mkdirSync(path.dirname(OUT), { recursive: true })
fs.writeFileSync(OUT, lines.join('\n') + '\n', 'utf8')
console.log('写出', OUT, '词条数', lines.length, '体积', (fs.statSync(OUT).size / 1024 / 1024).toFixed(2), 'MB')
