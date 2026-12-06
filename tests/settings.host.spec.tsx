/** Host settings persist in the plugin-owned JSON file and use Connection RPC. */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import type { ConnectionRpcHandler, PeerScope } from '@deepseek-ai/dsh-client-connection'
import { afterEach, describe, expect, it } from 'vitest'
import { STREAM_PACKAGE_NAME, STREAM_PACKAGE_VERSION } from '../src/package-meta.ts'
import { apply, Config, StreamSettingsSchema } from '../src/plugin.ts'
import { STREAM_SETTINGS_RPC, STREAM_SETTINGS_RPC_CHANNEL } from '../src/settings-api.ts'
import { DEFAULT_STREAM_SETTINGS } from '../src/settings.ts'

interface RpcRegistration {
  channel: string
  handler: ConnectionRpcHandler
}

const tempDirs = new Set<string>()
const originalDshHome = process.env.DSH_HOME
const peer = { principal: { kind: 'owner' } } as PeerScope
const signal = () => new AbortController().signal

afterEach(() => {
  for (const directory of tempDirs) rmSync(directory, { recursive: true, force: true })
  tempDirs.clear()
  if (originalDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = originalDshHome
})

function profileBaseUrl(specifier: string, bundled = true): string {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-smooth-stream-profile-'))
  tempDirs.add(directory)
  writeFileSync(join(directory, 'package.json'), JSON.stringify({
    name: 'dsh-profile-test',
    private: true,
    dsh: { profile: { bundles: bundled ? [STREAM_PACKAGE_NAME] : [] } },
    dependencies: { [STREAM_PACKAGE_NAME]: specifier },
  }), 'utf8')
  return `${pathToFileURL(directory).href}/`
}

async function mountHost(baseUrl: string, sharedHome?: string): Promise<{
  ctx: Context
  fiber: ReturnType<Context['plugin']>
  registration: RpcRegistration
  removed: () => number
  settingsFile: string
}> {
  const home = sharedHome ?? mkdtempSync(join(tmpdir(), 'dsh-smooth-stream-home-'))
  if (sharedHome === undefined) tempDirs.add(home)
  process.env.DSH_HOME = home
  const ctx = new Context()
  ctx.baseUrl = baseUrl
  let registration: RpcRegistration | undefined
  let removeCalls = 0
  ctx.provide('connection', {
    baseUrl,
    rpc: {
      handle(channel: string, handler: ConnectionRpcHandler): () => Promise<void> {
        registration = { channel, handler }
        return async () => { removeCalls += 1 }
      },
    },
  } as never)
  ctx.provide('webServer', { tapIndex: () => () => {}, register: () => () => {} } as never)
  const fiber = ctx.plugin({ apply, Config })
  await fiber.await()
  if (registration === undefined) throw new Error('smooth-stream RPC was not registered')
  return {
    ctx,
    fiber,
    registration,
    removed: () => removeCalls,
    settingsFile: join(home, 'storages', 'smooth-stream-settings.json'),
  }
}

describe('smooth-stream host settings', () => {
  it.each(['replay', 'catch-up', 'latest', { obsolete: true }])(
    'ignores retired recovery and fade settings from saved files and older clients: %j',
    async (backgroundRecovery: 'replay' | 'catch-up' | 'latest' | { obsolete: boolean }) => {
      const home = mkdtempSync(join(tmpdir(), 'dsh-smooth-stream-legacy-home-'))
      tempDirs.add(home)
      mkdirSync(join(home, 'storages'))
      const tuning = { ...DEFAULT_STREAM_SETTINGS.debugTuning, cadenceClamp: 5, springDamping: 31 }
      writeFileSync(join(home, 'storages', 'smooth-stream-settings.json'), JSON.stringify({
        ...DEFAULT_STREAM_SETTINGS,
        enabled: false,
        controlScroll: false,
        motionPreference: 'force-reduced',
        logarithmicFade: false,
        debugTuningEnabled: true,
        debugTuning: tuning,
        backgroundRecovery,
        foregroundRecoveryDelayMs: 'obsolete-delay',
      }), 'utf8')
      const host = await mountHost(profileBaseUrl(`link:${process.cwd()}`), home)
      const expected = {
        enabled: false, controlScroll: false, motionPreference: 'force-reduced',
      }
      const read = await host.registration.handler(STREAM_SETTINGS_RPC.read, {}, signal(), peer)
      expect(read).toMatchObject({ ok: true, value: expected })
      expect(read).not.toHaveProperty('value.logarithmicFade')
      expect(read).not.toHaveProperty('value.backgroundRecovery')
      expect(read).not.toHaveProperty('value.foregroundRecoveryDelayMs')
      expect(await host.registration.handler(STREAM_SETTINGS_RPC.debugRead, {}, signal(), peer))
        .toMatchObject({ ok: true, value: { debugTuningEnabled: true, tuning } })
      const written = await host.registration.handler(STREAM_SETTINGS_RPC.write, {
        thinkAutoExpand: false, backgroundRecovery, foregroundRecoveryDelayMs: -999,
      }, signal(), peer)
      expect(written).toMatchObject({ ok: true, value: { ...expected, thinkAutoExpand: false } })
      expect(written).not.toHaveProperty('value.backgroundRecovery')
      const persisted = JSON.parse(readFileSync(host.settingsFile, 'utf8'))
      expect(persisted).toMatchObject({ ...expected, thinkAutoExpand: false, debugTuningEnabled: true, debugTuning: tuning })
      expect(persisted).not.toHaveProperty('logarithmicFade')
      expect(persisted).not.toHaveProperty('backgroundRecovery')
      expect(persisted).not.toHaveProperty('foregroundRecoveryDelayMs')
      await host.fiber.dispose()
    },
  )

  it('defaults physical tuning off and validates the independent flag and cadence', async () => {
    expect(StreamSettingsSchema({} as typeof DEFAULT_STREAM_SETTINGS).debugTuningEnabled).toBe(false)
    expect(DEFAULT_STREAM_SETTINGS.debugTuning).toEqual({
      revealScale: 0.95,
      queuePressure: 1.2,
      maxRevealCps: 330,
      cadenceClamp: 16,
      maxFrameDeltaMs: 120,
      springStiffness: 90,
      springDamping: 50,
      springMass: 1.2,
      runwayPx: 0,
      reserveResponseMs: 330,
      backpressureMinScale: 1,
    })
    const host = await mountHost(profileBaseUrl(`link:${process.cwd()}`))
    expect(await host.registration.handler(STREAM_SETTINGS_RPC.debugRead, {}, signal(), peer))
      .toMatchObject({ ok: true, value: { debugEnabled: false, debugTuningEnabled: false } })
    const tuning = { ...DEFAULT_STREAM_SETTINGS.debugTuning, cadenceClamp: 5 }
    expect(await host.registration.handler(STREAM_SETTINGS_RPC.debugWrite, {
      debugEnabled: false, debugTuningEnabled: true, tuning,
    }, signal(), peer)).toMatchObject({ ok: true, value: { debugEnabled: false, debugTuningEnabled: true, tuning } })
    const persisted = readFileSync(host.settingsFile, 'utf8')
    for (const payload of [
      { debugTuningEnabled: 'true' },
      ...[0, 301, 1.5, '5'].map(cadenceClamp => ({ tuning: { ...tuning, cadenceClamp } })),
    ]) {
      expect(await host.registration.handler(STREAM_SETTINGS_RPC.debugWrite, payload, signal(), peer))
        .toMatchObject({ ok: false, error: { code: 'settings-rejected' } })
      expect(readFileSync(host.settingsFile, 'utf8')).toBe(persisted)
    }
    expect(await host.registration.handler(STREAM_SETTINGS_RPC.write, {
      debugTuningEnabled: false,
    }, signal(), peer)).toMatchObject({ ok: true })
    expect(await host.registration.handler(STREAM_SETTINGS_RPC.debugRead, {}, signal(), peer))
      .toMatchObject({ ok: true, value: { debugTuningEnabled: false, tuning } })
    await host.fiber.dispose()
  })

  it('persists cadence up to 300 on both write routes and reloads the maximum', async () => {
    const host = await mountHost(profileBaseUrl(`link:${process.cwd()}`))
    const home = process.env.DSH_HOME as string
    const call = (endpoint: string, payload: unknown) => host.registration.handler(endpoint, payload, signal(), peer)
    for (const cadenceClamp of [1, 25, 300]) {
      const tuning = { ...DEFAULT_STREAM_SETTINGS.debugTuning, cadenceClamp }
      expect(await call(STREAM_SETTINGS_RPC.debugWrite, { tuning }))
        .toMatchObject({ ok: true, value: { tuning: { cadenceClamp } } })
      expect(await call(STREAM_SETTINGS_RPC.write, { debugTuning: tuning })).toMatchObject({ ok: true })
      expect(JSON.parse(readFileSync(host.settingsFile, 'utf8')).debugTuning.cadenceClamp).toBe(cadenceClamp)
    }
    const persisted = readFileSync(host.settingsFile, 'utf8')
    for (const cadenceClamp of [0, 301, 1.5, '300', null, Number.NaN, Number.POSITIVE_INFINITY]) {
      const tuning = { ...DEFAULT_STREAM_SETTINGS.debugTuning, cadenceClamp }
      for (const [endpoint, payload] of [
        [STREAM_SETTINGS_RPC.debugWrite, { tuning }],
        [STREAM_SETTINGS_RPC.write, { debugTuning: tuning }],
      ] as const) {
        expect(await call(endpoint, payload)).toMatchObject({ ok: false, error: { code: 'settings-rejected' } })
        expect(readFileSync(host.settingsFile, 'utf8')).toBe(persisted)
      }
    }
    await host.fiber.dispose()
    const reloaded = await mountHost(profileBaseUrl(`link:${process.cwd()}`), home)
    expect(await reloaded.registration.handler(STREAM_SETTINGS_RPC.debugRead, {}, signal(), peer))
      .toMatchObject({ ok: true, value: { tuning: { cadenceClamp: 300 } } })
    await reloaded.fiber.dispose()
  })

  it('persists frame time limits, rejects invalid values on both write routes, and accepts legacy tuning', async () => {
    const host = await mountHost(profileBaseUrl(`link:${process.cwd()}`))
    const home = process.env.DSH_HOME as string
    const call = (endpoint: string, payload: unknown) => host.registration.handler(endpoint, payload, signal(), peer)
    for (const maxFrameDeltaMs of [16, 1000, 500]) {
      expect(await call(STREAM_SETTINGS_RPC.debugWrite, {
        tuning: { ...DEFAULT_STREAM_SETTINGS.debugTuning, maxFrameDeltaMs },
      })).toMatchObject({ ok: true, value: { tuning: { maxFrameDeltaMs } } })
    }
    const persisted = readFileSync(host.settingsFile, 'utf8')
    for (const maxFrameDeltaMs of [0, 15, 1001, 120.5, '120', null, Number.NaN, Number.POSITIVE_INFINITY]) {
      const tuning = { ...DEFAULT_STREAM_SETTINGS.debugTuning, maxFrameDeltaMs }
      for (const [endpoint, payload] of [
        [STREAM_SETTINGS_RPC.debugWrite, { tuning }],
        [STREAM_SETTINGS_RPC.write, { debugTuning: tuning }],
      ] as const) {
        expect(await call(endpoint, payload)).toMatchObject({ ok: false, error: { code: 'settings-rejected' } })
        expect(readFileSync(host.settingsFile, 'utf8')).toBe(persisted)
      }
    }
    const { maxFrameDeltaMs: _limit, ...legacy } = DEFAULT_STREAM_SETTINGS.debugTuning
    expect(await call(STREAM_SETTINGS_RPC.debugWrite, { tuning: legacy }))
      .toMatchObject({ ok: true, value: { tuning: { maxFrameDeltaMs: 500 } } })
    await host.fiber.dispose()
    const reloaded = await mountHost(profileBaseUrl(`link:${process.cwd()}`), home)
    expect(await reloaded.registration.handler(STREAM_SETTINGS_RPC.debugRead, {}, signal(), peer))
      .toMatchObject({ ok: true, value: { tuning: { maxFrameDeltaMs: 500 } } })
    await reloaded.fiber.dispose()
    const saved = JSON.parse(readFileSync(host.settingsFile, 'utf8'))
    delete saved.debugTuning.maxFrameDeltaMs
    writeFileSync(host.settingsFile, JSON.stringify(saved), 'utf8')
    const oldFile = await mountHost(profileBaseUrl(`link:${process.cwd()}`), home)
    expect(await oldFile.registration.handler(STREAM_SETTINGS_RPC.debugRead, {}, signal(), peer))
      .toMatchObject({ ok: true, value: { tuning: { maxFrameDeltaMs: 120 } } })
    await oldFile.fiber.dispose()
  })

  it.each([false, true])('preserves legacy effective tuning when debugEnabled=%s', async (debugEnabled: boolean) => {
    const host = await mountHost(profileBaseUrl(`link:${process.cwd()}`))
    await host.registration.handler(STREAM_SETTINGS_RPC.debugWrite, { debugEnabled }, signal(), peer)
    const home = process.env.DSH_HOME as string
    const saved = JSON.parse(readFileSync(host.settingsFile, 'utf8'))
    delete saved.debugTuningEnabled
    writeFileSync(host.settingsFile, JSON.stringify(saved), 'utf8')
    await host.fiber.dispose()
    const reloaded = await mountHost(profileBaseUrl(`link:${process.cwd()}`), home)
    expect(await reloaded.registration.handler(STREAM_SETTINGS_RPC.debugRead, {}, signal(), peer))
      .toMatchObject({ ok: true, value: { debugEnabled, debugTuningEnabled: debugEnabled } })
    await reloaded.registration.handler(STREAM_SETTINGS_RPC.debugWrite, { debugEnabled: !debugEnabled }, signal(), peer)
    expect(JSON.parse(readFileSync(reloaded.settingsFile, 'utf8'))).toMatchObject({
      debugEnabled: !debugEnabled, debugTuningEnabled: debugEnabled,
    })
    await reloaded.fiber.dispose()
    const explicit = await mountHost(profileBaseUrl(`link:${process.cwd()}`), home)
    expect(await explicit.registration.handler(STREAM_SETTINGS_RPC.debugRead, {}, signal(), peer))
      .toMatchObject({ ok: true, value: { debugEnabled: !debugEnabled, debugTuningEnabled: debugEnabled } })
    await explicit.fiber.dispose()
  })

  it('persists updates, preserves omitted values, and rejects invalid input atomically', async () => {
    const host = await mountHost(profileBaseUrl(`link:${process.cwd()}`))
    const { registration } = host
    const legacyWrite = await registration.handler(STREAM_SETTINGS_RPC.write, { enabled: false, logarithmicFade: false }, signal(), peer)
    expect(legacyWrite).toMatchObject({ ok: true, value: { enabled: false } })
    expect(legacyWrite).not.toHaveProperty('value.logarithmicFade')
    expect(await registration.handler(STREAM_SETTINGS_RPC.write, { controlScroll: false }, signal(), peer))
      .toMatchObject({ ok: true, value: { enabled: false, controlScroll: false } })
    const beforeInvalid = readFileSync(host.settingsFile, 'utf8')
    for (const invalid of [
      { enabled: true, thinkAutoExpand: 'false' },
      { motionPreference: 'shake' },
      { unknownOption: true },
      { debugTuning: { ...DEFAULT_STREAM_SETTINGS.debugTuning, springMass: 99 } },
      null,
      [],
    ]) {
      expect(await registration.handler(STREAM_SETTINGS_RPC.write, invalid, signal(), peer)).toMatchObject({
        ok: false,
        error: { code: 'settings-rejected' },
      })
      expect(readFileSync(host.settingsFile, 'utf8')).toBe(beforeInvalid)
    }
    const persisted = JSON.parse(beforeInvalid)
    expect(persisted).toMatchObject({ enabled: false, controlScroll: false })
    expect(persisted).not.toHaveProperty('logarithmicFade')
    await host.fiber.dispose()
  })

  it('reads defaults and debug settings, writes tuning, and disposes registration', async () => {
    const host = await mountHost(profileBaseUrl(`link:${process.cwd()}`))
    expect(host.registration.channel).toBe(STREAM_SETTINGS_RPC_CHANNEL)
    expect(await host.registration.handler(STREAM_SETTINGS_RPC.read, {}, signal(), peer)).toMatchObject({
      ok: true,
      value: {
        version: STREAM_PACKAGE_VERSION,
        installation: 'development',
        writable: true,
        enabled: DEFAULT_STREAM_SETTINGS.enabled,
        controlScroll: DEFAULT_STREAM_SETTINGS.controlScroll,
        motionPreference: DEFAULT_STREAM_SETTINGS.motionPreference,
        thinkAutoExpand: DEFAULT_STREAM_SETTINGS.thinkAutoExpand,
        fastFold: DEFAULT_STREAM_SETTINGS.fastFold,
        fastPipeline: DEFAULT_STREAM_SETTINGS.fastPipeline,
        keepStreamOnToolCall: DEFAULT_STREAM_SETTINGS.keepStreamOnToolCall,
        canUpgrade: false,
      },
    })
    expect(await host.registration.handler(STREAM_SETTINGS_RPC.debugWrite, {
      debugEnabled: true,
      tuning: { ...DEFAULT_STREAM_SETTINGS.debugTuning, springDamping: 31 },
    }, signal(), peer)).toMatchObject({ ok: true, value: { debugEnabled: true, tuning: { springDamping: 31 } } })
    const debugFile = JSON.parse(readFileSync(host.settingsFile, 'utf8'))
    expect(debugFile).toMatchObject({ debugEnabled: true, debugTuning: { springDamping: 31 } })
    expect(await host.registration.handler(STREAM_SETTINGS_RPC.debugWrite, {
      debugEnabled: false,
      tuning: { ...DEFAULT_STREAM_SETTINGS.debugTuning, springMass: 99 },
    }, signal(), peer)).toMatchObject({ ok: false, error: { code: 'settings-rejected' } })
    expect(JSON.parse(readFileSync(host.settingsFile, 'utf8'))).toEqual(debugFile)

    await host.fiber.dispose()
    expect(host.removed()).toBe(1)
  })

  it('loads valid persisted values and falls back to defaults for invalid files', async () => {
    const host = await mountHost(profileBaseUrl(`link:${process.cwd()}`))
    await host.registration.handler(STREAM_SETTINGS_RPC.write, { enabled: false }, signal(), peer)
    const sharedHome = process.env.DSH_HOME as string
    await host.fiber.dispose()

    const reloaded = await mountHost(profileBaseUrl(`link:${process.cwd()}`), sharedHome)
    expect(await reloaded.registration.handler(STREAM_SETTINGS_RPC.read, {}, signal(), peer))
      .toMatchObject({ ok: true, value: { enabled: false } })
    writeFileSync(reloaded.settingsFile, JSON.stringify({ enabled: 'invalid' }), 'utf8')
    await reloaded.fiber.dispose()

    const fallback = await mountHost(profileBaseUrl(`link:${process.cwd()}`), sharedHome)
    expect(await fallback.registration.handler(STREAM_SETTINGS_RPC.read, {}, signal(), peer))
      .toMatchObject({ ok: true, value: { enabled: DEFAULT_STREAM_SETTINGS.enabled } })
    await fallback.fiber.dispose()
  })

  it('reads the running package version from its manifest', () => {
    const manifest = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8')) as { name: string; version: string }
    expect(STREAM_PACKAGE_NAME).toBe(manifest.name)
    expect(STREAM_PACKAGE_VERSION).toBe(manifest.version)
  })

  it('enables upgrade only for a confirmed npm profile dependency', async () => {
    const npm = await mountHost(profileBaseUrl('^0.1.0'))
    expect(await npm.registration.handler(STREAM_SETTINGS_RPC.read, {}, signal(), peer))
      .toMatchObject({ ok: true, value: { installation: 'npm', canUpgrade: true } })
    await npm.fiber.dispose()

    const unmanaged = await mountHost(profileBaseUrl('workspace:*'))
    expect(await unmanaged.registration.handler(STREAM_SETTINGS_RPC.read, {}, signal(), peer))
      .toMatchObject({ ok: true, value: { installation: 'unmanaged', canUpgrade: false } })
    await unmanaged.fiber.dispose()
  })
})
