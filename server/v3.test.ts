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
import { toOpenAIBody } from './routes/openai.ts'
import { DEFAULT_SEARCH_CONFIG, isFetchConfigured, runFetch } from './search.ts'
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
  let searchHits = 0
  let fetchHits = 0
  let holdSecondChunk: (() => void) | null = null
  const queuedToolCalls: Array<{ id: string; name: string; arguments: string }> = []

  let gatePromise: Promise<void> | null = null
  let resolveGate: (() => void) | null = null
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

    if ((req.url ?? '').endsWith('/search')) {
      searchHits += 1
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          results: [
            {
              title: 'DeepChat Search Hit',
              url: 'https://example.com/hit',
              snippet: 'Verified search snippet',
            },
          ],
        })
      )
      return
    }

    if ((req.url ?? '').endsWith('/fetch')) {
      fetchHits += 1
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          title: 'Example Page',
          content: 'Verified fetched body',
        })
      )
      return
    }

    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
    const toolCall = queuedToolCalls.shift()
    if (toolCall) {
      if (streamMode === 'openai') {
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  role: 'assistant',
                  tool_calls: [
                    {
                      index: 0,
                      id: toolCall.id,
                      type: 'function',
                      function: { name: toolCall.name, arguments: '' },
                    },
                  ],
                },
              },
            ],
          })}\n\n`
        )
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      function: { arguments: toolCall.arguments },
                    },
                  ],
                },
                finish_reason: 'tool_calls',
              },
            ],
          })}\n\n`
        )
        res.write('data: [DONE]\n\n')
      } else {
        res.write(
          `event: message_start\ndata: ${JSON.stringify({
            type: 'message_start',
            message: { id: 'msg_tool', usage: { input_tokens: 1, output_tokens: 0 } },
          })}\n\n`
        )
        res.write(
          `event: content_block_start\ndata: ${JSON.stringify({
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'tool_use', id: toolCall.id, name: toolCall.name, input: {} },
          })}\n\n`
        )
        res.write(
          `event: content_block_delta\ndata: ${JSON.stringify({
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'input_json_delta', partial_json: toolCall.arguments },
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
            delta: { stop_reason: 'tool_use' },
            usage: { output_tokens: 1 },
          })}\n\n`
        )
        res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`)
      }
      res.end()
      return
    }

    if (streamMode === 'openai') {
      res.write(
        `data: ${JSON.stringify({
          choices: [{ delta: { content: 'final ' } }],
        })}\n\n`
      )
      if (holdSecondChunk) {
        await new Promise<void>((resolve) => {
          const release = holdSecondChunk
          holdSecondChunk = null
          if (release) {
            release()
          }
          // Wait for caller to observe first chunk via setIncrementalGate
          gatePromise?.then(resolve)
        })
      }
      res.write(
        `data: ${JSON.stringify({
          choices: [{ delta: { content: 'answer' }, finish_reason: 'stop' }],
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
          delta: { type: 'text_delta', text: 'final answer' },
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
    getSearchHits: () => searchHits,
    getFetchHits: () => fetchHits,
    resetCounters: () => {
      captured.length = 0
      searchHits = 0
      fetchHits = 0
      queuedToolCalls.length = 0
      holdSecondChunk = null
      gatePromise = null
      resolveGate = null
    },
    armIncrementalGate: () => {
      let firstChunkSeen!: () => void
      const seenPromise = new Promise<void>((r) => {
        firstChunkSeen = r
      })
      gatePromise = new Promise<void>((r) => {
        resolveGate = r
      })
      holdSecondChunk = firstChunkSeen
      return {
        waitForUpstreamFirstChunk: () => seenPromise,
        releaseSecondChunk: () => resolveGate?.(),
      }
    },
    enqueueToolCall: (call: { id: string; name: string; arguments: string }) => {
      queuedToolCalls.push(call)
    },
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

test('OpenAI & Anthropic tool loop + Bug 1-4 regressions', async () => {
  const previousLoopback = process.env.DEEPCHAT_ALLOW_LOOPBACK_HTTP
  process.env.DEEPCHAT_ALLOW_LOOPBACK_HTTP = '1'
  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'deepchat-tools-'))
  const upstream = await createMockUpstream()
  try {
    const db = openDatabase(path.join(tempDir, 'chat.db'))
    seedEndpoints(db, { apiOrigin: upstream.origin, deepseekApiKey: 'builtin-key' })
    const config = configRoutes({ db })
    const chat = chatRoutes({ db })

    // Bug 1 unit check: toOpenAIBody forwards tools and tool_choice when set
    const forwarded = toOpenAIBody(
      { model: 'gpt-5', system: '', messages: [{ role: 'user', content: 'hi' }] },
      {
        model: 'gpt-5',
        tools: [{ type: 'function', function: { name: 'search_web', parameters: {} } }],
        tool_choice: 'auto',
      }
    )
    assert.deepEqual(forwarded.tools, [
      { type: 'function', function: { name: 'search_web', parameters: {} } },
    ])
    assert.equal(forwarded.tool_choice, 'auto')

    await config.saveEndpoint(
      makeJsonRequest({
        id: 'ep-openai',
        name: 'Custom OpenAI',
        origin: upstream.origin,
        apiKey: 'secret-key',
        dialect: 'openai',
        capabilities: {},
      })
    )
    await config.saveEndpoint(
      makeJsonRequest({
        id: 'ep-anthropic',
        name: 'Custom Anthropic',
        origin: upstream.origin,
        apiKey: 'secret-key',
        dialect: 'anthropic',
        capabilities: {},
      })
    )
    await config.saveModel(
      makeJsonRequest({
        id: 'm-openai',
        endpointId: 'ep-openai',
        name: 'OpenAI Model',
        model: 'gpt-5',
        inputTypes: ['text'],
        maxContext: 256_000,
        maxOutput: 16_384,
        reasoning: {},
        nativeSearch: false,
        enabled: true,
      })
    )
    await config.saveModel(
      makeJsonRequest({
        id: 'm-anthropic',
        endpointId: 'ep-anthropic',
        name: 'Anthropic Model',
        model: 'claude-opus-5-6',
        inputTypes: ['text'],
        maxContext: 200_000,
        maxOutput: 32_000,
        reasoning: {},
        nativeSearch: false,
        enabled: true,
      })
    )
    await config.putSetting(
      makeJsonRequest({
        key: 'search.config',
        value: JSON.stringify({
          ...DEFAULT_SEARCH_CONFIG,
          enabled: true,
          url: `${upstream.origin}/search`,
          fetchUrl: `${upstream.origin}/fetch`,
          apiKey: 'search-key',
        }),
      })
    )

    const sendChat = async (modelId: string, model: string, search: boolean) => {
      const resp = await chat.proxy(
        makeJsonRequest({
          modelId,
          model,
          system: 'You are helpful.',
          messages: [{ role: 'user', content: 'What is the latest?' }],
          tools: [
            { type: 'deepseek_read_url', name: 'deepseek_read_url' },
            ...(search ? [{ type: 'deepseek_web_search', name: 'deepseek_web_search' }] : []),
          ],
          ...(search ? { search: true } : {}),
        }),
        modelId
      )
      return await resp.text()
    }

    // 1 & 2. OpenAI dialect, search on, service configured:
    // round 1 declares search_web + read_url, emits tool_call -> server hits /search once ->
    // round 2 sends assistant.tool_calls + role:"tool" with matching tool_call_id ->
    // UI stream contains server_tool_use + web_search_tool_result + final answer + message_stop
    upstream.resetCounters()
    upstream.setStreamMode('openai')
    upstream.enqueueToolCall({
      id: 'call_openai_1',
      name: 'search_web',
      arguments: '{"query":"deepchat"}',
    })
    const openaiStream = await sendChat('m-openai', 'gpt-5', true)
    const openaiModelCalls = upstream.captured.filter((r) => r.url.endsWith('/chat/completions'))
    assert.equal(openaiModelCalls.length, 2)
    assert.equal(upstream.getSearchHits(), 1)

    const openaiR1Tools = (openaiModelCalls[0].body?.tools ?? []) as Array<{
      type?: string
      function?: { name?: string }
    }>
    assert.deepEqual(
      openaiR1Tools.map((t) => t.function?.name),
      ['search_web', 'read_url']
    )
    const openaiR1Msgs = (openaiModelCalls[0].body?.messages ?? []) as Array<{ role: string }>
    assert.deepEqual(
      openaiR1Msgs.map((m) => m.role),
      ['system', 'user']
    )

    const openaiR2Msgs = openaiModelCalls[1].body?.messages as Array<Record<string, unknown>>
    assert.deepEqual(
      openaiR2Msgs.map((m) => m.role),
      ['system', 'user', 'assistant', 'tool']
    )
    const assistantMsg = openaiR2Msgs[2]
    const assistantCalls = assistantMsg.tool_calls as Array<{ id: string }>
    assert.equal(assistantCalls[0]?.id, 'call_openai_1')
    assert.equal(openaiR2Msgs[3].tool_call_id, 'call_openai_1')
    assert.match(String(openaiR2Msgs[3].content), /DeepChat Search Hit/)

    assert.match(openaiStream, /"type":"server_tool_use"/)
    assert.match(openaiStream, /"type":"web_search_tool_result"/)
    assert.match(openaiStream, /final/)
    assert.match(openaiStream, /answer/)
    assert.match(openaiStream, /"type":"message_stop"/)

    // Verify incremental streaming on OpenAI tool loop: first text delta arrives before second chunk is released
    upstream.resetCounters()
    upstream.setStreamMode('openai')
    const gate = upstream.armIncrementalGate()
    const streamResp = await chat.proxy(
      makeJsonRequest({
        modelId: 'm-openai',
        model: 'gpt-5',
        system: 'You are helpful.',
        messages: [{ role: 'user', content: 'Stream test' }],
        tools: [
          { type: 'deepseek_read_url', name: 'deepseek_read_url' },
          { type: 'deepseek_web_search', name: 'deepseek_web_search' },
        ],
        search: true,
      }),
      'm-openai'
    )
    assert.ok(streamResp.body)
    const reader = streamResp.body.getReader()
    const dec = new TextDecoder()
    await gate.waitForUpstreamFirstChunk()
    let earlyText = ''
    while (!earlyText.includes('final ')) {
      const { done, value } = await reader.read()
      if (done) {
        break
      }
      earlyText += dec.decode(value, { stream: true })
    }
    assert.match(earlyText, /final /)
    assert.equal(earlyText.includes('answer'), false)
    gate.releaseSecondChunk()
    let remaining = ''
    for (;;) {
      const { done, value } = await reader.read()
      if (done) {
        break
      }
      remaining += dec.decode(value, { stream: true })
    }
    assert.match(remaining, /answer/)
    assert.match(remaining, /"type":"message_stop"/)

    // Verify Anthropic dialect tool loop parity
    upstream.resetCounters()
    upstream.setStreamMode('anthropic')
    upstream.enqueueToolCall({
      id: 'toolu_anth_1',
      name: 'search_web',
      arguments: '{"query":"deepchat"}',
    })
    const anthStream = await sendChat('m-anthropic', 'claude-opus-5-6', true)
    const anthModelCalls = upstream.captured.filter((r) => r.url.endsWith('/messages'))
    assert.equal(anthModelCalls.length, 2)
    assert.equal(upstream.getSearchHits(), 1)
    const anthR2Msgs = anthModelCalls[1].body?.messages as Array<{ role: string }>
    assert.deepEqual(
      anthR2Msgs.map((m) => m.role),
      ['user', 'assistant', 'user']
    )
    assert.match(anthStream, /"type":"server_tool_use"/)
    assert.match(anthStream, /final answer/)
    assert.match(anthStream, /"type":"message_stop"/)

    // 4. Toggle off -> no tools key on either dialect
    upstream.resetCounters()
    upstream.setStreamMode('openai')
    await sendChat('m-openai', 'gpt-5', false)
    assert.equal('tools' in (upstream.captured[0].body ?? {}), false)

    upstream.resetCounters()
    upstream.setStreamMode('anthropic')
    await sendChat('m-anthropic', 'claude-opus-5-6', false)
    assert.equal('tools' in (upstream.captured[0].body ?? {}), false)

    // 3. Bug 4: search service enabled:false with fetchUrl + apiKey still set ->
    // no tools key on either dialect, and runFetch rejects
    const disabledCfg = {
      ...DEFAULT_SEARCH_CONFIG,
      enabled: false,
      url: `${upstream.origin}/search`,
      fetchUrl: `${upstream.origin}/fetch`,
      apiKey: 'search-key',
    }
    assert.equal(isFetchConfigured(disabledCfg), false)
    await assert.rejects(() => runFetch(disabledCfg, 'https://example.com'))

    await config.putSetting(
      makeJsonRequest({
        key: 'search.config',
        value: JSON.stringify(disabledCfg),
      })
    )
    upstream.resetCounters()
    upstream.setStreamMode('openai')
    await sendChat('m-openai', 'gpt-5', true)
    assert.equal('tools' in (upstream.captured[0].body ?? {}), false)

    upstream.resetCounters()
    upstream.setStreamMode('anthropic')
    await sendChat('m-anthropic', 'claude-opus-5-6', true)
    assert.equal('tools' in (upstream.captured[0].body ?? {}), false)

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
