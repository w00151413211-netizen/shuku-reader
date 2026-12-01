// 设置模块：照搬 Readest 的「字体与版式」设置项与主题配色
// 主题（浅色/护眼/深色/跟随系统）、字体（无衬线 Roboto / 衬线 Bitter / 等宽）、
// 字号、字重、行距、段距、首行缩进、两端对齐、字间距、词间距、
// 翻页模式（分页/滚动）、分栏、内容宽度、页边距、文字颜色、亮度、自动翻译。

const STORE_KEY = 'readest.settings.v2'

// 配色直接取自 Readest 源码（apps/readest-app/src/services/constants.ts）
// 浅/深色背景与文字则按用户提供的图三 / 图二 实测：
//   浅色（图三）: 背景 #e0e0e0  文字 #222222  工具栏 #d9d9d9
//   深色（图二）: 背景 #444444  文字 #c6c6c6  工具栏 #4d4d4d
export const THEMES = {
  light: { bg: '#e0e0e0', fg: '#222222', accent: '#3c5a72', chrome: '#d9d9d9', chromeFg: '#222222', isDark: false },
  sepia: { bg: '#efe6d3', fg: '#4a3c2c', accent: '#9a6b32', chrome: '#e6dcc6', chromeFg: '#4a3c2c', isDark: false },
  dark:  { bg: '#444444', fg: '#c6c6c6', accent: '#5b8fc0', chrome: '#4d4d4d', chromeFg: '#c6c6c6', isDark: true },
}

// 拉丁字体（与 Readest 一致：Roboto / Bitter / Consolas）
// ⚠️ 这里刻意不放 system-ui / -apple-system：它们在 iOS 上自带全字集回退
// （中文会直接落到 PingFang SC），排在中文字体前面会把「中文字体」选择彻底吃掉，
// 表现就是「选什么中文字体都没变化」。
export const LATIN_STACKS = {
  sans:  { stack: "'Roboto', 'Helvetica Neue', Arial", generic: 'sans-serif' },
  serif: { stack: "'Bitter', Georgia, 'Times New Roman'", generic: 'serif' },
  mono:  { stack: "'Roboto Mono', 'SFMono-Regular', Consolas, 'Courier New'", generic: 'monospace' },
}
// 中文字体（图二：霞鹜文楷 / 思源黑体 / 思源宋体）
export const CHINESE_FONTS = [
  ['wenkai', '霞鹜文楷'],
  ['sans', '思源黑体'],
  ['serif', '思源宋体'],
]
// 每个中文字体都保证有「系统内一定存在」的区分度兜底：
// 楷体 / 苹方 / 宋体，即使 webfont 下载失败，切换也一定看得见变化。
export const CHINESE_STACKS = {
  wenkai: "'LXGW WenKai', 'Kaiti SC', 'STKaiti', 'KaiTi', 'Noto Serif SC', serif",
  sans:   "'Noto Sans SC', 'PingFang SC', 'Heiti SC', 'Microsoft YaHei', sans-serif",
  serif:  "'Noto Serif SC', 'Songti SC', 'STSong', 'SimSun', serif",
}

// 可选文字颜色（自选字体颜色）
export const TEXT_COLORS = [
  { id: 'auto',  label: '跟随主题', color: '' },
  { id: 'ink',   label: '墨黑',     color: '#1a1a1a' },
  { id: 'slate', label: '深灰',     color: '#555555' },
  { id: 'paper', label: '纸白',     color: '#f2f2f2' },
  { id: 'blue',  label: '藏青',     color: '#1f3a5f' },
  { id: 'brown', label: '棕褐',     color: '#5b4636' },
  { id: 'green', label: '墨绿',     color: '#2f4a3a' },
]

export const DEFAULTS = {
  _v: 3,
  theme: 'light',
  fontFamily: 'serif',   // 衬线 Bitter（对齐图二正文）
  chineseFont: 'wenkai', // 霞鹜文楷（对齐图二）
  fontSize: 19,
  fontWeight: 400,
  lineHeight: 1.6,
  paraSpacing: 0.55,     // em
  textIndent: 2,         // em（英文/中文段落首行缩进，符合图二）
  justify: true,
  letterSpacing: 0,      // px
  wordSpacing: 0,        // px
  pageMode: 'paginated', // paginated | scrolled
  columns: 1,
  contentWidth: 900,     // max-inline-size (px)
  margin: 10,            // 页边距 (px)，默认收紧以减小两侧留白
  customFg: '',          // 自选文字颜色（空=跟随主题）
  brightness: 100,       // %
  translateOn: false,    // 自动成段翻译
  translateService: 'google', // google | libre | cache（整本缓存，离线可用）
  lookupOn: true,        // 取词翻译开关（关闭后长按/点击不弹查词框）
  ttsVoice: '',          // 首选音色（语音的 voiceURI；空=自动挑最好的）
  ttsEngine: 'system',   // 朗读引擎：system=系统原生语音；edge=云端自然语音(微软神经)
  ttsEdgeVoice: '',      // 云端引擎所选音色 id（空=按当前书语言自动选）
  ttsEdgeProxy: '',      // 云端引擎代理地址（微软对浏览器直连做了限制，需自建代理；空=自动回退系统语音）
  ttsRate: 0.95,         // 朗读语速
}

let settings = { ...DEFAULTS }

export function loadSettings() {
  try {
    const raw = localStorage.getItem(STORE_KEY)
    const parsed = raw ? JSON.parse(raw) : {}
    settings = { ...DEFAULTS, ...parsed }
    // 一次性迁移旧默认（v<3）：首次行缩进、衬线 Bitter + 霞鹜文楷（对齐图二）
    if (!parsed._v || parsed._v < 3) {
      settings.textIndent = DEFAULTS.textIndent
      settings.fontFamily = DEFAULTS.fontFamily
      settings.chineseFont = DEFAULTS.chineseFont
      settings._v = DEFAULTS._v
      saveSettings()
    }
    // 迁移翻译服务模式：旧「自定义/内网」→ Google；旧「离线」→ 缓存
    if (settings.translateService === 'custom') settings.translateService = 'google'
    if (settings.translateService === 'offline') settings.translateService = 'cache'
  } catch (e) { /* ignore */ }
  return settings
}

export function saveSettings() {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(settings)) } catch (e) {}
}

export function getSettings() { return settings }

// 解析当前实际主题（处理 auto 跟随系统）
export function resolveTheme() {
  const t = settings.theme
  if (t === 'auto') {
    const dark = matchMedia('(prefers-color-scheme: dark)').matches
    return { ...(dark ? THEMES.dark : THEMES.light), isAuto: true, resolved: dark ? 'dark' : 'light' }
  }
  return { ...(THEMES[t] || THEMES.light) }
}

// 实际文字颜色（自定义优先）
export function resolveFg() {
  return settings.customFg || resolveTheme().fg
}

// ---------- 听书音色 ----------
// iOS 上「婷婷（增强）」「Siri」等高质量语音包需要系统先下载；
// 这里按质量打分自动挑选，用户也可在设置里指定。
//
// ⚠️ 血泪教训：iOS/macOS 的语音列表里混着一批「恶搞/特效音」
// （Zarvox / Bells / Bad News / Whisper / Boing …，也就是系统设置里
// 「朗读内容 → 声音 → 英语」最下面那一堆奇怪音色）。一旦它们被选中并写进
// settings.ttsVoice，之后每次朗读都会用这个音色，且「改了系统声音也没用」——
// 正是用户遇到的现象。这里做两件事：① 永久黑名单，永不参与挑选；
// ② 用户已保存的首选音色若命中黑名单，自动作废。
// 注意：只收录「纯恶搞/特效」音色，绝不能把 compact（iOS 标准音质）、
// Samantha / Daniel / Kyoko 这类正常音色误判 —— 曾因黑名单里写了 compact
// 导致标准音色全被标成「特效音」，看起来像「已下载的音色不显示」。
const NOVELTY_VOICE = /zarvox|albert|bad ?news|bahh|bells|boing|bubbles|cellos|good ?news|jester|organ|superstar|trinoids|whisper|wobble|deranged|hysterical|pipe ?organ|grandma|grandpa|rocko|shelley/i

export function isNoveltyVoice(v) {
  if (!v) return true
  return NOVELTY_VOICE.test(`${v.name || ''} ${v.voiceURI || ''}`)
}

// 原始语音列表：只做「去重」，不做任何语言/音色过滤。
// ⚠️ 必须保留全部音色 —— 用户在系统里下载的 zh-TW / en-GB / ja-JP 等音色包
// 之前被 /^(zh|en)/ 硬过滤掉，正是「设置里看不到已下载音色」的直接原因。
export function allVoices() {
  try {
    if (!('speechSynthesis' in window)) return []
    const list = speechSynthesis.getVoices() || []
    const seen = new Set()
    const out = []
    for (const v of list) {
      if (!v) continue
      // iOS 上同一音色会出现 zh-CN / zh_CN 两份，按「名称+语言」去重
      const k = `${(v.name || '').trim()}|${normalizeLang(v.lang)}`
      if (seen.has(k)) continue
      seen.add(k)
      out.push(v)
    }
    return out
  } catch (e) { return [] }
}

export function normalizeLang(lang) {
  return String(lang || '').replace('_', '-').toLowerCase()
}

// 当前打开书籍的语言（由 reader.js 在载入时写入），用于设置面板里展示「自动优选音色」
let _bookLang = ''
export function setBookLang(l) { _bookLang = normalizeLang(l || '') }

// 设置面板里可选的全部音色（包含特效音，但会标注，避免误选后又「声音奇怪」）
export function usableVoices() {
  return allVoices()
}

// ---------- 语音列表的异步加载与生命周期刷新 ----------
// iOS/WKWebView 的 getVoices() 首次调用几乎必然是空数组：高质量语音包是异步
// 扫描出来的，只能靠 voiceschanged 通知。因此在模块加载时就订阅，并做多次重试，
// 同时监听「回到前台」，保证用户去系统里下载完音色再回来能立刻看到。
const voiceListeners = new Set()
let voiceRetryTimer = null
let voiceRetryCount = 0
let lastVoiceKey = ''

export function onVoicesChanged(fn) {
  voiceListeners.add(fn)
  return () => voiceListeners.delete(fn)
}

function notifyVoices() {
  for (const fn of [...voiceListeners]) { try { fn() } catch (e) {} }
}

// 重新扫描并「在语音集合发生变化时」通知重建。iOS 的增强/已下载语音（如 Ava 优化音质版）
// 是异步晚到的，必须持续探测，绝不能因为「已经有基础语音」就停止 ——
// 这正是之前「Ava 没检测到」的根因。
function pumpVoices() {
  let n = 0
  try { n = (speechSynthesis.getVoices() || []).length } catch (e) {}
  // 每轮都主动再调一次 getVoices()，触发 iOS 异步加载增强语音包
  try { speechSynthesis.getVoices() } catch (e) {}
  const list = allVoices()
  const key = list.map(v => `${v.name}|${normalizeLang(v.lang)}|${v.voiceURI}`).sort().join('')
  if (key !== lastVoiceKey) {
    lastVoiceKey = key
    notifyVoices()   // 集合有变化（新增/移除音色）→ 重建列表与默认选择
    return true
  }
  return n > 0
}

// 持续探测更久（最多约 20s）：覆盖冷启动扫描与「去系统里下载完音色再回来」的延迟加载
function scheduleVoiceProbe() {
  clearTimeout(voiceRetryTimer)
  const delays = [0, 300, 700, 1500, 3000, 5000, 8000, 12000, 16000, 20000]
  const step = () => {
    pumpVoices()
    if (voiceRetryCount >= delays.length - 1) { voiceRetryTimer = null; return }
    voiceRetryTimer = setTimeout(step, delays[voiceRetryCount++])
  }
  voiceRetryCount = 0
  step()
}

function bindVoiceLifecycle() {
  try {
    if ('speechSynthesis' in window) {
      if (typeof speechSynthesis.addEventListener === 'function') {
        speechSynthesis.addEventListener('voiceschanged', () => { if (pumpVoices()) scheduleVoiceProbe() })
      }
      speechSynthesis.onvoiceschanged = () => { pumpVoices() }
      // 主动触发一次扫描（部分 WebView 不调用 getVoices 就永远不加载）
      try { speechSynthesis.getVoices() } catch (e) {}
    }
  } catch (e) {}
  // 回到前台（用户去系统设置下载完音色再切回来）
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') scheduleVoiceProbe()
  })
  window.addEventListener('pageshow', () => scheduleVoiceProbe())
  window.addEventListener('focus', () => scheduleVoiceProbe())
}

if (typeof window !== 'undefined') {
  bindVoiceLifecycle()
  scheduleVoiceProbe()
}

// 语言标签（下拉分组用）
export function langLabel(lang) {
  const l = normalizeLang(lang)
  const base = l.split('-')[0]
  const map = { zh: '中文', en: '英语', ja: '日语', ko: '韩语', fr: '法语', de: '德语', es: '西班牙语', it: '意大利语', ru: '俄语', pt: '葡萄牙语', ar: '阿拉伯语', th: '泰语', vi: '越南语' }
  const region = l.includes('-') ? l.split('-')[1].toUpperCase() : ''
  const name = map[base] || base.toUpperCase()
  return region ? `${name}（${l.split('-')[0]}-${region}）` : name
}

export function pickBestVoice(lang) {
  const all = allVoices()
  if (!all.length) return null
  const want = normalizeLang(lang).slice(0, 2) || 'en'
  const same = v => normalizeLang(v.lang).slice(0, 2) === want

  // 用户指定优先：下拉里已明确标注「特效音」，用户仍选它说明是有意为之，照用。
  const pref = settings.ttsVoice
  if (pref) {
    const found = all.find(v => v.voiceURI === pref || v.name === pref)
    if (found) { if (same(found)) return found }
    else {
      // 音色包已不存在 → 清掉脏值
      settings.ttsVoice = ''
      try { saveSettings() } catch (e) {}
    }
  }

  // 自动挑选：永远排除特效音
  const pool = all.filter(v => !isNoveltyVoice(v) && same(v))
  // 没有同语种音色时宁可不指定（交给 u.lang 让系统按语言选），
  // 绝不能拿中文音色去念英文——那听起来就是「奇怪的声音」。
  if (!pool.length) return null
  const score = v => {
    const n = `${v.name || ''} ${v.voiceURI || ''}`
    let s = 0
    // 自然/神经/增强/云端类音色优先级最高（iOS 的 Enhanced、Siri、Microsoft 神经语音都在此列）
    if (/enhanced|premium|neural|natural|online|增强|高清|神经|自然/i.test(n)) s += 100
    // 直接点名 iOS / 微软的高自然度音色：Ava、Samantha、Microsoft、Siri、婷婷…
    if (/siri|ava|samantha|microsoft|ting-?ting|婷婷|mei-?jia|美佳|yu-?shu|语舒/i.test(n)) s += 60
    if (want === 'en' && /ava|samantha|microsoft|siri|enhanced|neural|natural/i.test(n)) s += 40
    if (want === 'zh' && /ting-?ting|婷婷|mei-?jia|美佳|yu-?shu|语舒|sin-ji|善怡|li-?mu|丽木|enhanced|neural|natural/i.test(n)) s += 30
    if (want === 'zh' && /zh[-_]cn/i.test(v.lang)) s += 15
    // 无增强标识的「基础音色」一律压低：只要同语种存在增强/神经音色，绝不该选到它
    if (!/enhanced|premium|neural|natural|neural|online|增强|高清|神经|自然|siri|ava|samantha|microsoft|ting-?ting|婷婷/i.test(n)) s -= 25
    if (v.localService) s += 1
    if (v.default) s += 1
    if (isNoveltyVoice(v)) s -= 1000
    return s
  }
  const ranked = pool.slice().sort((a, b) => score(b) - score(a))
  // 兜底保护：若池子里有增强/神经音色，但排序第一的竟是基础音色（例如都被 -25 拉平），强制选最靠前的增强音色
  const best = ranked[0]
  if (best && !/enhanced|premium|neural|natural|online|增强|高清|神经|自然/i.test(`${best.name || ''} ${best.voiceURI || ''}`)) {
    const neural = ranked.find(v => /enhanced|premium|neural|natural|online|增强|高清|神经|自然/i.test(`${v.name || ''} ${v.voiceURI || ''}`))
    if (neural) return neural
  }
  return best || null
}

// 当前语种下「自动优选」会落到哪个音色（仅用于状态展示，给用户「已用自然音色」的确定性反馈）
export function bestVoiceName(lang) {
  const v = pickBestVoice(lang)
  if (!v) return ''
  const novelty = isNoveltyVoice(v) ? '（特效音）' : ''
  const kind = /enhanced|premium|neural|自然|神经|增强|高清/i.test(`${v.name} ${v.voiceURI}`) ? ' · 高自然度' : ''
  return `${v.name}${novelty}${kind}`
}

// 云端神经语音（微软 Edge TTS 免费端点提供的 Neural 音色，自然度远高于系统 compact 音色）。
// 这些 id 是云端代理侧使用的标准 voice name；按语种给一组常用默认，用户也可在设置里改。
export const EDGE_VOICES = {
  en: { label: '英语', default: 'en-US-AvaNeural',
    list: [['en-US-AvaNeural', 'Ava（女）'], ['en-US-AndrewNeural', 'Andrew（男）'], ['en-US-EmmaNeural', 'Emma（女）'], ['en-GB-SoniaNeural', 'Sonia（英式·女）']] },
  zh: { label: '中文', default: 'zh-CN-XiaoxiaoNeural',
    list: [['zh-CN-XiaoxiaoNeural', '晓晓（女）'], ['zh-CN-YunxiNeural', '云希（男）'], ['zh-TW-HsiaoChenNeural', '晓臻（台湾·女）']] },
  ja: { label: '日语', default: 'ja-JP-NanamiNeural',
    list: [['ja-JP-NanamiNeural', 'ななみ（女）'], ['ja-JP-KeitaNeural', 'けいた（男）']] },
  ko: { label: '韩语', default: 'ko-KR-SunHiNeural', list: [['ko-KR-SunHiNeural', '선히（女）']] },
  fr: { label: '法语', default: 'fr-FR-DeniseNeural', list: [['fr-FR-DeniseNeural', 'Denise（女）']] },
  de: { label: '德语', default: 'de-DE-KatjaNeural', list: [['de-DE-KatjaNeural', 'Katja（女）']] },
  es: { label: '西班牙语', default: 'es-ES-ElviraNeural', list: [['es-ES-ElviraNeural', 'Elvira（女）']] },
  ru: { label: '俄语', default: 'ru-RU-SvetlanaNeural', list: [['ru-RU-SvetlanaNeural', 'Светлана（女）']] },
  pt: { label: '葡萄牙语', default: 'pt-BR-FranciscaNeural', list: [['pt-BR-FranciscaNeural', 'Francisca（女）']] },
  it: { label: '意大利语', default: 'it-IT-ElsaNeural', list: [['it-IT-ElsaNeural', 'Elsa（女）']] },
}

// 按当前书语言挑一个云端神经音色（用户未指定时用该语种的默认 Neural 音色）
export function pickEdgeVoice(lang) {
  const base = normalizeLang(lang || '').slice(0, 2) || 'en'
  const grp = EDGE_VOICES[base] || EDGE_VOICES.en
  const want = settings.ttsEdgeVoice
  if (want) {
    const hit = grp.list.find(([id]) => id === want)
    if (hit) return hit[0]
  }
  return grp.default
}

// 正文字体样式表（jsDelivr，国内可达）：让 foliate 的 iframe 内也能加载这些字体。
// 只按「当前选择」注入 2 个 CSS，而不是把 6 个全塞进去 —— 每个字体 CSS 都会
// 触发多次 woff2 下载，全量注入会让每次翻到新章节的首屏都变慢。
const FONT_CSS = {
  roboto:     'https://cdn.jsdelivr.net/npm/@fontsource/roboto@5/index.css',
  bitter:     'https://cdn.jsdelivr.net/npm/@fontsource/bitter@5/index.css',
  mono:       'https://cdn.jsdelivr.net/npm/@fontsource/roboto-mono@5/index.css',
  notoSansSC: 'https://cdn.jsdelivr.net/npm/@fontsource/noto-sans-sc@5/index.css',
  notoSerifSC:'https://cdn.jsdelivr.net/npm/@fontsource/noto-serif-sc@5/index.css',
  wenkai:     'https://cdn.jsdelivr.net/npm/lxgw-wenkai-webfont@1.7.0/style.css',
}

export function fontLinks() {
  const latin = { sans: FONT_CSS.roboto, serif: FONT_CSS.bitter, mono: FONT_CSS.mono }[settings.fontFamily] || FONT_CSS.bitter
  const zh = { wenkai: FONT_CSS.wenkai, sans: FONT_CSS.notoSansSC, serif: FONT_CSS.notoSerifSC }[settings.chineseFont] || FONT_CSS.wenkai
  return [...new Set([latin, zh])]
}
export function fontLinkHref() { return fontLinks()[0] }

// 当前生效的 font-family 字串（拉丁 → 中文 → 通用族），供注入与自检共用
export function currentFontFamily() {
  const latin = LATIN_STACKS[settings.fontFamily] || LATIN_STACKS.serif
  const zh = CHINESE_STACKS[settings.chineseFont] || CHINESE_STACKS.wenkai
  return `${latin.stack}, ${zh}, ${latin.generic}`
}

// 把设置转换成注入到每页 <style> 的 CSS
export function buildBookCSS() {
  const th = resolveTheme()
  const bg = th.bg
  const fg = resolveFg()
  const latin = LATIN_STACKS[settings.fontFamily] || LATIN_STACKS.serif
  // 拉丁字体在前、中文字体在后：英文用 Bitter/Roboto，中文回退到霞鹜文楷等
  const family = currentFontFamily()
  // 用 @import 引入字体：@import 必须位于样式表最前面。
  // 放到 foliate 管理的 <style> 里，能确保作用到「真正显示的」iframe 文档（<link> 注入会落到另一份文档）。
  const fontImports = fontLinks().map(h => `@import url("${h}");`).join('\n')
  return `${fontImports}
  :root { color-scheme: ${th.isDark ? 'dark' : 'light'}; }
  html { background: ${bg}; hyphens: auto; -webkit-hyphens: auto; -webkit-text-size-adjust: 100%; font-family: ${family} !important; }
  body {
    background: ${bg} !important;
    color: ${fg} !important;
    font-family: ${family} !important;
    font-size: ${settings.fontSize}px !important;
    font-weight: ${settings.fontWeight} !important;
    line-height: ${settings.lineHeight} !important;
    text-align: ${settings.justify ? 'justify' : 'left'} !important;
    letter-spacing: ${settings.letterSpacing}px !important;
    word-spacing: ${settings.wordSpacing}px !important;
    margin: 0 !important;
    padding: ${settings.margin}px !important;
    -webkit-hyphens: auto; hyphens: auto;
    -webkit-font-smoothing: antialiased;
    text-rendering: optimizeLegibility;
    font-synthesis: none;
  }
  /* 关键：电子书自带的样式常把 font-family 写在 p/div/span 上，
     只给 body 加 !important 会被更具体的后代选择器覆盖，导致「换字体没反应」。
     这里对正文元素统一强制，code/pre 例外（保留等宽）。 */
  body p, body div, body span, body li, body blockquote, body dd, body dt,
  body h1, body h2, body h3, body h4, body h5, body h6,
  body td, body th, body em, body strong, body i, body b, body a, body small, body sup, body sub {
    font-family: ${family} !important;
  }
  /* 字号强制下推（关键 Bug 修复）：某些 EPUB 在 p/div/span 上写死 font-size（甚至 !important），
     只给 body 设 font-size 时这些元素不跟随 —— 表现为「只有行距变了、字号纹丝不动」。
     这里把正文元素统一压到 1em（= body 字号）；标题/上下标/代码保留相对比例，跟随整体缩放。 */
  body p, body div, body span, body li, body blockquote, body dd, body dt,
  body td, body th, body em, body strong, body i, body b, body a {
    font-size: 1em !important;
  }
  body h1 { font-size: 1.7em !important; }
  body h2 { font-size: 1.45em !important; }
  body h3 { font-size: 1.25em !important; }
  body h4 { font-size: 1.12em !important; }
  body h5 { font-size: 1.05em !important; }
  body h6 { font-size: 1em !important; }
  body small { font-size: 0.86em !important; }
  body sup, body sub { font-size: 0.72em !important; }
  body code, body pre, body kbd, body samp { font-size: 0.92em !important; }
  /* 朗读高亮：整段浅色底 + 当前词/字深色底（CSS Custom Highlight API）
     颜色随主题反转，深色模式下不能用深蓝底 + 深色字（会看不见） */
  .speaking-paragraph {
    background: ${th.isDark ? 'rgba(140,170,196,.16)' : 'rgba(60,90,114,.10)'} !important;
    box-shadow: 0 0 0 6px ${th.isDark ? 'rgba(140,170,196,.16)' : 'rgba(60,90,114,.10)'};
    border-radius: 3px;
  }
  ::highlight(tts-word) {
    background: ${th.isDark ? 'rgba(160,190,214,.85)' : 'rgba(60,90,114,.55)'};
    color: ${th.isDark ? '#1b1b1b' : '#ffffff'};
  }
  /* 强制覆盖电子书自身的颜色，避免莫名发蓝/发红 */
  body * { color: inherit !important; }
  a { color: inherit !important; text-decoration: none !important; }
  p, li, blockquote, dd {
    margin-top: 0 !important; margin-bottom: ${settings.paraSpacing}em !important;
  }
  p { text-indent: ${settings.textIndent}em !important; }
  h1, h2, h3, h4, h5, h6, blockquote, li, figure, table { text-indent: 0 !important; }
  img, svg, video { max-width: 100% !important; }
  /* 译文段落：中文、首行缩进与正文一致（跟着「首行缩进」滑块走）、字号略小、颜色稍淡 */
  .rtrans {
    text-indent: ${settings.textIndent}em !important;
    font-size: 0.96em !important;
    opacity: 0.72 !important;
    margin-top: 0.2em !important;
    margin-bottom: ${settings.paraSpacing}em !important;
  }
  .rtrans[data-loading="1"] { opacity: 0.4 !important; font-style: italic; }
  `
}

// 应用到 foliate-view 的渲染器
export function applyToView(view) {
  if (!view || !view.renderer) return
  const renderer = view.renderer
  renderer.setStyles(buildBookCSS())

  // 字体通过 buildBookCSS() 里的 @import 注入（随 foliate 的 <style> 一起作用到正确的文档）

  renderer.setAttribute('flow', settings.pageMode === 'scrolled' ? 'scrolled' : 'paginated')
  renderer.setAttribute('max-column-count', String(settings.columns))
  renderer.setAttribute('max-inline-size', settings.contentWidth + 'px')
  // foliate 的 margin 只控制上下页边距、gap 控制左右留白；均收紧以减少留白
  renderer.setAttribute('margin', Math.max(6, settings.margin) + 'px')
  renderer.setAttribute('gap', '1%')
}

// 把主题色转成半透明，用于工具栏毛玻璃（背景不透明时 backdrop-filter 是看不到效果的）
function hexToRgba(hex, a) {
  const h = String(hex || '').replace('#', '')
  const full = h.length === 3 ? h.split('').map(c => c + c).join('') : h
  if (!/^[0-9a-f]{6}$/i.test(full)) return hex
  const n = parseInt(full, 16)
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`
}

// 应用到页面外壳（工具栏底色 / 亮度遮罩 / 文字颜色）
export function applyChrome() {
  const th = resolveTheme()
  const fg = resolveFg()
  const bg = th.bg
  const r = document.documentElement
  r.style.setProperty('--reader-bg', bg)
  r.style.setProperty('--reader-fg', fg)
  r.style.setProperty('--accent', th.accent)
  r.style.setProperty('--chrome-bg', th.chrome)
  r.style.setProperty('--chrome-glass', hexToRgba(th.chrome, th.isDark ? .74 : .8))
  r.style.setProperty('--chrome-fg', th.chromeFg)
  r.style.setProperty('--chrome-border', th.isDark ? 'rgba(255,255,255,.1)' : 'rgba(0,0,0,.08)')
  r.style.setProperty('--bright', String((100 - settings.brightness) / 100))
  r.style.colorScheme = th.isDark ? 'dark' : 'light'
  // 同步 iOS 状态栏颜色，使刘海区与阅读底色一致
  const meta = document.querySelector('meta[name="theme-color"]')
  if (meta) meta.setAttribute('content', bg)
}

// 注册实时变化回调（reader 用来把设置应用到当前正在读的视图）
let applyHook = null
export function onApply(fn) { applyHook = fn }
export function emitApply() { saveSettings(); applyChrome(); if (applyHook) applyHook() }

// ---- 设置面板 UI（底部弹层，仿 Readest 的 Font & Layout）----
let panel, onChangeBound = false
// 面板重建前需要解绑的监听（语音列表订阅等），避免重复叠加
let panelCleanups = []

function el(tag, props = {}, children = []) {
  const n = Object.assign(document.createElement(tag), props)
  for (const c of [].concat(children)) if (c) n.append(c)
  return n
}

export function buildSettingsPanel() {
  panel = document.getElementById('settings-panel')
  if (!panel) return
  for (const fn of panelCleanups) { try { fn() } catch (e) {} }
  panelCleanups = []
  panel.innerHTML = ''

  const handle = el('div', { className: 'sheet-handle' })
  const header = el('div', { className: 'sheet-header' }, [
    el('h2', { textContent: '阅读设置' }),
    el('button', { className: 'sheet-close', textContent: '✕', title: '关闭', onclick: () => closeSettings() }),
  ])
  const body = el('div', { className: 'sheet-body' })

  // 主题
  body.append(section('主题', themeRow()))

  // 字体（拉丁字体 + 中文字体，对齐图二）
  const fontSeg = segmented('fontFamily', [['sans', '无衬线 Roboto'], ['serif', '衬线 Bitter'], ['mono', '等宽 Consolas']])
  const zhLabel = el('div', { className: 'slider-top' },
    [el('span', { className: 'slider-label', textContent: '中文字体' })])
  const zhSeg = segmented('chineseFont', CHINESE_FONTS)
  const sizeRow = stepper('fontSize', '字号', 12, 34, 1, v => v + ' px')
  const weightSeg = segmented('fontWeight', [['400', '常规'], ['500', '中黑'], ['600', '半粗'], ['700', '加粗']], true)
  body.append(section('字体', el('div', { className: 'stack' }, [fontSeg, zhLabel, zhSeg, sizeRow, weightSeg])))

  // 文字颜色（自选）
  body.append(section('文字颜色', colorRow()))

  // 排版
  const lh = slider('lineHeight', '行距', 1.2, 2.5, 0.05, v => v.toFixed(2) + '×')
  const ps = slider('paraSpacing', '段距', 0, 2, 0.1, v => v.toFixed(1) + ' em')
  const indent = slider('textIndent', '首行缩进', 0, 4, 0.5, v => v.toFixed(1) + ' em')
  const ls = slider('letterSpacing', '字间距', -1, 4, 0.5, v => (v >= 0 ? '+' : '') + v + ' px')
  const ws = slider('wordSpacing', '词间距', -2, 8, 0.5, v => (v >= 0 ? '+' : '') + v + ' px')
  const justify = toggle('justify', '两端对齐')
  body.append(section('排版', el('div', { className: 'stack' }, [lh, ps, indent, ls, ws, justify])))

  // 版式 / 布局
  const modeSeg = segmented('pageMode', [['paginated', '分页'], ['scrolled', '滚动']])
  const colSeg = segmented('columns', [['1', '单栏'], ['2', '双栏']], true)
  const cw = slider('contentWidth', '内容宽度', 420, 1100, 20, v => v + ' px')
  const mg = slider('margin', '页边距', 10, 60, 2, v => v + ' px')
  const colWrap = el('div', { className: 'cols-wrap' }, [colSeg])
  body.append(section('版式', el('div', { className: 'stack' }, [modeSeg, colWrap, cw, mg])))

  // 翻译
  const transToggle = toggle('translateOn', '自动成段翻译（中英对照）')
  const svcSeg = segmented('translateService',
    [['google', 'Google'], ['libre', 'Libre'], ['cache', '缓存']])
  const svcWrap = el('div', { className: 'stack' }, [transToggle, svcSeg])
  body.append(section('翻译', svcWrap))
  body.append(section('翻译说明',
    el('div', { className: 'hint' }, [
      '「缓存」模式直接调用「整本翻译」已下载到本机的译文与查词结果，',
      el('b', { textContent: '完全离线、零网络' }),
      '，适合已整本翻译过的书。',
      el('br', {}),
      '想获得某本书的整本译文：在书架长按该书 → 「一键翻译整本书」（需联网一次）。',
    ])))

  // 亮度
  const br = slider('brightness', '亮度', 30, 100, 5, v => v + ' %')
  body.append(section('亮度', el('div', { className: 'stack' }, [br])))

  // 听书
  body.append(section('听书', voiceRow()))

  const reset = el('button', { className: 'reset-btn', textContent: '恢复默认设置',
    onclick: () => { settings = { ...DEFAULTS }; emitApply(); buildSettingsPanel() } })

  panel.append(handle, header, body, reset)
  if (!onChangeBound) { onChangeBound = true }
}

function section(title, content) {
  return el('div', { className: 'sheet-section' },
    [el('div', { className: 'sheet-section-title', textContent: title }), content])
}

function segmented(key, options, asNumber = false) {
  const wrap = el('div', { className: 'segmented' })
  const render = () => {
    wrap.innerHTML = ''
    for (const [val, label] of options) {
      const b = el('button', { className: 'seg-btn', textContent: label })
      const cur = asNumber ? String(settings[key]) : settings[key]
      if (cur === String(val)) b.classList.add('active')
      b.onclick = () => { settings[key] = asNumber ? Number(val) : val; emitApply(); render() }
      wrap.append(b)
    }
  }
  render()
  return wrap
}

function slider(key, label, min, max, step, fmt) {
  const valLabel = el('span', { className: 'slider-val' })
  const top = el('div', { className: 'slider-top' },
    [el('span', { className: 'slider-label', textContent: label }), valLabel])
  const input = el('input', { type: 'range', min, max, step, value: settings[key] })
  const update = () => { settings[key] = Number(input.value); valLabel.textContent = fmt(Number(input.value)); emitApply() }
  input.addEventListener('input', update)
  valLabel.textContent = fmt(Number(input.value))
  return el('div', { className: 'slider-row' }, [top, input])
}

function stepper(key, label, min, max, step, fmt) {
  const valLabel = el('span', { className: 'stepper-val', textContent: fmt(settings[key]) })
  const minus = el('button', { className: 'step-btn', textContent: '−' })
  const plus = el('button', { className: 'step-btn', textContent: '+' })
  const dec = () => { settings[key] = Math.max(min, settings[key] - step); sync() }
  const inc = () => { settings[key] = Math.min(max, settings[key] + step); sync() }
  minus.onclick = dec; plus.onclick = inc
  function sync() { valLabel.textContent = fmt(settings[key]); emitApply() }
  return el('div', { className: 'slider-row' }, [
    el('div', { className: 'slider-top' }, [el('span', { className: 'slider-label', textContent: label })]),
    el('div', { className: 'stepper' }, [minus, valLabel, plus]),
  ])
}

function toggle(key, label) {
  const sw = el('button', { className: 'switch' })
  const sync = () => sw.classList.toggle('on', !!settings[key])
  sw.onclick = () => { settings[key] = !settings[key]; emitApply(); sync() }
  sync()
  return el('div', { className: 'toggle-row' }, [el('span', { className: 'toggle-label', textContent: label }), sw])
}

function colorRow() {
  const wrap = el('div', { className: 'color-row' })
  const swatches = el('div', { className: 'swatch-row' })
  const custom = el('input', { type: 'color', className: 'color-input', value: settings.customFg || '#222222' })
  custom.oninput = () => { settings.customFg = custom.value; emitApply() }
  custom.onchange = () => { settings.customFg = custom.value; emitApply() }
  const render = () => {
    swatches.innerHTML = ''
    for (const c of TEXT_COLORS) {
      const s = el('button', { className: 'swatch' + (settings.customFg === c.color ? ' active' : '') })
      s.title = c.label
      s.style.background = c.color || 'linear-gradient(135deg,#222 50%,#e0e0e0 50%)'
      s.append(el('span', { className: 'swatch-label', textContent: c.label }))
      s.onclick = () => {
        settings.customFg = c.color
        if (c.color) custom.value = c.color
        emitApply(); render()
      }
      swatches.append(s)
    }
  }
  render()
  const customWrap = el('div', { className: 'custom-color' }, [
    el('span', { className: 'slider-label', textContent: '自定义' }), custom])
  return el('div', { className: 'stack' }, [swatches, customWrap])
}

// 音色选择：列出系统里「全部」语音（含已下载的 zh-TW / en-GB / ja-JP 等），
// 按语言分组，显示音色名称而非 ID；异步加载完成后自动重绘，无需重进设置页。
function voiceRow() {
  const wrap = el('div', { className: 'stack' })
  let unsub = null

  const build = () => {
    wrap.innerHTML = ''
    const voices = usableVoices()
    const engine = settings.ttsEngine || 'system'

    // ---- 引擎切换：系统原生 / 云端自然（复刻 Readest 的多引擎策略）----
    const seg = el('div', { className: 'seg' })
    const mk = (val, label, hint) => {
      const b = el('button', { className: 'seg-btn', textContent: label, title: hint })
      if (engine === val) b.classList.add('on')
      b.onclick = () => { settings.ttsEngine = val; emitApply(); build() }
      return b
    }
    seg.append(
      mk('system', '系统语音', '使用设备已下载的高自然度音色（iOS 的 Ava 增强版等）'),
      mk('edge', '云端自然', '微软神经语音，最自然；需填写代理地址（微软限制浏览器直连）')
    )
    wrap.append(
      el('div', { className: 'slider-top' }, [el('span', { className: 'slider-label', textContent: '朗读引擎' })]),
      seg
    )

    if (engine === 'edge') {
      // ---- 云端引擎：代理地址 + 云端音色 ----
      const proxyLabel = el('label', { className: 'field-label', textContent: '代理地址（必填）' })
      const proxy = el('input', { className: 'text-input', type: 'text', placeholder: 'https://你的代理/api/tts' })
      proxy.value = settings.ttsEdgeProxy || ''
      proxy.onchange = () => { settings.ttsEdgeProxy = proxy.value.trim(); emitApply() }
      wrap.append(proxyLabel, proxy)

      const base = (_bookLang || 'en').slice(0, 2)
      const grp = EDGE_VOICES[base] || EDGE_VOICES.en
      const csel = el('select', { className: 'voice-select' })
      csel.append(el('option', { value: '', textContent: `自动（${grp.label}默认 Neural 音色）` }))
      for (const [id, name] of grp.list) {
        const o = el('option', { value: id, textContent: name })
        if (settings.ttsEdgeVoice === id) o.selected = true
        csel.append(o)
      }
      csel.onchange = () => { settings.ttsEdgeVoice = csel.value; emitApply() }
      wrap.append(
        el('div', { className: 'slider-top' }, [el('span', { className: 'slider-label', textContent: '云端音色' })]),
        csel
      )
      wrap.append(el('div', { className: 'hint', textContent: '微软对浏览器直连做了限制（需滚动令牌），故须经代理。未填代理或代理不可达时，朗读会自动回退到系统语音。' }))
    } else {
      // ---- 系统引擎：原生音色下拉 ----
      const groups = new Map()
      for (const v of voices) {
        const key = normalizeLang(v.lang) || 'other'
        if (!groups.has(key)) groups.set(key, [])
        groups.get(key).push(v)
      }
      const quality = v => (/siri|enhanced|premium|neural|natural|增强|高清/i.test(`${v.name} ${v.voiceURI}`) ? 0 : 1)
      const rank = k => (k.startsWith('zh') ? 0 : k.startsWith('en') ? 1 : 2)
      const keys = [...groups.keys()].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))

      const sel = el('select', { className: 'voice-select' })
      sel.append(el('option', { value: '', textContent: '自动（推荐高自然度音色）' }))
      for (const k of keys) {
        const list = groups.get(k).sort((a, b) => quality(a) - quality(b) || a.name.localeCompare(b.name))
        const g = document.createElement('optgroup')
        g.label = `${langLabel(k)} · ${list.length} 个`
        for (const v of list) {
          const novelty = isNoveltyVoice(v)
          const text = `${v.name}${novelty ? '（特效音）' : ''}`
          const o = el('option', { value: v.voiceURI, textContent: text })
          if (settings.ttsVoice === v.voiceURI) o.selected = true
          g.append(o)
        }
        sel.append(g)
      }
      if (settings.ttsVoice && !voices.some(v => v.voiceURI === settings.ttsVoice)) {
        const o = el('option', { value: settings.ttsVoice, textContent: '已选音色（暂不可用）' })
        o.selected = true
        sel.append(o)
      }
      sel.onchange = () => { settings.ttsVoice = sel.value; emitApply() }

      const status = el('div', { className: 'voice-status', textContent: `已检测到 ${voices.length} 个系统语音` })
      const refresh = el('button', { className: 'voice-refresh', textContent: '刷新列表' })
      refresh.onclick = () => {
        status.textContent = '正在重新读取系统语音…'
        try { speechSynthesis.getVoices() } catch (e) {}
        setTimeout(() => { status.textContent = `已检测到 ${usableVoices().length} 个系统语音`; build() }, 300)
      }

      wrap.append(
        el('div', { className: 'slider-top' }, [el('span', { className: 'slider-label', textContent: '朗读音色' })]),
        sel,
        el('div', { className: 'voice-head' }, [status, refresh])
      )
      // 告诉用户当前会自动优选到哪个高自然度音色
      const best = bestVoiceName(_bookLang || 'en')
      if (best) wrap.append(el('div', { className: 'voice-best', textContent: `当前自动优选：${best}` }))
      if (!voices.length) {
        wrap.append(el('div', { className: 'hint', textContent: 'iOS 需先在「设置 → 辅助功能 → 朗读内容 → 声音」下载语音包（如 Ava 增强版）；下载后回到本 App 会自动刷新。' }))
      }
    }

    wrap.append(slider('ttsRate', '语速', 0.6, 1.6, 0.05, v => v.toFixed(2) + '×'))
  }

  build()
  // 语音列表是异步就绪的：订阅变化后自动重建
  unsub = onVoicesChanged(() => build())
  panelCleanups.push(() => { try { unsub && unsub() } catch (e) {} })
  return wrap
}

function themeRow() {  const wrap = el('div', { className: 'theme-row' })
  const presets = [
    ['light', THEMES.light.bg, THEMES.light.fg, '浅色'],
    ['sepia', THEMES.sepia.bg, THEMES.sepia.fg, '护眼'],
    ['dark', THEMES.dark.bg, THEMES.dark.fg, '深色'],
    ['auto', 'linear-gradient(135deg,#e0e0e0 50%,#444444 50%)', '', '自动'],
  ]
  const render = () => {
    wrap.innerHTML = ''
    for (const [val, bg, fg, label] of presets) {
      const c = el('button', { className: 'theme-chip' })
      c.style.background = bg
      if (fg) c.style.color = fg
      c.append(el('span', { className: 'theme-label', textContent: label }))
      if (settings.theme === val) c.classList.add('active')
      c.onclick = () => { settings.theme = val; emitApply(); render() }
      wrap.append(c)
    }
  }
  render()
  return wrap
}

export function openSettings() {
  buildSettingsPanel()
  const sheet = document.getElementById('settings-panel')
  sheet.style.transform = ''
  sheet.style.transition = ''
  sheet.classList.add('open')
  document.getElementById('panel-backdrop').classList.add('show')
  wireSheetDrag()
}
export function closeSettings() {
  const sheet = document.getElementById('settings-panel')
  if (sheet) {
    sheet.style.transform = ''
    sheet.style.transition = ''
    sheet.classList.remove('open')
  }
  document.getElementById('panel-backdrop').classList.remove('show')
}

// 下拉关闭手势：从顶部把手/标题栏按住下滑即可收起（把手/标题栏已设 touch-action:none）
let sheetDragBound = false
function wireSheetDrag() {
  const sheet = document.getElementById('settings-panel')
  if (!sheet || sheetDragBound) return
  sheetDragBound = true

  let dragging = false, startY = 0, dy = 0, startT = 0

  const point = e => (e.touches && e.touches[0]) || (e.changedTouches && e.changedTouches[0]) || e

  const onStart = e => {
    if (!sheet.classList.contains('open')) return
    if (e.target.closest('.sheet-close')) return // 关闭按钮不参与拖拽
    const bodyEl = sheet.querySelector('.sheet-body')
    const onHeader = !!e.target.closest('.sheet-handle, .sheet-header')
    // 内容区只有在已经滚到顶部时才允许「下拉关闭」，否则交给正常滚动
    const onBodyTop = !onHeader && !!e.target.closest('.sheet-body') && (!bodyEl || bodyEl.scrollTop <= 0)
    if (!onHeader && !onBodyTop) return
    const p = point(e)
    dragging = true; startY = p.clientY; dy = 0; startT = Date.now()
    sheet.style.transition = 'none'
  }
  const onMove = e => {
    if (!dragging) return
    const p = point(e)
    dy = p.clientY - startY
    if (dy <= 0) { dy = 0; sheet.style.transform = ''; return }
    if (e.cancelable) e.preventDefault()
    sheet.style.transform = `translateY(${dy}px)`
  }
  const onEnd = () => {
    if (!dragging) return
    dragging = false
    const velocity = dy / Math.max(1, Date.now() - startT) // px/ms
    sheet.style.transition = ''
    if (dy > 90 || (dy > 30 && velocity > 0.5)) {
      sheet.style.transform = ''
      closeSettings()
    } else {
      sheet.style.transform = ''
    }
    dy = 0
  }

  sheet.addEventListener('touchstart', onStart, { passive: true })
  sheet.addEventListener('touchmove', onMove, { passive: false })
  sheet.addEventListener('touchend', onEnd)
  sheet.addEventListener('touchcancel', onEnd)
  // 桌面端鼠标拖拽
  sheet.addEventListener('mousedown', e => {
    onStart(e)
    if (!dragging) return
    const up = () => {
      document.removeEventListener('mousemove', mv)
      document.removeEventListener('mouseup', up)
      onEnd()
    }
    const mv = ev => onMove(ev)
    document.addEventListener('mousemove', mv)
    document.addEventListener('mouseup', up)
  })
}
