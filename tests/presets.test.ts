import { describe, expect, it } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  ADVERTISED_MODEL_ID,
  advertisedRoutes,
  CHANNEL_PRESETS,
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_TOKENS,
  PROVIDER_ROUTES,
  providerRoute,
  routeServes,
  presetById,
  presetIds,
} from '../src/presets.js'
import { probeUrlsFor } from '../src/balance.js'

/**
 * 🔴 The panel's description of this plugin is DERIVED, not written.
 *
 * Why this block exists (2026-12-01): the panel header said 「只提供一个模型：DeepSeek V4.1 Flash」
 * in hardcoded prose. `0.0.41` added the `any-hy` route, the prose stayed, and a test kept it
 * green by asserting the sentence itself. The header described a plugin that no longer existed,
 * on the very page that configures both routes.
 *
 * ⇒ The durable fix is not a better sentence, it is that there is no sentence: `advertisedRoutes()`
 * is what the panel renders, so adding a route renames the header by existing. These assertions
 * pin that derivation, so it cannot be quietly replaced by a literal again.
 */
describe('advertisedRoutes derives the panel description from the routing table', () => {
  it('🔴 reports ONE ENTRY PER ROUTE, in registration order', () => {
    const routes = advertisedRoutes()
    expect(routes.map((route) => route.id)).toEqual(PROVIDER_ROUTES.map((route) => route.id))
    // The count is not asserted to a literal: the point is that it tracks the table.
    expect(routes).toHaveLength(PROVIDER_ROUTES.length)
  })

  it('🔴 each entry carries that route\'s OWN model, not one shared model', () => {
    const routes = advertisedRoutes()
    for (const route of routes) {
      const source = PROVIDER_ROUTES.find((candidate) => candidate.id === route.id)!
      expect(route.model.id).toBe(source.model.id)
      expect(route.model.name).toBe(source.model.name)
      expect(route.name).toBe(source.name)
    }
    // Distinct models per route — the very fact the single `model` field destroyed. With one route
    // today this is trivially true; it stays as the guard for the next route added.
    expect(new Set(routes.map((route) => route.model.id)).size).toBe(routes.length)
  })

  it('🔴 hands back COPIES, so a display caller cannot edit the routing table', () => {
    // A mutable alias would let any panel code rewrite `PROVIDER_ROUTES` by accident.
    const first = advertisedRoutes()[0]!
    first.model.name = 'tampered'
    expect(PROVIDER_ROUTES[0]!.model.name).not.toBe('tampered')
  })
})

/**
 * 🔴 Hy4 Flash was REMOVED on owner's instruction (2026-12-12: 「hy4 实在是不好用，还是砍掉吧，
 * 不折腾了」) after shipping on 2026-12-01.
 *
 * This block replaces the six assertions that used to pin the opposite — that the `Any Hy` route
 * existed and reused Go channels. **The judgements were re-aimed, not deleted**: what matters now
 * is that the removal is COMPLETE, because a half-removed feature is the failure mode this repo
 * keeps paying for. A leftover route would keep the model in the picker; a leftover preset would
 * keep offering it as a channel; a leftover `wireModel` would be a mechanism with no user.
 */
describe('the Hy4 route is fully removed', () => {
  it('🔴 no provider route named any-hy is registered', () => {
    expect(providerRoute('any-hy')).toBeUndefined()
    expect(PROVIDER_ROUTES.map((route) => route.id)).not.toContain('any-hy')
  })

  it('🔴 the only route is any-deepseek, and it is the fallback', () => {
    // Exactly one route is a shape guarantee, not a count that happens to be 1: two `fallback`
    // routes would make "who serves this model" ambiguous.
    expect(PROVIDER_ROUTES).toHaveLength(1)
    expect(PROVIDER_ROUTES[0]!.id).toBe('any-deepseek')
    expect(PROVIDER_ROUTES.filter((route) => route.fallback === true)).toHaveLength(1)
  })

  it('🔴 no preset offers Hy4 as a channel spec', () => {
    // The preset table feeds the panel's "add a channel" picker, so a leftover entry would let a
    // user re-create the thing the owner just had removed.
    expect(presetIds()).not.toContain('opencode-go-hy4')
    expect(Object.keys(CHANNEL_PRESETS)).not.toContain('opencode-go-hy4')
    // …and no preset anywhere still names the model.
    for (const [id, preset] of Object.entries(CHANNEL_PRESETS)) {
      expect(preset.model, id).not.toBe('hy4-flash')
    }
  })

  it('🔴 the wire-model rewrite mechanism went with the route that needed it', () => {
    // `wireModel` existed ONLY so Any Hy could ride a Go channel. Keeping the field after its only
    // user is gone would be dead machinery inviting the next route to reuse it without the
    // reasoning. Guarded on the interface via a route object, since interfaces vanish at runtime.
    for (const route of PROVIDER_ROUTES) {
      expect(route, `${route.id} must not declare wireModel`).not.toHaveProperty('wireModel')
    }
  })

  it('a Go channel still serves the remaining route (nothing else broke)', () => {
    // The removal must not take the ordinary capability with it: a preset-backed Go channel whose
    // stored model is the DeepSeek id is still served by `any-deepseek`.
    const deepseek = providerRoute('any-deepseek')!
    expect(routeServes(deepseek, { model: ADVERTISED_MODEL_ID, preset: 'opencode-go' })).toBe(true)
  })
})

describe('presets', () => {
  it('advertises exactly one model id', () => {
    expect(ADVERTISED_MODEL_ID).toBe('deepseek-v4.1-flash')
  })

  it('every preset names a supported protocol and a non-empty endpoint', () => {
    for (const [id, preset] of Object.entries(CHANNEL_PRESETS)) {
      expect(preset.baseURL, id).toMatch(/^https?:\/\//)
      expect(preset.model.length, id).toBeGreaterThan(0)
      expect(['openai-completions', 'openai-responses', 'anthropic-messages'], id)
        .toContain(preset.api)
    }
  })

  // The whole reason "one model in the picker" works: relays spell the upstream id
  // differently, so the mapping has to be data. If this ever collapses to one spelling,
  // the mapping layer can be deleted — until then it must stay.
  it('carries relay-specific upstream model spellings rather than assuming one', () => {
    expect(CHANNEL_PRESETS.commandcode?.model).toBe('deepseek/deepseek-v4.1-flash')
    expect(CHANNEL_PRESETS['opencode-go']?.model).toBe('deepseek-v4.1-flash')
  })

  it('preset ids round-trip through presetById', () => {
    const ids = presetIds()
    expect(ids.length).toBeGreaterThan(0)
    for (const id of ids) expect(presetById(id)?.displayName).toBeDefined()
  })

  it('rejects ids that only look like table keys', () => {
    expect(presetById('toString')).toBeUndefined()
    expect(presetById('__proto__')).toBeUndefined()
    expect(presetById('')).toBeUndefined()
  })

  it('documents defaults that match the harness adapter', () => {
    expect(DEFAULT_CONTEXT_WINDOW).toBe(262_144)
    expect(DEFAULT_MAX_TOKENS).toBe(32_768)
  })

  it('🔴 the opencode-go preset does NOT bake in a session id', () => {
    // The endpoint wants the session header to be STABLE PER CONVERSATION. A literal in the preset
    // is one value shared by every conversation, which satisfies "the header exists" while
    // defeating the routing/cache affinity it exists for. The per-request value is injected in
    // `adapter.ts` from the harness's own `sessionId`; what the preset must carry is only the
    // static client identity.
    const preset = CHANNEL_PRESETS['opencode-go']
    expect(preset?.headers?.['x-opencode-session']).toBeUndefined()
    expect(preset?.headers?.['X-Session-ID']).toBeUndefined()
    expect(preset?.headers?.['x-opencode-client']).toBeDefined()
    // The marker the adapter keys off must be present, or no session header is ever injected.
    expect(Object.hasOwn(preset?.headers ?? {}, 'x-opencode-client')).toBe(true)
  })

  it('🔴 every preset declares image input, and the adapter can actually deliver bytes', () => {
    // An `ImageBlock` carries an attachmentId, not bytes, so declaring `image` is only honest once
    // the adapter resolves those bytes through the attachment store. Both halves are asserted:
    // the declaration here, the delivery path in the adapter tests. Declaring without delivering
    // was a measured failure — a screenshot reached the plugin and the model answered as though
    // the message had been text only.
    //
    // 🔴 NO EXCEPTIONS. This test used to carry an escape hatch: a `textOnlyByRecord` set that let
    // `tencent-tokenhub` declare text-only as long as its `note` said why. That exemption was
    // built on a FALSE record — the owner's profile declares `input: [text, image]`, and 0.0.18
    // misquoted it as `[text]`. So the hatch did not protect an endpoint limitation; it gave a
    // defect a place to hide, and the user-visible result was 「能用，但收不到图」.
    //
    // The generalisable lesson, worth more than the fix: **a judgement that can be satisfied by
    // prose ("explain why in `note`") is not a judgement about behaviour.** The `note` string is
    // not evidence; whoever writes it supplies both sides of the argument. Declaring `image` is
    // safe to get wrong in exactly one direction — an endpoint that cannot take images answers
    // with an error the user can see — whereas omitting it fails silently (pi-ai rewrites the
    // image to a placeholder and the request succeeds).
    for (const [id, preset] of Object.entries(CHANNEL_PRESETS)) {
      expect(preset.input, `${id} must declare image input`).toContain('image')
    }
  })

  it('🔴 thinking levels are declared as real wire values, not as a bare boolean', () => {
    // The values are what the relay expects on the wire; pi-ai consumes this map as
    // `thinkingLevelMap`, which is why this plugin has no translation layer of its own.
    const preset = CHANNEL_PRESETS['opencode-go']
    expect(preset?.reasoningEfforts?.low).toBe('low')
    expect(preset?.reasoningEfforts?.high).toBe('high')
    // `off` is declared unsupported rather than silently missing, so a caller asking for it gets
    // an explicit answer instead of an invented one.
    expect(preset?.reasoningEfforts?.off).toBeNull()
  })

  it('🔴 each preset carries the model id ITS endpoint accepts', () => {
    // Owner report (2026-10-22), straight from DeepSeek's own rejection:
    //   "The supported API model names are deepseek-flash, deepseek-v4-pro,
    //    but you passed deepseek-v4.1-flash."
    // This is exactly the divergence the plugin exists to absorb — every relay spells the same
    // model differently — so the table must be pinned per endpoint, not derived by copy-paste.
    expect(CHANNEL_PRESETS['deepseek-official']?.model).toBe('deepseek-flash')
    // The relays that DO take the long id keep it; the pin is per endpoint, not a global change.
    expect(CHANNEL_PRESETS['open-design']?.model).toBe('deepseek-v4.1-flash')
    // CommandCode namespaces its ids by vendor — a spelling no other preset uses.
    expect(CHANNEL_PRESETS.commandcode?.model).toBe('deepseek/deepseek-v4.1-flash')
  })

  it('🔴 prefers the Responses API where the endpoint documents it', () => {
    // Owner directive (2026-10-22): 「优先支持并使用 responses api(这个api更先进)」.
    // DeepSeek documents `POST /responses` for deepseek-flash, so the official preset leads.
    expect(CHANNEL_PRESETS['deepseek-official']?.api).toBe('openai-responses')
  })

  describe('Ollama Cloud — 版本标签是 model id 的一部分', () => {
    it('🔴 pins the :1214 tag; the bare id is a stale September snapshot', () => {
      // Measured 2026-12-18 via `https://ollama.com/api/tags`: bare `deepseek-v4.1-flash`
      // has modified_at 2026-09-10 (size 486,723,007,816, digest 97308b916fc3), while
      // `deepseek-v4.1-flash:1214` is 2026-12-14 (size 510,296,712,944, digest 284e2522e292).
      // All three tags (``, `:1017`, `:1214`) answer 200 on `/v1/chat/completions`, so a wrong
      // tag does not error — it serves the wrong weights. Never strip the tag.
      expect(CHANNEL_PRESETS.ollama?.model).toBe('deepseek-v4.1-flash:1214')
      expect(CHANNEL_PRESETS.ollama?.model).not.toBe('deepseek-v4.1-flash')
    })
  })

  it('🔴 but does NOT assume Responses where it is unverified', () => {
    // "Prefer" is not "assume": a relay that 404s `/responses` would fail every request. A preset
    // declares Responses only where the endpoint is documented to serve it; the rest stay on
    // completions, the lowest common denominator. This pin is what stops a future blanket
    // find-and-replace from silently breaking working relays.
    for (const id of ['opencode-go', 'commandcode', 'ollama', 'open-design']) {
      expect(CHANNEL_PRESETS[id]?.api, id).toBe('openai-completions')
    }
  })

  describe('balance probes — declared only where measured', () => {
    it('the verified shapes are wired to the right presets', () => {
      expect(CHANNEL_PRESETS['deepseek-official']?.balance).toEqual({ shape: 'deepseek' })
      expect(CHANNEL_PRESETS.ollama?.balance).toEqual({ shape: 'ollama', baseURL: 'https://ollama.com' })
    })

    it('🔴 a relay with NO balance route declares none', () => {
      // 🔴 This pins a mistake that actually shipped in 0.0.13's first draft: the open-design
      // entry declared `openai-billing` with a comment claiming it had been "probed live". It had
      // not. The first real call returned 404, while `/v1/models` on the same host returned 401 —
      // so the route does not exist at all.
      //
      // An invented shape is worse than no shape: it produces a transient-looking "读取失败" row,
      // so the user retries forever against a route that will never exist.
      expect(CHANNEL_PRESETS['open-design']?.balance).toBeUndefined()
    })

    it('🔴 OpenCode Go declares the WINDOWS shape — it has a query surface, but not a balance', () => {
      // 🔴 The owner remembered correctly that OpenCode exposes a usage query, and it does:
      // `/zen/go/v1/usage` answers **401** (route exists) while a made-up path under the same
      // prefix answers **404**. My first version declared NO probe at all, which was wrong.
      //
      // What it returns is subscription windows (rolling/weekly/monthly) — NOT the credit
      // wallet, which needs a logged-in browser session. `/zen/v1/balance` is 404: that endpoint
      // is what anomalyco/opencode#44189 is still asking for.
      expect(CHANNEL_PRESETS['opencode-go']?.balance).toEqual({ shape: 'opencode-windows' })
    })

    it('ollama overrides the base on purpose: inference /v1, balance /api', () => {
      // Without the override, `balanceUrls` would append /api to the /v1 base and 404.
      expect(CHANNEL_PRESETS.ollama?.balance?.baseURL).toBe('https://ollama.com')
      expect(CHANNEL_PRESETS.ollama?.baseURL).toBe('https://ollama.com/v1')
    })
  })
})

describe('Tencent TokenHub — 固定 0605 后缀，且没有余额接口', () => {
  /**
   * Owner request (2026-10-23): 「我本机dsh还配了tokenhub这个渠道，这个渠道是腾讯云的渠道，
   * 它的模型名称是固定的0605后缀就是向官方的转发… 余额查询是没有的做成测通查询即可」.
   *
   * 🔴 The `-202605` suffix is the single most breakable fact here: it is part of the model id, and
   * "helpfully" normalising it to the relays' `deepseek-v4.1-flash` fails only on the first real
   * request. This is exactly the class of bug the preset table exists to absorb.
   */
  const preset = CHANNEL_PRESETS['tencent-tokenhub']

  it('🔴 keeps the FROZEN -202605 model id verbatim', () => {
    expect(preset?.model).toBe('deepseek-v4-flash-202605')
    // The relays' spelling must not leak in here.
    expect(preset?.model).not.toBe('deepseek-v4.1-flash')
  })

  it('points at the Tencent Cloud endpoint, with the trailing slash the record shows', () => {
    expect(preset?.baseURL).toBe('https://tokenhub.tencentmaas.com/v1/')
  })

  it('🔴 declares NO balance probe — four candidates were probed and all answered 404', () => {
    // Measured without a key at the same prefix: `/v1/models` answers 401 (route exists) while a
    // made-up path answers 404. Then `/v1/dashboard/billing/subscription`, `/v1/user/balance` and
    // `/v1/credits` each answered 404 ⇒ inference-only.
    //
    // Declaring a speculative `openai-billing` shape would make every check a 404, which is the
    // mistake this repo made once already (and recorded in the open-design entry).
    expect(preset?.balance).toBeUndefined()
    // `probeUrlsFor` must therefore return nothing → `balanceRow` falls back to liveness.
    expect(probeUrlsFor(preset?.balance, preset?.baseURL ?? '')).toEqual([])
  })

  it('declares the 1M context / 384K output the owner’s own config records', () => {
    // Taken from the live profile (`llm-pi-ai.providers.zy-tecenthub`), not invented.
    expect(preset?.contextWindow).toBe(1_024_000)
    expect(preset?.maxTokens).toBe(384_000)
  })

  it('🔴 declares image input — the owner’s profile says [text, image], not [text]', () => {
    // The regression this pins (0.0.18 → owner report 「能用，但收不到图」). Two independent
    // records both say this endpoint takes images:
    //  · `dump-config` → `llm-pi-ai.providers.zy-tecenthub.models[0].input` = [text, image];
    //  · Tencent's model list (CN, updated 2026-10-21) marks this id 「图片理解」.
    //
    // ⚠️ The INTL edition (2026-09-25) does NOT mark it. Both pages are official and disagree;
    // the newer one wins, and `note` records the dispute rather than pretending it is settled.
    //
    // 🔴 Why this deserves its own assertion rather than riding on the loop above: the loop
    // proves the VALUE, this proves the REASON SURVIVES. The defect was not a wrong constant —
    // it was a constant justified by a citation to a record that says the opposite. A future
    // editor who re-reads only `input` can "fix" it back; one who reads why cannot.
    expect(preset?.input).toContain('image')
    expect(preset?.note ?? '').not.toMatch(/text-only/i)
  })

  it('is listed in the README (otherwise nobody can discover it)', () => {
    const text = readFileSync(join(process.cwd(), 'README.md'), 'utf-8')
    expect(text).toContain('Tencent TokenHub')
  })
})

describe('README 与代码不许漂移', () => {
  /**
   * The README promises "内置规格：A、B、C…". That sentence is the only place a new user learns what
   * they can pick, so if a preset is added (or renamed) and the README is not updated, the docs
   * actively mislead — and nothing else would notice, because the README is not code.
   *
   * Asserted BOTH ways: a name in the README that no longer exists sends the user looking for
   * something absent, and a preset missing from the README is a feature nobody can discover.
   */
  const readmePresetNames = ((): string[] => {
    const text = readFileSync(join(process.cwd(), 'README.md'), 'utf-8')
    const line = text.split('\n').find((entry) => entry.includes('内置规格')) ?? ''
    return line
      .replace(/^.*内置规格：/, '')
      // 🔴 Strip trailing sentence punctuation ONLY. An earlier version stripped all whitespace,
      // which turned "OpenCode Go" into "OpenCodeGo" and made this judgement fail against a
      // perfectly correct README — the extractor was wrong, not the document.
      .replace(/[。.；;]+$/g, '')
      .split(/[、,，]/)
      .map((name) => name.trim())
      .filter((name) => name !== '')
  })()

  it('README 列出的每个规格都真实存在', () => {
    const names = new Set(presetIds().map((id) => CHANNEL_PRESETS[id]?.displayName ?? id))
    expect(readmePresetNames.length).toBeGreaterThan(0)
    for (const listed of readmePresetNames) {
      expect(names.has(listed), `README 写了「${listed}」，但代码里没有这个规格`).toBe(true)
    }
  })

  it('代码里的每个规格都在 README 里出现（否则没人能发现它）', () => {
    for (const id of presetIds()) {
      const name = CHANNEL_PRESETS[id]?.displayName ?? id
      expect(readmePresetNames, `规格「${name}」没写进 README`).toContain(name)
    }
  })
})

describe('README 引用的图片真实存在', () => {
  /**
   * A missing image renders as a broken box on the npm page — the first thing most visitors see.
   * `pack-check` guards the packaging side; this guards the repository side, so a wrong path is
   * caught by `pnpm test` as well.
   */
  it('every image the shipped docs reference exists on disk', () => {
    for (const doc of ['README.md', 'README.en.md', 'CONTRIBUTING.md']) {
      const path = join(process.cwd(), doc)
      if (!existsSync(path)) continue
      const text = readFileSync(path, 'utf-8')
      for (const match of text.matchAll(/!\[[^\]]*\]\(([^)]+\.(?:png|jpg|svg))\)/g)) {
        const rel = match[1] as string
        expect(existsSync(join(process.cwd(), rel)), `${doc} 引用了不存在的图片 ${rel}`).toBe(true)
      }
    }
  })
})
