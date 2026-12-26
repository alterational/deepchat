/**
 * 入口：HTTP 服务、认证、路由分发、静态资源。
 *
 * 刻意不终止 TLS：内网直接 HTTP，公网由前置反代（NPM）转成 HTTPS。
 * 是否需要 Secure Cookie 由 X-Forwarded-Proto 判断。
 */
import http from 'node:http'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ServerResponse } from 'node:http'
import { createAuth, createSecret } from './auth.ts'
import { openDatabase, seedEndpoints } from './db.ts'
import { HttpError, json, readJson, remoteAddressOf, sendResponse, toRequest } from './http.ts'
import { createRouter } from './router.ts'
import { createStaticHandler } from './static.ts'
import { chatRoutes } from './routes/chat.ts'
import { assertSafeOutboundUrl, normalizeOrigin } from './urlGuard.ts'
import { configRoutes } from './routes/config.ts'
import { sessionRoutes } from './routes/sessions.ts'
import { formatHits, readSearchConfig, runSearch, writeSearchConfig, isSearchConfigured, type SearchConfig } from './search.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')

const PORT = Number(process.env.PORT ?? 3000)
const DATA_DIR = path.resolve(process.env.DATA_DIR ?? path.join(root, 'data'))
const DIST_DIR = path.resolve(process.env.DIST_DIR ?? path.join(root, 'dist'))
/** 访问密码；未设置时不启用登录（仅适合本机调试） */
const PASSWORD = process.env.APP_PASSWORD ?? ''

const filesDir = path.join(DATA_DIR, 'files')
mkdirSync(DATA_DIR, { recursive: true })
mkdirSync(filesDir, { recursive: true })

const secretPath = path.join(DATA_DIR, 'secret')
if (!existsSync(secretPath)) {
  writeFileSync(secretPath, createSecret(), { mode: 0o600 })
}

const db = openDatabase(DATA_DIR)
seedEndpoints(db, {
  deepseekApiKey: process.env.DEEPSEEK_API_KEY,
  apiOrigin: process.env.API_ORIGIN,
  apiModel: process.env.API_MODEL,
})
const auth = createAuth({ password: PASSWORD, secret: readFileSync(secretPath, 'utf8').trim() })
const sessions = sessionRoutes({ db, filesDir })
const chat = chatRoutes({ db })
const config = configRoutes({ db })

// 安全加固 fork：启动时复检旧库中已存的地址（升级前写入的数据不会自动变安全）。
// 校验不过的非内置端点清空已存 Key（迫使重填）；内置 DeepSeek 端点则把 origin
// 重置回官方 https 地址。仅 DNS 临时解析失败不清空，避免断网启动误伤配置。
{
  const rows = db.prepare(`select id, origin, builtin from endpoints`).all() as Array<{
    id: string
    origin: string
    builtin: number
  }>
  for (const row of rows) {
    try {
      await assertSafeOutboundUrl(row.origin, 'origin')
    } catch (error) {
      const message = error instanceof Error ? error.message : ''
      if (message.includes('does not resolve')) {
        process.stderr.write(`[warn] endpoint ${row.id} origin does not resolve at startup; keeping stored key\n`)
        continue
      }
      db.prepare(`update endpoints set api_key = '' where id = ?`).run(row.id)
      if (row.builtin === 1) {
        db.prepare(`update endpoints set origin = 'https://api.deepseek.com' where id = ?`).run(row.id)
      }
      process.stderr.write(`[config] endpoint ${row.id} origin failed outbound validation; stored API key cleared\n`)
    }
  }
  const storedSearch = readSearchConfig(db)
  for (const [field, value] of [
    ['search url', storedSearch.url],
    ['fetch url', storedSearch.fetchUrl],
  ] as const) {
    if (value.trim() === '') {
      continue
    }
    try {
      await assertSafeOutboundUrl(value, field)
    } catch (error) {
      const message = error instanceof Error ? error.message : ''
      if (message.includes('does not resolve')) {
        process.stderr.write(`[warn] ${field} does not resolve at startup; keeping stored search key\n`)
        continue
      }
      if (storedSearch.apiKey !== '') {
        writeSearchConfig(db, { ...storedSearch, apiKey: '' })
        process.stderr.write('[config] search config failed outbound validation; stored search API key cleared\n')
      }
      break
    }
  }
}

if (!auth.enabled) {
  process.stderr.write('[warn] APP_PASSWORD is empty; authentication is disabled\n')
}

const isHttps = (req: Request) => req.headers.get('x-forwarded-proto') === 'https'

/**
 * 登录限流用的来源标识。
 *
 * X-Forwarded-For 客户端可以随便写：nginx 的 $proxy_add_x_forwarded_for 把真实
 * 来源**追加**到链尾，链首完全由客户端控制。取链首等于让攻击者每次换个假 IP
 * 就绕过失败锁定，所以取链尾；没有该头（内网直连）时退回 TCP 对端地址。
 */
const clientIp = (req: Request): string => {
  const chain = (req.headers.get('x-forwarded-for') ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
  return chain.at(-1) ?? remoteAddressOf(req) ?? 'unknown'
}

/** 状态变更请求要求自定义头，表单无法伪造，等于免费的 CSRF 防护 */
const requireCustomHeader = (req: Request): void => {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
    return
  }
  if (req.headers.get('x-requested-with') !== 'XMLHttpRequest') {
    throw new HttpError(403, 'missing X-Requested-With header')
  }
}

const router = createRouter()

// ---- 认证 ----
router.post('/api/auth', async ({ req }) => {
  // 安全加固 fork：登录体按 16KB 硬顶流式读取，不再无上限读入内存（F7）
  const body = await readJson<{ password?: unknown }>(req, 16 * 1024).catch((error: unknown) => {
    if (error instanceof HttpError && error.status === 413) {
      throw error
    }
    return {} as { password?: unknown }
  })
  const password = typeof body.password === 'string' ? body.password : ''
  const result = auth.login(password, clientIp(req), Date.now())
  if (!result.ok) {
    return json(
      { error: result.reason === 'locked' ? 'too many attempts' : 'invalid password' },
      result.reason === 'locked' ? 429 : 401
    )
  }
  return json(
    { ok: true },
    200,
    { 'set-cookie': auth.cookieHeader(result.token, isHttps(req)) }
  )
})

router.delete('/api/auth', ({ req }) =>
  json({ ok: true }, 200, { 'set-cookie': auth.clearCookieHeader(isHttps(req)) })
)

router.get('/api/auth', ({ req }) =>
  json({ ok: auth.authenticated(req.headers.get('cookie'), Date.now()) })
)

// ---- 会话 ----
router.get('/api/sessions', () => json(sessions.listSummaries()))

router.get('/api/sessions/:id', ({ params }) => json(sessions.getSession(params.id)))

router.put('/api/sessions/:id', async ({ req }) => json(await sessions.putSession(req)))

router.patch('/api/sessions/:id', async ({ req, params }) => json(await sessions.rename(params.id, req)))

router.delete('/api/sessions/:id', ({ params }) => json(sessions.remove(params.id)))

router.delete('/api/sessions', () => json(sessions.clear()))

// ---- 附件 ----
// 静态段「lookup」必须注册在「:id」之前，否则会被当成附件 id
router.post('/api/files/lookup', async ({ req }) => {
  const body = (await req.json()) as { ids?: unknown }
  const ids = Array.isArray(body.ids)
    ? body.ids.filter((id): id is string => typeof id === 'string')
    : []
  return json(sessions.lookupFiles(ids))
})

router.post('/api/files/:id', async ({ req, params, url }) => {
  const name = url.searchParams.get('name') ?? params.id
  return json(await sessions.putFile(params.id, name, req))
})

router.get('/api/files/:id', ({ params }) => sessions.getFile(params.id))

// ---- LLM 代理 ----
router.post('/api/chat', async ({ req, url }) =>
  chat.proxy(req, url.searchParams.get('modelId') ?? undefined)
)

router.post('/api/upload', async ({ req, url }) =>
  json(await chat.upload(req, url.searchParams.get('modelId') ?? undefined))
)

router.post('/api/config/models/list', async ({ req }) => {
  const body = (await req.json()) as { endpointId?: unknown; draft?: unknown }
  return json(
    await chat.listModels(
      typeof body.endpointId === 'string' ? body.endpointId : null,
      (body.draft ?? undefined) as { origin?: string; apiKey?: string; dialect?: string } | undefined
    )
  )
})

router.post('/api/config/test-model', async ({ req }) => {
  const body = (await req.json()) as { modelId?: unknown }
  if (typeof body.modelId !== 'string') {
    throw new HttpError(400, 'modelId is required')
  }
  return json(await chat.testModel(body.modelId))
})

// 自定义端点没有 DeepSeek 的 title 扩展，用它单独生成会话标题
router.post('/api/chat/title', async ({ req }) => json(await chat.generateTitle(req)))

router.post('/api/config/test-endpoint', async ({ req }) => {
  const body = (await req.json()) as { endpointId?: unknown }
  if (typeof body.endpointId !== 'string') {
    throw new HttpError(400, 'endpointId is required')
  }
  return json(await chat.verify(body.endpointId))
})

// ---- 搜索 ----
// 搜索服务与模型端点解耦：由设置页单独配置，供不支持原生搜索的模型使用。
router.post('/api/search', async ({ req }) => {
  const body = (await req.json()) as { query?: unknown }
  if (typeof body.query !== 'string' || body.query.trim() === '') {
    throw new HttpError(400, 'query is required')
  }
  const hits = await runSearch(readSearchConfig(db), body.query, req.signal)
  return json({ hits, text: formatHits(hits) })
})

/** 读取搜索配置。API Key 只入不出，与端点一样返回 hasKey 标记。 */
router.get('/api/config/search', () => {
  const config = readSearchConfig(db)
  return json({
    ...config,
    apiKey: undefined,
    hasKey: config.apiKey.trim() !== '',
    configured: isSearchConfigured(config),
  })
})

/** 保存搜索配置；apiKey 缺省表示保持不变，空字符串才是清空。 */
router.post('/api/config/search', async ({ req }) => {
  const body = (await readJson<Record<string, unknown>>(req)) as Partial<SearchConfig> & {
    hasKey?: unknown
  }
  const current = readSearchConfig(db)
  const next: SearchConfig = {
    ...current,
    enabled: body.enabled === true,
    preset: body.preset === 'custom' ? 'custom' : 'deepseek',
    url: typeof body.url === 'string' ? body.url.trim() : current.url,
    apiKey:
      typeof body.apiKey === 'string' ? body.apiKey.trim() : current.apiKey,
    headers: typeof body.headers === 'string' ? body.headers : current.headers,
    resultsPath:
      typeof body.resultsPath === 'string' ? body.resultsPath : current.resultsPath,
    titleField: typeof body.titleField === 'string' ? body.titleField : current.titleField,
    urlField: typeof body.urlField === 'string' ? body.urlField : current.urlField,
    snippetField:
      typeof body.snippetField === 'string' ? body.snippetField : current.snippetField,
    fetchUrl: typeof body.fetchUrl === 'string' ? body.fetchUrl.trim() : current.fetchUrl,
  }
  if (next.enabled && next.url === '') {
    throw new HttpError(400, 'url is required when search is enabled')
  }
  // 安全加固 fork：保存前复检地址；搜索服务地址变更且未重填 Key 时清空已存 Key（F1/F5）
  if (next.url.trim() !== '') {
    await assertSafeOutboundUrl(next.url, 'search url')
  }
  if (next.fetchUrl.trim() !== '') {
    await assertSafeOutboundUrl(next.fetchUrl, 'fetch url')
  }
  const searchTargetChanged =
    normalizeOrigin(next.url) !== normalizeOrigin(current.url) ||
    normalizeOrigin(next.fetchUrl) !== normalizeOrigin(current.fetchUrl)
  if (typeof body.apiKey !== 'string' && searchTargetChanged && next.apiKey !== '') {
    next.apiKey = ''
    process.stderr.write('[config] search service url changed; stored search API key cleared (re-entry required)\n')
  }
  writeSearchConfig(db, next)
  return json({ ok: true })
})

/** 用给定（或已保存的）配置试搜一次，供设置页的「测试搜索」用 */
router.post('/api/config/search/test', async ({ req }) => {
  const body = (await readJson<Record<string, unknown>>(req)) as Partial<SearchConfig> & {
    query?: unknown
  }
  const current = readSearchConfig(db)
  const probe: SearchConfig = {
    ...current,
    preset: body.preset === 'custom' ? 'custom' : body.preset === 'deepseek' ? 'deepseek' : current.preset,
    url: typeof body.url === 'string' ? body.url.trim() : current.url,
    apiKey: typeof body.apiKey === 'string' ? body.apiKey.trim() : current.apiKey,
    headers: typeof body.headers === 'string' ? body.headers : current.headers,
    resultsPath:
      typeof body.resultsPath === 'string' ? body.resultsPath : current.resultsPath,
    titleField: typeof body.titleField === 'string' ? body.titleField : current.titleField,
    urlField: typeof body.urlField === 'string' ? body.urlField : current.urlField,
    snippetField:
      typeof body.snippetField === 'string' ? body.snippetField : current.snippetField,
    fetchUrl: typeof body.fetchUrl === 'string' ? body.fetchUrl.trim() : current.fetchUrl,
  }
  // 测试时不看 enabled，否则用户勾选顺序不同会莫名失败
  probe.enabled = true
  const query = typeof body.query === 'string' && body.query.trim() !== ''
    ? body.query.trim()
    : 'weather today'
  const started = Date.now()
  const hits = await runSearch(probe, query)
  return json({ ok: true, latencyMs: Date.now() - started, hits })
})

// ---- 语音 ----
router.post('/api/asr', async ({ req }) => json(await chat.transcribe(req)))
router.post('/api/tts', ({ req }) => chat.synthesize(req))

// ---- 配置 ----
router.get('/api/config', () => json(config.read()))
router.post('/api/config/endpoints', async ({ req }) => json(await config.saveEndpoint(req)))
router.post('/api/config/models', async ({ req }) => json(await config.saveModel(req)))
router.post('/api/config/personas', async ({ req }) => json(await config.savePersona(req)))
router.delete('/api/config/personas/:id', ({ params }) => json(config.deletePersona(params.id)))
router.post('/api/config/models/:id/set-default', ({ params }) => json(config.setDefaultModel(params.id)))

router.delete('/api/config/models/:id', ({ params }) => json(config.deleteModel(params.id)))
router.delete('/api/config/endpoints/:id', ({ params }) => json(config.deleteEndpoint(params.id)))
router.post('/api/config/settings', async ({ req }) => json(await config.putSetting(req)))

const serveStatic = createStaticHandler(DIST_DIR)

/**
 * 认证只作用于 /api/：页面本身（含登录界面）必须能加载，否则未登录用户
 * 只会看到一段 JSON，无法进入应用。
 */
const handle = async (req: Request): Promise<Response> => {
  const url = new URL(req.url)
  if (!url.pathname.startsWith('/api/')) {
    return serveStatic(url, req)
  }
  if (url.pathname.startsWith('/api/auth')) {
    // 安全加固 fork：登录/登出是状态变更，同样要求自定义头（前端登录请求本就带），堵登录 CSRF。
    // GET 在 requireCustomHeader 内部放行。
    requireCustomHeader(req)
    return routeApi(req, url)
  }
  if (!auth.authenticated(req.headers.get('cookie'), Date.now())) {
    return json({ error: 'unauthorized' }, 401)
  }
  requireCustomHeader(req)
  return routeApi(req, url)
}

const routeApi = async (req: Request, url: URL): Promise<Response> => {
  const matched = router.match(req.method, url)
  if (matched === 'method-not-allowed') {
    return json({ error: 'method not allowed' }, 405)
  }
  if (matched) {
    const result = await matched.handler({ req, params: matched.params, url })
    return result instanceof Response ? result : json(result)
  }
  if (url.pathname.startsWith('/api/')) {
    return json({ error: 'not found' }, 404)
  }
  return serveStatic(url, req)
}

const server = http.createServer((nodeReq, nodeRes: ServerResponse) => {
  void (async () => {
    const request = toRequest(nodeReq)
    try {
      const response = await handle(request)
      await sendResponse(nodeRes, response)
    } catch (error) {
      if (nodeRes.headersSent) {
        nodeRes.destroy()
        return
      }
      if (error instanceof HttpError) {
        // 上游的响应体原样透传：前端按自己的协议解析（含 error.message），
        // 再包一层字符串会让它变成无法识别的双重 JSON。
        const response =
          error.body !== undefined && error.body !== ''
            ? new Response(error.body, {
                status: error.status,
                headers: { 'content-type': 'application/json; charset=utf-8' },
              })
            : json({ error: error.message }, error.status)
        await sendResponse(nodeRes, response)
        return
      }
      process.stderr.write(`[error] ${String(error)}\n`)
      await sendResponse(nodeRes, json({ error: 'internal server error' }, 500))
    }
  })()
})

server.listen(PORT, () => {
  process.stdout.write(`listening on http://0.0.0.0:${PORT} (data: ${DATA_DIR})\n`)
})
