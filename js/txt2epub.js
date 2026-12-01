// 将 TXT 文本转换为标准 EPUB（store 方式 ZIP），从而复用 foliate 的 EPUB 渲染管线
import { uuid } from './util.js?v=23'
const enc = new TextEncoder()

function strToBytes(str) { return enc.encode(str) }

const crcTable = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()
function crc32(bytes) {
  let crc = 0xFFFFFFFF
  for (let i = 0; i < bytes.length; i++) crc = (crc >>> 8) ^ crcTable[(crc ^ bytes[i]) & 0xFF]
  return (crc ^ 0xFFFFFFFF) >>> 0
}

// files: [{ name, bytes:Uint8Array }]，mimetype 必须放在首位
function zipStore(files) {
  const chunks = []
  const central = []
  let offset = 0
  const u16 = n => { const b = new Uint8Array(2); new DataView(b.buffer).setUint16(0, n, true); return b }
  const u32 = n => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n >>> 0, true); return b }

  for (const f of files) {
    const nameBytes = strToBytes(f.name)
    const crc = crc32(f.bytes)
    const size = f.bytes.length
    const local = [
      u32(0x04034b50), u16(20), u16(0), u16(0), u16(0), u16(0),
      u32(crc), u32(size), u32(size), u16(nameBytes.length), u16(0),
    ]
    chunks.push(...local, nameBytes, f.bytes)
    central.push([
      u32(0x02014b50), u16(20), u16(20), u16(0), u16(0), u16(0), u16(0),
      u32(crc), u32(size), u32(size), u16(nameBytes.length), u16(0), u16(0), u16(0), u16(0), u32(0),
      u32(offset), nameBytes,
    ])
    offset += 30 + nameBytes.length + size
  }

  const cdStart = offset
  let cdSize = 0
  for (const c of central) {
    for (const part of c) chunks.push(part)
    cdSize += c.reduce((s, p) => s + p.length, 0)
  }
  const eocd = [
    u32(0x06054b50), u16(0), u16(0), u16(files.length), u16(files.length),
    u32(cdSize), u32(cdStart), u16(0),
  ]
  for (const p of eocd) chunks.push(p)

  return new Blob(chunks, { type: 'application/epub+zip' })
}

function escapeXml(s) {
  return String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))
}

// 将纯文本切分为章节（按空行分段，按体积分组）
function splitText(text) {
  const normalized = text.replace(/\r\n?/g, '\n')
  const blocks = normalized.split(/\n\s*\n/).map(b => b.trim()).filter(Boolean)
  const headingRe = /^(第[一二三四五六七八九十百千0-9]+[章回节卷部篇]|Chapter\s+\d+|CHAPTER\s+\d+|[IVXLC]+\.?\s*$)/i
  const chapters = []
  let cur = { label: '', paras: [], size: 0 }
  let idx = 0
  const flush = () => {
    if (cur.paras.length) {
      idx++
      if (!cur.label) cur.label = `第 ${idx} 节`
      chapters.push(cur)
    }
    cur = { label: '', paras: [], size: 0 }
  }
  for (const block of blocks) {
    if (!cur.label && headingRe.test(block) && block.length <= 40) {
      cur.label = block
    }
    cur.paras.push(block)
    cur.size += block.length
    if (cur.size > 28000 || cur.paras.length > 120) flush()
  }
  flush()
  if (!chapters.length) chapters.push({ label: '正文', paras: blocks.length ? blocks : ['（空文件）'], size: 1 })
  return chapters
}

function chapterXHTML(label, paras, lang) {
  const body = paras.map(p =>
    `<p>${escapeXml(p).replace(/\n/g, '<br/>')}</p>`
  ).join('\n')
  return `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="${lang}" lang="${lang}">
<head><meta charset="utf-8"/><title>${escapeXml(label)}</title></head>
<body><h1 class="ct">${escapeXml(label)}</h1>${body}</body></html>`
}

export async function txtToEpub({ title, author = '', text, lang = 'zh' }) {
  const chapters = splitText(text)
  const manifest = []
  const spine = []
  const navPoints = []
  const files = []

  chapters.forEach((ch, i) => {
    const id = `c${i}`
    const href = `OEBPS/${id}.xhtml`
    files.push({ name: href, bytes: strToBytes(chapterXHTML(ch.label, ch.paras, lang)) })
    manifest.push(`<item id="${id}" href="${id}.xhtml" media-type="application/xhtml+xml"/>`)
    spine.push(`<itemref idref="${id}"/>`)
    navPoints.push(
      `<navPoint id="n${i}" playOrder="${i + 1}"><navLabel><text>${escapeXml(ch.label)}</text></navLabel><content src="${id}.xhtml"/></navPoint>`
    )
  })

  const opf = `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="bookid">urn:uuid:${uuid()}</dc:identifier>
    <dc:title>${escapeXml(title)}</dc:title>
    <dc:creator>${escapeXml(author || '未知')}</dc:creator>
    <dc:language>${lang}</dc:language>
    <meta property="dcterms:modified">${new Date().toISOString().slice(0, 19)}Z</meta>
  </metadata>
  <manifest>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
    ${manifest.join('\n    ')}
  </manifest>
  <spine toc="ncx">
    ${spine.join('\n    ')}
  </spine>
</package>`

  const ncx = `<?xml version="1.0" encoding="utf-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <head><meta name="dtb:uid" content="urn:uuid:${uuid()}"/><meta name="dtb:depth" content="1"/></head>
  <docTitle><text>${escapeXml(title)}</text></docTitle>
  <navMap>
    ${navPoints.join('\n    ')}
  </navMap>
</ncx>`

  const container = `<?xml version="1.0" encoding="utf-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>`

  // 顺序很重要：mimetype 必须是第一个，且未压缩
  const all = [
    { name: 'mimetype', bytes: strToBytes('application/epub+zip') },
    { name: 'META-INF/container.xml', bytes: strToBytes(container) },
    { name: 'OEBPS/content.opf', bytes: strToBytes(opf) },
    { name: 'OEBPS/toc.ncx', bytes: strToBytes(ncx) },
    ...files,
  ]
  const blob = zipStore(all)
  // foliate 用 file.name 做格式探测（endsWith），必须提供扩展名
  try { blob.name = (title || 'book') + '.epub' } catch (e) {}
  return blob
}
