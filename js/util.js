// 生成 UUID；在普通 HTTP（非安全上下文，如局域网 IP）下 crypto.randomUUID 不可用，提供回退实现
export function uuid() {
  if (crypto.randomUUID) return crypto.randomUUID()
  // RFC4122 v4 回退：使用 crypto.getRandomValues
  const b = crypto.getRandomValues(new Uint8Array(16))
  b[6] = (b[6] & 0x0f) | 0x40
  b[8] = (b[8] & 0x3f) | 0x80
  const h = [...b].map(x => x.toString(16).padStart(2, '0'))
  return (
    h.slice(0, 4).join('') + '-' +
    h.slice(4, 6).join('') + '-' +
    h.slice(6, 8).join('') + '-' +
    h.slice(8, 10).join('') + '-' +
    h.slice(10, 16).join('')
  )
}
