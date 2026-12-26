/**
 * 出站 URL 安全校验（安全加固 fork）。
 *
 * 端点 origin / 搜索 url 以前只要求 ^https?://，且没有任何私网 / 元数据地址拦截，
 * 登录持有者可以让服务端拿着存好的 Key 去请求任意内网地址（SSRF），也可以用
 * 明文 http 把 Key 发出去。这里统一收紧：
 *
 * - 只允许 https://（例外：显式设置 DEEPCHAT_ALLOW_LOOPBACK_HTTP=1 时允许
 *   http 到环回地址，仅供本地开发 / 本机中继调试）；
 * - URL 不得带用户名/密码；
 * - IP 字面量或 DNS 解析结果只要 落在私网 / 环回 / 链路本地 / 保留段，一律拒绝。
 *
 * 注意 TOCTOU：DNS 校验与随后 fetch 的解析不是同一次，校验时是公网地址、
 * 请求时被重绑定到私网的可能仍然存在。彻底修复需要自定义 dispatcher 把
 * 校验过的 IP 钉死，属于后续工作；这里先挡住直接填写内网地址与常见重绑定。
 */
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { HttpError } from './http.ts'

export const normalizeOrigin = (value: string): string => value.replace(/\/+$/, '')

const stripBrackets = (host: string): string => host.replace(/^\[|\]$/g, '')

const isLoopbackHost = (hostname: string): boolean => {
  const host = stripBrackets(hostname).toLowerCase()
  return host === 'localhost' || host === '::1' || host.startsWith('127.')
}

const isPrivateIpv4 = (ip: string): boolean => {
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true
  }
  const [a, b] = parts
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 240
  )
}

export const isPrivateIp = (ip: string): boolean => {
  const version = isIP(ip)
  if (version === 4) {
    return isPrivateIpv4(ip)
  }
  if (version !== 6) {
    return true
  }
  const lower = stripBrackets(ip).toLowerCase()
  // IPv4-mapped 如 ::ffff:1.2.3.4：按内嵌的 v4 判断
  const mapped = lower.match(/(\d+\.\d+\.\d+\.\d+)$/)
  if (mapped && (lower.startsWith('::ffff:') || lower.startsWith('0:0:0:0:0:ffff:'))) {
    return isPrivateIpv4(mapped[1])
  }
  if (lower === '::1' || lower === '::') {
    return true
  }
  const first = parseInt(lower.split(':')[0] || '0', 16)
  const second = parseInt(lower.split(':')[1] || '0', 16)
  return (
    (first & 0xffc0) === 0xfe80 || // fe80::/10 链路本地
    (first & 0xfe00) === 0xfc00 || // fc00::/7 唯一本地
    (first & 0xff00) === 0xff00 || // ff00::/8 多播
    (first === 0x2001 && second === 0x0db8) || // 2001:db8::/32 文档段
    first === 0x0100 // 100::/64 discard-only
  )
}

export const parseOutboundUrl = (value: string, field: string): URL => {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new HttpError(400, `${field} must be a valid URL`)
  }
  if (url.username !== '' || url.password !== '') {
    throw new HttpError(400, `${field} must not contain credentials`)
  }
  return url
}

/**
 * 校验一个即将被服务端请求的外站 URL。
 * 域名校验时做一次 DNS 解析并拒绝私网结果；解析失败按配置错误拒绝（400）。
 */
export const assertSafeOutboundUrl = async (value: string, field = 'origin'): Promise<URL> => {
  const url = parseOutboundUrl(value, field)
  const allowLoopbackHttp = process.env.DEEPCHAT_ALLOW_LOOPBACK_HTTP === '1'
  const loopback = isLoopbackHost(url.hostname)
  if (url.protocol !== 'https:') {
    if (!(allowLoopbackHttp && loopback && url.protocol === 'http:')) {
      throw new HttpError(400, `${field} must use https://`)
    }
  }
  const host = stripBrackets(url.hostname)
  if (host === '') {
    throw new HttpError(400, `${field} must include a host`)
  }
  if (isIP(host)) {
    // 环回例外只对 http 环回（本地开发调试）生效，https 到私网地址仍拒绝
    if (isPrivateIp(host) && !(allowLoopbackHttp && loopback && url.protocol === 'http:')) {
      throw new HttpError(400, `${field} resolves to a non-public address`)
    }
    return url
  }
  if (host.toLowerCase() === 'localhost') {
    if (!(allowLoopbackHttp && url.protocol === 'http:')) {
      throw new HttpError(400, `${field} resolves to a non-public address`)
    }
    return url
  }
  let addresses: Array<{ address: string }> = []
  try {
    addresses = await lookup(host, { all: true, verbatim: true })
  } catch {
    throw new HttpError(400, `${field} host does not resolve`)
  }
  if (addresses.some((entry) => isPrivateIp(entry.address))) {
    throw new HttpError(400, `${field} resolves to a non-public address`)
  }
  return url
}
