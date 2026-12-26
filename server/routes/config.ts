/**
 * 配置相关的路由：人设、端点、模型、设置。
 *
 * API Key 只入不出：返回给前端时替换成 hasKey 标记与尾部提示，
 * 避免密钥随 GET 响应进入浏览器缓存或前端 DevTools 历史。
 */
import type { DatabaseSync } from 'node:sqlite'
import { HttpError, assertCleanText, readJson } from '../http.ts'
import { assertSafeOutboundUrl, normalizeOrigin } from '../urlGuard.ts'
import { normalizeEfforts } from '../reasoning.ts'
import { isSearchConfigured, readSearchConfig } from '../search.ts'
import {
  BUILTIN_ENDPOINT_REMOVED_KEY,
  DEFAULT_PERSONA_SETTING_KEY,
  listEndpoints,
  listModels,
  listPersonas,
  resolveDefaultPersonaId,
  transaction,
  type FileRow,
} from '../db.ts'

type EndpointRow = {
  id: string
  name: string
  origin: string
  api_key: string
  dialect: string
  capabilities: string
  builtin: number
}

const keyHint = (key: string): string =>
  key.length <= 8 ? '••••' : `……${key.slice(-2)}`

const presentEndpoint = (row: EndpointRow) => ({
  id: row.id,
  name: row.name,
  origin: row.origin,
  dialect: row.dialect,
  capabilities: JSON.parse(row.capabilities) as Record<string, unknown>,
  hasKey: row.api_key !== '',
  keyHint: row.api_key === '' ? null : keyHint(row.api_key),
  builtin: row.builtin === 1,
})

const upsertEndpoint = async (
  db: DatabaseSync,
  body: {
    id?: unknown
    name?: unknown
    origin?: unknown
    apiKey?: unknown
    dialect?: unknown
    capabilities?: unknown
  }
): Promise<string> => {
  if (typeof body.id !== 'string' || body.id === '') {
    throw new HttpError(400, 'id is required')
  }
  if (typeof body.name !== 'string' || typeof body.origin !== 'string') {
    throw new HttpError(400, 'name and origin are required')
  }
  const origin = normalizeOrigin(body.origin)
  const dialect =
    body.dialect === 'anthropic' || body.dialect === 'openai' ? body.dialect : 'deepseek'
  const capabilities = JSON.stringify(body.capabilities ?? {})
  const current = db
    .prepare(`select api_key, builtin, name, origin, dialect, capabilities from endpoints where id = ?`)
    .get(body.id) as
    | {
        api_key: string
        builtin: number
        name: string
        origin: string
        dialect: string
        capabilities: string
      }
    | undefined

  // 内置端点只允许改 API Key：其余字段一律沿用已保存值，避免被接口改坏
  if (current?.builtin === 1) {
    db.prepare(`update endpoints set api_key = ? where id = ?`).run(
      typeof body.apiKey === 'string' ? body.apiKey : current.api_key,
      body.id
    )
    return body.id
  }

  // 安全加固 fork：origin 只允许 https 且不得指向私网/环回/链路本地地址（F5）
  await assertSafeOutboundUrl(origin, 'origin')

  // 安全加固 fork（切断 F1 利用链）：apiKey 缺省只在 origin 不变时表示「保持不变」；
  // origin 一旦变更又没重新填 Key，就清空存好的 Key —— 换地址必须重填密钥，
  // 会话被劫持后无法再把存好的 Key 借道送往任意攻击者服务器。
  let apiKey: string
  if (typeof body.apiKey === 'string') {
    apiKey = body.apiKey
  } else if (current && normalizeOrigin(current.origin) !== origin) {
    apiKey = ''
    process.stderr.write(
      `[config] endpoint ${body.id} origin changed; stored API key cleared (re-entry required)\n`
    )
  } else {
    apiKey = current?.api_key ?? ''
  }

  db.prepare(
    `insert into endpoints (id, name, origin, api_key, dialect, capabilities)
     values (?, ?, ?, ?, ?, ?)
     on conflict(id) do update set
       name = excluded.name,
       origin = excluded.origin,
       api_key = excluded.api_key,
       dialect = excluded.dialect,
       capabilities = excluded.capabilities`
  ).run(body.id, body.name, origin, apiKey, dialect, capabilities)
  return body.id
}

const upsertModel = (
  db: DatabaseSync,
  body: Record<string, unknown>
): string => {
  if (typeof body.id !== 'string' || typeof body.endpointId !== 'string') {
    throw new HttpError(400, 'id and endpointId are required')
  }
  if (typeof body.model !== 'string' || body.model === '') {
    throw new HttpError(400, 'model is required')
  }
  // 内置端点的模型由程序固定，不接受新增或修改
  const owner = db
    .prepare(`select builtin from endpoints where id = ?`)
    .get(body.endpointId) as { builtin: number } | undefined
  if (owner?.builtin === 1) {
    throw new HttpError(400, 'models of the built-in endpoint are fixed')
  }

  /**
   * isDefault 缺省表示「保持不变」。
   *
   * 保存是整条覆盖写，若把缺省当成 false，任何一次编辑都会把默认标记清掉。
   * 切换默认有专门的接口，这里只在显式传入时才改。
   */
  const current = db.prepare(`select is_default from models where id = ?`).get(body.id) as
    | { is_default: number }
    | undefined
  const isDefault =
    typeof body.isDefault === 'boolean' ? (body.isDefault ? 1 : 0) : (current?.is_default ?? 0)

  /**
   * 默认模型不能被停用。
   *
   * 停用后「新对话用哪个模型」就没有答案，所有未指定模型的会话都会失败。
   * 前端已经禁用了这个开关，这里再守一道，防止绕过 UI 的调用把配置弄坏。
   */
  if (isDefault === 1 && body.enabled === false) {
    throw new HttpError(400, 'the default model cannot be disabled')
  }

  db.prepare(
    `insert into models
       (id, endpoint_id, name, model, input_types, max_context, max_output, reasoning, is_default, position, native_search, enabled)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     on conflict(id) do update set
       endpoint_id = excluded.endpoint_id,
       name = excluded.name,
       model = excluded.model,
       input_types = excluded.input_types,
       max_context = excluded.max_context,
       max_output = excluded.max_output,
       reasoning = excluded.reasoning,
       is_default = excluded.is_default,
       position = excluded.position,
       native_search = excluded.native_search,
       enabled = excluded.enabled`
  ).run(
    body.id,
    body.endpointId,
    typeof body.name === 'string' && body.name !== '' ? body.name : body.model,
    body.model,
    JSON.stringify(Array.isArray(body.inputTypes) ? body.inputTypes : ['text']),
    typeof body.maxContext === 'number' ? Math.trunc(body.maxContext) : 256000,
    typeof body.maxOutput === 'number' ? Math.trunc(body.maxOutput) : 16384,
    JSON.stringify(body.reasoning ?? {}),
    isDefault,
    typeof body.position === 'number' ? Math.trunc(body.position) : 0,
    body.nativeSearch === true ? 1 : 0,
    body.enabled === false ? 0 : 1
  )
  if (body.isDefault === true) {
    db.prepare(`update models set is_default = 0 where id <> ?`).run(body.id)
  }
  return body.id
}

const upsertPersona = (db: DatabaseSync, body: Record<string, unknown>): string => {
  if (typeof body.id !== 'string' || body.id === '') {
    throw new HttpError(400, 'id is required')
  }
  if (typeof body.name !== 'string' || typeof body.prompt !== 'string') {
    throw new HttpError(400, 'name and prompt are required')
  }
  assertCleanText(body.name, 'name')
  assertCleanText(body.prompt, 'prompt')
  db.prepare(
    `insert into personas (id, name, prompt, builtin, position) values (?, ?, ?, 0, ?)
     on conflict(id) do update set name = excluded.name, prompt = excluded.prompt, position = excluded.position`
  ).run(
    body.id,
    body.name,
    body.prompt,
    typeof body.position === 'number' ? Math.trunc(body.position) : 0
  )
  return body.id
}

export const configRoutes = ({ db }: { db: DatabaseSync }) => ({
  read: () => ({
    personas: listPersonas(db),
    endpoints: (listEndpoints(db) as EndpointRow[]).map(presentEndpoint),
    models: (listModels(db) as Record<string, unknown>[]).map((row) => ({
      id: row.id,
      endpointId: row.endpoint_id,
      name: row.name,
      model: row.model,
      inputTypes: JSON.parse(row.input_types as string),
      maxContext: row.max_context,
      maxOutput: row.max_output,
      reasoning: normalizeEfforts(JSON.parse(row.reasoning as string)) ?? {},
      nativeSearch: row.native_search === 1,
      enabled: row.enabled === 1,
      isDefault: row.is_default === 1,
    })),
    settings: Object.fromEntries(
      (db.prepare(`select key, value from settings`).all() as { key: string; value: string }[]).map(
        (row) => [row.key, row.value]
      )
    ),
    /** 兜底搜索是否可用；前端据此决定「智能搜索」按钮是否置灰 */
    searchConfigured: isSearchConfigured(readSearchConfig(db)),
  }),

  saveEndpoint: async (req: Request) =>
    ({ id: await upsertEndpoint(db, await readJson(req)) }),

  saveModel: async (req: Request) =>
    ({ id: upsertModel(db, await readJson(req)) }),

  /**
   * 把某个模型设为全局默认。
   *
   * 单独开一个入口，是因为内置端点的模型被锁定（不能改名、不能删），
   * 但「新对话用哪个模型」仍要允许用户切换。
   */
  setDefaultModel: (id: string) => {
    const target = db.prepare(`select id, enabled from models where id = ?`).get(id) as
      | { id: string; enabled: number }
      | undefined
    if (!target) {
      throw new HttpError(404, 'model not found')
    }
    if (target.enabled !== 1) {
      throw new HttpError(400, 'a disabled model cannot be the default')
    }
    transaction(db, () => {
      db.prepare(`update models set is_default = 0`).run()
      db.prepare(`update models set is_default = 1 where id = ?`).run(id)
    })
    return { ok: true }
  },

  savePersona: async (req: Request) =>
    ({ id: upsertPersona(db, await readJson(req)) }),

  deletePersona: (id: string) => {
    const target = db.prepare(`select id from personas where id = ?`).get(id) as
      | { id: string }
      | undefined
    if (!target) {
      throw new HttpError(404, 'persona not found')
    }
    const resolvedDefault = resolveDefaultPersonaId(db)
    if (id === resolvedDefault) {
      throw new HttpError(400, 'the default persona cannot be deleted')
    }
    const total = db.prepare(`select count(*) as count from personas`).get() as { count: number }
    if (total.count <= 1) {
      throw new HttpError(400, 'the last persona cannot be deleted')
    }
    transaction(db, () => {
      db.prepare(`delete from personas where id = ?`).run(id)
      // 引用该人设的会话退回当前默认人设
      db.prepare(`update sessions set persona_id = ? where persona_id = ?`).run(resolvedDefault, id)
    })
    return { ok: true }
  },

  deleteModel: (id: string) => {
    // 内置端点的模型由程序固定，不接受删除
    const owner = db
      .prepare(
        `select e.builtin as builtin from models m
         join endpoints e on e.id = m.endpoint_id
         where m.id = ?`
      )
      .get(id) as { builtin: number } | undefined
    if (owner?.builtin === 1) {
      throw new HttpError(400, 'models of the built-in endpoint are fixed')
    }
    db.prepare(`delete from models where id = ?`).run(id)
    // 刻意不清空 sessions.model_id：会话指向的模型没了就应当提示用户重新选择，
    // 清成 null 会让它悄悄改用默认模型，用户以为还在用原来的端点。
    return { ok: true }
  },

  /**
   * 删除端点，连带它的模型。
   *
   * 至少保留一个端点；内置端点删除后写入 tombstone，防止重启重新播种。
   * 若被删模型里含有全局默认模型，自动将剩余第一个启用的模型设为默认。
   */
  deleteEndpoint: (id: string) => {
    const target = db.prepare(`select id, builtin from endpoints where id = ?`).get(id) as
      | { id: string; builtin: number }
      | undefined
    if (!target) {
      throw new HttpError(404, 'endpoint not found')
    }
    const total = db.prepare(`select count(*) as count from endpoints`).get() as { count: number }
    if (total.count <= 1) {
      throw new HttpError(400, 'at least one endpoint must remain')
    }
    transaction(db, () => {
      const deletedDefault = db
        .prepare(`select 1 from models where endpoint_id = ? and is_default = 1 limit 1`)
        .get(id)
      db.prepare(`delete from models where endpoint_id = ?`).run(id)
      db.prepare(`delete from endpoints where id = ?`).run(id)
      if (target.builtin === 1) {
        db.prepare(
          `insert into settings (key, value) values (?, '1')
           on conflict(key) do update set value = excluded.value`
        ).run(BUILTIN_ENDPOINT_REMOVED_KEY)
      }
      if (deletedDefault) {
        const next = db
          .prepare(`select id from models where enabled = 1 order by position, name limit 1`)
          .get() as { id: string } | undefined
        if (next) {
          db.prepare(`update models set is_default = 1 where id = ?`).run(next.id)
        }
      }
    })
    return { ok: true }
  },

  putSetting: async (req: Request) => {
    const body = await readJson<{ key?: unknown; value?: unknown }>(req)
    if (typeof body.key !== 'string' || typeof body.value !== 'string') {
      throw new HttpError(400, 'key and value are required')
    }
    if (body.key === DEFAULT_PERSONA_SETTING_KEY) {
      const target = db.prepare(`select id from personas where id = ?`).get(body.value) as
        | { id: string }
        | undefined
      if (!target) {
        throw new HttpError(404, 'persona not found')
      }
    }
    db.prepare(
      `insert into settings (key, value) values (?, ?)
       on conflict(key) do update set value = excluded.value`
    ).run(body.key, body.value)
    return { ok: true }
  },
})

export type ConfigRoutes = ReturnType<typeof configRoutes>
export type { FileRow }
