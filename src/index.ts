/**
 * index.ts — plugin assembly.
 *
 * ## What this file owns
 *
 * Exactly three things: the configuration surface, the adapter's dependencies (wired to the
 * harness through narrow structural reads), and the HTTP routes the panel talks to. Everything
 * that can be a pure function has been pushed into its own module so this one stays small
 * enough to audit.
 *
 * ## Why host services are read structurally
 *
 * The plugin is published standalone: a deployment may compose it without `credentials` or
 * without `webServer`. Importing those packages for their types is fine (it erases), but
 * depending on their runtime presence would make the whole plugin fail to activate in a profile
 * that simply does not use them. Every read here degrades to `undefined` and the caller decides.
 */

import type { Context } from 'cordis'
import { join } from 'node:path'

import { PluginConfigSchema, unwrap, unwrapChannels, type PluginConfigValue } from './config.js'
import { advertisedRoutes, CHANNEL_PRESETS, PROVIDER_ROUTES, presetIds } from './presets.js'
import { allChannels, resolveChannels } from './channels.js'
import { AnyDeepSeekAdapter, PROVIDER_ID, PROVIDER_NAME, type HarnessImageRef } from './adapter.js'
import type { HostImageRequestTarget } from './adapter.js'
import { SupplyStatus, QuotaCooldown } from './failover.js'
import { appendLedgerEntry, type LedgerEntry } from './usage-ledger.js'
import { registerStatsRoutes, type WebServerLike } from './http.js'

/** Plugin name, used by the host for diagnostics. */
export const name = 'any-deepseek'

/**
 * Services this plugin waits for.
 *
 * `llm` is mandatory: without it there is nothing to register.
 *
 * 🔴 `webServer` is declared because of ORDER, not existence. `ctx.get('webServer')` reads
 * without an inject requirement, so `apply` could call it — but `apply` runs as soon as `llm`
 * exists, which is BEFORE the webserver plugin finishes mounting. The read then returns
 * `undefined`, `typeof undefined?.register === 'function'` is false, and all three panel routes
 * are skipped with no error anywhere: the panel loads, every fetch 404s, and the table renders
 * "no channels" as though that were the truth. Declaring it makes cordis wait for the service
 * instead of racing it.
 */
export const inject = ['llm', 'webServer']

/** The configuration schema (see config.ts for the volatile/annotation constraints). */
export const Config = PluginConfigSchema

/** Directory holding the ledger when the configuration does not name one. */
export const DEFAULT_LEDGER_DIR = join('.dsh', 'any-deepseek')

/**
 * Request-image byte budget handed to `attachments.readImageRequest`.
 *
 * The host's own pi-ai adapter uses `1 MiB` as its hard per-image cap
 * (`dsh-llm-pi-ai/src/config.ts:78`, `DEFAULT_REQUEST_IMAGE_MAX_BYTES`). Matching it rather than
 * picking a bigger number keeps this route's images in the normal form the rest of the harness
 * produces; a larger cap would send bytes other providers would have shrunk, and the relay would
 * bill for the difference.
 *
 * The soft target equals the hard one because pi-ai exposes no separate soft target either
 * (`README.md:101`: "pi exposes no separate soft-byte target").
 */
export const IMAGE_HARD_BYTES = 1024 * 1024
export const IMAGE_SOFT_BYTES = IMAGE_HARD_BYTES

/**
 * Resolve the harness home without importing a host package at runtime.
 *
 * `$DSH_HOME` wins over `~/.dsh`, matching the host's own precedence; the plugin must agree with
 * it, because a ledger written to one home and read from another is invisible usage.
 */
export function ledgerDirectory(configured: string | undefined): string {
  const explicit = typeof configured === 'string' ? configured.trim() : ''
  if (explicit !== '') return explicit
  const home = process.env.DSH_HOME?.trim()
  if (home !== undefined && home !== '') return join(home, 'any-deepseek')
  const userHome = process.env.HOME ?? process.env.USERPROFILE ?? ''
  return join(userHome, DEFAULT_LEDGER_DIR)
}

/** Structural view of the harness credential seam (only the two members used here). */
interface CredentialsLike {
  resolve?: (ref: unknown) => Promise<{ value: string } | undefined>
  describe?: (ref: unknown) => Promise<{ configured: boolean; source?: string }>
}

/** Structural view of the harness `llm` service. */
interface LlmLike {
  registerAdapter?: (providers: string[], adapter: AnyDeepSeekAdapter) => unknown
  registerConfigurableProviders?: (entries: readonly Record<string, unknown>[]) => unknown
}

/**
 * Read a service without requiring it in `inject`.
 *
 * Real cordis throws when a service name is not declared in `inject`, so the direct property
 * read is wrapped and `ctx.get` is the fallback. Both failures mean "not available".
 */
function service<T>(ctx: unknown, serviceName: string): T | undefined {
  const holder = ctx as Record<string, unknown> | undefined
  try {
    const direct = holder?.[serviceName]
    if (direct !== undefined) return direct as T
  } catch {
    // Not declared in inject — fall through to the store read.
  }
  try {
    const get = (ctx as { get?: (n: string) => unknown } | undefined)?.get
    return typeof get === 'function' ? (get.call(ctx, serviceName) as T | undefined) : undefined
  } catch {
    return undefined
  }
}

/** Build the ledger recorder bound to one configuration generation. */
function makeRecorder(ctx: unknown, config: PluginConfigValue): (entry: LedgerEntry) => Promise<void> {
  return async (entry: LedgerEntry): Promise<void> => {
    const usage = config.usage ?? {}
    if (usage.enabled === false) return
    const directory = ledgerDirectory(usage.path)
    // Accounting must never fail a model call: the append reports success as a boolean and
    // `appendLedgerEntry` already swallows its own errors. A `false` stays silent on purpose —
    // there is no one to tell mid-stream, and a warning per failed write would be noise.
    await appendLedgerEntry(directory, entry)
    void ctx
  }
}

/**
 * Assemble the plugin.
 * @param ctx - the plugin context.
 * @param config - the parsed configuration.
 */
export function apply(ctx: Context, config: PluginConfigValue): void {
  const credentials = () => service<CredentialsLike>(ctx, 'credentials')

  /**
   * Resolve a credential REFERENCE, distinguishing "absent" from "not configured".
   *
   * Only legacy channels reach this: a channel that stores its own key never asks the seam.
   */
  const resolveKey = async (ref: string): Promise<string | undefined> => {
    const seam = credentials()
    if (seam?.resolve === undefined) {
      // No credential seam composed: fall back to the process environment, which is what a
      // keyless deployment (or a container passing -e) actually uses.
      return process.env[ref]
    }
    try {
      const hit = await seam.resolve(ref)
      return hit?.value
    } catch {
      return undefined
    }
  }

  /**
   * Every configured channel, in configuration order.
   *
   * Read fresh on every call rather than captured at apply time: the settings document can be
   * edited while the plugin runs, and `fiber.config` is updated in place by the loader.
   *
   * No filtering: the list is what the panel shows AND what the router chooses from. Which one
   * serves requests is answered solely by `current` — there is no second on/off axis.
   */
  const channels = () => {
    const live = (ctx as unknown as { fiber?: { config?: PluginConfigValue } }).fiber?.config ?? config
    return allChannels(resolveChannels(unwrapChannels(live.channels)))
  }

  const current = () => {
    const live = (ctx as unknown as { fiber?: { config?: PluginConfigValue } }).fiber?.config ?? config
    // `current` is volatile (the panel writes it), so the runtime value is a reference wrapper.
    // Reading it directly would yield an always-truthy object, which selects nothing and reports
    // no error — the exact class of silent failure this plugin keeps finding.
    const value = unwrap(live.current)
    return typeof value === 'string' ? value : undefined
  }

  /**
   * The one supply status recorder for this plugin instance.
   *
   * 🔴 Created ONCE, outside the request path, because its job is to describe what happened across
   * requests (who served last, what switched). It is **display-only**: nothing reads it back to
   * choose which member serves next — the owner's rule is "always start at member 1" (see
   * `route.ts`), and this object must never become a routing input.
   */
  const supplyStatus = new SupplyStatus()

  /**
   * The one quota-cooldown map for this plugin instance.
   *
   * 🔴 Owner decision 2026-11-19: a member that answers "out of credit" is moved to the BACK of the
   * walk for 30 minutes instead of being retried first on every request. Measured: two dry members
   * in front of a healthy one cost ≈0.55 s of dead time per request.
   */
  const cooldown = new QuotaCooldown()

  /**
   * The supply group, read fresh each request.
   *
   * `members` is read from the live config (not captured at apply time) for the same reason
   * `channels` is: the panel edits it while the plugin runs.
   */
  const supply = () => {
    const live = (ctx as unknown as { fiber?: { config?: PluginConfigValue } }).fiber?.config ?? config
    // `supplyGroup` is volatile too, so it arrives wrapped; `absent` (a config written before this
    // feature existed) is a real state and means "no members".
    const group = unwrap(live.supplyGroup)
    const members = Array.isArray(group?.members)
      ? group!.members.filter((id): id is string => typeof id === 'string')
      : []
    return { members, status: supplyStatus }
  }

  /**
   * Read one image's request bytes from the harness attachment store.
   *
   * 🔴 This is the host seam, not something this plugin invents: a harness `ImageBlock` carries
   * only an `attachmentId`, and `readImageRequest` is the documented way to turn that into bytes.
   * Without this path the model cannot receive an image no matter what `input` declares — which
   * was exactly this plugin's state until now, and why a screenshot the user sent never arrived.
   *
   * 🔴 The target type is IMPORTED from the host, not restated.
   *
   * It used to be a hand copy (`{width, height, maxBytes}`), and the copy silently went stale:
   * 0.3.0 renamed `maxBytes` to `maxImageBytes` and added `imageTargetBytes`. Because the copy was
   * local, typecheck compared it against itself and stayed green while every real read failed with
   * "Image request maxImageBytes must be a positive integer"; a failed read degrades to the text
   * placeholder, so the whole feature vanished with no red anywhere. Importing the host's type is
   * what makes `typecheck-host` able to catch the next rename by construction.
   *
   * ⚠️ `imageTargetBytes` is a soft target and must not exceed the hard `maxImageBytes`.
   */
  const readImage = async (ref: HarnessImageRef): Promise<{ data: string; mediaType: string } | undefined> => {
    const attachments = service<{
      readImageRequest?: (
        ref: HarnessImageRef,
        target: HostImageRequestTarget,
      ) => Promise<{ data: Uint8Array; mediaType: string }>
    }>(ctx, 'attachments')
    if (attachments?.readImageRequest === undefined) {
      // Say WHY instead of returning a silent undefined: a missing attachment service is a
      // composition fact an operator can act on.
      console.warn('[any-deepseek] 图片无法读取：本组合没有装配 attachments 服务（readImageRequest 不可用）')
      return undefined
    }
    try {
      // 🔴 The WHOLE reference goes in. `readImageRequest` takes an `ImageAttachmentRef`, so a
      // stripped-down `{attachmentId, mediaType}` is not a valid input — and the resulting reject
      // reads downstream as "this image could not be read", i.e. a model that cannot see images.
      // (That is exactly how the first version of this code failed.)
      const stored = await attachments.readImageRequest(
        ref,
        {
          width: 2048,
          height: 2048,
          maxImageBytes: IMAGE_HARD_BYTES,
          imageTargetBytes: IMAGE_SOFT_BYTES,
        },
      )
      if (stored?.data === undefined) {
        console.warn(`[any-deepseek] 图片 ${ref.attachmentId} 读取结果为空`)
        return undefined
      }
      return {
        data: Buffer.from(stored.data).toString('base64'),
        mediaType: stored.mediaType ?? ref.mediaType,
      }
    } catch (error) {
      // A read failure degrades to the text placeholder; it must never fail the request.
      console.warn(`[any-deepseek] 读不到图片 ${ref.attachmentId}: ${error instanceof Error ? error.message : String(error)}`)
      return undefined
    }
  }

  const deps = {
    channels,
    current,
    supply,
    cooldown,
    resolveKey,
    readImage,
    record: makeRecorder(ctx, config),
    now: () => new Date(),
    elapsed: () => Number(process.hrtime.bigint() / 1_000_000n),
  }

  const adapter = new AnyDeepSeekAdapter(deps)
  const llm = service<LlmLike>(ctx, 'llm')

  if (typeof llm?.registerAdapter === 'function') {
    /**
     * 🔴 **Every route in ONE call, because the host's signature takes an ARRAY**
     * (`registerAdapter(providers: string[], adapter)`, `dsh-llm/lib/types/index.d.ts:262`).
     *
     * The route key arrives on every request as `GenerateOptions.provider`, so `stream()` can
     * filter eligible channels per route. This is why the plugin can carry several routes on ONE
     * adapter instance over ONE configuration state — registering them one at a time would create
     * two adapter instances that could disagree about `current`.
     *
     * ⚠️ There is one route today (the `Any Hy` route was removed 2026-12-12). The array form is
     * kept deliberately: it costs nothing and it is what the host offers, so adding a route back
     * stays a data change in `PROVIDER_ROUTES` rather than a change here.
     */
    llm.registerAdapter(PROVIDER_ROUTES.map((route) => route.id), adapter)
  } else {
    // A missing `llm` service means the host composition is wrong, not a degraded mode: say so
    // rather than streaming into nowhere.
    console.warn('[any-deepseek] the `llm` service is unavailable; the provider was not registered')
  }

  // Give the route an address on the Models page. Without this the model is selectable but has
  // nowhere to be configured — a documented limitation of routes that skip the directory.
  //
  // `settingsNs` is the PROFILE ENTRY id (`dsh-any-deepseek`), the same string the client half
  // watches; the bare plugin name is not a settings namespace and pointing at it makes the
  // directory row dead.
  if (typeof llm?.registerConfigurableProviders === 'function') {
    /**
     * One directory row per route. `settingsNs` is the same for both — they are configured by the
     * SAME settings section (one channel table, one `current`), which is the point: the routes are
     * two views of one configuration, not two configurations.
     */
    llm.registerConfigurableProviders(PROVIDER_ROUTES.map((route) => ({
      provider: route.id,
      displayName: route.name,
      settingsNs: 'dsh-any-deepseek',
      settingsPath: [],
    })))
  }

  // The panel's data routes. Only registered when the harness actually has a web server.
  const webServer = service<WebServerLike>(ctx, 'webServer')
  if (typeof webServer?.register === 'function') {
    registerStatsRoutes(ctx, webServer, {
      channels,
      resolveKey,
      listPresets: () => presetIds().map((id) => ({ id, displayName: CHANNEL_PRESETS[id]?.displayName ?? id })),
      // 🔴 Every route, as the panel must describe them. It used to hand over a single model name,
      // which the panel printed inside 「只提供一个模型（…）」. Adding `any-hy` made that sentence
      // false with no signal — a test pinned the WORDS, not the fact. Deriving from the same table
      // the router reads is what makes the next route change the panel's claim automatically.
      advertised: () => advertisedRoutes(),
      // The live selection, so the sidebar can name the active provider (owner 2026-11-03).
      current,
      // The supply group, as the panel needs it: the configured order (which IS the priority) plus
      // what the last request actually did. 🔴 `serving` / `lastSwitch` / `exhausted` are readings,
      // not routing state — see `SupplyStatus`.
      supply: () => {
        const { members, status } = supply()
        status.bind(members)
        const live = channels()
        const known = new Set(live.map((channel) => channel.id))
        const order = members.filter((id) => known.has(id))
        // 🔴 Read THROUGH the selection, not straight off the recorder (2026-11-19). A request can
        // now be served by a group member while `current` is a plain channel (the out-of-credit
        // safety net). Reporting `serving` without checking which selection it belongs to would
        // let a name from BEFORE a selection change render as the live one — the 2026-11-18 defect
        // one layer down.
        const selection = current() ?? ''
        const serving = status.servingUnder(selection)
        // Position is derived from the ORDER, not remembered: 「第 N 位」 must mean "where it sits in
        // the priority list", which is the only position a user can reason about. `-1` = nobody.
        const position = serving === undefined ? -1 : order.indexOf(serving)
        const last = status.lastSwitch
        const lastTried = status.lastTried
        // 🔴 Prune cooldowns against the LIVE member list before reporting them: a member removed
        // and re-added may point at a different account, and an inherited skip would silently keep
        // it out of use (see `QuotaCooldown.bind`).
        cooldown.bind(members)
        /**
         * Members currently skipped because they answered "out of credit" within the window.
         *
         * 🔴 Owner decision 2026-11-19 (30 minutes). This is the fact that makes the skip honest:
         * a reordering the user did not ask for must be visible, or the panel would be describing a
         * priority order the router is not using. `retryInMs` is computed server-side so the reading
         * does not depend on the browser's clock.
         */
        const cooling = cooldown.active(Date.now())
        return {
          members,
          dangling: members.filter((id) => !known.has(id)),
          ...serving === undefined ? {} : { serving },
          position,
          exhausted: status.isExhausted,
          ...cooling.length === 0 ? {} : { cooling },
          /**
           * 🔴 Whether the last successful request left the CHOSEN channel for this member.
           *
           * With a plain channel selected, the sidebar must say 「没余额，已自动切到供应组 · X」 rather
           * than naming X as if the user had picked it. Two facts are needed together and neither
           * is enough alone, so both travel: `servedByFallback` says WHY, `isMember` confirms the
           * served channel really is one of the group's.
           */
          viaFallback: status.servedByFallback && status.isMember(serving),
          ...lastTried === undefined ? {} : { lastTried },
          ...last === undefined ? {} : { lastSwitch: last },
        }
      },
      describeKey: async (ref: string) => {
        const seam = credentials()
        if (seam?.describe === undefined) return { configured: process.env[ref] !== undefined, source: 'env' }
        try {
          return await seam.describe(ref)
        } catch {
          return { configured: false }
        }
      },
      // Same resolver as the writer (see `makeRecorder`): a reader that recomputed this
      // independently could disagree with the file the plugin actually appends to.
      ledgerDir: () => {
        const live = (ctx as unknown as { fiber?: { config?: PluginConfigValue } }).fiber?.config ?? config
        return ledgerDirectory(live.usage?.path)
      },
    })
  }
}
