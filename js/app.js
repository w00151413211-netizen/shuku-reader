// 应用入口：书架、导入流程、阅读器调度、设置面板
import { makeBook } from '../lib/foliate/view.js?v=23'
import { addBook, getAllBooks, deleteBook, getBook, updateBook } from './store.js?v=23'
import { txtToEpub } from './txt2epub.js?v=23'
import { generateCover } from './covers.js?v=23'
import { Reader, openPanel, closePanel } from './reader.js?v=23'
import { uuid } from './util.js?v=23'
import { loadSettings, openSettings, closeSettings, applyChrome } from './settings.js?v=23'
import { translateWholeBook, getBookTranslation, deleteBookTranslation } from './translate-book.js?v=23'

const $ = id => document.getElementById(id)

function fmtMeta(v) {
  if (!v) return ''
  if (typeof v === 'string') return v
  if (Array.isArray(v)) return v.map(fmtMeta).join(', ')
  if (typeof v === 'object') return Object.values(v)[0] || ''
  return String(v)
}

function toast(msg) {
  const t = $('toast')
  t.textContent = msg
  t.classList.add('show')
  clearTimeout(toast._t)
  toast._t = setTimeout(() => t.classList.remove('show'), 1800)
}

function showView(name) {
  const reading = name === 'reader'
  // 阅读时把 html / body 都刷成阅读底色，配合 fixed 视图覆盖安全区，避免状态栏/底部露白
  document.documentElement.classList.toggle('reading', reading)
  document.body.classList.toggle('reading', reading)
  document.documentElement.style.backgroundColor = reading ? 'var(--reader-bg)' : ''
  $('library').classList.toggle('view-active', name === 'library')
  $('reader').classList.toggle('view-active', name === 'reader')
}

// ---------- 封面处理 ----------
// EPUB 里的封面有时 mediaType 缺失/错误（甚至是 xhtml 页面），直接塞进 <img> 会变成破图。
// 这里嗅探文件头修正 MIME，再统一缩放重编码成 data URL：既能显示，也不怕 blob URL 失效。
async function sniffImageType(blob) {
  try {
    const buf = new Uint8Array(await blob.slice(0, 16).arrayBuffer())
    const hex = [...buf].map(v => v.toString(16).padStart(2, '0')).join('')
    if (hex.startsWith('ffd8ff')) return 'image/jpeg'
    if (hex.startsWith('89504e47')) return 'image/png'
    if (hex.startsWith('47494638')) return 'image/gif'
    if (hex.startsWith('52494646') && hex.slice(16, 24) === '57454250') return 'image/webp'
    if (hex.startsWith('424d')) return 'image/bmp'
  } catch (e) { /* ignore */ }
  return null
}

async function coverToDataURL(blob) {
  if (!blob) return null
  if (typeof blob === 'string') return blob
  let b = blob
  if (!/^image\//i.test(b.type || '')) {
    const mt = await sniffImageType(b)
    if (!mt) return null // 不是图片（如封面指向 xhtml 页）→ 交给调用方生成文字封面
    b = new Blob([b], { type: mt })
  }
  try {
    const bmp = await createImageBitmap(b)
    const scale = Math.min(1, 640 / Math.max(bmp.width || 1, bmp.height || 1))
    const w = Math.max(1, Math.round(bmp.width * scale))
    const h = Math.max(1, Math.round(bmp.height * scale))
    const cv = document.createElement('canvas')
    cv.width = w; cv.height = h
    cv.getContext('2d').drawImage(bmp, 0, 0, w, h)
    bmp.close?.()
    return cv.toDataURL('image/jpeg', 0.82)
  } catch (e) {
    // 解码失败再退回原始字节的 data URL（少数格式 canvas 不支持）
    return await new Promise(res => {
      const fr = new FileReader()
      fr.onload = () => res(String(fr.result || '') || null)
      fr.onerror = () => res(null)
      fr.readAsDataURL(b)
    })
  }
}

function placeholderCover(title) {
  const ph = document.createElement('div')
  ph.className = 'ph'
  ph.textContent = title || '未命名'
  return ph
}

// ---------- 书架 ----------
let urlCache = []
let allBooks = []
let libQuery = ''

async function renderLibrary() {
  const books = await getAllBooks()
  allBooks = books
  const grid = $('book-grid')
  const empty = $('empty-state')
  urlCache.forEach(u => URL.revokeObjectURL(u))
  urlCache = []
  grid.innerHTML = ''
  empty.classList.toggle('show', books.length === 0)
  empty.classList.toggle('hide', books.length > 0)

  const pending = []
  for (const b of books) {
    const card = document.createElement('div')
    card.className = 'book-card'
    // 搜索索引：书名 + 作者 + 格式
    card.dataset.search = `${b.title || ''} ${b.author || ''} ${b.format || ''}`.toLowerCase()

    const cover = document.createElement('div')
    cover.className = 'book-cover'

    const pct = Math.round((Number(b.progress?.fraction) || 0) * 100)

    let src = null
    if (typeof b.cover === 'string' && b.cover) src = b.cover
    else if (b.cover instanceof Blob) {
      const u = URL.createObjectURL(b.cover)
      urlCache.push(u); src = u
    }

    if (src) {
      const img = document.createElement('img')
      img.src = src
      img.alt = b.title
      // 老记录里的坏封面（MIME 错/指向 xhtml）会加载失败 → 换文字封面并顺手修好存库
      img.onerror = async () => {
        img.remove()
        cover.prepend(placeholderCover(b.title))
        if (card.dataset.repairing) return
        card.dataset.repairing = '1'
        try {
          const fixed = await coverToDataURL(await generateCover(b.title, b.author))
          if (!fixed) return
          await updateBook(b.id, { cover: fixed })
          // 修好后立刻就地换成新封面，不用等下次重绘书架
          cover.querySelector('.ph')?.remove()
          const ni = document.createElement('img')
          ni.src = fixed; ni.alt = b.title
          cover.prepend(ni)
        } catch (e) { /* ignore */ }
      }
      cover.append(img)
    } else {
      cover.append(placeholderCover(b.title))
    }

    // 封面底部进度条
    if (pct > 0) {
      const bar = document.createElement('div')
      bar.className = 'book-progress'
      const fill = document.createElement('span')
      fill.style.width = Math.min(100, pct) + '%'
      bar.append(fill)
      cover.append(bar)
    }

    const title = document.createElement('div')
    title.className = 'book-title'
    title.textContent = b.title
    const author = document.createElement('div')
    author.className = 'book-author'
    author.textContent = `${b.author || '未知'} · ${(b.format || '').toUpperCase()}`

    const prog = document.createElement('div')
    prog.className = 'book-progress-text' + (pct > 0 ? '' : ' idle')
    prog.textContent = pct > 0 ? `已读 ${pct}%` : '未开始'

    const del = document.createElement('button')
    del.className = 'del'
    del.textContent = '✕'
    del.title = '删除'
    del.onclick = async (e) => {
      e.stopPropagation()
      if (confirm(`确定删除《${b.title}》？`)) {
        await deleteBook(b.id)
        await renderLibrary()
      }
    }
    cover.append(del)

    card.append(cover, title, author, prog)
    bindCardPress(card, b)
    grid.append(card)
    pending.push({ cover, b })
  }

  // 「已译」徽标异步补：以前是在循环里逐本 await 翻译缓存，10 本书 = 10 次串行
  // IndexedDB 往返，书架要等全部读完才出图 —— 启动慢的主因之一。改成先出卡片再并发补。
  Promise.all(pending.map(async ({ cover, b }) => {
    let rec = null
    try { rec = await getBookTranslation(b.id) } catch (e) { return }
    if (!rec) return
    const partial = !!rec.partial
    const cov = typeof rec.coverage === 'number' ? Math.round(rec.coverage * 100) : null
    const badge = document.createElement('div')
    badge.className = 'book-badge' + (partial ? ' partial' : '')
    badge.textContent = partial ? (cov ? `部分译 ${cov}%` : '部分译') : '已译'
    if (partial) badge.title = '翻译未完成，联网后长按这本书可继续补全'
    cover.append(badge)
  })).catch(() => {})

  applyLibraryFilter()
}

// 书架搜索过滤（即时，无需重绘整格）
function applyLibraryFilter() {
  const grid = $('book-grid')
  if (!grid) return
  const q = libQuery.trim().toLowerCase()
  let shown = 0
  grid.querySelectorAll('.book-card').forEach(card => {
    const hit = !q || (card.dataset.search || '').includes(q)
    card.hidden = !hit
    if (hit) shown++
  })
  const old = grid.querySelector('.no-result')
  if (q && !shown) {
    const txt = `没有匹配「${libQuery.trim()}」的书籍`
    if (old) old.textContent = txt
    else {
      const d = document.createElement('div')
      d.className = 'no-result'
      d.textContent = txt
      grid.append(d)
    }
  } else if (old) old.remove()
}

// 搜索框：点放大镜展开，输入 200ms 防抖
function wireLibrarySearch() {
  const bar = $('lib-search')
  const input = $('lib-search-input')
  const btn = $('lib-search-btn')
  const clearBtn = $('lib-search-clear')
  if (!bar || !input || !btn) return
  const setOpen = on => {
    bar.hidden = !on
    btn.classList.toggle('on', on)
    if (on) setTimeout(() => input.focus(), 40)
    else { input.value = ''; libQuery = ''; applyLibraryFilter() }
  }
  btn.addEventListener('click', () => setOpen(bar.hidden))
  clearBtn?.addEventListener('click', () => {
    input.value = ''; libQuery = ''; applyLibraryFilter(); input.focus()
  })
  let timer = 0
  input.addEventListener('input', () => {
    clearTimeout(timer)
    // 防抖 200ms：避免每个按键都遍历 DOM
    timer = setTimeout(() => { libQuery = input.value; applyLibraryFilter() }, 200)
  })
  input.addEventListener('keydown', e => { if (e.key === 'Escape') setOpen(false) })
}

// ---------- 书架长按菜单（一键整本翻译）----------
let _pressTimer = null
let _longPressed = false
let _curBook = null
let _abortCtrl = null

function hideBookMenu() {
  document.getElementById('book-menu').hidden = true
  document.getElementById('modal-backdrop').hidden = true
}

async function showBookMenu(book, x, y) {
  _curBook = book
  const menu = document.getElementById('book-menu')
  document.getElementById('book-menu-title').textContent = book.title || '未命名'
  let hasTrans = false
  try { hasTrans = !!(await getBookTranslation(book.id)) } catch (e) {}
  document.getElementById('bm-clear').hidden = !hasTrans
  menu.hidden = false
  document.getElementById('modal-backdrop').hidden = false
  // 定位：避免超出视口
  const r = menu.getBoundingClientRect()
  const px = Math.max(8, Math.min(x - r.width / 2, window.innerWidth - r.width - 8))
  const py = Math.max(60, Math.min(y - 12, window.innerHeight - r.height - 8))
  menu.style.left = px + 'px'
  menu.style.top = py + 'px'
}

function bindCardPress(card, book) {
  let startX = 0, startY = 0
  const start = e => {
    _longPressed = false
    const p = e.touches ? e.touches[0] : e
    startX = p.clientX; startY = p.clientY
    clearTimeout(_pressTimer)
    _pressTimer = setTimeout(() => {
      _longPressed = true
      showBookMenu(book, startX, startY)
    }, 500)
  }
  const move = e => {
    const p = e.touches ? e.touches[0] : e
    if (Math.abs(p.clientX - startX) > 10 || Math.abs(p.clientY - startY) > 10) clearTimeout(_pressTimer)
  }
  const end = () => clearTimeout(_pressTimer)
  card.addEventListener('touchstart', start, { passive: true })
  card.addEventListener('touchmove', move, { passive: true })
  card.addEventListener('touchend', end)
  card.addEventListener('mousedown', start)
  card.addEventListener('mousemove', move)
  card.addEventListener('mouseup', end)
  card.addEventListener('contextmenu', e => {
    e.preventDefault()
    _longPressed = true
    showBookMenu(book, e.clientX, e.clientY)
  })
  card.addEventListener('click', e => {
    if (_longPressed) { _longPressed = false; e.preventDefault(); e.stopPropagation(); return }
    openReader(book.id)
  })
}

function bindBookMenu() {
  document.getElementById('bm-translate').onclick = () => { hideBookMenu(); startBookTranslate(_curBook) }
  document.getElementById('bm-clear').onclick = () => {
    const book = _curBook
    hideBookMenu()
    if (!book) return
    if (confirm(`清除《${book.title}》的整本翻译缓存？`)) {
      deleteBookTranslation(book.id).then(() => { toast('已清除翻译缓存'); renderLibrary() }).catch(() => {})
    }
  }
  document.getElementById('bm-open').onclick = () => { const b = _curBook; hideBookMenu(); if (b) openReader(b.id) }
  document.getElementById('bm-cancel').onclick = hideBookMenu
  document.getElementById('modal-backdrop').addEventListener('click', hideBookMenu)
}

// 整本翻译：在线翻译一次并缓存，之后离线可读
let _translating = false

function tmEls() {
  return {
    modal: document.getElementById('translate-modal'),
    backdrop: document.getElementById('modal-backdrop'),
    fill: document.getElementById('tm-fill'),
    pct: document.getElementById('tm-pct'),
    status: document.getElementById('tm-status'),
    title: document.getElementById('tm-title'),
    cancel: document.getElementById('tm-cancel'),
  }
}

function closeTranslateModal() {
  const { modal, backdrop, cancel } = tmEls()
  if (modal) modal.hidden = true
  if (backdrop) backdrop.hidden = true
  if (cancel) { cancel.disabled = false; cancel.textContent = '取消' }
}

async function startBookTranslate(book) {
  if (!book) return
  if (_translating) { toast('翻译正在进行中，请稍候'); return }
  if (navigator.onLine === false) { toast('需要联网才能完成首次翻译'); return }
  const { modal, backdrop, fill, pct, status, title, cancel } = tmEls()
  fill.style.width = '0%'; pct.textContent = '0%'
  title.textContent = '整本翻译中…'
  status.textContent = '正在解析全书…'
  if (cancel) { cancel.disabled = false; cancel.textContent = '取消' }
  modal.hidden = false; backdrop.hidden = false

  _translating = true
  _abortCtrl = new AbortController()
  const startedAt = Date.now()
  try {
    const res = await translateWholeBook(book.file, book.id, {
      signal: _abortCtrl.signal,
      onPhase: ph => {
        if (ph === 'extract') status.textContent = '正在解析全书…'
        else if (ph === 'words') status.textContent = '正在预缓存生词（查词离线可用）…'
      },
      onProgress: ({ phase, done, total, skipped }) => {
        const p = total ? Math.min(100, Math.round(done / total * 100)) : 0
        fill.style.width = p + '%'; pct.textContent = p + '%'
        if (phase === 'paragraph') {
          status.textContent = `正在翻译正文 ${done}/${total}…` + (skipped ? `（跳过 ${skipped}）` : '')
        } else if (phase === 'words') {
          status.textContent = `正在预缓存生词 ${done}/${total}…`
        } else if (phase === 'done') {
          status.textContent = '完成'
        }
      },
    })
    const secs = Math.round((Date.now() - startedAt) / 1000)
    status.textContent = `已完成：翻译 ${res.paraCount}/${res.total} 段、缓存生词 ${res.wordCount} 个（${secs}s）` +
      (res.missing ? `；${res.missing} 段未取到译文，可再点一次补全` : '')
    fill.style.width = '100%'; pct.textContent = '100%'
    if (cancel) cancel.textContent = '关闭'
    toast('整本已翻译并缓存，离线可读')
    setTimeout(() => { if (!_translating) closeTranslateModal() }, 1500)
    renderLibrary() // 刷新「已译」徽标
  } catch (e) {
    // 关键：任何异常都必须让用户看到，而不是停在 0% 的假死状态
    const aborted = e && e.name === 'AbortError'
    const msg = aborted ? '已取消，已保存已译部分（下次可续译）' : (e?.message || String(e))
    fill.style.width = '0%'; pct.textContent = '0%'
    title.textContent = aborted ? '已取消' : '翻译失败'
    status.textContent = msg
    if (cancel) { cancel.disabled = false; cancel.textContent = '关闭' }
    toast((aborted ? '' : '翻译失败：') + msg)
    console.warn('[translate] 整本翻译中断:', e)
    renderLibrary()
  } finally {
    _translating = false
    _abortCtrl = null
  }
}

// 取消整本翻译：先给出手势反馈，再中止请求
document.getElementById('tm-cancel')?.addEventListener('click', () => {
  if (!_translating) { closeTranslateModal(); return }
  const { status, cancel } = tmEls()
  if (cancel) { cancel.disabled = true; cancel.textContent = '正在取消…' }
  if (status) status.textContent = '正在取消，保存已译部分…'
  _abortCtrl?.abort()
  // 兜底：3.5s 内仍未结束（极端情况下底层请求未响应 abort），强制关闭弹窗
  setTimeout(() => { if (!_translating) closeTranslateModal() }, 3500)
})

// ---------- 导入 ----------
function makeRecord(file, { format, title, author, language, file: data, cover }) {
  return {
    id: uuid(),
    format, title, author, language,
    size: file.size, addedAt: Date.now(),
    cover: cover || null, file: data, progress: null, bookmark: false,
  }
}

function guessMeta(text, fallback) {
  let title = fallback
  let author = ''
  const lines = text.split(/\n/).map(l => l.trim()).filter(Boolean).slice(0, 30)
  for (const l of lines) {
    const m = l.match(/(?:作者|著|撰)[：:\s]+(.+)/)
    if (m && !author) author = m[1].replace(/[《》]/g, '').slice(0, 40)
  }
  return { title, author }
}

async function importFile(file) {
  toast('正在导入：' + file.name)
  try {
    const lower = file.name.toLowerCase()
    let record
    if (lower.endsWith('.txt')) {
      const text = await file.text()
      const base = file.name.replace(/\.txt$/i, '')
      const { title, author } = guessMeta(text, base)
      const epub = await txtToEpub({ title, author, text, lang: 'zh' })
      const cover = await coverToDataURL(await generateCover(title, author))
      const epubFile = new File([epub], (title || 'book') + '.epub', { type: 'application/epub+zip' })
      record = makeRecord(file, { format: 'txt', title, author, language: 'zh', file: epubFile, cover })
    } else {
      const book = await makeBook(file)
      const meta = book.metadata || {}
      const title = fmtMeta(meta.title) || file.name.replace(/\.[^.]+$/, '')
      const author = fmtMeta(meta.author) || '未知'
      const language = fmtMeta(meta.language) || 'en'
      let cover = null
      try { cover = await coverToDataURL(await book.getCover?.()) } catch (e) { console.warn(e) }
      if (!cover) cover = await coverToDataURL(await generateCover(title, author))
      record = makeRecord(file, {
        format: lower.endsWith('.mobi') ? 'mobi' : 'epub',
        title, author, language, file, cover,
      })
    }
    await addBook(record)
    toast('已添加：' + record.title)
  } catch (e) {
    console.error(e)
    toast('导入失败：' + file.name)
  }
}

function openPicker() { $('file-input').click() }
$('add-btn').addEventListener('click', openPicker)
$('empty-add-btn').addEventListener('click', openPicker)
$('file-input').addEventListener('change', async (e) => {
  const files = [...e.target.files]
  e.target.value = ''
  for (const f of files) await importFile(f)
  await renderLibrary()
})

// ---------- 阅读器 ----------
let reader = null
const REOPEN_KEY = 'reader.reopen'
const BLANK_KEY = 'reader.blank'

// 白屏兜底：整页重载并自动回到本书。加次数/时间窗限制，避免「刷新→白屏→再刷新」死循环。
function blankReload(id) {
  let rec = null
  try { rec = JSON.parse(sessionStorage.getItem(BLANK_KEY) || 'null') } catch (e) {}
  const now = Date.now()
  const n = (rec && rec.id === id && now - rec.ts < 20000) ? (rec.n + 1) : 1
  sessionStorage.setItem(BLANK_KEY, JSON.stringify({ id, ts: now, n }))
  if (n > 2) return false
  sessionStorage.setItem(REOPEN_KEY, id)
  location.reload()
  return true
}

async function openReader(id, _retry = 0) {
  const record = await getBook(id)
  if (!record) return
  // 必须是单实例：Reader 构造时会给工具栏/文档挂监听，重复 new 会导致监听叠加
  // （表现为点一次翻页跳两页、点「译」被切换多次）。白屏恢复靠重建视图实现。
  if (!reader) reader = new Reader()
  window.__reader = reader
  loadSettings()
  closePanel('toc-panel')
  showView('reader')
  $('reader').classList.remove('bars-hidden')
  try {
    await reader.open(record)
    sessionStorage.removeItem(REOPEN_KEY)
    sessionStorage.removeItem(BLANK_KEY)
  } catch (e) {
    console.error('打开书籍失败：', e)
    try { reader.close() } catch (e2) {}
    // 白屏 / 渲染失败：先整体重建（最多重试 2 次，多数情况可恢复），仍失败则整页重载并自动回到本书
    if (e && e.code === 'BLANK' && _retry < 2) {
      toast(`正在重新渲染（第 ${_retry + 1} 次）…`)
      await new Promise(r => setTimeout(r, 320))
      return openReader(id, _retry + 1)
    }
    if (e && e.code === 'BLANK' && blankReload(id)) return
    showView('library')
    await renderLibrary()
    if (e && e.code === 'BLANK') { toast('这本书暂时无法渲染，请稍后重试或重新导入'); return }
    alert('打开书籍失败，可能是文件数据异常。请重新导入该 EPUB 后再试。')
  }
}

// 自动化测试入口（无副作用，可用于 e2e 直接打开指定书）
window.__openReader = openReader

// 自动恢复：上一次因为白屏触发了整页重载，回来自动打开那本书
window.addEventListener('load', () => {
  const id = sessionStorage.getItem(REOPEN_KEY)
  if (!id) return
  sessionStorage.removeItem(REOPEN_KEY)
  setTimeout(() => { openReader(id).catch(() => {}) }, 300)
})

$('reader-back').addEventListener('click', async () => {
  closePanel('toc-panel')
  reader.close()
  showView('library')
  await renderLibrary()
})

// 全局设置入口（书架右上角齿轮）
$('lib-settings-btn').addEventListener('click', () => {
  applyChrome()
  openSettings()
})

// 面板关闭：背景遮罩、关闭按钮
$('panel-backdrop').addEventListener('click', () => {
  closePanel('toc-panel')
  closeSettings()
})
document.querySelectorAll('[data-close]').forEach(b =>
  b.addEventListener('click', () => closePanel(b.dataset.close)))

// ---------- 初始化 ----------
// 先读设置再上色：否则深色/护眼用户会先看到一帧浅色（闪白）
loadSettings()
applyChrome()
bindBookMenu()
wireLibrarySearch()
renderLibrary()

// 扩展离线词库（生僻词/专有名词）首屏完全用不到，放到空闲时段再灌，
// 避免和「书架首屏渲染」抢主线程 / IndexedDB。
const prepareDict = () => import('./dictionary.js?v=23').then(m => m.prepareOfflineExt()).catch(() => {})
if ('requestIdleCallback' in window) requestIdleCallback(prepareDict, { timeout: 4000 })
else setTimeout(prepareDict, 2500)

// ---------- Service Worker（网络优先，发布即更新）----------
// 若历史版本注册过 cache-first 的旧 SW，会导致界面永远停留在旧缓存。
// 这里做一次「按版本号」的硬重置：注销旧 SW、清缓存，再注册新的网络优先 SW。
if ('serviceWorker' in navigator) {
  const SW_RESET_KEY = 'sw.reset.v13'
  window.addEventListener('load', async () => {
    try {
      if (localStorage.getItem(SW_RESET_KEY) !== '1') {
        const regs = await navigator.serviceWorker.getRegistrations()
        for (const r of regs) { try { await r.unregister() } catch (e) {} }
        if (window.caches) {
          const keys = await caches.keys()
          await Promise.all(keys.map(k => caches.delete(k)))
        }
        localStorage.setItem(SW_RESET_KEY, '1')
      }
      await navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' })
    } catch (e) { /* 忽略：不影响正常使用 */ }
  })
  // 新的 Service Worker 接管页面后自动刷新一次（每个会话仅一次），
  // 避免「新代码已部署、但当前页仍在用旧缓存」的情况。
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    try {
      if (sessionStorage.getItem('sw.reloaded') === '1') return
      sessionStorage.setItem('sw.reloaded', '1')
      location.reload()
    } catch (e) {}
  })
}
