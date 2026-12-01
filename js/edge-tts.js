// 云端神经语音引擎（复刻 Readest 的「云端自然语音」）
//
// 为什么需要代理：微软 Edge TTS 的 WebSocket 端点对浏览器有 CORS 限制，并且要求一个
// 随日期滚动的 Sec-MS-GEC 令牌——这个令牌浏览器不允许 JS 自行设置，必须由后端注入。
// 这正是 Readest 也跑了一个后端来做云端语音的原因。因此本引擎走「用户自建代理」的接口。
//
// 代理契约（与社区主流 edge-tts-api-server 对齐，可自行替换实现）：
//   POST {proxy}   Content-Type: application/json
//   body: { "text": "要朗读的句子", "voice": "en-US-AvaNeural", "rate": "-5%" }
//   成功 → 响应体为 audio/mpeg（该句的合成音频）
//
// 任意一步失败（未配置代理 / 网络不通 / 地区 403 / 代理挂掉）都会通过 onError 通知调用方，
// 由 reader.js 自动回退到系统语音，保证朗读永远可用。

export class CloudTTS {
  constructor(proxyUrl) {
    this.proxy = (proxyUrl || '').trim()
    this.audio = null
    this._url = null
  }

  // 是否具备云端能力（仅当配置了代理地址）
  get available() { return !!this.proxy }

  // text: 要朗读的一段文字
  // opts: { voice, rate, lang, onChar(ch), onEnd(), onError(err) }
  //   onChar 按「当前已播放字符位置」回推（云端无逐词边界时的兜底高亮）
  async speak(text, { voice = '', rate = 1, lang = 'en-US', onChar, onEnd, onError } = {}) {
    if (!this.proxy) { if (onError) onError(new Error('no-proxy')); return }
    // 语速换算成 edge-tts-api-server 约定的百分比字符串（0.95 → "-5%"）
    const pct = Math.round((rate - 1) * 100)
    const rateStr = `${pct > 0 ? '+' : ''}${pct}%`
    let blob
    try {
      const res = await fetch(this.proxy, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, voice, rate: rateStr, lang })
      })
      if (!res.ok) throw new Error('http ' + res.status)
      blob = await res.blob()
      if (!blob || !blob.size) throw new Error('empty-audio')
    } catch (e) {
      if (onError) onError(e)
      return
    }

    // 解码并播放
    const url = URL.createObjectURL(blob)
    this._url = url
    const audio = new Audio()
    this.audio = audio
    audio.src = url
    audio.playbackRate = 1

    const cleanup = () => {
      try { URL.revokeObjectURL(url) } catch (e) {}
      if (this.audio === audio) this.audio = null
      this._url = null
    }
    audio.onended = () => { cleanup(); if (onEnd) onEnd() }
    audio.onerror = () => { cleanup(); if (onError) onError(new Error('audio-error')) }
    // 进度高亮：按播放时间比例推进字符位置（云端无逐词边界时作为兜底）
    audio.ontimeupdate = () => {
      try {
        const d = audio.duration || 0
        if (d > 0 && onChar) {
          const p = Math.max(0, Math.min(1, audio.currentTime / d))
          onChar(Math.floor(p * text.length))
        }
      } catch (e) {}
    }
    try { await audio.play() }
    catch (e) { cleanup(); if (onError) onError(e) }
  }

  cancel() {
    if (this.audio) {
      try { this.audio.onended = null; this.audio.onerror = null; this.audio.ontimeupdate = null } catch (e) {}
      try { this.audio.pause() } catch (e) {}
      const a = this.audio
      this.audio = null
      try { if (a.src) a.src = '' } catch (e) {}
    }
    if (this._url) { try { URL.revokeObjectURL(this._url) } catch (e) {} this._url = null }
  }
}
