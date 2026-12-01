import { describe, expect, it, vi } from 'vitest'
import type { AssistantMessage, AssistantMessageEvent } from '@earendil-works/pi-ai'
import {
  AnyDeepSeekAdapter,
  PROVIDER_ID,
  PROVIDER_MAX_RETRIES,
  PROVIDER_RETRY_POLICY,
  buildPiModel,
  classifyFailure,
  collectImages,
  opencodeSessionId,
  toPiContext,
  toStreamChunks,
  toTokenUsage,
  type AdapterDeps,
} from '../src/adapter.js'
import { ADVERTISED_MODEL_ID, HY4_FLASH_CAPS, OPENCODE_SESSION_FALLBACK, PROVIDER_ROUTES, type ProviderRoute } from '../src/presets.js'

/**
 * Look a route up by id, failing loudly when it is gone.
 *
 * ⚠️ Written as a helper rather than an index into `PROVIDER_ROUTES[1]` on purpose: an index
 * assertion silently starts testing a DIFFERENT route the day the array is reordered, and the
 * symptom would be a green test proving nothing.
 */
function routeById(id: string): ProviderRoute {
  const found = PROVIDER_ROUTES.find((candidate) => candidate.id === id)
  if (found === undefined) throw new Error(`no provider route "${id}" — the test would be vacuous`)
  return found
}
import { SupplyStatus, QuotaCooldown } from '../src/failover.js'
import type { ResolvedChannel } from '../src/channels.js'
import type { LedgerEntry } from '../src/usage-ledger.js'

/**
 * A `supply` accessor that reports "no group configured".
 *
 * Most tests exercise a plain channel selection, so they need the accessor to EXIST (it is a
 * required dep) without caring what it says. Group behaviour has its own tests in
 * `failover.test.ts`, `route.test.ts` and `supply-exhaustion.test.ts`.
 */
function noSupply(): { members: string[]; status: SupplyStatus } {
  return { members: [], status: new SupplyStatus() }
}

/** A cooldown map that has never been written to — the state most adapter tests run in. */
function noCooldown(): QuotaCooldown {
  return new QuotaCooldown()
}

/** A resolved channel with the fields the adapter reads. */
function channel(overrides: Partial<ResolvedChannel> = {}): ResolvedChannel {  return {
    id: 'go',
    label: 'OpenCode Go',
    api: 'openai-completions',
    baseURL: 'https://relay.example/v1',
    model: 'deepseek-v4.1-flash',
    credential: { kind: 'literal', value: 'sk-secret-value' },
    contextWindow: 1_000_000,
    maxTokens: 384_000,
    input: ['text'],
    warnings: [],
    ...overrides,
  }
}

/** A minimal pi-ai assistant message shell for terminal events. */
function message(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: 'assistant',
    content: [],
    api: 'openai-completions',
    provider: 'any-deepseek',
    model: 'deepseek-v4.1-flash',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: 'stop',
    timestamp: 0,
    ...overrides,
  }
}

/** Drive the chunk generator over a fixed event list and collect the result. */
async function drive(events: AssistantMessageEvent[]): Promise<{
  chunks: Awaited<ReturnType<typeof collect>>
  outcome: unknown
}> {
  let outcome: unknown
  const chunks = await collect(toStreamChunks(
    (async function* () { for (const event of events) yield event })(),
    (observed) => { outcome = observed },
  ))
  return { chunks, outcome }
}

async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = []
  for await (const item of iterable) out.push(item)
  return out
}

describe('buildPiModel', () => {
  // The reason this whole plugin exists: one advertised model, many upstream spellings.
  it('sends the channel\'s own model id, not the advertised one', () => {
    const model = buildPiModel(channel({ model: 'deepseek/deepseek-v4.1-flash' }))
    expect(model.id).toBe('deepseek/deepseek-v4.1-flash')
  })

  /**
   * 🔴 Owner directive 2026-12-01: 「不需要我额外配置，直接使用供应组里的 opencode go 即可」.
   *
   * A Go channel already holds the key and the endpoint; Hy4 Flash rides the SAME subscription.
   * So the route rewrites the model name at dispatch rather than asking for a second channel.
   *
   * ⚠️ This is the assertion that keeps "reuse the channel" from silently degrading into "the
   * picker says Hy4 but the wire says DeepSeek" — a control reporting a choice it never applies.
   */
  it('🔴 a route with a wireModel overrides the channel\'s own model id', () => {
    const hy = routeById('any-hy')
    const model = buildPiModel(channel({ model: ADVERTISED_MODEL_ID }), hy)
    expect(model.id).toBe('hy4-flash')
    expect(model.id).not.toBe(ADVERTISED_MODEL_ID)
  })

  it('🔴 a route with a wireModel also supplies ITS OWN capacities', () => {
    // Same channel, two routes, two different models ⇒ two different ceilings. Sizing Hy4 as
    // DeepSeek would cut a long request at the wrong limit (64k output vs 384k).
    const hy = routeById('any-hy')
    const asHy = buildPiModel(channel({ model: ADVERTISED_MODEL_ID }), hy)
    const asDeepSeek = buildPiModel(channel({ model: ADVERTISED_MODEL_ID }), routeById('any-deepseek'))
    expect(asHy.contextWindow).toBe(1_048_576)
    expect(asHy.maxTokens).toBe(65_536)
    expect(asDeepSeek.contextWindow).toBe(1_000_000)
    expect(asDeepSeek.maxTokens).toBe(384_000)
  })

  it('🔴 without a route the channel\'s own model and capacities still win (no regression)', () => {
    const model = buildPiModel(channel({ model: 'some-custom-model', contextWindow: 1234, maxTokens: 56 }))
    expect(model.id).toBe('some-custom-model')
    expect(model.contextWindow).toBe(1234)
    expect(model.maxTokens).toBe(56)
  })

  it('carries the endpoint and capacities so no catalog lookup is needed', () => {
    const model = buildPiModel(channel())
    expect(model.baseUrl).toBe('https://relay.example/v1')
    expect(model.contextWindow).toBe(1_000_000)
    expect(model.maxTokens).toBe(384_000)
  })

  it('🔴 is reasoning-capable even when the channel declares NO levels', () => {
    // 🔴 The old rule was "no declared levels ⇒ not a reasoning model", and it did not describe
    // the model — it described one channel's configuration. The consequence was measurable on a
    // real host: with no channel (first-run setup) the composer's thinking-strength control was
    // simply absent, because pi-ai drops `reasoningEffort` entirely for a model whose
    // `reasoning` is false (`openai-completions.js:623-725` gates every thinking branch on it).
    // Capability is the MODEL's, so a silent channel inherits the model's table.
    expect(buildPiModel(channel()).reasoning).toBe(true)
    // An empty map is silence (what `z.dict()` writes), not a negative declaration.
    expect(buildPiModel(channel({ reasoningEfforts: {} })).reasoning).toBe(true)
    // A channel that really does declare levels keeps exactly its own set.
    expect(buildPiModel(channel({ reasoningEfforts: { low: 'low' } })).reasoning).toBe(true)
    // …and one that declares nothing usable is the only case that turns the feature off.
    expect(buildPiModel(channel({ reasoningEfforts: { off: null } })).reasoning).toBe(false)
  })

  it('copies headers rather than sharing the array reference', () => {
    const headers = { 'x-test': '1' }
    const model = buildPiModel(channel({ headers }))
    expect(model.headers).toEqual(headers)
    expect(model.headers).not.toBe(headers)
  })
})

describe('toTokenUsage', () => {
  // Disjoint counters: the harness bills input + cacheRead + cacheWrite, so a mapping that
  // folded caches into input would double-count downstream.
  it('keeps the cache counters separate from input', () => {
    const usage = toTokenUsage({
      input: 100,
      output: 50,
      cacheRead: 400,
      cacheWrite: 25,
      reasoning: 7,
      totalTokens: 575,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    })
    expect(usage.inputTokens).toBe(100)
    expect(usage.cacheReadTokens).toBe(400)
    expect(usage.cacheWriteTokens).toBe(25)
    expect(usage.reasoningTokens).toBe(7)
    expect(usage.totalTokens).toBe(575)
  })

  it('omits reasoning when the provider did not report it', () => {
    const usage = toTokenUsage({
      input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    })
    expect('reasoningTokens' in usage).toBe(false)
  })
})

describe('toStreamChunks', () => {
  it('translates a text stream and reports usage', async () => {
    const { chunks, outcome } = await drive([
      { type: 'start', partial: message() },
      { type: 'text_start', contentIndex: 0, partial: message() },
      { type: 'text_delta', contentIndex: 0, delta: 'he', partial: message() },
      { type: 'text_delta', contentIndex: 0, delta: 'llo', partial: message() },
      { type: 'text_end', contentIndex: 0, content: 'hello', partial: message() },
      {
        type: 'done',
        reason: 'stop',
        message: message({ usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 12, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } }),
      },
    ])
    expect(chunks.map((chunk) => chunk.type)).toEqual([
      'block-start', 'text-delta', 'text-delta', 'block-end', 'usage', 'finish',
    ])
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: { kind: 'stop' } })
    expect(outcome).toMatchObject({ ok: true, usage: { inputTokens: 10, outputTokens: 2 } })
  })

  it('maps thinking blocks to reasoning blocks', async () => {
    const { chunks } = await drive([
      { type: 'thinking_start', contentIndex: 0, partial: message() },
      { type: 'thinking_delta', contentIndex: 0, delta: 'hm', partial: message() },
      { type: 'thinking_end', contentIndex: 0, content: 'hm', partial: message() },
      { type: 'done', reason: 'stop', message: message() },
    ])
    expect(chunks[0]).toEqual({ type: 'block-start', index: 0, blockType: 'reasoning' })
    expect(chunks[1]).toEqual({ type: 'reasoning-delta', index: 0, text: 'hm' })
    expect(chunks[2]).toMatchObject({ type: 'block-end', block: { type: 'reasoning', text: 'hm' } })
  })

  it('gives tool calls a real id and JSON arguments at block end', async () => {
    const { chunks } = await drive([
      { type: 'toolcall_start', contentIndex: 0, partial: message() },
      { type: 'toolcall_delta', contentIndex: 0, delta: '{"a":', partial: message() },
      {
        type: 'toolcall_end',
        contentIndex: 0,
        toolCall: { type: 'toolCall', id: 'call_1', name: 'read', arguments: { a: 1 } },
        partial: message(),
      },
      { type: 'done', reason: 'toolUse', message: message() },
    ])
    const end = chunks.find((chunk) => chunk.type === 'block-end')
    expect(end).toEqual({
      type: 'block-end',
      index: 0,
      block: { type: 'tool-call', id: 'call_1', name: 'read', arguments: '{"a":1}' },
    })
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: { kind: 'tool-calls' } })
  })

  it('maps a length stop to max-tokens', async () => {
    const { chunks } = await drive([{ type: 'done', reason: 'length', message: message() }])
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: { kind: 'max-tokens' } })
  })

  it('turns an error event into a terminal failure with a normalized code', async () => {
    const { chunks, outcome } = await drive([
      {
        type: 'error',
        reason: 'error',
        error: message({ stopReason: 'error', errorMessage: 'rate limit exceeded' }),
      },
    ])
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT' } } })
    expect(outcome).toMatchObject({ ok: false, code: 'RATE_LIMIT', usage: null })
  })

  it('marks an aborted stream as aborted rather than error', async () => {
    const { chunks } = await drive([
      { type: 'error', reason: 'aborted', error: message({ stopReason: 'aborted', errorMessage: 'stopped' }) },
    ])
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'aborted' } })
  })

  // A stream that closes without a terminal event is a protocol violation; the harness must see
  // a failure rather than a silently truncated reply.
  it('fails loudly when the source ends without a terminal event', async () => {
    const { chunks, outcome } = await drive([
      { type: 'text_start', contentIndex: 0, partial: message() },
    ])
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'error', failure: { code: 'STREAM_CLOSED' } } })
    expect(outcome).toMatchObject({ ok: false, code: 'STREAM_CLOSED' })
  })
})

describe('listModels — the provider catalog', () => {
  const adapterWith = (overrides: Partial<AdapterDeps> = {}): AnyDeepSeekAdapter => new AnyDeepSeekAdapter({
    channels: () => [channel()],
    current: () => 'go',
    supply: noSupply,
    cooldown: noCooldown(),
    resolveKey: async () => 'sk-test',
    record: async () => undefined,
    now: () => new Date(0),
    elapsed: () => 0,
    ...overrides,
  })

  /**
   * 🔴 **The catalog is validated per call, and `0.0.42` proved it the hard way.**
   *
   * `listModels(provider)` is asked about ONE provider, and the host rejects a response in which
   * any entry's `provider` differs from the one asked about (`dsh-llm/lib/index.js:2090`:
   * `model.provider !== provider → INVALID_CATALOG`). Returning "every route, the caller can sort
   * it out" therefore broke BOTH routes — the picker showed
   * 「加载失败：adapter returned invalid or duplicate model metadata」 and the container's default
   * model lost its catalog entirely.
   *
   * ⇒ The assertions below replay the host's own rule instead of a description of it. A test that
   * only counted entries would have passed against the broken build — this one cannot.
   */
  const assertHostCatalogRule = (asked: string, models: ReadonlyArray<{ provider: string; id: string }>): void => {
    const seen = new Set<string>()
    for (const model of models) {
      expect(model.provider, 'model.provider must equal the provider that was asked about').toBe(asked)
      expect(seen.has(model.id), 'model ids must be unique within one response').toBe(false)
      seen.add(model.id)
    }
  }

  it('🔴 answers a catalog question with ONLY that route\'s model', async () => {
    const adapter = adapterWith()
    for (const route of PROVIDER_ROUTES) {
      const models = await adapter.listModels(route.id)
      expect(models).toHaveLength(1)
      expect(models[0]).toMatchObject({ provider: route.id, id: route.model.id })
      assertHostCatalogRule(route.id, models)
    }
  })

  it('🔴 keeps the model visible when the channel has NO key', async () => {
    // This is the regression that made the provider look "not installed": the catalog came back
    // empty whenever no key resolved, so the model picker showed nothing even though the adapter
    // was registered. Credentials must not decide identity.
    const models = await adapterWith({ resolveKey: async () => undefined }).listModels(PROVIDER_ID)
    expect(models).toHaveLength(1)
    expect(models[0]?.id).toBe(ADVERTISED_MODEL_ID)
  })

  it('🔴 keeps the model visible when NO channel is configured at all', async () => {
    const models = await adapterWith({ channels: () => [], current: () => undefined }).listModels(PROVIDER_ID)
    expect(models).toHaveLength(1)
    // No channel ⇒ say so rather than inventing a relay name.
    expect(models[0]?.description).toContain('no channel')
  })

  it('names the selected channel when there is one', async () => {
    const models = await adapterWith().listModels(PROVIDER_ID)
    expect(models[0]?.description).toContain('OpenCode Go')
  })

  it('🔴 each route advertises ITS OWN model id, not the other route\'s', async () => {
    // Owner request 2026-12-01: 「我想给AnyDeepseek增加Hy4 flash这个模型」. If `listModels` answered
    // every route with the same model id, the picker would show two entries where one is a lie.
    const hy = await adapterWith().listModels('any-hy')
    expect(hy[0]?.id).toBe('deepseek-hy4-flash')
    expect(hy[0]?.id).not.toBe(ADVERTISED_MODEL_ID)
    // And the images capability travels with the route, not globally.
    expect(hy[0]?.inputModalities).toContain('image')
  })

  it('answers an unrecognised provider with an empty catalog instead of throwing', async () => {
    // The host only asks about routes we registered, but an empty list is the honest answer for one
    // we no longer serve — and it cannot trip `INVALID_CATALOG` the way a wrong-provider entry does.
    expect(await adapterWith().listModels('any-legacy')).toEqual([])
  })

  it('🔴 providerInfo names the ROUTE, so Any Hy is not labelled Any DeepSeek', async () => {
    // With one route this could be a constant; with two, returning the plugin's first name
    // unconditionally would show "Any DeepSeek" beside the Hy4 model in every provider selector.
    const adapter = adapterWith()
    expect(String(adapter.providerInfo('any-deepseek').name)).toBe('Any DeepSeek')
    expect(String(adapter.providerInfo('any-hy').name)).toBe('Any Hy')
    // An id we do not recognise (an old saved selection) still gets a non-empty name.
    expect(String(adapter.providerInfo('any-legacy').name)).toBe('Any DeepSeek')
  })
})

describe('resolveModel — reasoning metadata', () => {
  const adapterWith = (channels: ResolvedChannel[], current = 'go'): AnyDeepSeekAdapter => new AnyDeepSeekAdapter({
    channels: () => channels,
    current: () => current,
    supply: noSupply,
    cooldown: noCooldown(),
    resolveKey: async () => 'sk-test',
    record: async () => undefined,
    now: () => new Date(0),
    elapsed: () => 0,
  })

  it('reports the declared efforts in configuration order', async () => {
    const info = await adapterWith([channel({ reasoningEfforts: { low: 'low', high: 'high' } })])
      .resolveModel(PROVIDER_ID, ADVERTISED_MODEL_ID)
    expect(info.reasoning?.efforts.map((effort) => String(effort.id))).toEqual(['low', 'high'])
  })

  it('🔴 advertises the model\'s levels when the channel declares none', async () => {
    // Owner's report, verbatim: "右下角思考强度还是不能改". The levels were always the model's; only
    // a channel's silence made them disappear — most visibly during first-run setup, which is
    // exactly when the user goes looking for the control.
    const info = await adapterWith([channel()]).resolveModel(PROVIDER_ID, ADVERTISED_MODEL_ID)
    expect(info.reasoning?.efforts.map((effort) => String(effort.id)).sort())
      .toEqual(['high', 'low', 'max', 'medium'])
  })

  it('🔴 advertises the model\'s levels when the declared map is present but EMPTY', async () => {
    // An empty `z.dict()` value is silence, not a claim that the model cannot think.
    const info = await adapterWith([channel({ reasoningEfforts: {} })]).resolveModel(PROVIDER_ID, ADVERTISED_MODEL_ID)
    expect(info.reasoning?.efforts.length).toBe(4)
  })

  it('🔴 advertises the model\'s levels when NO channel is selected', async () => {
    // The catalog must not depend on runtime configuration (decision 26, same direction).
    const info = await adapterWith([], undefined).resolveModel(PROVIDER_ID, ADVERTISED_MODEL_ID)
    expect(info.reasoning?.efforts.length).toBe(4)
  })

  it('🔴 never sends `efforts: []` — the host treats that as malformed', async () => {
    // The one reachable empty state after the fallback exists: a channel that declares levels and
    // maps every one of them to null ("this relay supports none of them"). The host throws
    // `INVALID_MODEL_REASONING` for `efforts.length === 0` (`dsh-llm/lib/index.js:2144`), and the
    // whole model picker fails to load with "非法的 reasoning metadata".
    const info = await adapterWith([channel({ reasoningEfforts: { off: null, low: null } })])
      .resolveModel(PROVIDER_ID, ADVERTISED_MODEL_ID)
    expect(info.reasoning).toBeUndefined()
  })

  /**
   * 🔴 Owner request 2026-12-01: 「我们提供的模型默认的思考强度都是high」.
   *
   * The mechanism is the host's own default slot, not a rewritten request: the host computes
   * `const effective = requested ?? reasoning.defaultEffort` (`dsh-llm/lib/index.js:2198`), so
   * declaring `high` was enough and an explicit user choice still wins untouched.
   *
   * ⚠️ **These assertions are the only thing standing between "default high" and silent reverting
   * to the provider's own default.** Measured: with `defaultEffort` changed to `medium` the whole
   * suite stayed green before this block existed — the requirement had no judge at all.
   */
  it('🔴 every route declares `high` as its default effort', async () => {
    for (const route of PROVIDER_ROUTES) {
      const info = await adapterWith([channel()]).resolveModel(route.id, route.model.id)
      expect(info.reasoning?.defaultEffort, `route ${route.id} must default to high`).toBe('high')
    }
  })

  it('🔴 the default is a level the route actually offers', async () => {
    // The host REJECTS an unknown default outright (`INVALID_MODEL_REASONING`,
    // `dsh-llm/lib/index.js:2160`), which takes the whole route offline rather than degrading.
    // So a route whose table lacks its own default must not claim it — this pins the guard in
    // `resolveModel` that checks membership before emitting.
    for (const route of PROVIDER_ROUTES) {
      const info = await adapterWith([channel()]).resolveModel(route.id, route.model.id)
      const offered = (info.reasoning?.efforts ?? []).map((effort) => String(effort.id))
      expect(offered).toContain(info.reasoning?.defaultEffort)
    }
  })
})

describe('resolveModel — the Hy4 route', () => {
  const adapterWith = (channels: ResolvedChannel[], current = 'hy'): AnyDeepSeekAdapter => new AnyDeepSeekAdapter({
    channels: () => channels,
    current: () => current,
    supply: noSupply,
    cooldown: noCooldown(),
    resolveKey: async () => 'sk-test',
    record: async () => undefined,
    now: () => new Date(0),
    elapsed: () => 0,
  })

  const hyChannel = (overrides: Partial<ResolvedChannel> = {}): ResolvedChannel =>
    channel({ id: 'hy', label: 'OpenCode Go · Hy4 Flash', model: 'hy4-flash', ...overrides })

  it('🔴 offers ONLY the two levels the upstream advertises (none/high)', async () => {
    // Measured: `capabilities.reasoning.effort` for `hy4-flash` is exactly `["none","high"]`
    // (`docs/hy4-flash-model-facts.md`). Inheriting DeepSeek's table here would put `low` and
    // `medium` in the picker and every one of them would be refused upstream — a control that
    // reports a choice it cannot apply.
    const info = await adapterWith([hyChannel()]).resolveModel('any-hy', 'deepseek-hy4-flash')
    expect(info.reasoning?.efforts.map((effort) => String(effort.id)).sort()).toEqual(['high', 'off'])
  })

  it('🔴 maps the `off` level to the wire spelling `none`, not to null', async () => {
    // `null` would mean "explicitly unsupported" and drop the level from the picker; this relay
    // genuinely accepts "no thinking". The two spellings are one payload apart and the difference
    // is invisible until someone asks for "no thinking" and cannot.
    expect(HY4_FLASH_CAPS.reasoningEfforts.off).toBe('none')
    expect(HY4_FLASH_CAPS.reasoningEfforts.high).toBe('high')
  })

  it('reports Hy4\'s own capacities rather than DeepSeek\'s', async () => {
    const info = await adapterWith([hyChannel()]).resolveModel('any-hy', 'deepseek-hy4-flash')
    expect(info.name).toBe('Hy4 Flash')
    // ⚠️ Precedence is channel-first, deliberately: a channel that declares its own capacities is
    // describing the endpoint it actually talks to, which beats any table we ship. So this asserts
    // the channel's value wins — not that the route constant is ignored.
    expect(info.context.contextWindow).toBe(1_000_000)
    expect(info.defaultMaxTokens).toBe(384_000)
  })

  it('🔴 falls back to the ROUTE\'s capacities when no channel is eligible', async () => {
    // This is the half that proves the route table is wired to something. With no Hy4 channel
    // configured, the picker still has to describe what `Any Hy` can do — and it must not answer
    // with DeepSeek's numbers, or the composer would size a Hy4 request as if it were DeepSeek.
    const info = await adapterWith([]).resolveModel('any-hy', 'deepseek-hy4-flash')
    expect(info.context.contextWindow).toBe(1_048_576)
    expect(info.defaultMaxTokens).toBe(65_536)
    expect(info.inputModalities).toContain('image')
  })
})

describe('resolveModel — input modalities', () => {
  const adapterWith = (channels: ResolvedChannel[], current: string | undefined = 'go'): AnyDeepSeekAdapter => new AnyDeepSeekAdapter({
    channels: () => channels,
    current: () => current,
    supply: noSupply,
    cooldown: noCooldown(),
    resolveKey: async () => 'sk-test',
    record: async () => undefined,
    now: () => new Date(0),
    elapsed: () => 0,
  })

  it('🔴 declares image input, with and without a channel', async () => {
    // 🔴 The host only keeps an image in a request when this says the model accepts one:
    // `if (modelInfo.inputModalities !== undefined && !…includes('image') && …) {
    //    projectedMessages = projectImagesForTextModel(…) }` (`dsh-llm/lib/index.js:2337`).
    // Absent means UNKNOWN, and the old code never sent it — so a user's screenshot was replaced
    // by a text placeholder before this plugin was ever called.
    for (const adapter of [adapterWith([channel()]), adapterWith([], undefined)]) {
      const info = await adapter.resolveModel(PROVIDER_ID, ADVERTISED_MODEL_ID)
      expect([...(info.inputModalities ?? [])]).toEqual(['text', 'image'])
    }
  })

  it('is declared by the catalog too — the picker and dispatch must agree', async () => {
    const models = await adapterWith([channel()]).listModels(PROVIDER_ID)
    expect([...(models[0]?.inputModalities ?? [])]).toEqual(['text', 'image'])
  })
})

describe('classifyFailure', () => {
  it('recognizes the failure classes the harness routes on', () => {
    expect(classifyFailure(message({ stopReason: 'aborted' }))).toBe('ABORTED')
    expect(classifyFailure(message({ errorMessage: 'This model\'s maximum context length is 200000' })))
      .toBe('CONTEXT_WINDOW_EXCEEDED')
    expect(classifyFailure(message({ errorMessage: 'rate limit reached for requests' }))).toBe('RATE_LIMIT')
    expect(classifyFailure(message({ errorMessage: 'insufficient balance' }))).toBe('QUOTA')
    expect(classifyFailure(message({ errorMessage: '401 Unauthorized' }))).toBe('AUTH')
  })

  /**
   * 🔴 A subscription cap delivered as HTTP 429 — owner report 2026-11-22.
   *
   * The body is copied VERBATIM from the owner's screenshot:
   *   `{"type":"GoUsageLimitError","message":"OpenCode Go usage limit reached (weekly, resets in
   *    1d 8h). To keep going now, turn on Extra Usage or upgrade to Go Plus at …"}`
   *
   * It reads like a rate limit (429, and the word 「limit」 appears), so it used to classify as
   * `RATE_LIMIT` — the ONE code this route asks the harness to retry 100 times. The screenshot shows
   * the consequence: 「正在重试模型请求 (9/100) · 重试延迟 9329 毫秒」, grinding through a quota that
   * will not return for a day and eight hours.
   *
   * Owner's ruling: 「这种视为没有余额 无法重试恢复的」.
   */
  const REAL_GO_USAGE_LIMIT =
    '429: {"type":"GoUsageLimitError","message":"OpenCode Go usage limit reached (weekly, resets in 1d 8h). '
    + 'To keep going now, turn on Extra Usage or upgrade to Go Plus at '
    + 'https://opencode.ai/console/wrk_01KQXPQ17F9TBRCNK78XQ58X74/go."}'

  it('🔴 an OpenCode Go subscription cap is QUOTA, not RATE_LIMIT', () => {
    // One reclassification, four consequences — all of them the ones the owner asked for:
    //  1. the retry layer stops retrying it (`QUOTA` is not in `retryableCodes`);
    //  2. the supply group fails over to the next member;
    //  3. the group skips this member for 30 minutes;
    //  4. the balance row reads 「余额不足（实测被拒）」 instead of a transient blip.
    expect(classifyFailure(message({ stopReason: 'error', errorMessage: REAL_GO_USAGE_LIMIT }))).toBe('QUOTA')
  })

  it('🔴 …and an ORDINARY 429 burst limit stays RATE_LIMIT', () => {
    // The mirror image, and the reason the rule is a positive keyword rather than "contains 429".
    // A burst limit recovers in seconds and IS worth retrying; classifying it as QUOTA would make
    // the group skip a perfectly good relay for half an hour and fail over on every burst.
    expect(classifyFailure(message({ errorMessage: '429 Too Many Requests: rate limit exceeded' })))
      .toBe('RATE_LIMIT')
    expect(classifyFailure(message({ errorMessage: '429: rate limit reached for gpt-4 on requests per min' })))
      .toBe('RATE_LIMIT')
  })

  /**
   * 🔴 The upstream failure that cost real conversations (S142 report, 2026-11-10).
   *
   * A relay answered with a Go HTTP timeout — `context deadline exceeded (Client.Timeout exceeded
   * while awaiting headers)` — and the old cross-word rule matched `context` + `exceed`. The
   * harness reads `CONTEXT_WINDOW_EXCEEDED` as proof of a REAL overflow and answers with the
   * destructive path: `compactIfNeeded(…, 'context-overflow')` compacts the whole range with
   * retain=0 and skips the threshold. Measured on a live session: three compactions in one turn at
   * ~119509 / 44509 / 128590 tokens against an 800000 threshold and a 1M window.
   *
   * The string is copied VERBATIM from the log (S142's transcript, seq 16318/16392/16694). A
   * self-authored sample would prove nothing: the defect lives in how the upstream phrased it.
   */
  const REAL_503_BILLING_TIMEOUT =
    '503: {"code":"workspace_billing_scope_unavailable","message":"[code=workspace_billing_scope_unavailable] ' +
    'resolve Billing Scope: Get \\"http://amr-api.nexu.svc.cluster.local/api/internal/billing/scope/xr2zlevr572r5bpi2upiqbxu\\": ' +
    'context deadline exceeded (Client.Timeout exceeded while awaiting headers)","type":"workspace_billing_scope_unavailable"}'

  it('🔴 a 503 with "context deadline exceeded" is NOT a context overflow', () => {
    expect(classifyFailure(message({ stopReason: 'error', errorMessage: REAL_503_BILLING_TIMEOUT })))
      .not.toBe('CONTEXT_WINDOW_EXCEEDED')
    // Still an error the harness can retry — `SERVER`, not something terminal.
    expect(classifyFailure(message({ stopReason: 'error', errorMessage: REAL_503_BILLING_TIMEOUT })))
      .toBe('SERVER')
  })

  it('🔴 timeouts and deadline wording stay out of the overflow class', () => {
    // Same hazard, other spellings. Every one of these contains "context" or "exceed" alone.
    for (const text of [
      'context deadline exceeded',
      'etimedout: connect ETIMEDOUT',
      'Client.Timeout exceeded while awaiting headers',
      'request timed out after 60000ms',
      '504 Gateway Timeout',
      '500 Internal Server Error',
    ]) {
      expect(classifyFailure(message({ stopReason: 'error', errorMessage: text })), text)
        .not.toBe('CONTEXT_WINDOW_EXCEEDED')
    }
  })

  it('still reports a REAL overflow as overflow — the positive control', () => {
    // Without this, "never returns CONTEXT_WINDOW_EXCEEDED" would pass while the plugin had simply
    // stopped reporting the one condition the harness cannot recover from any other way.
    for (const text of [
      "This model's maximum context length is 200000 tokens",
      'context_length_exceeded',
      'This model\'s context window exceeded: 1048576 tokens',
      'prompt is too long for this model',
    ]) {
      expect(classifyFailure(message({ stopReason: 'error', errorMessage: text })), text)
        .toBe('CONTEXT_WINDOW_EXCEEDED')
    }
  })

  it('falls back to SERVER for an unrecognized message', () => {
    expect(classifyFailure(message({ errorMessage: 'something odd happened' }))).toBe('SERVER')
    expect(classifyFailure(message())).toBe('SERVER')
  })
})

describe('providerRetryPolicy — the retry budget the harness captures at registration', () => {
  const adapter = (): AnyDeepSeekAdapter => new AnyDeepSeekAdapter({
    channels: () => [channel()],
    current: () => 'go',
    supply: noSupply,
    cooldown: noCooldown(),
    resolveKey: async () => 'sk-test',
    record: async () => undefined,
    now: () => new Date(0),
    elapsed: () => 0,
  })

  it('🔴 the route asks for 100 retries', () => {
    // 🔴 Without the override the host substitutes its own default of 5
    // (`dsh-llm/lib/index.js:1876` → `resolveRetryPolicy(undefined, …)`, whose
    // `DEFAULT_MAX_RETRIES = 5`). Nothing errors: requests simply stop retrying sooner. Pinned as
    // an EXACT number on both the constant and the adapter's answer, so neither can drift alone.
    expect(PROVIDER_MAX_RETRIES).toBe(100)
    const policy = adapter().providerRetryPolicy(PROVIDER_ID)
    expect(policy.mode).toBe('normal')
    expect(policy.mode === 'normal' ? policy.maxRetries : null).toBe(100)
  })

  it('🔴 the backoff fields are FLAT on the resolved policy, not nested under `backoff`', () => {
    // The host's INPUT config nests them; its RESOLVED shape does not
    // (`ResolvedNormalRetryPolicy extends ResolvedRetryBackoff`,
    // `dsh-llm/lib/types/retry-policy.d.ts:46-50`). Sending the nested form typechecks nowhere and,
    // in a JS build, would leave the host reading `undefined` and silently using defaults.
    const policy = adapter().providerRetryPolicy(PROVIDER_ID) as unknown as Record<string, unknown>
    expect(policy.initialDelayMs).toBe(500)
    expect(policy.maxDelayMs).toBe(10_000)
    expect(policy.jitterRatio).toBe(0.1)
    expect(policy.backoff).toBeUndefined()
  })

  it('🔴 raising the budget does NOT widen which failures are retried', () => {
    // The whole point of 0.0.32 is that CONTEXT_WINDOW_EXCEEDED must never drive the destructive
    // recovery path. If this list ever gained it (or AUTH / QUOTA), the retry plugin would re-run
    // requests that cannot succeed — and for overflow specifically, would invite the compaction.
    const policy = adapter().providerRetryPolicy(PROVIDER_ID)
    const codes = policy.mode === 'normal' ? [...policy.retryableCodes] : []
    expect(codes.sort()).toEqual(['EMPTY_RESPONSE', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT'])
    for (const forbidden of ['CONTEXT_WINDOW_EXCEEDED', 'AUTH', 'QUOTA', 'INVALID_CREDENTIAL', 'INVALID_REQUEST']) {
      expect(codes, forbidden).not.toContain(forbidden)
    }
    // And the mode stayed `normal`: `always` would retry until success/cancel, i.e. forever on a
    // key that will never work.
    expect(policy.mode).toBe('normal')
  })

  it('the policy is frozen — a mutable one would let later code rewrite a captured value', () => {
    // The host captures this object once at registration (`prepareRoutes`), so mutating it after
    // the fact would change behaviour without any registration event to observe.
    expect(Object.isFrozen(PROVIDER_RETRY_POLICY)).toBe(true)
    expect(Object.isFrozen(PROVIDER_RETRY_POLICY.retryableCodes)).toBe(true)
  })
})

describe('AdapterDeps contract', () => {
  // The ledger writer must never be able to fail a model call; this pins the shape the adapter
  // relies on so a future refactor cannot make `record` throwable-by-type.
  it('types `record` as returning a promise that the adapter awaits but does not inspect', () => {
    const deps: AdapterDeps = {
      channels: () => [channel()],
      current: () => 'go',
      supply: noSupply,
      cooldown: noCooldown(),
      resolveKey: async () => 'sk-test',
      record: async (entry: LedgerEntry) => { void entry },
      now: () => new Date(),
      elapsed: () => 0,
    }
    expect(typeof deps.record).toBe('function')
  })
})

describe('image input', () => {
  // 🔴 The defect these pin: `input` declared text-only AND the converter dropped image blocks
  // outright, so a user's screenshot reached the plugin and the model answered as though the
  // message had been text only. Two independent halves must hold — the declaration, and a
  // delivery path that turns an attachment id into bytes.

  /** A harness user message carrying one image block. */
  function imageRequest(): unknown {
    return {
      provider: PROVIDER_ID,
      model: ADVERTISED_MODEL_ID,
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: 'look at this' },
          {
            type: 'image',
            attachment: { attachmentId: 'att-1', mediaType: 'image/png', bytes: 10, width: 4, height: 4, name: 'shot.png' },
          },
        ],
      }],
    }
  }

  it('🔴 maps a resolved image to pi-ai image content (base64 + mime)', () => {
    const images = new Map([['att-1', { data: 'QUJD', mediaType: 'image/png' }]])
    const context = toPiContext(imageRequest() as never, images)
    const user = context.messages[0] as unknown as { content: Array<Record<string, unknown>> }
    expect(user.content).toContainEqual({ type: 'image', data: 'QUJD', mimeType: 'image/png' })
    expect(user.content).toContainEqual({ type: 'text', text: 'look at this' })
  })

  it('🔴 substitutes a VISIBLE placeholder when the bytes could not be read', () => {
    // Not silence: the model must be able to say "I was sent an image I could not read" instead
    // of answering a question about something it never knew existed.
    const context = toPiContext(imageRequest() as never, new Map())
    const user = context.messages[0] as unknown as { content: Array<Record<string, unknown>> }
    expect(user.content.some((block) => block.type === 'image')).toBe(false)
    const text = user.content.map((block) => String(block.text ?? '')).join(' ')
    expect(text).toContain('could not read its bytes')
  })

  it('collects bytes for every image through the attachment seam', async () => {
    const readImage = vi.fn(async () => ({ data: 'QUJD', mediaType: 'image/png' }))
    const images = await collectImages(imageRequest() as never, readImage)
    // 🔴 The WHOLE reference is handed over, not `(id, mediaType)`. The store's
    // `readImageRequest` takes an `ImageAttachmentRef`, and a reduced one is not a valid input —
    // its rejection reads downstream as "this image could not be read", i.e. a model that cannot
    // see images. That was the first version of this code and it took a real screenshot to find.
    expect(readImage).toHaveBeenCalledWith({
      attachmentId: 'att-1',
      mediaType: 'image/png',
      bytes: 10,
      width: 4,
      height: 4,
      name: 'shot.png',
    })
    expect(images.get('att-1')).toEqual({ data: 'QUJD', mediaType: 'image/png' })
  })

  it('🔴 a failed image read does not fail the request', async () => {
    // A broken store must degrade the message to text, never turn a conversation into an error.
    const readImage = vi.fn(async () => { throw new Error('store offline') })
    const images = await collectImages(imageRequest() as never, readImage)
    expect(images.size).toBe(0)
  })

  it('does nothing when the composition has no attachment service', async () => {
    const images = await collectImages(imageRequest() as never, undefined)
    expect(images.size).toBe(0)
  })

  // ── The TOOL half: `read_image` results ───────────────────────────────────────────────────────
  //
  // 🔴 The defect these pin (owner report 2026-10-29, located by S142): every image test above
  // covers role `user`, and NOT ONE covered role `tool`. The tool branch called `textBlocks()`,
  // which kept only `type === 'text'` — so the image half of a `read_image` result was dropped
  // while its text envelope ("image/jpeg image, 1280x2774 px, 137505 bytes") sailed through.
  //
  // Why this is NOT the same bug as the user-image one: a user's attached screenshot went through
  // `userContent()` and worked. That is why "发图能看到" was verified true by the owner while
  // `read_image` results still arrived image-less. Two paths, one fixed.
  //
  // Why the code was wrong rather than the protocol: pi-ai's own `ToolResultMessage.content` is
  // typed `(TextContent | ImageContent)[]` (dist/types.d.ts:430), and the host's own pi-ai adapter
  // feeds tool messages through the SAME image converter as user messages
  // (dsh-llm-pi-ai/lib/index.js:1410 → `toolResultOf(…, userContent(…))`). The capability was
  // always there; only our delivery skipped it.

  /** A harness TOOL message carrying one read_image result: a text envelope plus the image. */
  function toolImageRequest(): unknown {
    return {
      provider: PROVIDER_ID,
      model: ADVERTISED_MODEL_ID,
      messages: [{
        role: 'tool',
        toolCallId: 'call_img_1',
        content: [
          { type: 'text', text: 'image/png image, 4x4 px, 10 bytes' },
          {
            type: 'image',
            attachment: { attachmentId: 'att-tool-1', mediaType: 'image/png', bytes: 10, width: 4, height: 4, name: 'shot.png' },
          },
        ],
      }],
    }
  }

  it('🔴 delivers the image half of a tool result (read_image), not just its text envelope', () => {
    const images = new Map([['att-tool-1', { data: 'QUJD', mediaType: 'image/png' }]])
    const context = toPiContext(toolImageRequest() as never, images)
    const tool = context.messages[0] as unknown as { role: string; content: Array<Record<string, unknown>> }
    expect(tool.role).toBe('toolResult')
    // The envelope must still be there — this is a replacement of the lossy helper, not of text.
    expect(tool.content).toContainEqual({ type: 'text', text: 'image/png image, 4x4 px, 10 bytes' })
    // 🔴 The assertion that was missing: the bytes must actually reach the wire.
    expect(tool.content).toContainEqual({ type: 'image', data: 'QUJD', mimeType: 'image/png' })
  })

  it('🔴 a tool image whose bytes could not be read becomes a visible placeholder, not silence', () => {
    const context = toPiContext(toolImageRequest() as never, new Map())
    const tool = context.messages[0] as unknown as { content: Array<Record<string, unknown>> }
    expect(tool.content.some((block) => block.type === 'image')).toBe(false)
    const text = tool.content.map((block) => String(block.text ?? '')).join(' ')
    expect(text).toContain('could not read its bytes')
  })

  it('collects bytes for an image inside a tool result too', async () => {
    // `collectImages` already walked every message including tool ones — that half was never
    // broken. Pinned so a future "optimisation" that skips tool messages cannot pass silently
    // while the adapter goes back to paying IO for bytes nobody delivers.
    const readImage = vi.fn(async () => ({ data: 'QUJD', mediaType: 'image/png' }))
    const images = await collectImages(toolImageRequest() as never, readImage)
    expect(images.get('att-tool-1')).toEqual({ data: 'QUJD', mediaType: 'image/png' })
  })
})

describe('opencode session header', () => {
  it('🔴 derives a stable, non-empty id from the harness session', () => {
    // 🔴 This plugin's job, not the harness's: `/zen/go` is one relay's private requirement, so
    // nothing upstream will ever stamp it for us.
    const a = opencodeSessionId('session-abc')
    expect(opencodeSessionId('session-abc')).toBe(a)
    expect(a).not.toBe('')
    // Opaque rather than echoing the harness's own id to a third party.
    expect(a).not.toBe('session-abc')
    // Different conversations get different keys, which is what the header is FOR.
    expect(opencodeSessionId('session-xyz')).not.toBe(a)
  })

  it('🔴 ALWAYS returns a value — a missing session must not mean a missing header', () => {
    // Measured failure: reading `options.sessionId` and sending nothing when absent produced 400
    // `MissingSessionID` — the exact error the header exists to prevent. A constant is a worse
    // affinity key than a real per-session id and far better than none.
    expect(opencodeSessionId(undefined)).toBe(OPENCODE_SESSION_FALLBACK)
    expect(opencodeSessionId('')).toBe(OPENCODE_SESSION_FALLBACK)
    expect(opencodeSessionId('   ')).toBe(OPENCODE_SESSION_FALLBACK)
  })
})

describe('thinking level passthrough', () => {
  it('🔴 the model carries a thinking map, minus levels the relay does not support', () => {
    // The map is what gives a selected level a wire spelling; without it a level is a name with
    // nothing to send.
    const model = buildPiModel(channel({ reasoningEfforts: { low: 'low', high: 'high' } }))
    expect(model.thinkingLevelMap).toEqual({ low: 'low', high: 'high' })

    // A level mapped to null means "explicitly unsupported" and must NOT be advertised.
    const filtered = buildPiModel(channel({ reasoningEfforts: { low: 'low', off: null } }))
    expect(filtered.thinkingLevelMap).toEqual({ low: 'low' })
  })
})
