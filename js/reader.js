// 阅读器：封装 foliate-view，负责渲染、设置套用、点词翻译、目录、进度、
// 成段中英翻译（点顶部「译」按钮）、亮度、朗读(TTS)
import { updateBook, getBookTranslation, deleteBookTranslation } from './store.js?v=23'
import { loadSettings, getSettings, applyToView, applyChrome, onApply, saveSettings, pickBestVoice, pickEdgeVoice, setBookLang } from './settings.js?v=23'
import { CloudTTS } from './edge-tts.js?v=23'
import { lookupWord } from './dict.js?v=23'

function escapeHtml(s) {
  return String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))
}

// 与整本翻译缓存的建键方式保持一致：折叠空白、去首尾空格
function normalize(t) {
  return String(t || '').replace(/\s+/g, ' ').trim()
}

function wordAtPoint(doc, x, y) {
  const range = doc.caretRangeFromPoint ? doc.caretRangeFromPoint(x, y) : null
  if (!range) return null
  const node = range.startContainer
  if (node.nodeType !== 3) return null
  const text = node.textContent
  let s = range.startOffset, e = range.startOffset
  const isCJK = /[一-鿿]/.test(text[s] || '')
  if (isCJK) {
    while (s > 0 && /[一-鿿]/.test(text[s - 1]) && e - s < 8) s--
    while (e < text.length && /[一-鿿]/.test(text[e]) && e - s < 8) e++
  } else {
    while (s > 0 && /[\p{L}\p{N}]/u.test(text[s - 1])) s--
    while (e < text.length && /[\p{L}\p{N}]/u.test(text[e])) e++
  }
  const word = text.slice(s, e).trim()
  if (!word) return null
  // 取被点单词的真实矩形（iframe 内坐标），供弹窗做边界碰撞检测
  let rect = null
  try {
    const r = doc.createRange()
    r.setStart(node, s)
    r.setEnd(node, e)
    const b = r.getBoundingClientRect()
    if (b && (b.width || b.height)) rect = b
  } catch (e) { /* 某些 WebKit 对 Range 取矩形会抛错，忽略即可 */ }
  return { word, cjk: isCJK, rect }
}

function openPanel(id) {
  const el = document.getElementById(id)
  if (!el) return
  el.classList.add('open')
  document.getElementById('panel-backdrop').classList.add('show')
  // 面板打开时淡出阅读器工具栏（避免遮罩后透出多余的关闭✕）
  document.getElementById('reader')?.classList.add('panel-open')
}
function closePanel(id) {
  document.getElementById(id)?.classList.remove('open')
  document.getElementById('panel-backdrop').classList.remove('show')
  document.getElementById('reader')?.classList.remove('panel-open')
}

// ---------- 翻译缓存 ----------
// 缓存键前缀升到 rt2：旧版本会把「中英混杂的逐词译文」缓存进 rt:，
// 不清掉的话即使修好了也会一直读到旧的垃圾译文。
const _transCache = new Map()
function transKey(t) { return 'rt2:' + String(t).slice(0, 200).trim() }
;(function purgeLegacyTransCache() {
  try {
    const dels = []
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i)
      if (k && k.startsWith('rt:')) dels.push(k)
    }
    dels.forEach(k => localStorage.removeItem(k))
  } catch (e) { /* ignore */ }
})()
function cacheGet(t) {
  if (_transCache.has(t)) return _transCache.get(t)
  try { const v = localStorage.getItem(transKey(t)); if (v) { _transCache.set(t, v); return v } } catch (e) {}
  return null
}
function cacheSet(t, v) { _transCache.set(t, v); try { localStorage.setItem(transKey(t), v) } catch (e) {} }

// 离线词典可用性门限：覆盖率低于此值就认为「译不准」，
// 宁可不出译文，也不输出中英混杂的垃圾（这是之前最影响观感的问题）。
const GOOD_COVERAGE = 0.9

function toastMsg(msg) {
  const t = document.getElementById('toast')
  if (!t) return
  t.textContent = msg
  t.classList.add('show')
  clearTimeout(toastMsg._t)
  toastMsg._t = setTimeout(() => t.classList.remove('show'), 2600)
}

// 根据设置返回在线翻译提供者（按可靠性排序；不可用的会在 60s 内被跳过）
function buildOnlineProviders() {
  const svc = getSettings().translateService || 'google'
  if (svc === 'libre') return [libreTranslate, myMemory]
  if (svc === 'cache') return [] // 缓存模式：完全离线，不发起任何网络请求
  // google（默认）：直连被墙时自动尝试备用通道，尽量拿到整句译文
  return [googleGT, googleGT2, libreTranslate, myMemory]
}

// 指纹：去掉大小写、标点、空白，仅保留字母/数字/中文，用于「整本缓存」的模糊键匹配
// （正文中 paragraph 文本可能因断行/软连字符与翻译时的键存在细微差异，指纹可降低漏配）
function fingerprint(t) {
  return String(t || '').toLowerCase().replace(/[^a-z0-9一-鿿]/g, '')
}

// 熔断：某个通道超时/报错后 60 秒内不再尝试，避免每段都干等
const _deadUntil = new Map()
const providerAlive = fn => Date.now() > (_deadUntil.get(fn) || 0)
const markProviderDead = fn => _deadUntil.set(fn, Date.now() + 60000)

// 判断一个译文是否可用：非空、不是报错串、确实含中文
function validTranslation(t) {
  if (!t) return false
  const s = String(t).trim()
  if (!s) return false
  if (/WARNING|QUOTA|EXCEEDED|API KEY|TOO MANY/i.test(s)) return false
  return /[一-鿿]/.test(s)
}

// 依次尝试可用的在线通道，拿到第一条有效译文即返回（整体最多 6 秒，避免逐段久等）
async function tryProviders(text) {
  const deadline = Date.now() + 6000
  for (const fn of buildOnlineProviders()) {
    if (Date.now() > deadline) break
    if (!providerAlive(fn)) continue
    try {
      const t = await fn(text)
      if (validTranslation(t)) return t.trim()
      markProviderDead(fn) // 配额用尽/返回报错串 → 暂时跳过
    } catch (e) { markProviderDead(fn) }
  }
  return null
}

// 翻译主流程：在线优先（整句），在线不可用时才退回离线词表——
// 且离线结果必须覆盖充分（≥GOOD_COVERAGE）才采用，否则返回 null（宁缺毋滥，绝不中英混杂）。
async function fetchTranslation(text) {
  if (!text) return null
  const cached = cacheGet(text)
  if (cached) return cached
  const online = await tryProviders(text)
  if (online) { cacheSet(text, online); return online }
  const off = offlineTranslate(text)
  if (off && off.coverage >= GOOD_COVERAGE) { cacheSet(text, off.text); return off.text }
  return null
}

// Google 翻译（无需 key，浏览器可直接调用）
async function googleGT(text) {
  const url = 'https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=zh-CN&dt=t&q=' +
    encodeURIComponent(text)
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 3500)
  try {
    const r = await fetch(url, { signal: ctrl.signal })
    const data = await r.json()
    if (Array.isArray(data) && Array.isArray(data[0])) return data[0].map(x => x[0]).join('')
  } catch (e) { return null }
  finally { clearTimeout(timer) }
}

// Google 备用通道（dict-chrome-ex 端点，返回结构不同）
async function googleGT2(text) {
  const url = 'https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=auto&tl=zh-CN&q=' +
    encodeURIComponent(text)
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 3500)
  try {
    const r = await fetch(url, { signal: ctrl.signal })
    const data = await r.json()
    // 兼容 ["译文"] / [["译文"]] / [["译文","en"]] 等返回
    const pick = v => {
      if (typeof v === 'string') return v
      if (Array.isArray(v)) return v.map(pick).filter(Boolean).join('')
      return ''
    }
    const t = pick(data)
    return /[一-鿿]/.test(t) ? t : null
  } catch (e) { return null }
  finally { clearTimeout(timer) }
}

// MyMemory（免费、无需 key；有每日配额，超额会返回 WARNING 串）
async function myMemory(text) {
  const q = encodeURIComponent(String(text).slice(0, 480))
  const url = `https://api.mymemory.translated.net/get?q=${q}&langpair=en|zh-CN`
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 4000)
  try {
    const r = await fetch(url, { signal: ctrl.signal })
    const data = await r.json()
    const t = data?.responseData?.translatedText
    if (!t || /MYMEMORY WARNING|QUOTA/i.test(t)) return null
    return t
  } catch (e) { return null }
  finally { clearTimeout(timer) }
}

// LibreTranslate 公共实例（keyless）
async function libreTranslate(text) {
  const url = 'https://translate.argosopentech.com/translate'
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 4000)
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ q: text, source: 'en', target: 'zh', format: 'text' }),
      signal: ctrl.signal,
    })
    const data = await r.json()
    return data?.translatedText || null
  } catch (e) { return null }
  finally { clearTimeout(timer) }
}

// 自定义翻译端点（内网 / 自建 LibreTranslate 兼容服务）
async function customTranslate(text) {
  const url = (getSettings().translateEndpoint || '').trim()
  if (!url) return null
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 8000)
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ q: text, source: 'en', target: 'zh', format: 'text' }),
      signal: ctrl.signal,
    })
    const data = await r.json()
    return data?.translatedText || null
  } catch (e) { return null }
  finally { clearTimeout(timer) }
}

// 离线词典（零网络）：内置常用英→中词表，逐词翻译，始终返回尽力结果
export const OFFLINE_DICT = {
  the:"这",a:"一",an:"一",and:"和",or:"或",but:"但",if:"如果",then:"然后",of:"的",to:"到",in:"在",on:"在",at:"在",
  for:"为了",with:"和",without:"没有",by:"被",from:"从",as:"作为",is:"是",are:"是",was:"是",were:"是",be:"是",been:"已经",
  this:"这",that:"那",these:"这些",those:"那些",it:"它",he:"他",she:"她",they:"他们",we:"我们",you:"你",i:"我",
  his:"他的",her:"她的",their:"他们的",my:"我的",your:"你的",our:"我们的",me:"我",him:"他",them:"他们",us:"我们",
  not:"不",no:"不",yes:"是",do:"做",does:"做",did:"做了",have:"有",has:"有",had:"有过",will:"将",would:"会",
  can:"能",could:"能",should:"应该",may:"可能",might:"可能",must:"必须",shall:"将",
  "i'm":"我是","you're":"你是","he's":"他是","she's":"她是","it's":"它是","we're":"我们是","they're":"他们是",
  "i've":"我有","don't":"不","doesn't":"不","didn't":"没","won't":"不会","can't":"不能","isn't":"不是","aren't":"不是","wasn't":"不是","weren't":"不是",
  what:"什么",who:"谁",when:"何时",where:"哪里",why:"为什么",how:"怎样",which:"哪个",
  chapter:"章",book:"书",story:"故事",novel:"小说",page:"页",word:"词",sentence:"句",
  said:"说",say:"说",says:"说",went:"去",go:"去",goes:"去",came:"来",come:"来",comes:"来",
  see:"看见",saw:"看见",look:"看",looked:"看了",hear:"听见",heard:"听见",know:"知道",knew:"知道",
  think:"想",thought:"想",feel:"感觉",felt:"感觉",want:"想要",need:"需要",like:"喜欢",love:"爱",hate:"恨",
  make:"制作",made:"制作",find:"找到",found:"找到",take:"拿",took:"拿",give:"给",gave:"给",
  time:"时间",day:"天",night:"夜晚",morning:"早晨",evening:"傍晚",year:"年",life:"生活",world:"世界",
  man:"男人",woman:"女人",boy:"男孩",girl:"女孩",child:"孩子",people:"人们",person:"人",friend:"朋友",
  home:"家",house:"房子",city:"城市",country:"国家",water:"水",fire:"火",earth:"地球",sun:"太阳",moon:"月亮",star:"星",
  one:"一",two:"二",three:"三",four:"四",five:"五",six:"六",seven:"七",eight:"八",nine:"九",ten:"十",
  first:"第一",last:"最后",next:"下一个",new:"新",old:"旧",good:"好",bad:"坏",big:"大",small:"小",large:"大",little:"小",
  long:"长",short:"短",high:"高",low:"低",young:"年轻",great:"伟大",important:"重要",different:"不同",same:"相同",
  very:"非常",too:"也",also:"也",just:"只是",only:"只",still:"仍然",already:"已经",now:"现在",here:"这里",there:"那里",
  about:"关于",into:"进入",over:"超过",under:"在…下",before:"在…前",after:"在…后",between:"在…之间",through:"穿过",during:"在…期间",
  up:"上",down:"下",out:"外",off:"离开",away:"离开",back:"回",around:"周围",near:"近",far:"远",
  walk:"走",walked:"走了",run:"跑",ran:"跑了",stand:"站",stood:"站着",sit:"坐",sat:"坐着",lie:"躺",lay:"躺着",
  eat:"吃",ate:"吃了",drink:"喝",drank:"喝了",sleep:"睡",slept:"睡了",wake:"醒",woke:"醒了",
  open:"打开",close:"关闭",closed:"关闭",start:"开始",started:"开始了",begin:"开始",began:"开始了",end:"结束",ended:"结束了",
  help:"帮助",work:"工作",worked:"工作",play:"玩",played:"玩了",learn:"学习",learned:"学会了",understand:"理解",write:"写",wrote:"写了",read:"读",
  beautiful:"美丽",happy:"快乐",sad:"悲伤",angry:"生气",afraid:"害怕",free:"自由",strong:"强壮",weak:"弱",
  hand:"手",face:"脸",eye:"眼",eyes:"眼睛",heart:"心",head:"头",mind:"心",body:"身体",blood:"血",
  king:"国王",queen:"女王",prince:"王子",princess:"公主",lord:"领主",soldier:"士兵",enemy:"敌人",war:"战争",peace:"和平",
  god:"神",death:"死亡",dead:"死的",life:"生命",soul:"灵魂",dream:"梦",hope:"希望",fear:"恐惧",love:"爱",
  light:"光",dark:"黑暗",darkness:"黑暗",shadow:"影",sound:"声音",voice:"声音",wind:"风",rain:"雨",snow:"雪",tree:"树",
  black:"黑",white:"白",red:"红",blue:"蓝",green:"绿",yellow:"黄",gray:"灰",
  journey:"旅程",travel:"旅行",traveled:"旅行",traveler:"旅人",adventure:"冒险",road:"路",path:"小路",mountain:"山",river:"河",sea:"海",
  "’":"'","\"":"\"",",":"，",".":"。","!":"！","?":"？",";":"；",":":"：",
}
// 返回 {text, coverage}；coverage 为已知词比例，用于判断是否需要在线增强
function offlineTranslate(text) {
  if (!text) return null
  const raw = String(text).trim()
  if (raw.length > 400) return null // 离线仅处理较短文本
  const tokens = raw.split(/(\s+)/)
  let known = 0, total = 0
  const out = tokens.map(tok => {
    if (/^\s+$/.test(tok) || /^[^\p{L}\p{N}]+$/u.test(tok)) return tok // 空白/标点
    total++
    const w = tok.toLowerCase().replace(/[.,!?;:"]/g, '')
    const tr = OFFLINE_DICT[w]
    if (tr) { known++; return tr }
    return tok // 未知词保留原文
  })
  if (total === 0) return null
  return { text: out.join(''), coverage: known / total }
}

export class Reader {
  constructor() {
    this.stage = document.getElementById('reader-stage')
    this.view = null
    this.book = null
    this.record = null
    this._boundLoad = this.onLoad.bind(this)
    this._boundRelocate = this.onRelocate.bind(this)
    this._saveTimer = null
    this._currentWord = null
    this._dictAnchor = null   // 查词弹窗锚点（视口坐标）
    this._dictVpBound = false // 是否已绑定视口变化监听
    this.doc = null
    this._frac = 0
    this._tts = false
    this._transSession = 0 // 翻译会话；≥1 时上一批任务作废
    this._transTimer = null
    // 全书分页（页码 / 目录页码）
    this._secSize = []            // 每章字符数（book.sections[i].size）
    this._sizeTotal = 1
    this._secPages = Object.create(null) // 章节索引 → 实测文本页数
    this._secStarts = null        // 每章起始页（累计）
    this._bookTotal = 0           // 全书估算总页数
    this._curIndex = 0            // 当前章节索引
    this._tocItems = []           // 目录项（用于异步补页码）
    this._speakTimer = null
    // 听书（TTS）状态
    this._ttsPaused = false
    this._ttsBlocks = []          // 当前章节的可朗读块（p/li/h*）
    this._ttsIdx = 0              // 当前朗读到第几块
    this._ttsRate = null          // 悬浮条上的倍速（null=跟随设置）
    this._ttsWordCtx = null       // 当前块内的逐词高亮上下文
    this._ttsWordTimer = null
    this._bindGesturesGlobal()
    this._wireControls()
    this._bindResize()
    onApply(() => { if (this.view) this.applySettings() })
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
      if (getSettings().theme === 'auto') this.applySettings()
    })
    // 切后台 / 关闭页面时立即保存进度，避免回到第一页
    const flush = () => { if (document.visibilityState === 'hidden') this._flushProgress() }
    document.addEventListener('visibilitychange', flush)
    // iOS：从后台恢复后 WKWebView 可能丢失绘制（表现为正文纯白、工具栏仍在）。
    // 回到前台且正处于阅读页时，主动自检并重绘一次。
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible') return
      const rv = document.getElementById('reader')
      if (!rv || !rv.classList.contains('view-active')) return
      if (!this.view) return
      setTimeout(() => { this._ensureRendered().catch(() => {}) }, 120)
    })
    window.addEventListener('pagehide', () => this._flushProgress())
  }

  _wireControls() {
    const $ = id => document.getElementById(id)
    // 取词翻译全局开关：开启可长按/点击取词，关闭则屏蔽取词弹窗（见 onTap）。
    // 状态样式与「译」完全一致：开启 → .on（强调色高亮），关闭 → 默认前景色。
    $('word-btn').addEventListener('click', () => {
      const s = getSettings()
      s.lookupOn = !s.lookupOn
      saveSettings()
      const b = $('word-btn')
      b.classList.toggle('on', s.lookupOn)
      b.classList.remove('off')
      b.setAttribute('aria-pressed', String(s.lookupOn))
      toastMsg(s.lookupOn ? '取词翻译：已开启' : '取词翻译：已关闭')
    })
    $('prev-btn').addEventListener('click', () => this.view?.prev())
    $('next-btn').addEventListener('click', () => this.view?.next())
    $('toc-btn').addEventListener('click', () => {
      openPanel('toc-panel')
      // 打开时刷新一次：目录页码与收藏列表都依赖当前阅读位置
      this._fillTocPages()
      this._renderBookmarkList()
      this._syncBookmarkBtn()
    })
    $('settings-btn').addEventListener('click', () => import('./settings.js?v=23').then(m => m.openSettings()))
    $('bm-btn').addEventListener('click', () => this._toggleBookmark())
    $('translate-btn').addEventListener('click', () => this._toggleTranslate())
    $('tts-btn').addEventListener('click', () => this._toggleTTS())
    $('bright-btn').addEventListener('click', () => {
      const pop = $('bright-pop')
      pop.classList.toggle('show')
      const range = $('bright-range')
      range.value = getSettings().brightness
      $('bright-val').textContent = range.value + '%'
    })
    $('bright-range').addEventListener('input', e => {
      const v = Number(e.target.value)
      const s = getSettings(); s.brightness = v
      $('bright-val').textContent = v + '%'
      applyChrome(); import('./settings.js?v=23').then(m => m.saveSettings())
    })
    // 进度条点击跳转
    $('progress-wrap').addEventListener('click', e => {
      const r = e.currentTarget.getBoundingClientRect()
      const f = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width))
      this.view?.goToFraction?.(f)
    })
    $('dict-close').addEventListener('click', () => this.hideDict())
    $('dict-backdrop').addEventListener('click', () => this.hideDict())
    $('dict-speak').addEventListener('click', () => this.speakWord())
    this._wireTtsBar()
  }

  // 朗读悬浮条：关闭 / 上一段 / 播放暂停 / 下一段 / 倍速
  _wireTtsBar() {
    const on = (id, fn) => {
      const el = document.getElementById(id)
      if (el) el.addEventListener('click', e => { e.stopPropagation(); fn() })
    }
    on('tts-close', () => this._stopTTS())
    on('tts-prev', () => this._ttsPrevBlock())
    on('tts-next', () => this._ttsNextBlock())
    on('tts-play', () => this._ttsTogglePause())
    on('tts-rate', () => this._ttsCycleRate())
  }

  // 任务一（交互与手势）：仅保留左滑/右滑手势翻页，取消「点击翻页」。
  // foliate 的翻页完全由 paginator 的触摸手势驱动（lib/foliate/paginator.js
  // #onTouchStart/Move/End → snap），本阅读器从不在任何 click 上调用 next()/prev()；
  // 取词走 iframe 内独立的 click → onTap，与翻页事件流隔离，长按（不移动）不会触发
  // touchmove→scroll，因此也绝不翻页。此处仅做声明式加固，便于后续排查。
  _bindGesturesGlobal() {
    this.stage?.setAttribute('data-gestures', 'swipe-only')
  }

  // 视口变化（旋转 / 键盘 / 分屏）后必须重新分栏，否则列高还停留在旧尺寸，
  // 表现为「正文只排到一半，下面一大片空白」。
  _bindResize() {
    let t = 0
    const kick = () => {
      clearTimeout(t)
      t = setTimeout(() => this._relayout(), 160)
    }
    window.addEventListener('resize', kick)
    window.addEventListener('orientationchange', () => setTimeout(kick, 220))
    if (window.visualViewport) window.visualViewport.addEventListener('resize', kick)
  }

  // 让 foliate 按当前容器尺寸重新分栏。
  // paginator.render() 会重跑 columnize + expand，是唯一可靠的「重新排版」入口。
  _relayout() {
    const r = this.view?.renderer
    if (!r || typeof r.render !== 'function') return
    try { r.render() } catch (e) { /* 未加载完成时可能抛错，忽略 */ }
  }

  // 显示/隐藏工具栏。stage 现在始终铺满全屏、工具栏是悬浮层，
  // 因此切换菜单【不会改变 stage 尺寸】，也就不需要重排 foliate ——
  // 这正是「点屏幕呼出菜单会莫名翻页」的根因，现在彻底消除。
  _toggleBars() {
    const rv = document.getElementById('reader')
    if (!rv) return
    rv.classList.toggle('bars-hidden')
  }

  // ---------- 全书分页 ----------
  _initPagination() {
    const secs = this.book?.sections || []
    this._secSize = secs.map(s => Math.max(0, Number(s?.size) || 0))
    this._sizeTotal = this._secSize.reduce((a, b) => a + b, 0) || 1
    this._secPages = Object.create(null)
    this._secStarts = null
    this._bookTotal = 0
    this._curIndex = 0
  }

  // 记录某章实际页数；字符数加权反推「每页多少字符」，用于估算未读章节
  _measureSection(index, pages) {
    if (!(pages > 0) || index == null || index < 0) return
    if (this._secPages[index] === pages) return
    this._secPages[index] = pages
    this._secStarts = null // 失效缓存
  }

  // 返回 { total, starts }：starts[i] 为第 i 章之前的累计页数（0 基）
  _bookPages() {
    if (this._secStarts) return { total: this._bookTotal, starts: this._secStarts }
    let chars = 0, pages = 0
    for (const k in this._secPages) {
      chars += this._secSize[k] || 0
      pages += this._secPages[k] || 0
    }
    const ratio = pages > 0 && chars > 0 ? chars / pages : 0 // 字符/页
    const n = this._secSize.length
    const starts = new Array(n + 1)
    let sum = 0
    for (let i = 0; i < n; i++) {
      starts[i] = sum
      const measured = this._secPages[i]
      if (measured) sum += measured
      else if (ratio > 0 && this._secSize[i] > 0) sum += Math.max(1, Math.round(this._secSize[i] / ratio))
      else sum += 1
    }
    starts[n] = sum
    this._secStarts = starts
    this._bookTotal = sum
    return { total: sum, starts }
  }

  applySettings() {
    applyChrome()
    applyToView(this.view)
    const s = getSettings()
    // 切换翻译服务/端点后，已标记「跳过」的段落要重新尝试（否则换到在线也不会补译）
    if (s.translateService !== this._lastSvc || s.translateEndpoint !== this._lastEndpoint) {
      this._lastSvc = s.translateService
      this._lastEndpoint = s.translateEndpoint
      this._hintedSkip = false
      const d = this._currentDoc()
      if (d && s.translateOn) this._removeTranslations(d)
    }
    if (s.translateOn) { const d = this._currentDoc(); if (d) this._ensureTranslated(d) }

    // 字体/字号/行距/边距任一变化都会改变分页结果：
    //  ① 作废全书页码缓存（否则底部页码会停在旧值）；
    //  ② 强制重排 + 解析字体，确保 CSS 真的生效（有些内核改 font-family 后不重排）。
    const key = [s.fontFamily, s.chineseFont, s.fontSize, s.lineHeight, s.paragraphSpacing ?? s.paraSpacing,
      s.contentWidth, s.margin, s.pageMode, s.columns, s.justify, s.letterSpacing, s.wordSpacing].join('|')
    if (key !== this._styleKey) {
      this._styleKey = key
      this._secPages = Object.create(null)
      this._secStarts = null
      this._bookTotal = 0
      this._refreshFontsAndReflow()
    }
  }

  // 字体真正生效的最后一道保险：
  // 等字体加载 → 强制读一次布局触发 reflow → 让 paginator 重新分栏 → 刷新页码。
  _refreshFontsAndReflow() {
    const doc = this._currentDoc()
    const kick = () => {
      this._relayout()
      this._updatePageLabel()
      if (document.getElementById('toc-panel')?.classList.contains('open')) this._fillTocPages()
    }
    // 先同步做一次（切换后立即有视觉反馈）
    requestAnimationFrame(() => { kick(); setTimeout(kick, 260) })
    if (doc) {
      try {
        // 强制 reflow：读取 offsetHeight 会让浏览器立刻应用新样式
        void doc.body.offsetHeight
        const fam = doc.defaultView.getComputedStyle(doc.body).fontFamily
        void fam
      } catch (e) {}
      try {
        doc.fonts?.ready?.then(() => setTimeout(kick, 60)).catch(() => {})
      } catch (e) {}
    }
  }

  // 等待阅读容器真正完成布局后再创建 foliate-view。
  // iOS 上 #reader 从 display:none 切到可见的同一帧内创建 iframe，会拿到 0 尺寸，
  // 于是整页空白（需杀掉 App 才恢复）—— 这就是「关闭再打开白屏」的根因。
  _waitLayout(maxFrames = 40) {
    return new Promise(resolve => {
      let n = 0
      const tick = () => {
        const ok = this.stage.clientWidth > 0 && this.stage.clientHeight > 0
        if (ok || n++ > maxFrames) {
          requestAnimationFrame(() => requestAnimationFrame(resolve))
          return
        }
        requestAnimationFrame(tick)
      }
      tick()
    })
  }

  // 首屏内容自检：若渲染器里没有正文（iOS 偶发不重绘），主动触发一次 render 重排。
  async _ensureRendered() {
    const r = this.view?.renderer
    if (!r) return false
    // 判定「有内容」：有文字，或 body 里有元素（纯图片页如封面也算已渲染）
    const filled = () => {
      const doc = (r.getContents?.() || [])[0]?.doc
      const body = doc?.body
      if (!body) return false
      return (body.textContent || '').trim().length > 0 || body.children.length > 0
    }
    for (let k = 0; k < 3; k++) {
      if (filled() && this.stage.clientWidth > 0) return true
      try { r.render?.() } catch (e) {}
      await new Promise(res => setTimeout(res, 120))
    }
    // 兜底：仍未渲染出内容时，回到当前位置重新分栏（等价于用户手动翻一下）
    try {
      if (typeof this.view?.goToFraction === 'function') {
        await this.view.goToFraction(this._frac || 0)
        await new Promise(res => setTimeout(res, 300))
        if (filled()) return true
      }
    } catch (e) {}
    return false
  }

  async open(record) {
    loadSettings()
    this.record = record
    this.doc = null
    // 防御：若上一本视图尚未释放，先彻底关闭，避免重开时白屏/残留
    if (this.view) {
      try { this.view.close() } catch (e) {}
      try { this.view.remove() } catch (e) {}
      this.view = null
    }
    this.stage.innerHTML = ''
    await this._waitLayout()
    this.view = document.createElement('foliate-view')
    this.stage.append(this.view)

    // 关键：load/relocate 监听器必须在 open() 之前挂上，否则首章 load 事件会在
    // 我们挂监听之前就已触发，导致首屏译文、点词绑定没被初始化。
    this.view.addEventListener('load', this._boundLoad)
    this.view.addEventListener('relocate', this._boundRelocate)

    await this.view.open(record.file)
    this.book = this.view.book
    try { setBookLang(this.view.book?.metadata?.language || '') } catch (e) {}
    this._initPagination()

    // 加载本书「整本翻译」缓存：命中后阅读时直接复用，无需逐段联网
    // 同时构建指纹索引，用于正文段落的模糊键匹配（降低因断行/空白差异造成的漏配）
    this.bookTransMap = null
    this.bookTransFp = null
    this.bookTransPrefix = null
    this._transCoverage = 1
    try {
      const rec = await getBookTranslation(record.id)
      if (rec && rec.paras && typeof rec.paras === 'object') {
        const obj = rec.paras
        // 数据校验：旧版本可能写入非字符串/空值，导致查词与译文全部失效。
        const keys = Object.keys(obj)
        const usable = keys.filter(k => typeof obj[k] === 'string' && /[一-鿿]/.test(obj[k]))
        if (keys.length && usable.length < keys.length * 0.5) {
          // 超过一半条目无效 → 判定为结构损坏/旧版不兼容，清除并提示重译
          throw new Error('translation cache corrupted')
        }
        if (usable.length) {
          this.bookTransMap = new Map(usable.map(k => [k, obj[k]]))
          this.bookTransFp = new Map()
          this.bookTransPrefix = new Map()
          for (const k of usable) {
            const fp = fingerprint(k)
            this.bookTransFp.set(fp, obj[k])
            // 前缀键：容忍尾部差异（脚注、异体标点、断字等）
            if (fp.length > 40) this.bookTransPrefix.set(fp.slice(0, 80), obj[k])
          }
        }
        const total = rec.total || rec.paraCount || 0
        this._transCoverage = total ? Math.min(1, (rec.paraCount || 0) / total) : 1
        // 只要有缓存就自动开启成段翻译（即使只译了一部分）：
        // 否则会出现「徽标显示已译、打开却全是英文」——因为 partial 时不自动开启。
        // 覆盖率不足会在下面 toast 提示可联网补全。
        if ((rec.paraCount || 0) > 0) {
          const s = getSettings()
          if (!s.translateOn) { s.translateOn = true; saveSettings() }
        }
      }
    } catch (e) {
      // 读取异常/结构不兼容：清掉这本书的旧缓存，并明确告知用户（绝不静默失败）
      this.bookTransMap = null
      this.bookTransFp = null
      this.bookTransPrefix = null
      try { await deleteBookTranslation(record.id) } catch (e2) {}
      if (!this._cacheErrHinted) {
        this._cacheErrHinted = true
        toastMsg('本书翻译缓存已损坏，已自动清除；请联网后长按该书「一键翻译整本书」重新生成')
      }
    }

    this.applySettings()
    // 同步「译」按钮高亮（自动开启翻译时也要亮起）
    document.getElementById('translate-btn')?.classList.toggle('on', !!getSettings().translateOn)

    if (record.progress?.cfi) {
      try { await this.view.init({ lastLocation: record.progress.cfi }) }
      catch { await this.view.init({ showTextStart: true }) }
    } else {
      await this.view.init({ showTextStart: true })
    }

    // 加固：强制按当前尺寸重排并自检首屏内容，规避 iOS 重开后的整页空白
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
    try { this.view.renderer?.render?.() } catch (e) {}
    const ok = await this._ensureRendered()
    if (!ok) {
      const err = new Error('正文渲染失败（空白页）')
      err.code = 'BLANK'
      throw err
    }

    // 缓存模式下的缺失提示改由 _ensureTranslated 按「本页实际命中」给出，
    // 这里不再用历史记录的覆盖率百分比（旧版本记录的计数方式不同，会误报）。

    document.getElementById('reader-title').textContent = record.title || '未命名'
    this.buildTOC()
    // 同步取词开关 UI 初始态：与「译」共用 .on 类（开启=蓝色高亮，关闭=默认色）
    const wb = document.getElementById('word-btn')
    if (wb) {
      const on = !!getSettings().lookupOn
      wb.classList.toggle('on', on)
      wb.classList.remove('off')
      wb.setAttribute('aria-pressed', String(on))
    }
    // 同步「译」按钮（与「词」保持同一套状态样式）
    document.getElementById('translate-btn')?.classList.toggle('on', !!getSettings().translateOn)
    // 先清空页码，等首次 relocate 再填充真实页码
    const pl = document.getElementById('page-label')
    if (pl) pl.textContent = ''
    this._syncBookmarkBtn()
    this._wireTocTabs()
    this._renderBookmarkList()
  }

  onLoad(e) {
    this.applySettings()
    const doc = e.detail?.doc || this._currentDoc() || null
    this.doc = doc
    if (!doc) return
    if (!doc.__tap) {
      doc.__tap = true
      doc.addEventListener('click', ev => this.onTap(ev, doc))
    }
    if (getSettings().translateOn) this._ensureTranslated(doc)
  }

  _currentDoc() {
    if (this.doc && this.doc.body) return this.doc
    try {
      const d = this.view?.renderer?.document
      return (d && d.body) ? d : null
    } catch (e) { return null }
  }

  onRelocate(e) {
    const d = e.detail
    const frac = typeof d.fraction === 'number' ? d.fraction : 0
    this._frac = frac
    const fill = document.getElementById('progress-fill')
    const label = document.getElementById('percent-label')
    if (fill) fill.style.width = (frac * 100).toFixed(1) + '%'
    if (label) label.textContent = Math.round(frac * 100) + '%'
    // 记录当前章节 + 该章实测页数（全书页码的基础数据）
    const idx = d?.section?.current
    if (typeof idx === 'number') this._curIndex = idx
    const pg = this.view?.renderer
    const sp = this._secPagesNow()
    if (sp > 0) this._measureSection(this._curIndex, sp)
    this._updatePageLabel()
    this._syncBookmarkBtn()
    // 目录打开时实时刷新章节页码（阅读推进后估算会越来越准）
    if (document.getElementById('toc-panel')?.classList.contains('open')) this._fillTocPages()
    // 朗读跟随：翻页/跳章后把朗读锚定到新位置，避免「页面换了声音还在念上一页」。
    // 用可见 Range 定位「本页第一个字」；跳过朗读自身 goTo 触发的导航，避免重入循环。
    if (this._tts && typeof idx === 'number' && !this._ttsNavigating) {
      const blocks = this._ttsBlockEls()
      if (!blocks.length) { this._stopTTS() }
      else {
        const start = this._ttsLocateStart(blocks)
        const sectionChanged = this._ttsSection != null && idx !== this._ttsSection
        // 章节变了，或（同章节内）可见首块变了 → 重新从本页首字朗读
        if (sectionChanged || start.index !== this._ttsIdx) {
          this._ttsSection = idx
          clearTimeout(this._ttsWordTimer)
          clearTimeout(this._speakTimer)
          try { speechSynthesis.cancel() } catch (e) {}
          try { this._cloud && this._cloud.cancel() } catch (e) {}
          this._ttsBlocks = blocks
          this._ttsIdx = start.index
          this._ttsCharOffset = start.charOffset || 0
          this._ttsPlayBlock(start.index)
        }
      }
    }
    // 进度即时保存（短防抖，避免退出时丢进度）
    this._saveProgress(frac, d.cfi)
  }

  // 安全读取当前章节文本页数：paginator.pages 含首尾 padding 占位页（各 1），故 -2。
  // 重排过渡态下 paginator 内部 #view 可能为空，读取 pages 会抛错 —— 捕获后回落 0，等下次 relocate 重算。
  _secPagesNow() {
    try {
      const pg = this.view?.renderer
      if (!pg) return 0
      const p = pg.pages
      return p > 2 ? p - 2 : 0
    } catch (e) { return 0 }
  }

  // 右下角「全书第 N 页 / 共 M 页」。
  // 基准：paginator 的 page/pages 只能算「当前章节」的页（pages - 2 为文本页数），
  // 因此用「每章实测页数 + 未读章节按字符数估算」累计出全书页码与每章起始页。
  _updatePageLabel() {
    const el = document.getElementById('page-label')
    if (!el) return
    const secPages = this._secPagesNow()
    if (secPages <= 0) return // 过渡态：保留上一次标签，避免闪烁
    const { total, starts } = this._bookPages()
    if (!total) return
    const pg = this.view?.renderer
    const cur = Math.min(secPages, Math.max(1, pg ? pg.page : 1))
    const abs = Math.min(total, (starts[this._curIndex] || 0) + cur)
    el.textContent = abs + ' / ' + total
  }

  _saveProgress(frac, cfi) {
    if (!this.record) return
    const data = { cfi: this.view?.lastLocation?.cfi || cfi, fraction: frac }
    clearTimeout(this._saveTimer)
    this._saveTimer = setTimeout(() => {
      if (!data.cfi) return
      updateBook(this.record.id, { progress: data }).catch(() => {})
    }, 300)
  }

  // 立即写入进度（退出/切后台时调用，不等防抖）
  _flushProgress() {
    if (!this.record) return
    const cfi = this.view?.lastLocation?.cfi
    if (!cfi) return
    clearTimeout(this._saveTimer)
    updateBook(this.record.id, { progress: { cfi, fraction: this._frac } }).catch(() => {})
  }

  onTap(ev, doc) {
    const s = getSettings()
    if (ev.target.closest && ev.target.closest('a[href]')) return
    const sel = doc.defaultView.getSelection()
    // 1) 选中了文字（拖选）→ 查中文释义；取词开关关闭时屏蔽弹窗
    if (sel && sel.type === 'Range' && sel.toString().trim().length > 0) {
      if (!s.lookupOn) { this.hideDict(); return } // 关闭取词：仅隐藏弹窗，保留选区便于复制
      let r = null
      try { r = sel.getRangeAt(0).getBoundingClientRect() } catch (e) { /* ignore */ }
      this.showMeaning(sel.toString().trim(), ev, doc, r)
      return
    }
    // 2) 没有选区 → 看是否点到了某个单词
    const hit = wordAtPoint(doc, ev.clientX, ev.clientY)
    if (hit && hit.word && !hit.cjk) {
      if (!s.lookupOn) { // 关闭取词：屏蔽取词弹窗，仅切换工具栏显隐（不翻页）
        this.hideDict()
        this._toggleBars()
        return
      }
      this.showMeaning(hit.word, ev, doc, hit.rect)
      return
    }
    // 3) 点空白处（页边距/行间距）→ 开/关菜单（与翻页无关，翻页只走左滑/右滑手势）
    this.hideDict()
    this._toggleBars()
  }

  // ---------- 成段翻译 ----------
  _toggleTranslate() {
    const s = getSettings()
    s.translateOn = !s.translateOn
    import('./settings.js?v=23').then(m => { m.saveSettings(); m.emitApply() })
    const btn = document.getElementById('translate-btn')
    btn.classList.toggle('on', s.translateOn)
    if (!s.translateOn) {
      const d = this._currentDoc(); if (d) this._removeTranslations(d)
      return
    }
    this._hintedSkip = false
    // 「缓存」模式下本书没有任何缓存时，必须明确告知，绝不能出现「点了没反应」
    if ((s.translateService || 'google') === 'cache' && !this.bookTransMap) {
      this._hintedSkip = true
      toastMsg('本书还没有翻译缓存：请返回书架，长按这本书 →「一键翻译整本书」')
      return
    }
    const d = this._currentDoc(); if (d) this._ensureTranslated(d)
  }

  _hasCJK(t) { return /[一-鿿]/.test(t) }
  _isTranslated(b) { return b.__rtDone === true }

  // 成段翻译：仅翻译「当前章节」未译块（不扫全书，避免卡顿与死循环）。
  // 关键点：插入译文节点后不再手动调用 expand()/goToFraction()——
  // 否则会触发 foliate 的 ResizeObserver→relocate→再翻译 反馈循环，导致页面卡死无法翻页。
  // foliate 自身的 ResizeObserver 会自动重排，无需我们干预。
  _ensureTranslated(doc) {
    if (!doc || doc.__translating) return
    const svc = getSettings().translateService || 'google'
    const cacheOnly = svc === 'cache'   // 缓存模式：完全离线，不发起任何网络请求
    // 缓存模式但本书没有缓存：不插占位符、不标记已译，直接给可操作提示（拒绝静默失败）
    if (cacheOnly && !this.bookTransMap) {
      if (!this._hintedSkip) {
        this._hintedSkip = true
        toastMsg('本书还没有翻译缓存：请返回书架，长按这本书 →「一键翻译整本书」')
      }
      return
    }
    const blocks = [...doc.body.querySelectorAll('p, li, blockquote, dd, h1, h2, h3, h4')]
      .filter(b => {
        const t = b.textContent.trim()
        return t.length > 1 && !this._hasCJK(t) && !b.__rtDone && !b.classList.contains('rtrans')
      })
    if (!blocks.length) return
    doc.__translating = true
    const session = ++this._transSession // 作废上一批未完成的异步任务
    const map = []
    for (const b of blocks) {
      const p = doc.createElement('p')
      p.className = 'rtrans'; p.setAttribute('data-loading', '1'); p.textContent = '翻译中…'
      b.after(p)
      b.__rtDone = true
      map.push([b, p])
    }
    const cache = this.bookTransMap    // 整本翻译缓存（离线可用）
    const cacheFp = this.bookTransFp
    ;(async () => {
      let skipped = 0
      for (const [b, p] of map) {
        if (session !== this._transSession) { doc.__translating = false; return } // 已作废
        if (!doc.body.contains(p)) continue
        const raw = b.textContent.trim()
        // 命中整本翻译缓存：直接出中文（离线、零网络、即时），不再联网。
        // 先用精确归一化键，再用指纹键兜底，最大化命中率。
        if (cache) {
          const hit = cache.get(normalize(raw)) || (cacheFp && cacheFp.get(fingerprint(raw)))
          if (hit && /[一-鿿]/.test(hit)) {
            if (doc.body.contains(p)) { p.textContent = hit; p.removeAttribute('data-loading') }
            continue
          }
        }
        // 缓存模式：命中即出，未命中则整段不显示译文（不联网、不出现中英混杂）
        if (cacheOnly) { p.remove(); skipped++; continue }
        const off = offlineTranslate(raw) // 同步、瞬时、零网络
        // 1) 离线覆盖充分：立即出中文（整段无英文残留），后台再用在线翻译增强
        if (off && off.coverage >= GOOD_COVERAGE) {
          if (doc.body.contains(p)) { p.textContent = off.text; p.removeAttribute('data-loading') }
          this._enhanceOnline(p, raw, session, off.coverage)
          continue
        }
        // 2) 离线覆盖不足：不再输出「中英混杂」的逐词译文
        if (off && !/[一-鿿]/.test(off.text)) { p.remove(); skipped++; continue }
        // 3) 走在线整句翻译（带超时）；拿不到就整段不显示译文
        const tr = await fetchTranslation(raw)
        if (session !== this._transSession) { doc.__translating = false; return }
        if (tr && doc.body.contains(p)) { p.textContent = tr; p.removeAttribute('data-loading') }
        else { p.remove(); skipped++ }
      }
      doc.__translating = false
      if (skipped && !this._hintedSkip) {
        this._hintedSkip = true
        if (cacheOnly) {
          toastMsg(skipped >= map.length
            ? '本页未匹配到缓存译文：请回书架长按这本书 →「一键翻译整本书」重新生成'
            : `本页有 ${skipped} 段未找到缓存译文，可重新「一键翻译」补全`)
        } else {
          toastMsg('部分段落暂时无法翻译，已跳过；可联网或先整本翻译该书')
        }
      }
    })()
  }

  // 在线增强：非阻塞后台任务，成功才替换；失败（如内网无网）则保留离线译文
  _enhanceOnline(p, text, session, coverage) {
    const svc = getSettings().translateService || 'google'
    if (svc === 'cache') return            // 缓存模式完全离线
    if (coverage >= 0.9) return // 离线已覆盖充分，无需联网
    ;(async () => {
      const t = await tryProviders(text)
      if (t && this._transSession === session && p.isConnected) p.textContent = t
    })()
  }

  _removeTranslations(doc) {
    if (!doc) return
    doc.querySelectorAll('.rtrans').forEach(e => e.remove())
    doc.querySelectorAll('p, li, blockquote, dd, h1, h2, h3, h4').forEach(b => { b.__rtDone = false })
  }

  // ---------- 朗读（TTS）----------
  // 目标（对标 Readest）：从「当前视口内第一段」开始读；整段高亮 + 词/字高亮；
  // 底部悬浮条提供 播放/暂停、上一段/下一段、关闭、倍速、进度。
  // iOS 语音管线两个坑：cancel 后要等一拍再 speak（否则音色漂移）；长文本要切块（防静默截断）。

  _ttsBlockEls() {
    if (!this.doc || !this.doc.body) return []
    return [...this.doc.body.querySelectorAll('p, li, blockquote, h1, h2, h3, h4')]
      .filter(el => (el.textContent || '').trim().length > 1)
  }

  // 当前可见区域顶部的第一个正文块。
  // 坑：分页模式下 iframe 的内容宽度 = 一页宽度 × 页数（例如 386×2 = 772），
  // 外层只裁切/滚动显示其中一列。直接拿 iframe.innerWidth 去 elementFromPoint，
  // 会命中右侧「不可见那一列」，导致朗读从下一页第一段开始（正是用户反馈的现象）。
  // 这里先用 iframe 在屏幕上的实际位置算出「当前可见列」的 x 区间，再按矩形相交挑最靠上的一块。
  _firstVisibleIndex(blocks) {
    const doc = this.doc
    const win = doc && doc.defaultView
    if (!win || !blocks.length) return 0
    let x0 = 0, x1 = win.innerWidth || 1
    try {
      const fe = win.frameElement
      if (fe) {
        const r = fe.getBoundingClientRect()
        const scale = (win.innerWidth && r.width) ? (r.width / win.innerWidth) : 1
        const inv = scale > 0.01 ? scale : 1
        x0 = -r.left / inv                       // 可见列左边界（iframe 坐标）
        const visibleW = (this.stage?.clientWidth || r.width) / inv
        x1 = x0 + visibleW
      }
    } catch (e) {}
    const h = win.innerHeight || 1
    let best = -1, bestTop = Infinity, bestLeft = Infinity
    blocks.forEach((el, i) => {
      let b
      try { b = el.getBoundingClientRect() } catch (e) { return }
      if (!b || (!b.width && !b.height)) return
      const inX = b.right > x0 + 1 && b.left < x1 - 1
      const inY = b.bottom > 1 && b.top < h - 1
      if (!inX || !inY) return
      // 优先取最靠上的；同一水平线上取更靠左的（多列时左列先读）
      if (b.top < bestTop - 1 || (Math.abs(b.top - bestTop) <= 1 && b.left < bestLeft)) {
        best = i; bestTop = b.top; bestLeft = b.left
      }
    })
    return best < 0 ? 0 : best
  }

  // 朗读起点的权威判定：用 foliate 在 relocate 时算出的「当前可见范围」Range。
  // 它精确指向当前这一页顶部的文本节点/字符，翻页后也总是正确——彻底取代靠
  // iframe 几何坐标猜可见列的旧做法（后者在多列/跨页/缩放下会选中段中某块）。
  // 返回 { index, charOffset }：index 是块在 _ttsBlockEls() 中的序号，
  // charOffset 是「本页第一个字」在该块 textContent 中的字符位置（块内翻页时用）。
  _ttsLocateStart(blocks) {
    const fallback = { index: this._firstVisibleIndex(blocks), charOffset: 0 }
    if (!blocks || !blocks.length) return { index: 0, charOffset: 0 }
    let range = null
    try { range = this.view?.lastLocation?.range } catch (e) {}
    if (!range || !range.startContainer) return fallback

    // 1) 从 Range 起点向上找到最近的正文块元素
    let node = range.startContainer
    if (node.nodeType === 3) node = node.parentNode           // 文本节点 → 父元素
    let host = null
    let cur = node
    while (cur && cur !== this.doc?.body) {
      if (/^(P|LI|BLOCKQUOTE|H[1-4]|DD)$/.test(cur.nodeName || '')) { host = cur; break }
      cur = cur.parentNode
    }
    let index = host ? blocks.indexOf(host) : -1
    if (index < 0) return fallback

    // 2) 起点若在块内较后位置（跨页段落翻到第二页），算出相对块开头的字符偏移，
    //    朗读就从「本页第一个字」开始，而不是重念整段。
    let charOffset = 0
    try {
      if (range.startContainer !== host) {
        const pre = this.doc.createRange()
        pre.selectNodeContents(host)
        pre.setEnd(range.startContainer, range.startOffset)
        charOffset = (pre.toString() || '').length
      }
    } catch (e) { charOffset = 0 }
    return { index, charOffset }
  }

  // 按句切块，并记录每块在整段文字中的字符区间（供逐词高亮定位）
  _chunkRanges(text, max = 220) {
    const out = []
    let start = -1
    for (let i = 0; i < text.length; i++) {
      const ch = text[i]
      if (start < 0 && !/\s/.test(ch)) start = i
      if (start < 0) continue
      const len = i - start + 1
      if ((len >= max && /[。！？!?；;.\n]/.test(ch)) || len >= max * 2) {
        out.push({ s: start, e: i + 1 })
        start = -1
      }
    }
    if (start >= 0) out.push({ s: start, e: text.length })
    return out.length ? out : [{ s: 0, e: text.length }]
  }

  _ttsTokens(seg) {
    const out = []
    const isW = ch => /[A-Za-z0-9'’\-]/.test(ch)
    let i = 0
    while (i < seg.length) {
      if (/\s/.test(seg[i])) { i++; continue }
      if (isW(seg[i])) {
        let j = i + 1
        while (j < seg.length && isW(seg[j])) j++
        out.push({ s: i, e: j }); i = j
      } else { out.push({ s: i, e: i + 1 }); i++ }
    }
    return out
  }

  // 统一朗读入口。iOS/WKWebView 上踩过的两个坑：
  //  ① cancel() 后同帧 speak() 会让系统回退到「默认/奇怪音色」——必须等音频管线收尾，
  //    且每次都重新 getVoices()，绝不复用旧的 voice 对象；
  //  ② 超长文本会被静默截断（约 15s）——按句子切块顺序播放。
  _speak(text, { append = false, onEnd, onBoundary, rate } = {}) {
    const synth = window.speechSynthesis
    if (!synth || !text) { if (onEnd) onEnd(); return }
    const run = () => {
      try {
        const u = new SpeechSynthesisUtterance(text)
        // 语种识别：日文假名 / 韩文 / 汉字 / 其他（拉丁）
        const lang = /[\u3040-\u30ff]/.test(text) ? 'ja-JP'
          : /[\uac00-\ud7af]/.test(text) ? 'ko-KR'
          : /[\u4e00-\u9fff]/.test(text) ? 'zh-CN' : 'en-US'
        const want = lang.slice(0, 2).toLowerCase()
        const v = pickBestVoice(lang)          // 每次取最新语音列表
        // 只有语种匹配时才显式指定 voice；否则交给 lang，让系统自己选，
        // 避免「中文音色念英文」这种听起来像恶搞的效果。
        if (v && String(v.lang || '').toLowerCase().replace('_', '-').startsWith(want)) {
          u.voice = v
          u.lang = v.lang
        } else {
          u.lang = lang
        }
        const r = Number(rate != null ? rate : getSettings().ttsRate) || 0.95
        u.rate = Math.min(2, Math.max(0.5, r))
        u.pitch = 1
        u.volume = 1
        if (onEnd) { u.onend = onEnd; u.onerror = onEnd }
        if (onBoundary) u.onboundary = ev => { try { onBoundary(ev.charIndex || 0) } catch (e) {} }
        try { synth.resume() } catch (e) {}     // 被 cancel 后可能处于 paused
        synth.speak(u)
      } catch (e) { if (onEnd) onEnd() }
    }
    if (append) { run(); return }
    try { synth.cancel() } catch (e) {}
    clearTimeout(this._speakTimer)
    this._speakTimer = setTimeout(run, 120)
  }

  _ttsStart() {
    if (this._tts) return
    const blocks = this._ttsBlockEls()
    if (!blocks.length || !('speechSynthesis' in window)) { toastMsg('当前页没有可朗读的文字'); return }
    this._tts = true
    this._ttsPaused = false
    this._ttsCloudFailed = false
    // 云端引擎按当前代理设置实例化（无代理则 available=false，自动走系统语音）
    try { this._cloud = new CloudTTS(getSettings().ttsEdgeProxy || '') } catch (e) { this._cloud = null }
    this._ttsBlocks = blocks
    this._ttsSection = this._curIndex
    // 关键：从「本页第一个字」开始——用 foliate 的可见 Range 精确定位块 + 块内字符偏移
    const start = this._ttsLocateStart(blocks)
    this._ttsIdx = start.index
    this._ttsCharOffset = start.charOffset || 0
    if (this._ttsRate == null) this._ttsRate = Math.min(2, Math.max(0.5, Number(getSettings().ttsRate) || 1))
    document.getElementById('tts-btn')?.classList.add('on')
    const bar = document.getElementById('tts-bar')
    if (bar) bar.hidden = false
    this._ttsPlayBlock(this._ttsIdx)
  }

  _ttsPlayBlock(i, opts = {}) {
    if (!this._tts) return
    if (i < 0 || i >= this._ttsBlocks.length) { this._stopTTS(true); return }
    this._ttsIdx = i
    let el = this._ttsBlocks[i]
    // 兜底：存储的节点可能因 foliate 重渲染而失效，先取一次实时节点
    if (!el || !el.isConnected) { this._ttsBlocks = this._ttsBlockEls(); el = this._ttsBlocks[i] }
    if (!el) return
    // 目标段不在当前可见列 → 用 CFI 翻到它。翻页后 DOM 可能重建，故导航完成后再重放一次（不再二次导航）
    if (!opts.navigate || this._ttsElVisible(el)) {
      this._ttsRenderBlock(el)
      return
    }
    const cfi = this._ttsCFI(el)
    if (!cfi) { this._ttsRenderBlock(el); return }
    this._ttsNavigating = true
    Promise.resolve(this.view?.goTo(cfi)).then(() => {
      this._ttsNavigating = false
      const live = this._ttsBlockEls()
      if (live.length) this._ttsBlocks = live
      this._ttsPlayBlock(this._ttsIdx, { navigate: false })
    }).catch(() => {
      this._ttsNavigating = false
      this._ttsPlayBlock(this._ttsIdx, { navigate: false })
    })
  }

  // 真正把一段渲染出来：高亮 + 清空词高亮 + 更新进度 + 朗读
  _ttsRenderBlock(el) {
    if (!this._tts || !el) return
    this._ttsHighlightParagraph(el)
    this._ttsClearWord()
    this._ttsUpdateBar()
    // 暂停状态下切段：只移动高亮与进度，等用户点「播放」再从新段开始念
    if (this._ttsPaused) {
      this._ttsPendingRestart = true
      clearTimeout(this._ttsWordTimer)
      try { speechSynthesis.cancel() } catch (e) {}
      try { this._cloud && this._cloud.cancel() } catch (e) {}
      return
    }
    this._ttsPendingRestart = false
    // 关键（不同步根因）：朗读文本、boundary 偏移、高亮偏移三处必须用「同一份未 trim 的
    // textContent」。旧代码在别处 trim 掉段落缩进/首尾空白，导致 boundary 的 charIndex
    // 相对 trim 文本、而高亮范围相对原文，整体前移 → 念的和亮的对不上。
    const text = el.textContent || ''
    const ranges = this._chunkRanges(text)
    // 本页起点（可能落在跨页段落的中部）：把第一块的起点裁到 charOffset，朗读/高亮从「本页第一个字」开始。
    let ci0 = 0
    const off = Math.max(0, Math.min(text.length, this._ttsCharOffset || 0))
    if (off > 0 && ranges.length) {
      // 找到包含 off 的块；丢弃其之前的块，并让首块从 off 开始
      const k = ranges.findIndex(r => off >= r.s && off < r.e)
      if (k > 0) { ranges.splice(0, k); ranges[0] = { s: off, e: ranges[0].e } }
      else if (k === 0) ranges[0] = { s: off, e: ranges[0].e }
    }
    this._ttsCharOffset = 0   // 仅首段生效，后续段落整段读
    this._ttsSpeakChunk(ci0, ranges, text, el)
  }

  // 该段是否落在当前可见列内（分页模式下 iframe 内容宽 = 一页宽×页数，需按可见列 x 区间判断）
  _ttsElVisible(el) {
    try {
      const win = this.doc && this.doc.defaultView
      if (!win) return true
      let x0 = 0, x1 = win.innerWidth || 1
      const fe = win.frameElement
      if (fe) {
        const r = fe.getBoundingClientRect()
        const scale = (win.innerWidth && r.width) ? (r.width / win.innerWidth) : 1
        const inv = scale > 0.01 ? scale : 1
        x0 = -r.left / inv
        x1 = x0 + (this.stage?.clientWidth || r.width) / inv
      }
      const b = el.getBoundingClientRect()
      return b.width > 0 && b.height > 0 &&
        b.right > x0 + 1 && b.left < x1 - 1 &&
        b.bottom > 1 && b.top < (win.innerHeight || 1) - 1
    } catch (e) { return true }
  }

  // 由 DOM 节点算出 CFI，用于把朗读定位到具体段落
  _ttsCFI(el) {
    try {
      const doc = this.doc
      const range = doc.createRange()
      range.selectNodeContents(el)
      return this.view.getCFI(this._curIndex, range)
    } catch (e) { return null }
  }

  // 朗读引擎分发：云端自然语音（Edge/神经）优先，失败或不可用则回退系统语音。
  // el 为当前段落节点，沿整条链透传，确保整段/逐词高亮始终作用于同一节点，
  // 不与 _ttsBlocks 索引重查发生漂移。
  _ttsSpeakChunk(ci, ranges, fullText, el) {
    el = el || this._ttsBlocks[this._ttsIdx]
    if (this._ttsEngineIsCloud()) return this._ttsSpeakChunkCloud(ci, ranges, fullText, el)
    return this._ttsSpeakChunkSystem(ci, ranges, fullText, el)
  }

  _ttsEngineIsCloud() {
    const s = getSettings()
    return s.ttsEngine === 'edge' && this._cloud && this._cloud.available && !this._cloudFailed
  }

  // 会话级回退：本次朗读内云端失败，后续段落一律走系统语音，避免每段都重试代理
  _ttsCloudFail(reason) {
    if (this._cloudFailed) return
    this._cloudFailed = true
    toastMsg('云端语音不可用，已切换为系统语音')
    try { this._cloud && this._cloud.cancel() } catch (e) {}
  }

  // 云端逐段朗读：每句一次合成请求，onChar 按播放进度驱动逐词高亮
  _ttsSpeakChunkCloud(ci, ranges, fullText, el) {
    if (!this._tts) return
    if (this._ttsPaused) { this._ttsPendingRestart = true; return }
    if (ci >= ranges.length) { this._ttsPlayBlock(this._ttsIdx + 1); return }
    el = el || this._ttsBlocks[this._ttsIdx]
    const r = ranges[ci]
    const seg = fullText.slice(r.s, r.e)
    this._ttsWordCtx = { el, base: r.s, seg, tokens: this._ttsTokens(seg), k: 0, gotBoundary: false }
    const s = getSettings()
    const lang = /[\u3040-\u30ff]/.test(seg) ? 'ja-JP'
      : /[\uac00-\ud7af]/.test(seg) ? 'ko-KR'
      : /[\u4e00-\u9fff]/.test(seg) ? 'zh-CN' : 'en-US'
    const voice = pickEdgeVoice(lang)
    const rate = this._ttsRate || 0.95
    if (!this._cloud) return this._ttsSpeakChunkSystem(ci, ranges, fullText, el)
    try { this._cloud.cancel() } catch (e) {}   // 先停掉上一段的音频，避免叠加
    this._cloud.speak(seg, {
      voice,
      rate,
      lang,
      onChar: ch => {
        const ctx = this._ttsWordCtx
        if (!ctx) return
        ctx.gotBoundary = true
        this._ttsHighlightWordAt(ch)
      },
      onEnd: () => {
        if (!this._tts) return
        if (this._ttsPaused) { this._ttsPendingRestart = true; return }
        this._ttsSpeakChunk(ci + 1, ranges, fullText, el)
      },
      onError: () => {
        // 云端不可用 → 本段改用系统语音补播，并标记会话级回退
        this._ttsCloudFail('cloud-error')
        if (!this._tts) return
        this._ttsSpeakChunkSystem(ci, ranges, fullText, el)
      }
    })
  }

  _ttsSpeakChunkSystem(ci, ranges, fullText, el) {
    if (!this._tts) return
    if (this._ttsPaused) { this._ttsPendingRestart = true; return }
    if (ci >= ranges.length) { this._ttsPlayBlock(this._ttsIdx + 1); return }
    el = el || this._ttsBlocks[this._ttsIdx]
    const r = ranges[ci]
    // 关键：fullText 是「未 trim 的原始 textContent」，seg 由它切出，
    // 故 utterance 文本、onboundary 的 charIndex、token 偏移与高亮文本四处基准完全一致，
    // 从根本上杜绝「念的和亮的对不上」。
    const seg = fullText.slice(r.s, r.e)
    this._ttsWordCtx = { el, base: r.s, seg, tokens: this._ttsTokens(seg), k: 0, gotBoundary: false }
    this._ttsStepWords()
    this._speak(seg, {
      append: ci > 0,
      rate: this._ttsRate,
      onBoundary: ch => {
        const ctx = this._ttsWordCtx
        if (!ctx) return
        // boundary 接管词高亮：直接按当前朗读位置高亮对应词，最准确
        ctx.gotBoundary = true
        this._ttsHighlightWordAt(ch)
      },
      onEnd: () => {
        if (!this._tts) return
        if (this._ttsPaused) { this._ttsPendingRestart = true; return }
        this._ttsSpeakChunk(ci + 1, ranges, fullText, el)
      },
    })
  }

  // 按 boundary 回调里给出的字符位置，高亮它所在的「词/字」（中英文都适用）。
  // 旧实现无脑往前回退到最近分隔符——中文没有空格，结果高亮永远停在段首/上个标点，
  // 与朗读进度完全脱节。现在：中日韩按「当前一个字」高亮，拉丁/数字按「整个词」高亮。
  _ttsHighlightWordAt(charIndex) {
    const ctx = this._ttsWordCtx
    if (!ctx) return
    const seg = ctx.seg
    let s = Math.max(0, Math.min(seg.length, charIndex || 0))
    const isCJK = ch => /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/.test(ch || '')
    const isPunct = ch => /[\s，。！？!?；;,.、：:（）()【】\[\]—\-_/·…]/.test(ch || '')
    if (isCJK(seg[s])) {
      // 中日韩：boundary 给出的就是当前字起点，高亮这一个字；紧随其后的标点也并进来
      let e = s + 1
      while (e < seg.length && isPunct(seg[e]) && !isCJK(seg[e])) e++
      this._ttsRangeHighlight(ctx.el, ctx.base + s, ctx.base + e)
      return
    }
    // 拉丁/数字：回退到词首、前进到词尾
    const isWord = ch => /[A-Za-z0-9'’\-]/.test(ch || '')
    while (s > 0 && isWord(seg[s - 1])) s--
    let e = s
    while (e < seg.length && isWord(seg[e])) e++
    if (e <= s) e = Math.min(seg.length, s + 1)
    this._ttsRangeHighlight(ctx.el, ctx.base + s, ctx.base + e)
  }

  // 逐词高亮计时器：仅在「该音色不触发 onboundary」时作为兜底（如部分中文音色），
  // 一旦 boundary 接管就停止计时器推进，避免两套进度漂移导致高亮错位。
  _ttsStepWords() {
    const ctx = this._ttsWordCtx
    if (!ctx || !this._tts || this._ttsPaused) return
    if (ctx.gotBoundary) return
    const t = ctx.tokens[ctx.k++]
    if (!t) { this._ttsWordTimer = null; return }
    this._ttsRangeHighlight(ctx.el, ctx.base + t.s, ctx.base + t.e)
    const rate = this._ttsRate || 1
    const perChar = /[\u4e00-\u9fff]/.test(ctx.seg) ? 165 : 48
    const dur = Math.max(70, (t.e - t.s) * perChar / rate)
    clearTimeout(this._ttsWordTimer)
    this._ttsWordTimer = setTimeout(() => this._ttsStepWords(), dur)
  }

  _ttsHighlightParagraph(el) {
    try {
      this.doc?.querySelectorAll('.speaking-paragraph').forEach(e => e.classList.remove('speaking-paragraph'))
      el.classList.add('speaking-paragraph')
    } catch (e) {}
  }

  // 只给「当前词/字」上深色底：优先 CSS Custom Highlight API（不改 DOM，不会触发重新分栏）
  _ttsRangeHighlight(el, start, end) {
    const doc = this.doc
    const win = doc && doc.defaultView
    const H = win && win.Highlight
    const reg = win && win.CSS && win.CSS.highlights
    if (!H || !reg) return
    const text = el.textContent || ''
    start = Math.max(0, Math.min(text.length, start))
    end = Math.max(start, Math.min(text.length, end))
    const walker = doc.createTreeWalker(el, NodeFilter.SHOW_TEXT, null)
    let acc = 0, startNode = null, startOff = 0, endNode = null, endOff = 0, n
    while ((n = walker.nextNode())) {
      const len = n.nodeValue.length
      if (startNode == null && acc + len > start) { startNode = n; startOff = start - acc }
      if (acc + len >= end) { endNode = n; endOff = end - acc; break }
      acc += len
    }
    if (!startNode || !endNode) return
    try {
      const range = doc.createRange()
      range.setStart(startNode, Math.min(startNode.nodeValue.length, Math.max(0, startOff)))
      range.setEnd(endNode, Math.min(endNode.nodeValue.length, Math.max(0, endOff)))
      reg.set('tts-word', new H(range))
    } catch (e) {}
  }

  _ttsClearWord() {
    try {
      const win = this.doc && this.doc.defaultView
      if (win && win.CSS && win.CSS.highlights) win.CSS.highlights.delete('tts-word')
    } catch (e) {}
  }

  _ttsUpdateBar() {
    const bar = document.getElementById('tts-bar')
    if (!bar) return
    if (!this._tts) { bar.hidden = true; return }
    bar.hidden = false
    const total = this._ttsBlocks.length || 1
    const cur = Math.min(total, this._ttsIdx + 1)
    const blk = this._ttsBlocks[this._ttsIdx]
    const snippet = blk ? (blk.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 28) : ''
    const title = document.getElementById('reader-title')?.textContent || '朗读中'
    const tEl = document.getElementById('tts-bar-title')
    const sEl = document.getElementById('tts-bar-sub')
    if (tEl) tEl.textContent = title
    if (sEl) sEl.textContent = `第 ${cur}/${total} 段 · ${snippet}`
    const pf = document.getElementById('tts-progress-fill')
    if (pf) pf.style.width = ((cur / total) * 100).toFixed(1) + '%'
    const play = document.getElementById('tts-play')
    if (play) play.textContent = this._ttsPaused ? '▶' : '❚❚'
    const rate = document.getElementById('tts-rate')
    if (rate) rate.textContent = String(this._ttsRate || 1).replace(/\.00$/, '') + '×'
  }

  _ttsTogglePause() {
    if (!this._tts) { this._ttsStart(); return }
    const synth = window.speechSynthesis
    const cloud = this._ttsEngineIsCloud() && this._cloud
    if (this._ttsPaused) {
      this._ttsPaused = false
      if (this._ttsPendingRestart) {
        // 暂停期间切过段落：从新段落开头重念
        this._ttsPlayBlock(this._ttsIdx)
      } else if (cloud && this._cloud.audio) {
        try { this._cloud.audio.play().catch(() => {}) } catch (e) {}   // 续播云端音频（高亮由 timeupdate 自动推进）
      } else {
        try { synth.resume() } catch (e) {}
        this._ttsStepWords()   // 续跑词高亮
      }
    } else {
      this._ttsPaused = true
      if (cloud && this._cloud.audio) {
        try { this._cloud.audio.pause() } catch (e) {}
      } else {
        try { synth.pause() } catch (e) {}
      }
      clearTimeout(this._ttsWordTimer)
    }
    this._ttsUpdateBar()
  }

  _ttsPrevBlock() { if (this._tts) this._ttsPlayBlock(Math.max(0, this._ttsIdx - 1)) }
  _ttsNextBlock() { if (this._tts) this._ttsPlayBlock(Math.min(this._ttsBlocks.length - 1, this._ttsIdx + 1)) }

  _ttsCycleRate() {
    const rates = [0.75, 0.95, 1.15, 1.4, 1.75, 2]
    const cur = this._ttsRate || 1
    let i = rates.findIndex(r => Math.abs(r - cur) < 0.02)
    // 当前语速不在档位表里（例如来自设置滑块的 0.95）：取第一个更大的档位
    if (i < 0) i = Math.max(0, rates.findIndex(r => r > cur) - 1)
    this._ttsRate = rates[(i + 1) % rates.length]
    this._ttsUpdateBar()
    if (this._tts) this._ttsPlayBlock(this._ttsIdx)  // 以新语速重播当前段
  }

  _toggleTTS() {
    if (this._tts) { this._stopTTS(); return }
    this._ttsStart()
  }

  _stopTTS(finished) {
    this._tts = false
    this._ttsPaused = false
    this._ttsPendingRestart = false
    this._ttsSection = null
    this._ttsBlocks = []
    this._ttsIdx = 0
    this._ttsWordCtx = null
    this._ttsCloudFailed = false
    try { this._cloud && this._cloud.cancel() } catch (e) {}
    this._cloud = null
    clearTimeout(this._speakTimer)
    clearTimeout(this._ttsWordTimer)
    try { speechSynthesis.cancel() } catch (e) {}
    document.getElementById('tts-btn')?.classList.remove('on')
    const bar = document.getElementById('tts-bar')
    if (bar) bar.hidden = true
    try { this.doc?.querySelectorAll('.speaking-paragraph').forEach(e => e.classList.remove('speaking-paragraph')) } catch (e) {}
    this._ttsClearWord()
    if (finished) toastMsg('本章朗读完毕')
  }

  // ---------- 点词查义（双层查词：离线优先 → 在线兜底，自动发音）----------
  showMeaning(text, ev, doc, anchorRect) {
    const popup = document.getElementById('dict-popup')
    const backdrop = document.getElementById('dict-backdrop')
    const wordEl = document.getElementById('dict-word')
    const ph = document.getElementById('dict-phonetic')
    const src = document.getElementById('dict-source')
    const body = document.getElementById('dict-body')
    const loading = document.getElementById('dict-loading')

    wordEl.textContent = text
    ph.textContent = ''
    ph.style.display = 'none'
    src.textContent = ''
    src.className = 'dict-source'
    body.innerHTML = ''
    loading.classList.remove('hide')
    loading.textContent = '查询中…'

    // 锚点：被点单词的真实矩形（视口坐标）；拿不到则退回点击点
    this._dictAnchor = this._anchorInViewport(doc, ev, anchorRect)
    popup.classList.add('show')
    backdrop.classList.add('show')
    this._currentWord = text
    this._currentLookup = (signal) => lookupWord(text, { signal, onLoading: m => { loading.classList.remove('hide'); loading.textContent = m } })
    this._positionDict()          // 边界碰撞检测 + 自适应换向
    this._bindDictViewport()      // 旋转/窗口变化时重排

    this.speakWord(text)             // 自动发音（朗读原词，便于跟读）
    this._runLookup()                // 触发查词（离线即时出，否则转在线并显示 Loading）
  }

  // 把 iframe 内的单词矩形换算成视口坐标（兼容 iframe 被 CSS 缩放的情况）
  _anchorInViewport(doc, ev, r) {
    let fl = null, fr = null
    try {
      fl = doc.defaultView.frameElement
      fr = fl ? fl.getBoundingClientRect() : null
    } catch (e) { /* ignore */ }
    let s = 1
    if (fl && fr) {
      const lw = fl.offsetWidth || fr.width || 0
      if (lw > 0 && fr.width > 0) s = fr.width / lw
    }
    const ox = fr ? fr.left : 0
    const oy = fr ? fr.top : 0
    if (r && (r.width || r.height)) {
      return {
        left: ox + r.left * s,
        right: ox + r.right * s,
        top: oy + r.top * s,
        bottom: oy + r.bottom * s,
      }
    }
    const x = ox + (ev ? ev.clientX : 0) * s
    const y = oy + (ev ? ev.clientY : 0) * s
    return { left: x, right: x, top: y, bottom: y }
  }

  // 弹窗定位：右侧不足则向左翻，下方不足则向上翻，上下都不够则限高滚动
  _positionDict() {
    const popup = document.getElementById('dict-popup')
    const a = this._dictAnchor
    if (!popup || !a || !popup.classList.contains('show')) return

    const MG = 12    // 与视口边缘的最小间距
    const GAP = 12   // 与所点单词的间距

    // 先以 (0,0) 不可见地摆放，才能量到真实尺寸（display:none 时尺寸为 0）
    popup.style.visibility = 'hidden'
    popup.style.maxHeight = ''
    popup.style.maxWidth = ''
    popup.style.left = '0px'
    popup.style.top = '0px'

    const vw = window.innerWidth
    const vh = window.innerHeight

    // 窄屏保护：宽度不允许超出视口
    let w = popup.offsetWidth
    if (w > vw - MG * 2) {
      popup.style.maxWidth = (vw - MG * 2) + 'px'
      w = popup.offsetWidth
    }

    // ---- 水平：默认左对齐单词、向右展开；右侧空间不足则翻到左侧 ----
    let left = a.left
    let flipX = false
    if (left + w > vw - MG) {
      left = a.right - w          // 向左弹出：弹窗右边缘对齐单词右边缘
      flipX = true
    }
    left = Math.max(MG, Math.min(left, Math.max(MG, vw - w - MG)))   // 强制夹在视口内

    // ---- 垂直：默认向下；下方不足则向上；都放不下则限高 + 内部滚动 ----
    let h = popup.offsetHeight
    const below = vh - a.bottom - GAP - MG
    const above = a.top - GAP - MG
    let top
    if (h <= below) {
      top = a.bottom + GAP
    } else if (h <= above) {
      top = a.top - h - GAP
    } else {
      const useBelow = below >= above
      const avail = Math.max(140, useBelow ? below : above)
      popup.style.maxHeight = avail + 'px'
      h = Math.min(h, avail)
      top = useBelow ? a.bottom + GAP : Math.max(MG, a.top - h - GAP)
    }
    top = Math.max(MG, Math.min(top, Math.max(MG, vh - h - MG)))

    // ---- 视口坐标 → offsetParent 内部坐标（弹窗挂在 #reader 下也能对准）----
    const origin = popup.getBoundingClientRect()
    popup.style.left = (left - origin.left) + 'px'
    popup.style.top = (top - origin.top) + 'px'
    popup.dataset.flipX = flipX ? 'left' : 'right'
    popup.style.visibility = ''
  }

  // 旋转 / 窗口变化时重排（rAF 节流，避免连续触发抖动）
  _bindDictViewport() {
    if (this._dictVpBound) return
    this._dictVpBound = true
    let raf = 0
    const relayout = () => {
      if (raf) return
      raf = requestAnimationFrame(() => {
        raf = 0
        const p = document.getElementById('dict-popup')
        if (this._dictAnchor && p && p.classList.contains('show')) this._positionDict()
      })
    }
    window.addEventListener('resize', relayout)
    window.addEventListener('orientationchange', () => setTimeout(relayout, 150))
    if (window.visualViewport) window.visualViewport.addEventListener('resize', relayout)
  }

  // 执行一次查词并渲染结果（含来源标注 / 离线提示 / 失败重试）
  async _runLookup() {
    const word = this._currentWord
    if (!word) return
    const ph = document.getElementById('dict-phonetic')
    const src = document.getElementById('dict-source')
    const body = document.getElementById('dict-body')
    const loading = document.getElementById('dict-loading')
    const ctrl = new AbortController()
    this._lookupCtrl = ctrl

    let res
    try { res = await this._currentLookup(ctrl.signal) }
    catch (e) { res = { word, error: '查询出错，请重试', canRetry: true } }
    if (this._currentWord !== word) return   // 已切到别的词，丢弃本次结果

    loading.classList.add('hide')
    try {
      if (res.error) {
        const label = { offline: '离线', cache: '缓存', online: '在线' }[res.source] || '离线'
        src.textContent = label
        src.className = 'dict-source src-offline'
        if (res.canRetry) {
          body.innerHTML = `<div class="dict-error">${escapeHtml(res.error)}</div>
            <button id="dict-retry-btn" class="dict-retry">重试</button>`
          const btn = document.getElementById('dict-retry-btn')
          if (btn) btn.onclick = () => { if (this._currentWord === word) this._runLookup() }
        } else {
          body.innerHTML = `<div class="dict-error">${escapeHtml(res.error)}</div>`
        }
        return
      }

      // 成功：展示音标 + 来源 + 释义
      if (res.phonetic) { ph.textContent = res.phonetic; ph.style.display = '' }
      const srcInfo = {
        offline: { t: '离线词典', c: 'src-offline' },
        cache: { t: '本地缓存', c: 'src-cache' },
        online: { t: '在线查询', c: 'src-online' },
      }[res.source] || { t: '', c: '' }
      src.textContent = srcInfo.t + (res.lemmaOf && res.lemmaOf !== res.word ? `（${res.word} → ${res.lemmaOf}）` : '')
      src.className = 'dict-source ' + srcInfo.c
      const pos = res.pos ? `<span class="pos">${escapeHtml(res.pos)}</span>` : ''
      body.innerHTML = `<div class="zn">${pos}${escapeHtml(res.def)}</div>`
    } finally {
      // 释义比 Loading 高/矮，渲染后必须重新做一次碰撞检测
      if (this._currentWord === word) this._positionDict()
    }
  }

  hideDict() {
    document.getElementById('dict-popup').classList.remove('show')
    document.getElementById('dict-backdrop').classList.remove('show')
    this._currentWord = null
    this._dictAnchor = null
  }

  speakWord(word) {
    const w = (word != null ? word : document.getElementById('dict-word').textContent) || ''
    if (!w || !('speechSynthesis' in window)) return
    // 取词发音：先停掉听书队列（两个 utterance 抢同一个引擎最容易串音），
    // 再用「cancel → 等一拍 → 新建 utterance」的方式重新发音。
    this._tts = false
    this._ttsQueue = []
    this._ttsPos = 0
    document.getElementById('tts-btn')?.classList.remove('on')
    this._speak(w)
  }

  _toggleBookmark() {
    const loc = this.view?.lastLocation
    const cfi = loc?.cfi
    if (!cfi) return
    const list = this._bookmarks()
    const i = list.findIndex(b => b.cfi === cfi)
    if (i >= 0) {
      list.splice(i, 1)
      toastMsg('已取消收藏')
    } else {
      const { total, starts } = this._bookPages()
      const pg = this.view?.renderer
      const sp = this._secPagesNow()
      const cur = sp > 0 ? Math.min(sp, Math.max(1, pg ? pg.page : 1)) : 0
      const sec = loc?.section?.current ?? this._curIndex
      list.push({
        cfi,
        fraction: this._frac,
        label: loc?.tocItem?.label || '书签',
        page: cur ? Math.min(total || cur, (starts?.[sec] || 0) + cur) : 0,
        ts: Date.now(),
      })
      toastMsg('已加入收藏')
    }
    updateBook(this.record.id, { bookmarks: list.slice(), bookmark: list.length > 0 }).catch(() => {})
    this._syncBookmarkBtn()
    this._renderBookmarkList()
  }

  // ---------- 收藏（书签）----------
  _bookmarks() {
    if (!this.record) return []
    if (!Array.isArray(this.record.bookmarks)) this.record.bookmarks = []
    return this.record.bookmarks
  }

  _syncBookmarkBtn() {
    const btn = document.getElementById('bm-btn')
    if (!btn) return
    const cfi = this.view?.lastLocation?.cfi
    const here = !!(cfi && this._bookmarks().some(b => b.cfi === cfi))
    btn.classList.toggle('on', here)
    const cnt = document.getElementById('bm-count')
    if (cnt) {
      const n = this._bookmarks().length
      cnt.textContent = n ? String(n) : ''
    }
  }

  _renderBookmarkList() {
    const box = document.getElementById('bm-list')
    if (!box) return
    const list = this._bookmarks().slice().sort((a, b) => (a.fraction || 0) - (b.fraction || 0))
    box.innerHTML = ''
    if (!list.length) {
      box.innerHTML = '<div class="bm-empty">还没有收藏。<br>阅读时点左上角「书签」图标，即可把当前页加入收藏。</div>'
      return
    }
    for (const b of list) {
      const row = document.createElement('div')
      row.className = 'bm-item'
      const main = document.createElement('div')
      main.className = 'bm-item-main'
      const label = document.createElement('div')
      label.className = 'bm-item-label'
      label.textContent = b.label || '书签'
      const sub = document.createElement('div')
      sub.className = 'bm-item-sub'
      const pct = b.fraction != null ? Math.round(b.fraction * 100) + '%' : ''
      sub.textContent = [b.page ? '第 ' + b.page + ' 页' : '', pct].filter(Boolean).join(' · ')
      main.append(label, sub)
      const pageEl = document.createElement('span')
      pageEl.className = 'bm-item-page'
      pageEl.textContent = b.page ? 'P' + b.page : ''
      const del = document.createElement('button')
      del.className = 'bm-item-del'
      del.textContent = '✕'
      del.title = '删除收藏'
      del.addEventListener('click', ev => {
        ev.stopPropagation()
        const arr = this._bookmarks()
        const j = arr.indexOf(b)
        if (j >= 0) arr.splice(j, 1)
        updateBook(this.record.id, { bookmarks: arr.slice(), bookmark: arr.length > 0 }).catch(() => {})
        this._renderBookmarkList()
        this._syncBookmarkBtn()
      })
      row.append(main, pageEl, del)
      row.addEventListener('click', () => {
        this.view?.goTo(b.cfi).catch(() => {})
        closePanel('toc-panel')
      })
      box.append(row)
    }
  }

  // 目录 / 收藏 两个 Tab 的切换（只绑定一次）
  _wireTocTabs() {
    if (this._tabsWired) return
    const tabs = [...document.querySelectorAll('.toc-tab')]
    if (!tabs.length) return
    this._tabsWired = true
    const list = document.getElementById('toc-list')
    const bm = document.getElementById('bm-list')
    for (const t of tabs) {
      t.addEventListener('click', () => {
        for (const x of tabs) x.classList.toggle('active', x === t)
        const onBm = t.dataset.tab === 'bm'
        if (list) list.hidden = onBm
        if (bm) bm.hidden = !onBm
        if (onBm) this._renderBookmarkList()
        else this._fillTocPages()
      })
    }
  }

  buildTOC() {
    const toc = this.book?.toc || []
    const list = document.getElementById('toc-list')
    if (!list) return
    list.innerHTML = ''
    this._tocItems = []
    // 先构建 DOM，再填页码（页码依赖当前分页结果，会随阅读逐步精确）
    const render = (it, depth) => {
      const el = document.createElement('div')
      el.className = 'toc-item lvl-' + Math.min(depth + 1, 3)
      const label = document.createElement('span')
      label.className = 'toc-label'
      label.textContent = it.label || '(无标题)'
      const page = document.createElement('span')
      page.className = 'toc-page'
      page.textContent = ''
      el.append(label, page)
      el.addEventListener('click', () => {
        this.view.goTo(it.href).catch(() => {})
        closePanel('toc-panel')
      })
      list.append(el)
      this._tocItems.push({ it, page })
      if (it.subitems) it.subitems.forEach(s => render(s, depth + 1))
    }
    if (toc.length) toc.forEach(it => render(it, 0))
    else list.innerHTML = '<div class="toc-item">（本书无目录）</div>'
    this._fillTocPages()
  }

  // 目录每个章节右侧显示「全书起始页码」：
  // 用 resolveNavigation(href).index 拿到章节索引，再取 _bookPages().starts[index]。
  // 与右下角页码同源，两处数字永远一致（不再是「当前章节的页码」）。
  _fillTocPages() {
    if (!this._tocItems.length) return
    const { total, starts } = this._bookPages()
    if (!total) return
    for (const { it, page } of this._tocItems) {
      let idx = -1
      try {
        const r = this.view?.resolveNavigation(it.href)
        if (r && typeof r.index === 'number') idx = r.index
      } catch (e) { /* ignore */ }
      if (idx < 0) { page.textContent = ''; continue }
      page.textContent = String(Math.min(total, (starts[idx] || 0) + 1))
    }
  }

  close() {
    this._flushProgress() // 退出前先保存当前位置
    this._stopTTS()
    this._transSession++            // 作废所有在途翻译任务，避免关闭后回调写入旧文档
    if (this.view) {
      // iOS 上反复 open/close 若只摘除元素而不销毁渲染器，会残留 iframe 与监听，
      // 内存持续增长后被系统回收，表现为「关闭后再打开正文纯白、必须杀进程」。
      // view.close() 内部已调用 renderer.destroy()，这里额外兜底并确保元素移除。
      try { this.view.close() } catch (e) {}
      try { this.view.renderer?.destroy?.() } catch (e) {}
      try { this.view.remove() } catch (e) {}
      this.view = null
    }
    this.book = null
    this.doc = null
    this.bookTransMap = null
    this.bookTransFp = null
    this.bookTransPrefix = null
    this._covHinted = false
    this._hintedSkip = false
    this.stage.innerHTML = ''
    this.hideDict()
  }
}

export { openPanel, closePanel }
