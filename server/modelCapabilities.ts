/**
 * Model capability inference for fetched and manually added custom models.
 *
 * Precedence (per field):
 *   1. Extended `/models` metadata returned by the endpoint
 *   2. Name heuristics in {@link MODEL_HEURISTIC_RULES}
 *   3. {@link GLOBAL_FALLBACK_CAPABILITIES}
 *
 * Note: this file has zero `.ts` imports so both Node 24 (`server/`) and the
 * frontend (`src/`) can import it directly without extension conflicts.
 */

export type InputModality = 'text' | 'image' | 'document'
export type CapabilityReasoningEfforts = Record<string, string | null>

export type InferredModelCapabilities = {
  inputTypes: InputModality[]
  maxContext: number
  maxOutput: number
  reasoning: CapabilityReasoningEfforts
}

export const GLOBAL_FALLBACK_CAPABILITIES: InferredModelCapabilities = {
  inputTypes: ['text'],
  maxContext: 256_000,
  maxOutput: 16_384,
  reasoning: {},
}

const STANDARD_THINKING_LEVELS = ['low', 'medium', 'high'] as const

const ANTHROPIC_DEFAULT_BUDGETS: Record<string, string> = {
  minimal: '1024',
  low: '4096',
  medium: '16384',
  high: '32768',
  xhigh: '49152',
  max: '65536',
}

export const defaultReasoningEffortsForDialect = (
  dialect: string,
  levels: readonly string[] = STANDARD_THINKING_LEVELS
): CapabilityReasoningEfforts => {
  const result: CapabilityReasoningEfforts = {}
  const useBudgets = dialect !== 'openai'
  for (const level of levels) {
    if (level === 'off') {
      result.off = null
    } else if (useBudgets) {
      result[level] = ANTHROPIC_DEFAULT_BUDGETS[level] ?? level
    } else {
      result[level] = level
    }
  }
  return result
}

type HeuristicRule = {
  /** Case-insensitive match against the upstream model ID */
  match: RegExp
  maxContext: number
  maxOutput: number
  inputTypes: InputModality[]
  supportsReasoning: boolean
}

/**
 * Editable heuristic table keyed by model-id substrings/patterns (first match wins).
 * Update this table as Arena adds or renames model families.
 */
export const MODEL_HEURISTIC_RULES: HeuristicRule[] = [
  // Arena router: 1M ctx, 128k out, text+image, explicitly no reasoning levels
  {
    match: /arena-auto/i,
    maxContext: 1_000_000,
    maxOutput: 128_000,
    inputTypes: ['text', 'image'],
    supportsReasoning: false,
  },
  // Reasoning-only / distilled text models (e.g. deepseek-r1, qwq) -> text-only inputs
  {
    match: /(^|[-_./])r1($|[-_./])|qwq/i,
    maxContext: 128_000,
    maxOutput: 16_384,
    inputTypes: ['text'],
    supportsReasoning: true,
  },
  // Anthropic Claude family
  {
    match: /claude/i,
    maxContext: 200_000,
    maxOutput: 32_000,
    inputTypes: ['text', 'image', 'document'],
    supportsReasoning: true,
  },
  // OpenAI GPT-5+ / GPT-6+ / o-series reasoning models
  {
    match: /gpt-[56]|(^|[-_./])o[134]($|[-_./a-z])/i,
    maxContext: 400_000,
    maxOutput: 32_768,
    inputTypes: ['text', 'image'],
    supportsReasoning: true,
  },
  // OpenAI GPT-4.1 (1M context)
  {
    match: /gpt-4\.1/i,
    maxContext: 1_000_000,
    maxOutput: 32_768,
    inputTypes: ['text', 'image'],
    supportsReasoning: false,
  },
  // OpenAI GPT-4 / GPT-4o
  {
    match: /gpt-4/i,
    maxContext: 128_000,
    maxOutput: 16_384,
    inputTypes: ['text', 'image'],
    supportsReasoning: false,
  },
  // Google Gemini family (excluding legacy 1.x / non-thinking 2.0 flash for reasoning)
  {
    match: /gemini-(1\.|2\.0-flash(?!-thinking))/i,
    maxContext: 1_000_000,
    maxOutput: 65_536,
    inputTypes: ['text', 'image'],
    supportsReasoning: false,
  },
  {
    match: /gemini/i,
    maxContext: 1_000_000,
    maxOutput: 65_536,
    inputTypes: ['text', 'image'],
    supportsReasoning: true,
  },
  // DeepSeek V4-class (1M context) vs V3/chat/reasoner (128k)
  {
    match: /deepseek[-_.]?v?4/i,
    maxContext: 1_000_000,
    maxOutput: 32_768,
    inputTypes: ['text'],
    supportsReasoning: true,
  },
  {
    match: /deepseek/i,
    maxContext: 128_000,
    maxOutput: 16_384,
    inputTypes: ['text'],
    supportsReasoning: true,
  },
  // xAI Grok family
  {
    match: /grok-[34]|grok.*reasoning|grok.*thinking/i,
    maxContext: 256_000,
    maxOutput: 32_768,
    inputTypes: ['text', 'image'],
    supportsReasoning: true,
  },
  {
    match: /grok/i,
    maxContext: 256_000,
    maxOutput: 16_384,
    inputTypes: ['text', 'image'],
    supportsReasoning: false,
  },
  // Qwen family
  {
    match: /qwen3-max/i,
    maxContext: 256_000,
    maxOutput: 32_768,
    inputTypes: ['text'],
    supportsReasoning: true,
  },
  {
    match: /qwen3.*(-vl|vision|omni)|qwen.*(-vl|vision|omni)/i,
    maxContext: 256_000,
    maxOutput: 16_384,
    inputTypes: ['text', 'image'],
    supportsReasoning: false,
  },
  {
    match: /qwen3|qwen.*thinking/i,
    maxContext: 256_000,
    maxOutput: 16_384,
    inputTypes: ['text'],
    supportsReasoning: true,
  },
  {
    match: /qwen/i,
    maxContext: 128_000,
    maxOutput: 16_384,
    inputTypes: ['text'],
    supportsReasoning: false,
  },
  // Kimi / Moonshot family
  {
    match: /kimi.*(k2\.5|k3)|moonshot.*(k2\.5|k3)/i,
    maxContext: 256_000,
    maxOutput: 32_768,
    inputTypes: ['text', 'image'],
    supportsReasoning: true,
  },
  {
    match: /kimi|moonshot/i,
    maxContext: 256_000,
    maxOutput: 16_384,
    inputTypes: ['text'],
    supportsReasoning: false,
  },
  // Zhipu GLM family
  {
    match: /glm-(5|4\.[5-9]).*(v|vision)/i,
    maxContext: 256_000,
    maxOutput: 16_384,
    inputTypes: ['text', 'image'],
    supportsReasoning: true,
  },
  {
    match: /glm-(5|4\.[5-9])|glm.*(thinking|z1)/i,
    maxContext: 256_000,
    maxOutput: 16_384,
    inputTypes: ['text'],
    supportsReasoning: true,
  },
  {
    match: /glm/i,
    maxContext: 128_000,
    maxOutput: 16_384,
    inputTypes: ['text'],
    supportsReasoning: false,
  },
  // Meta Llama family
  {
    match: /llama-?4/i,
    maxContext: 256_000,
    maxOutput: 16_384,
    inputTypes: ['text', 'image'],
    supportsReasoning: false,
  },
  {
    match: /llama/i,
    maxContext: 128_000,
    maxOutput: 16_384,
    inputTypes: ['text'],
    supportsReasoning: false,
  },
  // Mistral family
  {
    match: /magistral|mistral.*reasoning/i,
    maxContext: 128_000,
    maxOutput: 16_384,
    inputTypes: ['text'],
    supportsReasoning: true,
  },
  {
    match: /mistral-5|pixtral/i,
    maxContext: 256_000,
    maxOutput: 16_384,
    inputTypes: ['text', 'image'],
    supportsReasoning: false,
  },
  {
    match: /mistral-large|codestral|devstral/i,
    maxContext: 256_000,
    maxOutput: 16_384,
    inputTypes: ['text'],
    supportsReasoning: false,
  },
  {
    match: /mistral/i,
    maxContext: 128_000,
    maxOutput: 16_384,
    inputTypes: ['text'],
    supportsReasoning: false,
  },
]

const positiveInt = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : undefined

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined

const extractModalities = (raw: Record<string, unknown>): InputModality[] | undefined => {
  const architecture = asRecord(raw.architecture)
  const modalities = asRecord(raw.modalities)
  const list =
    (Array.isArray(architecture?.input_modalities) ? architecture.input_modalities : undefined) ??
    (Array.isArray(raw.input_modalities) ? raw.input_modalities : undefined) ??
    (Array.isArray(modalities?.input) ? modalities.input : undefined)
  if (!list) {
    return undefined
  }
  const found = new Set<InputModality>()
  for (const item of list) {
    if (typeof item !== 'string') {
      continue
    }
    const lower = item.toLowerCase()
    if (lower === 'text') {
      found.add('text')
    } else if (lower === 'image') {
      found.add('image')
    } else if (lower === 'document' || lower === 'pdf' || lower === 'file') {
      found.add('document')
    }
  }
  if (found.size === 0) {
    return undefined
  }
  found.add('text')
  return (['text', 'image', 'document'] as const).filter((item) => found.has(item))
}

const extractReasoning = (
  raw: Record<string, unknown>,
  dialect: string
): CapabilityReasoningEfforts | undefined => {
  if ('supported_reasoning_levels' in raw && Array.isArray(raw.supported_reasoning_levels)) {
    const levels: string[] = []
    for (const entry of raw.supported_reasoning_levels) {
      if (typeof entry === 'string' && entry.trim() !== '') {
        levels.push(entry.trim())
      } else {
        const obj = asRecord(entry)
        const name = obj?.effort ?? obj?.level ?? obj?.id
        if (typeof name === 'string' && name.trim() !== '') {
          levels.push(name.trim())
        }
      }
    }
    return levels.length > 0 ? defaultReasoningEffortsForDialect(dialect, levels) : {}
  }

  if ('reasoning' in raw) {
    if (raw.reasoning === false) {
      return {}
    }
    if (raw.reasoning === true) {
      return defaultReasoningEffortsForDialect(dialect)
    }
    const record = asRecord(raw.reasoning)
    if (record) {
      const normalized: CapabilityReasoningEfforts = {}
      for (const [k, v] of Object.entries(record)) {
        if (typeof v === 'string' || v === null) {
          normalized[k] = v
        }
      }
      return normalized
    }
  }

  if (Array.isArray(raw.supported_parameters)) {
    const hasReasoning = raw.supported_parameters.some(
      (param) => typeof param === 'string' && param.toLowerCase().startsWith('reasoning')
    )
    if (hasReasoning) {
      return defaultReasoningEffortsForDialect(dialect)
    }
  }

  return undefined
}

export const inferModelCapabilities = (
  modelId: string,
  dialect: string,
  raw?: Record<string, unknown>
): InferredModelCapabilities => {
  const trimmed = modelId.trim()
  const rule = trimmed
    ? MODEL_HEURISTIC_RULES.find((candidate) => candidate.match.test(trimmed))
    : undefined

  const limit = raw ? asRecord(raw.limit) : undefined

  const maxContext =
    (raw
      ? positiveInt(raw.context_length) ??
        positiveInt(raw.max_context_length) ??
        positiveInt(raw.context_window) ??
        positiveInt(limit?.context)
      : undefined) ??
    rule?.maxContext ??
    GLOBAL_FALLBACK_CAPABILITIES.maxContext

  const maxOutput =
    (raw
      ? positiveInt(raw.max_output_tokens) ??
        positiveInt(raw.max_completion_tokens) ??
        positiveInt(limit?.output)
      : undefined) ??
    rule?.maxOutput ??
    GLOBAL_FALLBACK_CAPABILITIES.maxOutput

  const inputTypes =
    (raw ? extractModalities(raw) : undefined) ??
    (rule ? [...rule.inputTypes] : undefined) ??
    [...GLOBAL_FALLBACK_CAPABILITIES.inputTypes]

  const reasoning =
    (raw ? extractReasoning(raw, dialect) : undefined) ??
    (rule
      ? rule.supportsReasoning
        ? defaultReasoningEffortsForDialect(dialect)
        : {}
      : { ...GLOBAL_FALLBACK_CAPABILITIES.reasoning })

  return {
    inputTypes,
    maxContext,
    maxOutput,
    reasoning,
  }
}
