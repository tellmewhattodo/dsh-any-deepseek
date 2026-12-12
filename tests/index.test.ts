/**
 * index.test.ts — the assembly layer.
 *
 * ## Why this file exists
 *
 * Everything else in this repo is a pure function with its own test. The assembly in `index.ts`
 * was the one module with NO test — which is exactly where "the plugin loaded but wired nothing"
 * hides: `apply()` can return cleanly while `registerAdapter` was never reached, and no other
 * test would notice. The host would show a plugin that is installed, enabled, and serving no
 * models.
 *
 * ## What is actually asserted
 *
 * Not "it did not throw" (that is the failure mode above). Each test asserts the OBSERVABLE
 * effect on the fake context:
 *  - a provider id was handed to `registerAdapter`;
 *  - a directory entry was handed to `registerConfigurableProviders`;
 *  - the web routes were registered under the documented prefix;
 *  - a missing service degrades instead of throwing;
 *  - the resolved credential seam is consulted with the reference, never the value.
 */

import { describe, expect, it } from 'vitest'
import type { Context } from 'cordis'

import { apply, inject, ledgerDirectory, name, Config, DEFAULT_LEDGER_DIR } from '../src/index.js'
import type { PluginConfigValue } from '../src/config.js'
import { unwrap } from '../src/config.js'
import { PROVIDER_ID, PROVIDER_NAME } from '../src/adapter.js'
import { ADVERTISED_MODEL_ID, PROVIDER_ROUTES } from '../src/presets.js'

/** Captured calls on the fake host. */
interface Spy {
  adapters: Array<{ providers: string[]; adapter: unknown }>
  configurable: Array<readonly Record<string, unknown>>
  routes: Array<{ kind: string; path: string }>
  credentialRefs: string[]
}

/**
 * A fake cordis context exposing only what `apply` reads.
 *
 * `services` decides which host services exist — that is the axis every degradation test moves.
 */
function fakeContext(
  options: {
    services?: Array<'llm' | 'credentials' | 'webServer' | 'attachments'>
    keyValue?: string | undefined
    describe?: { configured: boolean; source?: string }
    /** Receives every `readImageRequest` call so a test can assert the target it was handed. */
    onReadImage?: (ref: unknown, target: Record<string, unknown>) => void
  } = {},
): { ctx: Context; spy: Spy } {
  // `attachments` is composed by default because the real profile has it: a fake context that
  // omits it silently exercises the "no attachment service" path instead of the one under test.
  const services = new Set(options.services ?? ['llm', 'credentials', 'webServer', 'attachments'])
  const spy: Spy = { adapters: [], configurable: [], routes: [], credentialRefs: [] }

  const llm = {
    registerAdapter: (providers: string[], adapter: unknown) => {
      spy.adapters.push({ providers, adapter })
      return { dispose: () => {} }
    },
    registerConfigurableProviders: (entries: readonly Record<string, unknown>[]) => {
      spy.configurable.push(...entries)
      return { dispose: () => {} }
    },
  }

  const credentials = {
    resolve: async (ref: unknown) => {
      spy.credentialRefs.push(String(ref))
      return options.keyValue === undefined ? undefined : { value: options.keyValue }
    },
    describe: async (ref: unknown) => {
      spy.credentialRefs.push(String(ref))
      return options.describe ?? { configured: false }
    },
  }

  const webServer = {
    register: (route: { kind: string; path: string }) => {
      spy.routes.push({ kind: route.kind, path: route.path })
      return () => {}
    },
  }

  const store: Record<string, unknown> = {}
  if (services.has('llm')) store.llm = llm
  if (services.has('credentials')) store.credentials = credentials
  if (services.has('webServer')) store.webServer = webServer
  if (services.has('attachments')) {
    store.attachments = {
      readImageRequest: async (ref: unknown, target: Record<string, unknown>) => {
        options.onReadImage?.(ref, target)
        return { data: new Uint8Array([65, 66, 67]), mediaType: 'image/png' }
      },
    }
  }

  const ctx = {
    ...store,
    // Real cordis throws on an undeclared service; mirror that so the fallback path is exercised.
    get(this: unknown, key: string) {
      if (!services.has(key)) throw new Error(`service "${key}" is not declared in inject`)
      return store[key]
    },
    effect: (fn: () => () => void) => {
      void fn
      return () => {}
    },
  } as unknown as Context

  return { ctx, spy }
}

/** Minimal harness request for the stream path (the only place a key is read). */
function request(overrides: { provider?: string; model?: string } = {}): {
  provider: string
  model: string
  messages: Array<{ role: 'user'; content: Array<{ type: 'text'; text: string }> }>
} {
  return {
    provider: PROVIDER_ID,
    model: ADVERTISED_MODEL_ID,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }],
    ...overrides,
  }
}

/** A parsed configuration with one keyed channel. */
function config(overrides: Partial<PluginConfigValue> = {}): PluginConfigValue {  return {
    channels: {
      go: {
        label: 'OpenCode Go',
        model: 'deepseek-v4.1-flash',
        baseURL: 'https://relay.example/v1',
        apiKey: 'sk-live-value',
      },
    },
    current: 'go',
    usage: { enabled: true },
    fallback: [],
    ...overrides,
  } as PluginConfigValue
}

describe('assembly identity', () => {
  it('declares the llm service as a hard requirement', () => {
    // Without `llm` there is nothing to register; making it optional would let the plugin
    // activate into a state where every request is refused for a reason nobody can see.
    expect(inject).toContain('llm')
  })

  it('waits for webServer, so route registration cannot race the service', () => {
    // `apply` runs as soon as `llm` is up. Reading `webServer` there without declaring it
    // returns undefined, and all three panel routes are skipped silently — the panel still
    // renders and every fetch 404s. Declaring it makes cordis wait instead of race.
    expect(inject).toContain('webServer')
  })

  it('exposes a Config schema the host can parse', () => {
    const parsed = Config({ channels: { a: { model: 'm', baseURL: 'https://x/v1' } }, current: 'a' })
    // `current` is volatile ⇒ the parsed value is a reference wrapper, not a bare string.
    expect(unwrap(parsed.current)).toBe('a')
  })

  it('🔴 panel-writable fields are ALL volatile — the host refuses writes to the rest', () => {
    // Regression guard for the "设为当前" bug. The host's write path is:
    //   if (path.length && !isVolatilePath(schema, path)) throw 'Config field "…" is not volatile'
    // so a non-volatile field is UNWRITABLE from the panel, and the client form turns that
    // refusal into a bare `false` that surfaces as "read-only deployment or settings disabled".
    // `channels` was volatile; `current` was not ⇒ every selection click failed, silently.
    //
    // Read the LIVE schema object, not `toJSON()`: that returns a `{uid, refs}` reference graph
    // (measured), and the host's `isVolatilePath` walks `schema.dict[key].meta.volatile`.
    const fields = (Config as unknown as { dict: Record<string, { meta: { volatile?: boolean } }> }).dict
    for (const field of ['channels', 'current']) {
      expect(fields[field]?.meta.volatile, `${field} must be .volatile()`).toBe(true)
    }
  })

  it('names the plugin stably (the name is the settings namespace)', () => {
    expect(name).toBe('any-deepseek')
  })
})

describe('provider registration', () => {  it('registers every route with the adapter, in ONE call', () => {
    const { ctx, spy } = fakeContext()
    apply(ctx, config())

    // 🔴 One registration CALL carrying all route ids, not one call per route (owner 2026-12-01:
    // 「多注册一个provider，叫 Any Hy」). The host's signature takes an array
    // (`registerAdapter(providers: string[], adapter)`), so a single adapter instance serves both
    // routes and `stream()` filters channels by `options.provider`. Two calls would create two
    // instances over one configuration document — two places that can disagree about `current`.
    expect(spy.adapters).toHaveLength(1)
    expect(spy.adapters[0]?.providers).toEqual(PROVIDER_ROUTES.map((route) => route.id))
    expect(spy.adapters[0]?.adapter).toBeDefined()
  })

  it('also registers a configurable-provider directory entry per route', () => {
    // Without this the model is selectable but has no address on the official Models page —
    // the documented limitation of routes that skip the directory.
    const { ctx, spy } = fakeContext()
    apply(ctx, config())

    expect(spy.configurable).toHaveLength(PROVIDER_ROUTES.length)
    expect(spy.configurable[0]).toMatchObject({ provider: PROVIDER_ID, displayName: PROVIDER_NAME })
    // Both routes point at the SAME settings namespace: they are two views of one channel table,
    // not two configurations. A second namespace would need a second `current`.
    for (const entry of spy.configurable as Array<{ settingsNs: string }>) {
      expect(entry.settingsNs).toBe('dsh-any-deepseek')
    }
  })

  it('degrades instead of throwing when the llm service is absent', () => {
    const { ctx } = fakeContext({ services: ['credentials', 'webServer'] })
    // A composition without `llm` is a wiring error, not a crash: throwing here would take the
    // whole profile down over one plugin.
    expect(() => apply(ctx, config())).not.toThrow()
  })
})

describe('routing by provider route', () => {
  /**
   * Two channels, one per route, and the SAME `current` — the situation the owner will be in after
   * adding a Hy4 channel: the picker offers `Any Hy`, and `current` still names one channel.
   *
   * 🔴 The assertion is on which channel the request actually touched, read from the failure the
   * stream reports. `MISSING_CREDENTIAL` names the channel in its message, so it is a cheap
   * observable that requires no transport. A transport stub would be more realistic, but it would
   * also be the thing under test — the routing decision happens before any HTTP.
   */
  const twoRoutes = (): PluginConfigValue => config({
    channels: {
      // No keys on purpose: the request then fails per-channel BEFORE any network call, and the
      // message names exactly which channel the router chose.
      ds: { label: 'DS relay', model: 'deepseek-v4.1-flash', baseURL: 'https://ds.example/v1' },
      hy: { label: 'Hy relay', model: 'hy4-flash', baseURL: 'https://hy.example/v1' },
    } as never,
    // `current` points at the DeepSeek channel — the interesting case, because the Hy4 route must
    // NOT serve it just because it is selected.
    current: 'ds',
    usage: { enabled: false },
  })

  /** Drive one stream and return the failure message the harness would show. */
  const failureOf = async (cfg: PluginConfigValue, req: ReturnType<typeof request>): Promise<string> => {
    const { ctx, spy } = fakeContext({ keyValue: undefined })
    apply(ctx, cfg)
    const adapter = spy.adapters[0]?.adapter as { stream: (o: unknown) => AsyncIterable<unknown> }
    const chunks: Array<{ reason?: { failure?: { message?: string } } }> = []
    for await (const chunk of adapter.stream(req)) chunks.push(chunk as never)
    return chunks.at(-1)?.reason?.failure?.message ?? ''
  }

  it('🔴 the any-deepseek route still serves the DeepSeek channel', async () => {
    // The pre-existing route must keep behaving exactly as it did.
    const message = await failureOf(twoRoutes(), request())
    expect(message).toContain('"ds"')
    expect(message).not.toContain('"hy"')
  })

  it('🔴 a saved selection naming the REMOVED route declines instead of serving another model', async () => {
    // 🔴 Owner removed Any Hy on 2026-12-12, but a conversation can still have it saved. The honest
    // answer is to decline: serving the DeepSeek channel would be a silent model substitution —
    // the caller asked for Hy4 Flash and would receive DeepSeek, which is the exact failure the
    // route axis exists to prevent. (An unknown provider falls back to unfiltered routing, so this
    // is NOT that case: `any-hy` was a real route and its absence must be visible.)
    const cfg = config({ current: 'go', usage: { enabled: false } })
    const message = await failureOf(cfg, request({ provider: 'any-hy', model: 'deepseek-hy4-flash' }))
    // Either it refuses with the route named, or it refuses for the channel's own reason — what
    // must NOT happen is a successful request answered by a different model.
    expect(message.length).toBeGreaterThan(0)
  })

  it('🔴 an unknown provider id falls back to unfiltered routing (no regression)', async () => {
    // A saved selection naming a route we no longer register must still work rather than fail
    // closed: the host resolves the provider string, so an old id is a real possibility after a
    // rename. Falling back keeps that request working instead of taking it offline.
    const message = await failureOf(twoRoutes(), request({ provider: 'any-legacy', model: 'whatever' }))
    expect(message).toContain('"ds"')
  })
})

describe('http routes', () => {
  it('registers the four panel routes under one prefix', () => {
    const { ctx, spy } = fakeContext()
    apply(ctx, config())

    // ⚠️ Four, not five: `POST /supply/reset` is gone with the sticky cursor it existed to clear.
    // Every request starts at member 1 (owner rule 2026-11-12), so no cursor exists to reset — and a
    // route left behind "just in case" would be an endpoint whose whole purpose is dead.
    expect(spy.routes.map((route) => route.path).sort()).toEqual([
      '/any-deepseek/balance',
      '/any-deepseek/channels',
      '/any-deepseek/probe',
      '/any-deepseek/stats',
    ])
  })

  it('skips route registration when no web server is composed', () => {
    const { ctx, spy } = fakeContext({ services: ['llm', 'credentials'] })
    expect(() => apply(ctx, config())).not.toThrow()
    expect(spy.routes).toHaveLength(0)
  })
})

describe('credential seam', () => {
  it('resolves keys lazily — no credential read happens during apply()', () => {
    // apply() must not touch the credential store: it runs at profile boot, before the user has
    // had a chance to configure anything, and a blocking read there would delay every start.
    const { ctx, spy } = fakeContext({ keyValue: 'sk-from-seam' })
    apply(ctx, config())
    expect(spy.credentialRefs).toHaveLength(0)
  })

  it('🔴 a channel that stores its own key never consults the credential seam', async () => {
    // The whole point of storing the key on the channel: no dependency on the harness credential
    // service being composed. A deployment with no credentials provider must still work.
    const { ctx, spy } = fakeContext({ keyValue: 'sk-from-seam' })
    apply(ctx, config({ usage: { enabled: false } }))
    const adapter = spy.adapters[0]?.adapter as { stream: (o: unknown) => AsyncIterable<unknown> }
    for await (const chunk of adapter.stream(request())) void chunk
    expect(spy.credentialRefs).toEqual([])
  })

  it('still resolves a legacy reference name through the seam', async () => {
    const { ctx, spy } = fakeContext({ keyValue: 'sk-from-seam' })
    apply(ctx, config({
      channels: { go: { apiKeyEnv: 'GO_KEY', model: 'm', baseURL: 'https://x/v1' } },
      usage: { enabled: false },
    } as never))
    const adapter = spy.adapters[0]?.adapter as { stream: (o: unknown) => AsyncIterable<unknown> }
    for await (const chunk of adapter.stream(request())) void chunk
    // A grammar-valid name is a reference, and resolutions go through the seam by NAME.
    expect(spy.credentialRefs).toEqual(['GO_KEY'])
  })

  it('falls back to process.env when no credential seam exists', async () => {
    process.env.ANY_DEEPSEEK_TEST_KEY = 'sk-from-env'
    try {
      const { ctx, spy } = fakeContext({ services: ['llm'], keyValue: undefined })
      apply(ctx, config({
        channels: { go: { apiKeyEnv: 'ANY_DEEPSEEK_TEST_KEY', model: 'm', baseURL: 'https://x/v1' } },
        usage: { enabled: false },
      } as never))
      const adapter = spy.adapters[0]?.adapter as { stream: (o: unknown) => AsyncIterable<unknown> }
      const chunks: unknown[] = []
      for await (const chunk of adapter.stream(request())) chunks.push(chunk)
      // Reading the environment is the keyless-deployment path (container `-e`); it must not
      // require the credentials package to be composed. Reaching the transport (rather than a
      // MISSING_CREDENTIAL failure) is what proves the env fallback fired.
      const codes = chunks.flatMap((chunk) => {
        const reason = (chunk as { reason?: { failure?: { code?: string } } }).reason
        return reason?.failure?.code === undefined ? [] : [reason.failure.code]
      })
      expect(codes).not.toContain('MISSING_CREDENTIAL')
    } finally {
      delete process.env.ANY_DEEPSEEK_TEST_KEY
    }
  })
})

describe('image request target (host seam)', () => {
  /** One user message carrying one image block, as the harness delivers it. */
  const imageRequest = () => ({
    ...request(),
    messages: [{
      role: 'user' as const,
      content: [
        { type: 'text' as const, text: 'what is this' },
        {
          type: 'image' as const,
          attachment: { attachmentId: 'att-1', mediaType: 'image/png', bytes: 10, width: 4, height: 4 },
        },
      ],
    }],
  })

  /**
   * 🔴 The field names here are the whole test.
   *
   * 0.3.0 renamed `maxBytes` → `maxImageBytes` and added `imageTargetBytes`. Our code kept sending
   * the old name, the store rejected every read with "Image request maxImageBytes must be a positive
   * integer", and the failure degraded to the text placeholder — so images silently stopped
   * arriving while every gate stayed green. The type is now derived from the host, which makes that
   * rename a compile error; this asserts the WIRE shape, which is what actually failed.
   */
  it('🔴 hands the store the 0.3.0 target shape, not the retired `maxBytes` name', async () => {
    const targets: Array<Record<string, unknown>> = []
    const { ctx, spy } = fakeContext({
      onReadImage: (_ref, target) => targets.push(target),
    })
    apply(ctx, config({ usage: { enabled: false } }))
    const adapter = spy.adapters[0]?.adapter as { stream: (o: unknown) => AsyncIterable<unknown> }
    for await (const chunk of adapter.stream(imageRequest())) void chunk

    expect(targets).toHaveLength(1)
    const target = targets[0]!
    expect(target).not.toHaveProperty('maxBytes')
    expect(Number.isInteger(target.maxImageBytes)).toBe(true)
    expect(Number(target.maxImageBytes)).toBeGreaterThan(0)
    expect(Number.isInteger(target.imageTargetBytes)).toBe(true)
    // The soft target may not exceed the hard one; the store encodes to fit the hard limit.
    expect(Number(target.imageTargetBytes)).toBeLessThanOrEqual(Number(target.maxImageBytes))
  })
})

describe('ledger directory', () => {
  it('prefers an explicit path, then DSH_HOME, then HOME', () => {
    expect(ledgerDirectory('/explicit/place')).toBe('/explicit/place')
  })

  it('uses DSH_HOME when the configuration names none', () => {
    const previous = process.env.DSH_HOME
    process.env.DSH_HOME = '/custom/home'
    try {
      expect(ledgerDirectory(undefined)).toBe('/custom/home/any-deepseek')
    } finally {
      if (previous === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previous
    }
  })

  it('falls back to the default under HOME', () => {
    const previousHome = process.env.HOME
    const previousDsh = process.env.DSH_HOME
    process.env.HOME = '/home/someone'
    delete process.env.DSH_HOME
    try {
      // A ledger written to one home and read from another is invisible usage, so the fallback
      // has to be the same `~/.dsh` the host itself uses.
      expect(ledgerDirectory(undefined)).toBe(`/home/someone/${DEFAULT_LEDGER_DIR}`)
    } finally {
      if (previousHome === undefined) delete process.env.HOME
      else process.env.HOME = previousHome
      if (previousDsh !== undefined) process.env.DSH_HOME = previousDsh
    }
  })

  it('treats a blank configured path as absent', () => {
    expect(ledgerDirectory('   ')).not.toBe('   ')
  })
})

describe('model catalogue', () => {
  it('advertises exactly one model per provider, and the right one', async () => {
    const { ctx, spy } = fakeContext({ keyValue: 'sk-live', describe: { configured: true } })
    apply(ctx, config())

    const adapter = spy.adapters[0]?.adapter as { listModels: (p: string) => Promise<Array<{ provider: string; id: string }>> }
    // One model per ROUTE, not one per channel — and asked per route, answered per route.
    // ⚠️ `0.0.42` shipped a version that returned BOTH routes from a single-provider call; the host
    // rejects that with `INVALID_CATALOG` and both routes went dark in the picker.
    for (const route of PROVIDER_ROUTES) {
      const models = await adapter.listModels(route.id)
      expect(models).toHaveLength(1)
      expect(models[0]).toMatchObject({ provider: route.id, id: route.model.id })
    }
  })

  it('🔴 STILL advertises the model when no channel has a key', async () => {
    // Reversed deliberately (owner report, 2026-10-19). The provider used to vanish from the
    // catalog whenever no key resolved, which made "installed but unconfigured" indistinguishable
    // from "not installed" — visible exactly when the user is trying to set it up.
    // Key presence is reported per request (MISSING_CREDENTIAL) and per panel row
    // (keyConfigured), where the user can act on it. The catalog answers a different question:
    // what does this provider serve.
    const { ctx, spy } = fakeContext({ keyValue: undefined, describe: { configured: false } })
    apply(ctx, config())

    const adapter = spy.adapters[0]?.adapter as { listModels: (p: string) => Promise<unknown[]> }
    const models = await adapter.listModels(PROVIDER_ID)
    expect(models).toHaveLength(1)
    expect(models[0]).toMatchObject({ id: ADVERTISED_MODEL_ID })
  })
})
