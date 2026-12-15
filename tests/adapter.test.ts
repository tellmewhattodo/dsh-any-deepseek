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
   * 🔴 **This replaced a pair of assertions that pinned the `wireModel` rewrite** (Any Hy rode a Go
   * channel and swapped the model name at dispatch). That route was removed on owner instruction
   * 2026-12-12, and the rewrite mechanism went with it — a mechanism with no users is dead code
   * that invites the next route to reuse it without the reasoning.
   *
   * The judgement is re-aimed rather than deleted: what matters now is that **a route can no longer
   * change the wire model**, so the channel's own spelling always wins.
   */
  it('🔴 no route can rewrite the wire model — the channel spelling always wins', () => {
    const only = routeById('any-deepseek')
    const model = buildPiModel(channel({ model: ADVERTISED_MODEL_ID }), only)
    // Passing the route is now a no-op for the id: the channel's stored spelling goes out.
    expect(model.id).toBe(ADVERTISED_MODEL_ID)
  })

  it('🔴 capacities still follow the ROUTE when it supplies its own model facts', () => {
    // Kept from the removed pair because the underlying rule survived the feature: a route answers
    // for its OWN model, so its numbers are what the composer sizes a request with.
    const only = routeById('any-deepseek')
    const sized = buildPiModel(channel({ model: ADVERTISED_MODEL_ID }), only)
    expect(sized.contextWindow).toBe(only.caps.contextWindow)
    expect(sized.maxTokens).toBe(only.caps.maxTokens)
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
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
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
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'tool-calls' } })
  })

  it('maps a length stop to max-tokens', async () => {
    const { chunks } = await drive([{ type: 'done', reason: 'length', message: message() }])
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'max-tokens' } })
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

  it('🔴 a removed route answers an EMPTY catalog, not a stale one', async () => {
    // Owner removed Any Hy on 2026-12-12. The host may still ask about it while an old saved
    // selection names it, so the answer matters: an empty list is honest and harmless, while a
    // lingering entry would keep offering a model the code no longer serves.
    expect(await adapterWith().listModels('any-hy')).toEqual([])
  })

  it('answers an unrecognised provider with an empty catalog instead of throwing', async () => {
    // The host only asks about routes we registered, but an empty list is the honest answer for one
    // we no longer serve — and it cannot trip `INVALID_CATALOG` the way a wrong-provider entry does.
    expect(await adapterWith().listModels('any-legacy')).toEqual([])
  })

  it('🔴 providerInfo names the ROUTE, including a route that no longer exists', async () => {
    // With two routes, returning the plugin name unconditionally made Hy4 show up labelled
    // "Any DeepSeek". That route is gone, but the reasoning survives: an unknown id must still get
    // a NAME rather than an empty string, because it is what a stale selection renders beside.
    const adapter = adapterWith()
    expect(String(adapter.providerInfo('any-deepseek').name)).toBe('Any DeepSeek')
    // An id we do not recognise (an old saved selection, incl. the removed route).
    expect(String(adapter.providerInfo('any-legacy').name)).toBe('Any DeepSeek')
    expect(String(adapter.providerInfo('any-hy').name)).toBe('Any DeepSeek')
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

/**
 * 🔴 Replaces `resolveModel — the Hy4 route`, which pinned Hy4's own capability tables and its
 * `off → none` wire spelling. Owner removed the route on 2026-12-12, so those numbers describe a
 * model this plugin no longer serves.
 *
 * The judgements are re-aimed at the REMOVAL, which is the thing that can silently go wrong: a
 * leftover capability table or a route that still resolves would put the model back in the picker.
 */
describe('resolveModel — a removed route', () => {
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

  it('🔴 resolving a removed route names the CURRENT model, never the removed one', async () => {
    // `resolveModel` ECHOES the requested model id back (`id: model`) — deliberate, so a saved
    // selection of any spelling keeps resolving instead of failing. So the id is NOT the observable.
    //
    // 🔴 The observable is the NAME, which comes from the ROUTE table: an unknown provider falls
    // back to the first route, so a stale `any-hy` selection must describe itself as the model the
    // plugin actually serves now. That is what keeps the picker honest after a removal.
    const info = await adapterWith([channel()]).resolveModel('any-hy', 'deepseek-hy4-flash')
    expect(info.name).toBe('DeepSeek V4.1 Flash')
    expect(info.name).not.toBe('Hy4 Flash')
  })

  it('🔴 the removed route no longer contributes capacities', async () => {
    // Hy4's numbers (1.048M context / 64k output) must be gone from the adapter entirely: if a
    // stale selection still got them, a request would be sized for a model nothing serves.
    const info = await adapterWith([channel()]).resolveModel('any-hy', 'deepseek-hy4-flash')
    expect(info.context.contextWindow).not.toBe(1_048_576)
    expect(info.defaultMaxTokens).not.toBe(65_536)
  })

  it('🔴 every registered route still offers its own declared default level', async () => {
    // Carried over from the removed block's spirit: a route must never advertise a thinking level
    // the upstream refuses, and its default must exist in its own table.
    for (const route of PROVIDER_ROUTES) {
      const info = await adapterWith([channel()]).resolveModel(route.id, route.model.id)
      const offered = (info.reasoning?.efforts ?? []).map((effort) => String(effort.id))
      expect(offered.length, `${route.id} offers no levels`).toBeGreaterThan(0)
      expect(offered).toContain(info.reasoning?.defaultEffort)
    }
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

describe('reasoning replay on the wire', () => {
  // DeepSeek's API requires history `reasoning_content` when the request carries tools, and
  // ignores it otherwise. pi-ai only emits it when the thinking block carries a field signature
  // AND the assistant message names the model that produced it — both were missing here.
  const piModel = () => buildPiModel(channel({ api: 'openai-completions' }), routeById('any-deepseek'))

  const assistantTurn = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    role: 'assistant',
    content: [
      { type: 'reasoning', text: 'THINK-ONE' },
      { type: 'text', text: 'answer' },
    ],
    source: { kind: 'model', provider: PROVIDER_ID, model: ADVERTISED_MODEL_ID },
    ...overrides,
  })

  const request = (tools: unknown[], message: Record<string, unknown> = assistantTurn()): Record<string, unknown> => ({
    provider: PROVIDER_ID,
    model: ADVERTISED_MODEL_ID,
    messages: [message],
    tools,
  })

  const tool = { name: 'grep', description: 'search', parameters: {} }

  it('🔴 attaches the field signature and the emitting model identity when tools are present', () => {
    const context = toPiContext(request([tool]) as never, undefined, piModel())
    const assistant = context.messages[0] as unknown as {
      api: string
      model: string
      content: Array<Record<string, unknown>>
    }
    expect(assistant.api).toBe('openai-completions')
    expect(assistant.model).toBe(piModel().id)
    expect(assistant.content[0]).toMatchObject({ type: 'thinking', thinkingSignature: 'reasoning_content' })
  })

  it('does NOT attach a signature without tools (the API ignores reasoning_content there)', () => {
    const context = toPiContext(request([]) as never, undefined, piModel())
    const assistant = context.messages[0] as unknown as { content: Array<Record<string, unknown>> }
    expect(assistant.content[0]).toEqual({ type: 'thinking', thinking: 'THINK-ONE' })
  })

  it('prefers the signature recorded in replayState over the field-name fallback', () => {
    const recorded = assistantTurn({
      source: {
        kind: 'model',
        provider: PROVIDER_ID,
        model: ADVERTISED_MODEL_ID,
        replayState: {
          response: { api: 'openai-completions', provider: PROVIDER_ID, model: 'x' },
          blocks: [{ type: 'reasoning', thinkingSignature: 'recorded-sig' }, { type: 'text' }],
        },
      },
    })
    const context = toPiContext(request([tool], recorded) as never, undefined, piModel())
    const assistant = context.messages[0] as unknown as { content: Array<Record<string, unknown>> }
    expect(assistant.content[0]).toMatchObject({ thinkingSignature: 'recorded-sig' })
  })

  it('🔴 a message from another provider keeps no replay signature (same-model check)', () => {
    const foreign = assistantTurn({ source: { kind: 'model', provider: 'other-provider', model: 'm' } })
    const context = toPiContext(request([tool], foreign) as never, undefined, piModel())
    const assistant = context.messages[0] as unknown as { provider: string; content: Array<Record<string, unknown>> }
    expect(assistant.provider).toBe('other-provider')
    expect(assistant.content[0]).toEqual({ type: 'thinking', thinking: 'THINK-ONE' })
  })

  it('🔴 the wire body actually carries the reasoning text back', async () => {
    const { convertMessages } = await import('@earendil-works/pi-ai/api/openai-completions')
    const model = piModel()
    const context = toPiContext(request([tool]) as never, undefined, model)
    const wire = convertMessages(
      model,
      { messages: context.messages, tools: [] } as never,
      { ...model.compat, requiresReasoningContentOnAssistantMessages: true },
      {},
    ) as Array<Record<string, unknown>>
    const assistant = wire.find((item) => item.role === 'assistant')
    expect(assistant?.reasoning_content).toBe('THINK-ONE')
  })

  it('🔴 toStreamChunks records per-block replay metadata and the emitting api on finish', async () => {
    const { chunks } = await drive([
      { type: 'thinking_start', contentIndex: 0, partial: message() },
      {
        type: 'thinking_end', contentIndex: 0, content: 'hm',
        partial: message({ content: [{ type: 'thinking', thinking: 'hm', thinkingSignature: 'reasoning_content' }] }),
      },
      { type: 'text_start', contentIndex: 1, partial: message() },
      { type: 'text_end', contentIndex: 1, content: 'hi', partial: message() },
      { type: 'done', reason: 'stop', message: message({ content: [
        { type: 'thinking', thinking: 'hm', thinkingSignature: 'reasoning_content' },
        { type: 'text', text: 'hi' },
      ] }) },
    ])
    const finish = chunks.at(-1) as { replayState?: { response?: { api?: string }; blocks?: unknown[] } }
    expect(finish.replayState?.blocks).toEqual([
      { type: 'reasoning', thinkingSignature: 'reasoning_content' },
      { type: 'text' },
    ])
    expect(finish.replayState?.response?.api).toBe('openai-completions')
  })

  it('🔴 round-trips through the host assembler into a replayed wire body', async () => {
    // The previous test stops at our own chunk list. This one runs the host's own
    // BlockAssembler over that list, then our toPiContext over the assembled message, then
    // pi-ai's convertMessages: the exact path a second request takes.
    const { BlockAssembler } = await import('@deepseek-ai/dsh-llm')
    const { chunks } = await drive([
      { type: 'thinking_start', contentIndex: 0, partial: message() },
      {
        type: 'thinking_end', contentIndex: 0, content: 'THINK-ONE',
        partial: message({ content: [{ type: 'thinking', thinking: 'THINK-ONE', thinkingSignature: 'reasoning_content' }] }),
      },
      { type: 'toolcall_start', contentIndex: 1, partial: message() },
      {
        type: 'toolcall_end', contentIndex: 1, content: '',
        toolCall: { type: 'toolCall', id: 'call_1', name: 'grep', arguments: { pattern: 'x' } },
        partial: message(),
      },
      { type: 'done', reason: 'toolUse', message: message() },
    ])
    const assembler = new BlockAssembler()
    for (const chunk of chunks) assembler.push(chunk as never)
    const durable = assembler.message({ provider: PROVIDER_ID, model: ADVERTISED_MODEL_ID }) as unknown as
      Record<string, unknown>
    expect(assembler.replayState).toBeDefined()

    const model = piModel()
    const context = toPiContext(
      {
        provider: PROVIDER_ID,
        model: ADVERTISED_MODEL_ID,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'go' }] }, durable],
        tools: [tool],
      } as never,
      undefined,
      model,
    )
    const { convertMessages } = await import('@earendil-works/pi-ai/api/openai-completions')
    const wire = convertMessages(
      model,
      { messages: context.messages, tools: [] } as never,
      { ...model.compat, requiresReasoningContentOnAssistantMessages: true },
      {},
    ) as Array<Record<string, unknown>>
    const assistant = wire.find((item) => item.role === 'assistant')
    expect(assistant?.reasoning_content).toBe('THINK-ONE')
  })

  it('🔴 the real outbound HTTP body carries reasoning_content', async () => {
    // A locally captured HTTP request, through pi-ai's real streamSimple — not convertMessages.
    // The previous tests prove the conversion; this one proves the body that leaves the process.
    const { createServer } = await import('node:http')
    const { createModels, createProvider } = await import('@earendil-works/pi-ai')
    const { apiImplementations } = await import('../src/adapter.js')

    let body = ''
    const server = createServer((req, res) => {
      req.on('data', (chunk) => { body += chunk })
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(`data: ${JSON.stringify({ id: 'c1', choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`)
        res.write('data: [DONE]\n\n')
        res.end()
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port
    try {
      const model = buildPiModel(channel({
        api: 'openai-completions',
        baseURL: `http://127.0.0.1:${port}/v1`,
        compat: { requiresReasoningContentOnAssistantMessages: true, thinkingFormat: 'deepseek' },
      }))
      const models = createModels()
      models.setProvider(createProvider({
        id: PROVIDER_ID,
        name: 'test',
        baseUrl: model.baseUrl,
        auth: { apiKey: { name: 'test', resolve: async () => ({ auth: { apiKey: 'sk-test' } }) } },
        models: [model],
        api: apiImplementations(),
      }))
      const context = toPiContext({
        provider: PROVIDER_ID,
        model: ADVERTISED_MODEL_ID,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'go' }] }, assistantTurn()],
        tools: [tool],
      } as never, undefined, model)
      const events = models.streamSimple(model, context, { apiKey: 'sk-test' })
      for await (const event of events) void event
      const sent = JSON.parse(body) as { messages: Array<Record<string, unknown>> }
      const assistant = sent.messages.find((item) => item.role === 'assistant')
      expect(assistant?.reasoning_content).toBe('THINK-ONE')
    } finally {
      server.close()
    }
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
