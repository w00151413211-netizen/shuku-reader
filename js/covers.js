// 为没有封面的书籍（如 TXT）生成简洁的封面图（PNG Blob）
function wrapText(ctx, text, x, y, maxW, lh) {
  const chars = String(text).split('')
  let line = ''
  let yy = y
  const maxLines = 8
  let lines = 0
  for (const ch of chars) {
    if (ctx.measureText(line + ch).width > maxW) {
      ctx.fillText(line, x, yy)
      line = ch
      yy += lh
      lines++
      if (lines >= maxLines - 1) {
        // 末尾省略
        let rest = line + chars.slice(chars.indexOf(ch) + 1).join('')
        while (ctx.measureText(rest + '…').width > maxW && rest.length) rest = rest.slice(0, -1)
        ctx.fillText(rest + '…', x, yy)
        return
      }
    } else line += ch
  }
  if (line) ctx.fillText(line, x, yy)
}

export function generateCover(title, author = '') {
  const W = 400, H = 600
  const canvas = document.createElement('canvas')
  canvas.width = W; canvas.height = H
  const ctx = canvas.getContext('2d')

  const g = ctx.createLinearGradient(0, 0, W, H)
  g.addColorStop(0, '#4a4a57')
  g.addColorStop(1, '#1d1d24')
  ctx.fillStyle = g
  ctx.fillRect(0, 0, W, H)

  // 顶部装饰条
  ctx.fillStyle = 'rgba(255,255,255,0.10)'
  ctx.fillRect(0, 0, W, 10)
  ctx.fillStyle = 'rgba(255,255,255,0.06)'
  ctx.fillRect(24, 70, 80, 4)

  // 标题
  ctx.fillStyle = '#ffffff'
  ctx.textBaseline = 'top'
  ctx.font = 'bold 36px -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif'
  wrapText(ctx, title || '未命名', 28, 96, W - 56, 46)

  // 作者
  ctx.fillStyle = 'rgba(255,255,255,0.65)'
  ctx.font = '22px -apple-system, "PingFang SC", sans-serif'
  let a = author || ''
  if (ctx.measureText(a).width > W - 56) {
    while (a && ctx.measureText(a + '…').width > W - 56) a = a.slice(0, -1)
    a += '…'
  }
  ctx.fillText(a, 28, H - 70)

  return new Promise(resolve => canvas.toBlob(b => resolve(b), 'image/png'))
}
