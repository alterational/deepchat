import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { openDatabase, loadSession, saveSession, seedEndpoints } from './db.ts'
import { inferModelCapabilities } from './modelCapabilities.ts'
import { chatRoutes } from './routes/chat.ts'
import { configRoutes } from './routes/config.ts'
import { assertSafeOutboundUrl } from './urlGuard.ts'

type CapturedRequest = {
  method: string
  url: string
  headers: http.IncomingHttpHeaders
  body: Record<string, unknown> | null
}

const createMockUpstream = async () => {
  const captured: CapturedRequest[] = []
  let modelsPayload: unknown = { data: [] }
  let streamMode: 'openai' | 'anthropic' = 'openai'
  let redirectOnce = false

  const server = http.createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) {
      raw += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
    }
    let parsed: Record<string, unknown> | null = null
    if (raw) {
      try {
        parsed = JSON.parse(raw) as Record<string, unknown>
      } catch {
        parsed = null
      }
    }
    captured.push({
      method: req.method ?? 'GET',
      url: req.url ?? '/',
      headers: req.headers,
      body: parsed,
    })

    if (redirectOnce) {
      redirectOnce = false
      res.writeHead(302, { location: 'https://example.com/' })
      res.end()
      return
    }

    if ((req.url ?? '').endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(modelsPayload))
      return
    }

    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
    if (streamMode === 'openai') {
      res.write(
        `data: ${JSON.stringify({
          choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        })}\n\n`
      )
      res.write('data: [DONE]\n\n')
    } else {
      res.write(
        `event: message_start\ndata: ${JSON.stringify({
          type: 'message_start',
          message: { id: 'msg_1', usage: { input_tokens: 1, output_tokens: 0 } },
        })}\n\n`
      )
      res.write(
        `event: content_block_start\ndata: ${JSON.stringify({
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'text', text: '' },
        })}\n\n`
      )
      res.write(
        `event: content_block_delta\ndata: ${JSON.stringify({
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'ok' },
        })}\n\n`
      )
      res.write(
        `event: content_block_stop\ndata: ${JSON.stringify({
          type: 'content_block_stop',
          index: 0,
        })}\n\n`
      )
      res.write(
        `event: message_delta\ndata: ${JSON.stringify({
          type: 'message_delta',
          delta: { stop_reason: 'end_turn' },
          usage: { output_tokens: 1 },
        })}\n\n`
      )
      res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`)
    }
    res.end()
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as { port: number }
  return {
    origin: `http://127.0.0.1:${address.port}`,
    captured,
    setModelsPayload: (value: unknown) => {
      modelsPayload = value
    },
    setStreamMode: (mode: 'openai' | 'anthropic') => {
      streamMode = mode
    },
    setRedirectOnce: (on: boolean) => {
      redirectOnce = on
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

const makeJsonRequest = (body: unknown) =>
  new Request('http://local/api/test', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })

test('Task 1: capability inference precedence (extended /models > heuristics > fallback)', () => {
  // Extended metadata wins over heuristic and fallback
  const extended = inferModelCapabilities('claude-opus-5-6', 'anthropic', {
    context_length: 500_000,
    max_completion_tokens: 64_000,
    architecture: { input_modalities: ['text', 'image'] },
    supported_reasoning_levels: ['low', 'max'],
  })
  assert.equal(extended.maxContext, 500_000)
  assert.equal(extended.maxOutput, 64_000)
  assert.deepEqual(extended.inputTypes, ['text', 'image'])
  assert.deepEqual(extended.reasoning, { low: '4096', max: '65536' })

  // Arena-auto heuristic -> 1M ctx, 128k out, text+image, no reasoning levels
  const auto = inferModelCapabilities('arena-auto', 'openai')
  assert.equal(auto.maxContext, 1_000_000)
  assert.equal(auto.maxOutput, 128_000)
  assert.deepEqual(auto.inputTypes, ['text', 'image'])
  assert.deepEqual(auto.reasoning, {})

  // Explicit empty supported_reasoning_levels overrides reasoning heuristic
  const disabled = inferModelCapabilities('claude-sonnet-5-6', 'anthropic', {
    supported_reasoning_levels: [],
  })
  assert.deepEqual(disabled.reasoning, {})

  // Claude heuristic without extended fields
  const claude = inferModelCapabilities('claude-fable-5-2', 'anthropic')
  assert.equal(claude.maxContext, 200_000)
  assert.equal(claude.maxOutput, 32_000)
  assert.deepEqual(claude.inputTypes, ['text', 'image', 'document'])
  assert.deepEqual(claude.reasoning, { low: '4096', medium: '16384', high: '32768' })

  // GPT-5+ / o-series on openai dialect
  const gpt = inferModelCapabilities('gpt-6.3-astra', 'openai')
  assert.equal(gpt.maxContext, 400_000)
  assert.equal(gpt.maxOutput, 32_768)
  assert.deepEqual(gpt.inputTypes, ['text', 'image'])
  assert.deepEqual(gpt.reasoning, { low: 'low', medium: 'medium', high: 'high' })

  // Reasoning-only R1 / QwQ -> text-only
  const r1 = inferModelCapabilities('deepseek-r1', 'openai')
  assert.deepEqual(r1.inputTypes, ['text'])
  assert.deepEqual(r1.reasoning, { low: 'low', medium: 'medium', high: 'high' })

  // DeepSeek v4-class vs v3-class
  assert.equal(inferModelCapabilities('deepseek-v4', 'deepseek').maxContext, 1_000_000)
  assert.equal(inferModelCapabilities('deepseek-v3.2', 'deepseek').maxContext, 128_000)

  // Raised global fallback for unknown models
  const unknown = inferModelCapabilities('acme-mystery-7b', 'openai')
  assert.equal(unknown.maxContext, 256_000)
  assert.equal(unknown.maxOutput, 16_384)
  assert.deepEqual(unknown.inputTypes, ['text'])
  assert.deepEqual(unknown.reasoning, {})
})

test('Tasks 1, 2, 3 & v1/v2 security: mock-upstream capture + DB persistence', async () => {
  const previousLoopback = process.env.DEEPCHAT_ALLOW_LOOPBACK_HTTP
  process.env.DEEPCHAT_ALLOW_LOOPBACK_HTTP = '1'
  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'deepchat-v3-'))
  const upstream = await createMockUpstream()
  try {
    const db = openDatabase(path.join(tempDir, 'chat.db'))
    seedEndpoints(db, { apiOrigin: upstream.origin, deepseekApiKey: 'builtin-key' })
    const config = configRoutes({ db })
    const chat = chatRoutes({ db })

    // Create custom OpenAI and Anthropic endpoints pointing at mock upstream
    await config.saveEndpoint(
      makeJsonRequest({
        id: 'ep-openai',
        name: 'Arena OpenAI',
        origin: upstream.origin,
        apiKey: 'arena-secret-key',
        dialect: 'openai',
        capabilities: {},
      })
    )
    await config.saveEndpoint(
      makeJsonRequest({
        id: 'ep-anthropic',
        name: 'Arena Anthropic',
        origin: upstream.origin,
        apiKey: 'arena-secret-key',
        dialect: 'anthropic',
        capabilities: {},
      })
    )

    // Task 1: listModels passes through extended /models fields + heuristics + fallback
    upstream.setModelsPayload({
      data: [
        { id: 'arena-auto' },
        {
          id: 'custom-extended',
          limit: { context: 512_000, output: 32_000 },
          modalities: { input: ['text', 'image'] },
          supported_parameters: ['reasoning'],
        },
        { id: 'unknown-plain' },
      ],
    })
    const fetched = await chat.listModels('ep-openai')
    assert.equal(fetched.models.length, 3)
    assert.deepEqual(fetched.models[0], {
      id: 'arena-auto',
      name: null,
      inputTypes: ['text', 'image'],
      maxContext: 1_000_000,
      maxOutput: 128_000,
      reasoning: {},
    })
    assert.deepEqual(fetched.models[1], {
      id: 'custom-extended',
      name: null,
      inputTypes: ['text', 'image'],
      maxContext: 512_000,
      maxOutput: 32_000,
      reasoning: { low: 'low', medium: 'medium', high: 'high' },
    })
    assert.deepEqual(fetched.models[2], {
      id: 'unknown-plain',
      name: null,
      inputTypes: ['text'],
      maxContext: 256_000,
      maxOutput: 16_384,
      reasoning: {},
    })

    // Register models for Task 2 & Task 3
    await config.saveModel(
      makeJsonRequest({
        id: 'm-openai-levels',
        endpointId: 'ep-openai',
        name: 'OpenAI Levels',
        model: 'gpt-6.3-astra',
        inputTypes: ['text', 'image'],
        maxContext: 400_000,
        maxOutput: 32_768,
        reasoning: { low: 'low', high: 'high' },
        nativeSearch: true,
        enabled: true,
      })
    )
    await config.saveModel(
      makeJsonRequest({
        id: 'm-openai-empty',
        endpointId: 'ep-openai',
        name: 'Arena Auto',
        model: 'arena-auto',
        inputTypes: ['text', 'image'],
        maxContext: 1_000_000,
        maxOutput: 128_000,
        reasoning: {},
        nativeSearch: false,
        enabled: true,
      })
    )
    await config.saveModel(
      makeJsonRequest({
        id: 'm-anthropic-native',
        endpointId: 'ep-anthropic',
        name: 'Claude Native',
        model: 'claude-opus-5-6',
        inputTypes: ['text', 'image', 'document'],
        maxContext: 200_000,
        maxOutput: 32_000,
        reasoning: { low: '4096', high: '32768' },
        nativeSearch: true,
        enabled: true,
      })
    )

    const sendChat = async (payload: Record<string, unknown>) => {
      const resp = await chat.proxy(
        makeJsonRequest({
          system: 'You are helpful.',
          messages: [{ role: 'user', content: 'hi' }],
          tools: [
            { type: 'deepseek_read_url', name: 'deepseek_read_url' },
            ...(payload.search
              ? [{ type: 'deepseek_web_search', name: 'deepseek_web_search' }]
              : []),
          ],
          ...payload,
        }),
        String(payload.modelId)
      )
      await resp.text()
    }

    // Task 2: OpenAI model {low, high} -> Low, High, Off
    upstream.setStreamMode('openai')
    upstream.captured.length = 0
    await sendChat({ modelId: 'm-openai-levels', model: 'gpt-6.3-astra', reasoningLevel: 'low' })
    await sendChat({ modelId: 'm-openai-levels', model: 'gpt-6.3-astra', reasoningLevel: 'high' })
    await sendChat({ modelId: 'm-openai-levels', model: 'gpt-6.3-astra', reasoningLevel: 'off' })
    await sendChat({ modelId: 'm-openai-empty', model: 'arena-auto' })

    assert.equal(upstream.captured[0].body?.reasoning_effort, 'low')
    assert.equal('thinking' in (upstream.captured[0].body ?? {}), false)
    assert.equal(upstream.captured[1].body?.reasoning_effort, 'high')
    assert.equal('reasoning_effort' in (upstream.captured[2].body ?? {}), false)
    assert.equal('thinking' in (upstream.captured[2].body ?? {}), false)
    assert.equal('reasoning_effort' in (upstream.captured[3].body ?? {}), false)
    assert.equal('thinking' in (upstream.captured[3].body ?? {}), false)

    // Task 3: OpenAI dialect with nativeSearch=true & search=true NEVER declares Anthropic tool types
    upstream.captured.length = 0
    await sendChat({
      modelId: 'm-openai-levels',
      model: 'gpt-6.3-astra',
      reasoningLevel: 'low',
      search: true,
    })
    assert.equal(upstream.captured[0].body?.tools, undefined)

    // Task 2 & Task 3: Anthropic dialect sends thinking budget AND web_search_20250305 only when body.search === true
    upstream.setStreamMode('anthropic')
    upstream.captured.length = 0
    await sendChat({
      modelId: 'm-anthropic-native',
      model: 'claude-opus-5-6',
      reasoningLevel: 'high',
      search: true,
    })
    await sendChat({
      modelId: 'm-anthropic-native',
      model: 'claude-opus-5-6',
      reasoningLevel: 'low',
      search: false,
    })
    await sendChat({
      modelId: 'm-anthropic-native',
      model: 'claude-opus-5-6',
      reasoningLevel: 'off',
      search: false,
    })

    assert.deepEqual(upstream.captured[0].body?.thinking, { type: 'enabled', budget_tokens: 32768 })
    assert.deepEqual(upstream.captured[0].body?.tools, [
      { type: 'web_search_20250305', name: 'web_search', max_uses: 3 },
    ])
    assert.deepEqual(upstream.captured[1].body?.thinking, { type: 'enabled', budget_tokens: 4096 })
    assert.equal(upstream.captured[1].body?.tools, undefined)
    assert.equal('thinking' in (upstream.captured[2].body ?? {}), false)
    assert.equal(upstream.captured[2].body?.tools, undefined)

    // Task 3: relayed search_web/read_url when search backend is configured & nativeSearch=false
    await config.saveModel(
      makeJsonRequest({
        id: 'm-anthropic-relayed',
        endpointId: 'ep-anthropic',
        name: 'Claude Relayed',
        model: 'claude-opus-5-6',
        inputTypes: ['text', 'image', 'document'],
        maxContext: 200_000,
        maxOutput: 32_000,
        reasoning: { low: '4096', high: '32768' },
        nativeSearch: false,
        enabled: true,
      })
    )
    await config.putSetting(
      makeJsonRequest({
        key: 'search.config',
        value: JSON.stringify({
          enabled: true,
          url: `${upstream.origin}/search`,
          fetchUrl: `${upstream.origin}/fetch`,
          apiKey: 'search-key',
        }),
      })
    )
    upstream.captured.length = 0
    await sendChat({
      modelId: 'm-anthropic-relayed',
      model: 'claude-opus-5-6',
      reasoningLevel: 'high',
      search: true,
    })
    await sendChat({
      modelId: 'm-anthropic-relayed',
      model: 'claude-opus-5-6',
      reasoningLevel: 'high',
      search: false,
    })
    assert.deepEqual(upstream.captured[0].body?.thinking, { type: 'enabled', budget_tokens: 32768 })
    const relayedTools = (upstream.captured[0].body?.tools ?? []) as Array<{ name: string }>
    assert.deepEqual(
      relayedTools.map((tool) => tool.name),
      ['search_web', 'read_url']
    )
    assert.equal(upstream.captured[1].body?.tools, undefined)

    // Task 2: Builtin DeepSeek toggle behaviour unchanged (byte-identical)
    upstream.setStreamMode('anthropic')
    upstream.captured.length = 0
    await sendChat({
      modelId: 'default',
      model: 'deepseek-flash',
      thinking: { type: 'enabled' },
      tools: [
        { type: 'deepseek_read_url', name: 'deepseek_read_url' },
        { type: 'deepseek_web_search', name: 'deepseek_web_search' },
      ],
    })
    await sendChat({
      modelId: 'default',
      model: 'deepseek-flash',
      thinking: { type: 'disabled' },
      tools: [{ type: 'deepseek_read_url', name: 'deepseek_read_url' }],
    })
    assert.deepEqual(upstream.captured[0].body?.thinking, { type: 'enabled' })
    assert.deepEqual(upstream.captured[0].body?.tools, [
      { type: 'deepseek_read_url', name: 'deepseek_read_url' },
      { type: 'deepseek_web_search', name: 'deepseek_web_search' },
    ])
    assert.deepEqual(upstream.captured[1].body?.thinking, { type: 'disabled' })
    assert.deepEqual(upstream.captured[1].body?.tools, [
      { type: 'deepseek_read_url', name: 'deepseek_read_url' },
    ])

    // Verify DB session persistence of reasoningLevel
    saveSession(db, {
      id: 'sess-1',
      title: 'Test',
      createdAt: 1000,
      updatedAt: 2000,
      personaId: 'default',
      modelId: 'm-openai-levels',
      reasoningLevel: 'low',
      messages: [],
      rootMessageId: null,
    })
    const loaded = loadSession(db, 'sess-1')
    assert.equal(loaded?.reasoningLevel, 'low')

    // v1/v2 security invariants:
    // 1. Key cleared when custom endpoint origin changes without new apiKey
    await config.saveEndpoint(
      makeJsonRequest({
        id: 'ep-openai',
        name: 'Arena OpenAI',
        origin: 'https://github.com',
        dialect: 'openai',
        capabilities: {},
      })
    )
    const afterOriginChange = config.read().endpoints.find((e) => e.id === 'ep-openai')
    assert.equal(afterOriginChange?.hasKey, false)

    // 2. redirect: 'error' in listModels rejects 302 redirects
    await config.saveEndpoint(
      makeJsonRequest({
        id: 'ep-openai',
        name: 'Arena OpenAI',
        origin: upstream.origin,
        apiKey: 'arena-secret-key',
        dialect: 'openai',
        capabilities: {},
      })
    )
    upstream.setRedirectOnce(true)
    await assert.rejects(() => chat.listModels('ep-openai'))

    // 3. URL guard rejects private/plain-http when loopback override is off
    delete process.env.DEEPCHAT_ALLOW_LOOPBACK_HTTP
    await assert.rejects(() => assertSafeOutboundUrl('http://127.0.0.1:8080', 'origin'))
    await assert.rejects(() => assertSafeOutboundUrl('https://169.254.169.254', 'origin'))

    db.close()
  } finally {
    if (previousLoopback === undefined) {
      delete process.env.DEEPCHAT_ALLOW_LOOPBACK_HTTP
    } else {
      process.env.DEEPCHAT_ALLOW_LOOPBACK_HTTP = previousLoopback
    }
    await upstream.close()
    rmSync(tempDir, { recursive: true, force: true })
  }
})
