import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SessionPlayback, type PlaybackSegment } from '../src/client/sessionPlayback.ts'
import { DEFAULT_STREAM_DEBUG_TUNING } from '../src/settings.ts'

type Frame = (time: number) => void

let time: number
let nextFrame: number
let frames: Map<number, Frame>
const engines: SessionPlayback[] = []

function createPlayback(charsPerSecond = 1000, maxLagChars?: number): SessionPlayback {
  const playback = new SessionPlayback({
    requestFrame: callback => {
      const id = nextFrame++
      frames.set(id, callback)
      return id
    },
    cancelFrame: id => { frames.delete(id) },
    now: () => time,
    charsPerSecond,
    // These legacy queue fixtures opt out of production tuning caps; individual
    // tuning regressions below install explicit runtime limits instead.
    tuning: { queuePressure: 0, maxRevealCps: Math.max(1000, charsPerSecond), cadenceClamp: 1_000_000 },
    ...(maxLagChars === undefined ? {} : { maxLagChars }),
  })
  engines.push(playback)
  return playback
}

function segment(
  id: string,
  order: readonly number[],
  text: string,
  sealed = true,
  hidden = false,
): PlaybackSegment {
  return { id, order, text, sealed, hidden }
}

async function settle(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

function paint(milliseconds = 1): void {
  time += milliseconds
  const next = frames.entries().next().value as [number, Frame] | undefined
  if (!next) throw new Error('expected a scheduled animation frame')
  frames.delete(next[0])
  next[1](time)
}

beforeEach(() => {
  time = 0
  nextFrame = 1
  frames = new Map()
})

afterEach(() => {
  for (const engine of engines.splice(0)) engine.dispose()
  frames.clear()
  vi.restoreAllMocks()
})

describe('SessionPlayback', () => {
  it('re-arms a queue when the host drops its pending RAF callback', async () => {
    const playback = createPlayback()
    const text = 'queued text '.repeat(20)
    playback.upsert('owner', [segment('source', [0], text)], true)
    await settle()
    expect(frames.size).toBe(1)
    const staleCallback = [...frames.values()][0]!

    // Android WebView can discard the callback while leaving the engine's
    // numeric frame handle alive. A later source update then cannot schedule a
    // replacement until the lifecycle wake path clears that stale handle.
    frames.clear()
    playback.upsert('owner', [segment('source', [0], `${text}after resume`)], true)
    await settle()
    expect(frames.size).toBe(0)

    playback.wake()
    await settle()
    expect(frames.size).toBe(1)
    staleCallback(time + 16)
    expect(frames.size).toBe(1)
    paint(16)
    await settle()
    expect(playback.read('source').text.length).toBeGreaterThan(0)
    expect(playback.read('source').pending).toBe(true)
  })

  it.each([80, 160, 320])('registers and removes %i independent history owners without rebuilding the full queue', async (count: number) => {
    const playback = createPlayback()
    const state = playback as unknown as {
      owners: Map<string, unknown>
      orderedIndices: Map<string, number>
      rebuildOrder(): void
    }
    const owners = vi.spyOn(state.owners, Symbol.iterator)
    const rebuild = vi.spyOn(state, 'rebuildOrder')
    const writes = vi.spyOn(state.orderedIndices, 'set')
    // A Flow registers each source separately; one bulk history owner misses
    // the mount-time cost, including multiple blocks belonging to one node.
    for (let index = 0; index < count; index++) {
      playback.upsert(`history-owner:${index}`, Array.from({ length: 3 }, (_, block) =>
        segment(`history:${index}:${block}`, [index, block], 'already visible')), false)
      expect(playback.readCurrent(`history:${index}:2`)).toEqual({
        text: 'already visible', entered: true, pending: false,
      })
    }
    await settle()
    expect(owners).not.toHaveBeenCalled()
    expect(rebuild).not.toHaveBeenCalled()
    expect(writes).toHaveBeenCalledTimes(count * 3)

    writes.mockClear()
    // Tail departure needs no index rewrites for surviving history sources.
    for (let index = count - 1; index >= 0; index--) playback.remove(`history-owner:${index}`)
    await settle()
    expect(owners).not.toHaveBeenCalled()
    expect(rebuild).not.toHaveBeenCalled()
    expect(writes).not.toHaveBeenCalled()
    expect(playback.read('history:0:0').entered).toBe(false)
  })

  it.each([80, 160, 320])('adopts only new blocks while %i independent owners mount with playback disabled', async (count: number) => {
    const playback = createPlayback()
    playback.setEnabled(false)
    const consume = vi.spyOn(playback as unknown as { consumeTo(...args: unknown[]): void }, 'consumeTo')
    for (let index = 0; index < count; index++) {
      playback.upsert(`owner:${index}`, Array.from({ length: 3 }, (_, block) =>
        segment(`source:${index}:${block}`, [index, block], 'native snapshot', index % 2 === 0)), true)
    }
    expect(consume).toHaveBeenCalledTimes(count * 3)
    await settle()
    expect(playback.read('source:0:0').text).toBe('native snapshot')
    expect(playback.read(`source:${count - 1}:2`).text).toBe('native snapshot')
    expect(frames.size).toBe(0)
  })

  it.each(['upsert', 'updateSegments', 'patch'] as const)('keeps disabled edits through %s local without hiding completed successors', async (method: 'upsert' | 'updateSegments' | 'patch') => {
    const playback = createPlayback()
    playback.upsert('history', Array.from({ length: 1000 }, (_, index) =>
      segment(`history:${index}`, [index], 'history')), false)
    playback.upsert('source', [segment('edited', [1000], 'before')], false)
    playback.upsert('successor', [segment('successor', [1001], 'still visible')], true)
    playback.setEnabled(false)
    await settle()
    const consume = vi.spyOn(playback as unknown as { consumeTo(...args: unknown[]): void }, 'consumeTo')
    for (let index = 0; index < 20; index++) {
      const sources = [{ ...segment('edited', [1000], `rewrite ${index}`, false), generation: index }]
      if (method === 'patch') playback.patch('source', sources, [], true)
      else playback[method]('source', sources, true)
      expect(playback.readCurrent('successor').text).toBe('still visible')
      expect(playback.readCurrent('edited').text).toBe(`rewrite ${index}`)
    }
    expect(consume).toHaveBeenCalledTimes(20)
    await settle()
    expect(frames.size).toBe(0)
  })

  it('patches tail sources without walking history owners or rebuilding all queue indices', async () => {
    const playback = createPlayback()
    for (let index = 0; index < 80; index++) {
      playback.upsert(`history-owner:${index}`, [segment(`history:${index}`, [0, index], 'old')], false)
    }
    await settle()
    const state = playback as unknown as { owners: Map<string, unknown>; orderedIndices: Map<string, number>; rebuildOrder(): void }
    const owners = vi.spyOn(state.owners, Symbol.iterator)
    const rebuild = vi.spyOn(state, 'rebuildOrder')
    const writes = vi.spyOn(state.orderedIndices, 'set')
    for (let index = 0; index < 160; index++) {
      playback.patch('card', [segment(`leaf:${index}`, [1, index], 'x')], [], true)
      await settle()
    }
    expect(owners).not.toHaveBeenCalled()
    expect(rebuild).not.toHaveBeenCalled()
    expect(writes).toHaveBeenCalledTimes(160)
    paint(120)
    await settle()
    paint(120)
    await settle()
    expect(playback.read('leaf:159')).toMatchObject({ text: 'x', entered: true, pending: false })
  })

  it('keeps registration precedence when an earlier owner acquires a duplicate ID later', async () => {
    const playback = createPlayback()
    playback.upsert('older', [segment('old-only', [0], '')], false)
    playback.upsert('newer', [segment('shared', [2], 'newer')], false)
    playback.patch('older', [segment('shared', [2], 'older')], [], false)
    await settle()
    expect(playback.read('shared').text).toBe('newer')
    playback.patch('newer', [], ['shared'], false)
    await settle()
    expect(playback.read('shared').text).toBe('older')
    playback.upsert('older', [segment('replacement', [3], 'replacement')], false)
    playback.patch('newer', [segment('shared', [2], 'new source')], [], false)
    await settle()
    expect(playback.read('shared').text).toBe('new source')
    playback.remove('newer')
    await settle()
    expect(playback.read('shared').entered).toBe(false)
  })

  it('preserves shared state while upsert membership changes keep the newest owner order', async () => {
    const playback = createPlayback()
    const ordered = () => (playback as unknown as { ordered: PlaybackSegment[] }).ordered.map(source => source.id)
    playback.upsert('older', [segment('shared', [1], 'initial')], false)
    playback.upsert('middle', [segment('middle', [3], 'middle')], false)
    playback.upsert('newer', [segment('shared', [5], 'newer')], false)
    // Even a non-active owner synchronously updates the shared source state.
    // Its structural edit must not steal order from the later registration.
    playback.upsert('older', [segment('shared', [1], 'updated'), segment('extra', [2], 'extra')], false)
    expect(playback.readCurrent('shared').text).toBe('updated')
    expect(ordered()).toEqual(['extra', 'middle', 'shared'])
    playback.remove('newer')
    expect(playback.readCurrent('shared').text).toBe('updated')
    expect(ordered()).toEqual(['shared', 'extra', 'middle'])
    playback.upsert('older', [segment('extra', [6], 'moved')], false)
    expect(playback.readCurrent('shared').entered).toBe(false)
    expect(ordered()).toEqual(['middle', 'extra'])
    await settle()
    expect(playback.read('extra').text).toBe('moved')
  })

  it('updates shifted indices on interior insertion and removal, then falls back safely for a real reorder', async () => {
    const playback = createPlayback()
    playback.patch('owner', [segment('a', [1], 'a'), segment('c', [3], 'c')], [], true)
    playback.patch('owner', [segment('b', [2], 'b')], [], true)
    playback.patch('owner', [segment('d', [4], 'd')], ['c'], true)
    await settle()
    paint()
    await settle()
    expect(playback.read('a').text).toBe('a')
    expect(playback.read('b').text).toBe('')
    paint()
    await settle()
    expect(playback.read('b').text).toBe('b')
    playback.patch('owner', [segment('d', [0], 'D', false)], [], true)
    await settle()
    paint()
    await settle()
    expect(playback.read('d').text).toBe('D')
    expect(playback.read('c').entered).toBe(false)
    const indices = (playback as unknown as { orderedIndices: Map<string, number> }).orderedIndices
    expect([...indices.entries()]).toEqual([['d', 0], ['a', 1], ['b', 2]])
  })

  it('omits a source removed from a later subscription during the same notification', async () => {
    const playback = createPlayback()
    const later = vi.fn()
    let removeLater: () => void = () => {}
    playback.subscribeSourceChanges(['a'], () => { removeLater() })
    const off = playback.subscribeSourceChanges(['a', 'b'], later)
    removeLater = () => off.remove('a')
    playback.upsert('owner', [segment('a', [1], ''), segment('b', [2], '')], true)
    await settle()
    expect(later).toHaveBeenCalledExactlyOnceWith(['b'])
  })

  it('updates subscription membership in place and cannot revive a cancelled subscription', async () => {
    const playback = createPlayback()
    const listener = vi.fn()
    const off = playback.subscribeSourceChanges(['a'], listener)
    off.add('b')
    off.add('b')
    off.remove('a')
    playback.upsert('owner', [segment('a', [1], ''), segment('b', [2], '')], true)
    await settle()
    expect(listener).toHaveBeenCalledExactlyOnceWith(['b'])
    listener.mockClear()
    off.remove('b')
    off.add('a')
    playback.patch('owner', [segment('a', [1], 'new a')], [], true)
    await settle()
    expect(listener).toHaveBeenCalledExactlyOnceWith(['a'])
    off()
    off.add('b')
    listener.mockClear()
    playback.patch('owner', [segment('b', [2], 'new b')], [], true)
    await settle()
    expect(listener).not.toHaveBeenCalled()
    playback.dispose()
    const disposed = playback.subscribeSourceChanges(['a'], listener)
    disposed.add('b')
    disposed.remove('a')
    disposed()
  })

  it('batches owner registration and serializes by lexicographic order on one clock', async () => {
    const playback = createPlayback()
    playback.upsert('later', [segment('later', [2], 'later')], true)
    playback.upsert('earlier', [segment('early', [1, 4], 'early')], true)
    expect(frames.size).toBe(0)
    await settle()
    expect(frames.size).toBe(1)

    paint(2)
    await settle()
    expect(playback.read('early').text).toBe('ea')
    expect(playback.read('later')).toMatchObject({ text: '', entered: false, pending: true })
    expect(frames.size).toBe(1)
    paint(1)
    await settle()
    expect(playback.read('early').text).toBe('ear')
    paint(1)
    await settle()
    expect(playback.read('early').text).toBe('earl')
    paint(1)
    await settle()
    expect(playback.read('early').text).toBe('early')
    expect(playback.read('later')).toMatchObject({ text: '', entered: true, pending: true })
    paint(2)
    await settle()
    expect(playback.read('later').text).toBe('la')
  })

  it('stops at a silent unsealed head and resumes on append and block-end seal', async () => {
    const playback = createPlayback()
    playback.upsert('stream', [segment('open', [1], 'a', false)], true)
    playback.upsert('next', [segment('next', [2], 'b')], true)
    await settle()
    paint()
    await settle()
    expect(playback.read('open')).toMatchObject({ text: 'a', entered: true, pending: true })
    expect(frames.size).toBe(0)
    expect(playback.read('next').entered).toBe(false)

    playback.upsert('stream', [segment('open', [1], 'ab', false)], true)
    await settle()
    expect(frames.size).toBe(1)
    paint()
    await settle()
    expect(playback.read('open').text).toBe('ab')
    expect(frames.size).toBe(0)

    playback.upsert('stream', [segment('open', [1], 'ab', true)], true)
    await settle()
    expect(playback.read('open').pending).toBe(false)
    expect(frames.size).toBe(1)
    paint()
    await settle()
    expect(playback.read('next').text).toBe('b')
  })

  it.each(['upsert', 'updateSegments', 'patch'] as const)(
    'preserves same-generation progress when sealed text resumes through %s', async (method: 'upsert' | 'updateSegments' | 'patch') => {
      const playback = createPlayback()
      const original = '😀first thought'
      const body = (text: string, sealed: boolean): PlaybackSegment => ({
        ...segment('body', [1], text, sealed), generation: 'same-attempt',
      })
      const next = segment('next', [2], 'next')
      const update = (text: string, sealed: boolean) => {
        const segments = [body(text, sealed), next]
        if (method === 'patch') playback.patch('owner', segments, [], true)
        else playback[method]('owner', segments, true)
      }
      playback.upsert('owner', [body(original, true), next], true)
      await settle()
      paint(2)
      await settle()
      const prefix = playback.read('body').text
      expect(prefix).toBe('😀f')

      // A seal describes a protocol boundary, not a new source generation.
      // Reopening it must retain even a partially revealed prefix.
      update(original, false)
      expect(playback.readCurrent('body')).toMatchObject({ text: prefix, entered: true, pending: true })
      await settle()
      const second = `${original}\n\nsecond thought`
      update(second, false)
      expect(playback.readCurrent('body').text).toBe(prefix)
      await settle()
      paint(100)
      await settle()
      expect(playback.read('body')).toEqual({ text: second, entered: true, pending: true })
      expect(playback.read('next').entered).toBe(false)

      update(second, true)
      await settle()
      paint(100)
      await settle()
      expect(playback.read('next').text).toBe('next')

      // The same rule applies after the old body has completely drained.
      const third = `${second}\n\nthird thought`
      update(third, false)
      expect(playback.readCurrent('body')).toEqual({ text: second, entered: true, pending: true })
      await settle()
      expect(playback.read('next').entered).toBe(false)
      paint(1)
      await settle()
      expect(playback.read('body').text).toBe(`${second}\n`)
      update(third, true)
      await settle()
      paint(100)
      await settle()
      expect(playback.read('body')).toEqual({ text: third, entered: true, pending: false })
      expect(playback.read('next').text).toBe('next')
    },
  )

  it.each(['upsert', 'updateSegments', 'patch'] as const)(
    'retains partial and complete progress when a final snapshot removes trailing newlines through %s', async (method: 'upsert' | 'updateSegments' | 'patch') => {
      for (const ending of ['\n\n', '\r\n\r\n']) {
        for (const complete of [false, true]) {
          const playback = createPlayback()
          const final = '😀first\n\nsecond\n\nthird'
          const body = (text: string, sealed: boolean): PlaybackSegment => ({
            ...segment('body', [1], text, sealed), generation: 'same-attempt',
          })
          const next = segment('next', [2], 'next')
          playback.upsert('owner', [body(final + ending, false), next], true)
          await settle()
          paint(complete ? 100 : 2)
          await settle()
          const prefix = playback.read('body').text
          expect(prefix).toBe(complete ? final + ending : '😀f')
          const segments = [body(final, true), next]
          if (method === 'patch') playback.patch('owner', segments, [], true)
          else playback[method]('owner', segments, true)
          expect(playback.readCurrent('body')).toEqual({
            text: complete ? final : prefix, entered: true, pending: !complete,
          })
          await settle()
          if (!complete) expect(playback.read('next').entered).toBe(false)
          paint(100)
          await settle()
          expect(playback.read('body')).toEqual({ text: final, entered: true, pending: false })
          expect(playback.read('next').text).toBe('next')
        }
      }
    },
  )

  it.each(['generation', 'open', 'rewrite', 'spaces', 'unknown'] as const)(
    'does not treat %s changes as a final newline correction', async (change: 'generation' | 'open' | 'rewrite' | 'spaces' | 'unknown') => {
      const playback = createPlayback()
      const original = change === 'spaces' ? '😀first  ' : '😀first\n\n'
      const source = { ...segment('body', [1], original, false),
        ...(change === 'unknown' ? {} : { generation: 'first' }) }
      playback.upsert('owner', [source], true)
      await settle()
      paint(2)
      await settle()
      expect(playback.read('body').text).toBe('😀f')
      playback.upsert('owner', [{ ...source, text: change === 'rewrite' ? '😀other' : '😀first',
        sealed: change !== 'open', ...(change === 'generation' ? { generation: 'second' } : {}) }], true)
      expect(playback.readCurrent('body').text).toBe('')
    },
  )

  it('enters empty sealed cards atomically and only when they reach the head', async () => {
    const playback = createPlayback()
    playback.upsert('owner', [
      segment('card', [1], '', true),
      segment('body', [2], 'x'),
    ], true)
    await settle()
    expect(playback.read('card')).toMatchObject({ text: '', entered: true, pending: false })
    expect(playback.read('body')).toMatchObject({ text: '', entered: false, pending: true })
    expect(frames.size).toBe(1)
    paint()
    await settle()
    expect(playback.read('body')).toMatchObject({ text: 'x', entered: true, pending: false })
  })

  it('fast-forwards hidden content but keeps an unsealed hidden segment as a protocol barrier', async () => {
    const playback = createPlayback()
    playback.upsert('owner', [
      segment('hidden', [1], 'hidden text', false, true),
      segment('visible', [2], 'after'),
    ], true)
    await settle()
    expect(playback.read('hidden')).toMatchObject({ text: 'hidden text', entered: true, pending: true })
    expect(playback.read('visible')).toMatchObject({ text: '', entered: false, pending: true })
    expect(frames.size).toBe(0)

    playback.upsert('owner', [
      segment('hidden', [1], 'hidden text', true, true),
      segment('visible', [2], 'after'),
    ], true)
    await settle()
    paint(2)
    await settle()
    expect(playback.read('visible').text).toBe('af')
  })

  it('does not enter a hidden later segment before an earlier source seals', async () => {
    const playback = createPlayback()
    playback.upsert('owner', [segment('open', [1], 'a', false)], true)
    playback.upsert('owner-hidden', [segment('hidden', [2], 'reasoning', true, true)], true)
    await settle()
    expect(playback.read('hidden')).toMatchObject({ text: '', entered: false, pending: true })

    paint()
    await settle()
    expect(playback.read('open')).toMatchObject({ text: 'a', entered: true, pending: true })
    expect(playback.read('hidden')).toMatchObject({ text: '', entered: false, pending: true })

    playback.upsert('owner', [segment('open', [1], 'a', true)], true)
    await settle()
    expect(playback.read('hidden')).toMatchObject({ text: 'reasoning', entered: true, pending: false })
  })

  it.each(['append', 'insert-child'] as const)(
    'rehides entered successors when a completed predecessor grows by %s', async (change: 'append' | 'insert-child') => {
      const playback = createPlayback()
      playback.upsert('owner', [
        segment('first', [1], 'a'),
        segment('card', [2], ''),
        segment('tail', [3], 'later'),
      ], true)
      await settle()
      paint(20)
      await settle()
      expect(playback.read('card')).toMatchObject({ entered: true, pending: false })
      expect(playback.read('tail')).toMatchObject({ text: 'later', entered: true, pending: false })

      playback.upsert('owner', change === 'append' ? [
        segment('first', [1], 'a-tail'),
        segment('card', [2], ''),
        segment('tail', [3], 'later'),
      ] : [
        segment('first', [1], 'a'),
        segment('child', [1, 1], 'new child'),
        segment('card', [2], ''),
        segment('tail', [3], 'later'),
      ], true)
      await settle()
      expect(playback.read('card')).toMatchObject({ text: '', entered: false, pending: true })
      expect(playback.read('tail')).toMatchObject({ text: '', entered: false, pending: true })

      paint(20)
      await settle()
      if (change === 'append') {
        expect(playback.read('first')).toMatchObject({ text: 'a-tail', pending: false })
      } else {
        expect(playback.read('child')).toMatchObject({ text: 'new child', pending: false })
      }
      expect(playback.read('card')).toMatchObject({ entered: true, pending: false })
      expect(playback.read('tail')).toMatchObject({ text: 'later', entered: true, pending: false })
    },
  )

  it.each(['protocol-seal', 'presentation-ack'] as const)(
    'restores a consumed nonempty successor without replay and retains the following %s barrier', async (barrier: 'protocol-seal' | 'presentation-ack') => {
      const playback = createPlayback()
      const completed = segment('completed', [2], 'already played')
      const gate = { ...segment('gate', [3], 'gate', barrier !== 'protocol-seal'),
        awaitPresentation: barrier === 'presentation-ack' }
      const tail = segment('tail', [4], 'next')
      playback.upsert('owner', [segment('first', [1], 'a'), completed], true)
      await settle()
      paint(20)
      await settle()
      expect(playback.read('completed')).toEqual({ text: 'already played', entered: true, pending: false })

      playback.upsert('owner', [segment('first', [1], 'ab', false), completed, gate, tail], true)
      await settle()
      expect(playback.read('completed')).toEqual({ text: '', entered: false, pending: true })
      paint(2)
      await settle()
      expect(playback.read('first')).toEqual({ text: 'ab', entered: true, pending: true })
      expect(playback.read('completed')).toEqual({ text: '', entered: false, pending: true })
      expect(playback.read('gate').entered).toBe(false)
      expect(frames.size).toBe(0)

      // Sealing an already consumed head schedules no frame to restore its
      // completed successor. The pump must re-enter it with its full progress.
      playback.upsert('owner', [segment('first', [1], 'ab'), completed, gate, tail], true)
      await settle()
      expect(playback.read('completed')).toEqual({ text: 'already played', entered: true, pending: false })
      expect(playback.read('gate')).toEqual({ text: '', entered: false, pending: true })
      expect(playback.read('tail').entered).toBe(false)
      expect(frames.size).toBe(1)

      paint(4)
      await settle()
      expect(playback.read('gate')).toEqual({ text: 'gate', entered: true, pending: true })
      expect(playback.read('tail')).toEqual({ text: '', entered: false, pending: true })
      expect(frames.size).toBe(0)

      if (barrier === 'protocol-seal') {
        playback.upsert('owner', [segment('first', [1], 'ab'), completed, { ...gate, sealed: true }, tail], true)
      } else playback.acknowledgePresentation('gate')
      await settle()
      expect(playback.read('gate')).toEqual({ text: 'gate', entered: true, pending: false })
      expect(playback.read('tail').entered).toBe(false)
      paint(1)
      await settle()
      expect(playback.read('tail')).toEqual({ text: 'n', entered: true, pending: true })
    },
  )

  it('restores a consumed acknowledged successor without arming its presentation again', async () => {
    const playback = createPlayback()
    const card = { ...segment('card', [2], 'label'), awaitPresentation: true }
    playback.upsert('owner', [segment('first', [1], 'a'), card], true)
    await settle()
    paint(10)
    await settle()
    expect(playback.read('card')).toEqual({ text: 'label', entered: true, pending: true })
    playback.acknowledgePresentation('card')
    await settle()
    expect(playback.read('card').pending).toBe(false)

    const tail = segment('tail', [3], 'next')
    playback.upsert('owner', [segment('first', [1], 'ab', false), card, tail], true)
    await settle()
    expect(playback.read('card')).toEqual({ text: '', entered: false, pending: true })
    paint(2)
    await settle()
    expect(playback.read('first')).toEqual({ text: 'ab', entered: true, pending: true })
    expect(playback.read('card').entered).toBe(false)
    expect(frames.size).toBe(0)

    playback.upsert('owner', [segment('first', [1], 'ab'), card, tail], true)
    await settle()
    expect(playback.read('card')).toEqual({ text: 'label', entered: true, pending: false })
    expect(playback.read('tail').entered).toBe(false)
    paint(1)
    await settle()
    expect(playback.read('tail')).toEqual({ text: 'n', entered: true, pending: true })
  })

  it('reveals Unicode code points without splitting surrogate pairs', async () => {
    const playback = createPlayback(1000)
    playback.upsert('owner', [segment('unicode', [1], '😀x')], true)
    await settle()
    paint(1)
    await settle()
    expect(playback.read('unicode').text).toBe('😀')
    paint(1)
    await settle()
    expect(playback.read('unicode').text).toBe('😀x')
  })

  it.each(['upsert', 'updateSegments', 'patch'] as const)(
    'retains progress when a publication completes a surrogate pair through %s', async (method: 'upsert' | 'updateSegments' | 'patch') => {
      for (const sealed of [false, true]) {
        for (const generation of [undefined, 'same-attempt']) {
          for (const consumed of [2, 4, 5]) {
            const playback = createPlayback()
            const body = { ...segment('unicode', [1], 'abcd\uD83D', sealed),
              ...(generation === undefined ? {} : { generation }) }
            const tail = segment('tail', [2], 'next')
            playback.upsert('owner', [body], true)
            await settle()
            paint(consumed)
            await settle()
            expect(playback.read('unicode').text).toBe(body.text.slice(0, consumed))
            const updated = [{ ...body, text: 'abcd😀xy', sealed: true }]
            if (method === 'patch') playback.patch('owner', updated, [], true)
            else playback[method]('owner', updated, true)
            expect(playback.readCurrent('unicode')).toMatchObject({
              text: consumed === 5 ? 'abcd😀' : body.text.slice(0, consumed), pending: true,
            })
            playback.upsert('successor', [tail], true)
            expect(playback.read('tail').entered).toBe(false)
            await settle()
            paint(1)
            await settle()
            const points = Array.from('abcd😀xy')
            expect(playback.read('unicode').text).toBe(points.slice(0, consumed + 1).join(''))
            expect(playback.read('tail').entered).toBe(false)
            paint(20)
            await settle()
            expect(playback.read('unicode')).toEqual({ text: 'abcd😀xy', entered: true, pending: false })
            expect(playback.read('tail').text).toBe('next')
          }
        }
      }
    },
  )

  it('repairs a displayed surrogate when the completed pair has no new trailing point', async () => {
    const playback = createPlayback()
    const body = { ...segment('unicode', [1], 'abcd\uD83D', false), generation: 'attempt' }
    playback.upsert('owner', [body], true)
    await settle()
    paint(5)
    await settle()
    expect(playback.read('unicode').text).toBe(body.text)
    playback.upsert('owner', [{ ...body, text: 'abcd😀', sealed: true }], true)
    expect(playback.readCurrent('unicode')).toEqual({ text: 'abcd😀', entered: true, pending: false })
  })

  it('still resets a completed surrogate append on a new generation or a real rewrite', async () => {
    for (const retry of [false, true]) {
      const playback = createPlayback()
      const body = { ...segment('unicode', [1], 'abcd\uD83D', false), generation: 'first' }
      playback.upsert('owner', [body], true)
      await settle()
      paint(4)
      await settle()
      playback.upsert('owner', [{ ...body, text: retry ? 'abcd😀xy' : 'ab🚀xy',
        generation: retry ? 'second' : 'first', sealed: true }], true)
      expect(playback.readCurrent('unicode').text).toBe('')
    }
  })

  it('shows static history immediately while later live segments start from empty', async () => {
    const playback = createPlayback()
    playback.upsert('history', [segment('old', [1], 'old')], false)
    playback.upsert('live', [segment('new', [2], 'new')], true)
    await settle()
    expect(playback.read('old')).toMatchObject({ text: 'old', entered: true, pending: false })
    expect(playback.read('new')).toMatchObject({ text: '', entered: false, pending: true })
    paint(2)
    await settle()
    expect(playback.read('new').text).toBe('ne')
  })

  it('preserves prefix progress, resets a non-prefix current source, and honors an explicit retry', async () => {
    const playback = createPlayback()
    playback.upsert('owner', [segment('token', [1], 'abcd', false)], true)
    await settle()
    paint(2)
    await settle()
    expect(playback.read('token').text).toBe('ab')

    playback.upsert('owner', [segment('token', [1], 'abcdef', false)], true)
    await settle()
    expect(playback.read('token').text).toBe('ab')
    paint(1)
    await settle()
    expect(playback.read('token').text).toBe('abc')

    playback.upsert('owner', [segment('token', [1], 'replacement', false)], true)
    await settle()
    expect(playback.read('token').text).toBe('')
    paint(1)
    await settle()
    expect(playback.read('token').text).toBe('r')

    playback.upsert('owner', [segment('token', [1], 'replacement', true)], true)
    await settle()
    paint(20)
    await settle()
    expect(playback.read('token').pending).toBe(false)
    playback.upsert('owner', [segment('token', [1], 'retry', false)], true)
    await settle()
    expect(playback.read('token')).toMatchObject({ text: '', entered: false, pending: true })
  })

  it('retains bounded owner-removal ledger state so a strict remount does not replay history', async () => {
    const playback = createPlayback()
    playback.upsert('first mount', [segment('history', [1], 'done')], false)
    await settle()
    playback.remove('first mount')
    await settle()
    expect(playback.read('history')).toMatchObject({ text: '', entered: false, pending: false })

    playback.upsert('strict remount', [segment('history', [1], 'done')], true)
    playback.upsert('live', [segment('live', [2], 'next')], true)
    await settle()
    expect(playback.read('history')).toMatchObject({ text: 'done', entered: true, pending: false })
    expect(playback.read('live')).toMatchObject({ text: '', entered: false, pending: true })
    paint(1)
    await settle()
    expect(playback.read('live').text).toBe('n')
  })

  it('publishes only display changes and exposes methods safe for direct subscription use', async () => {
    const playback = createPlayback()
    const listener = vi.fn()
    const subscribe = playback.subscribe
    const getRevision = playback.getRevision
    const stop = subscribe(listener)
    playback.upsert('owner', [segment('id', [1], 'a', false)], true)
    await settle()
    expect(listener).toHaveBeenCalledTimes(1)
    const revision = getRevision()
    playback.upsert('owner', [segment('id', [1], 'a', false)], true)
    await settle()
    expect(listener).toHaveBeenCalledTimes(1)
    expect(getRevision()).toBe(revision)

    stop()
    paint()
    await settle()
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it.each(['updateSegments', 'patch'] as const)('rehides completed successors on a localized append through %s', async (method: 'updateSegments' | 'patch') => {
    const playback = createPlayback()
    playback.upsert('owner', [segment('first', [1], 'a'), segment('tail', [2], 'tail')], true)
    await settle()
    paint(10)
    await settle()
    expect(playback.read('tail')).toMatchObject({ text: 'tail', entered: true, pending: false })

    const updates = [segment('first', [1], 'abc')]
    if (method === 'patch') playback.patch('owner', updates, [], true)
    else playback.updateSegments('owner', updates, true)
    expect(playback.readCurrent('first')).toMatchObject({ text: 'a', entered: true, pending: true })
    expect(playback.readCurrent('tail')).toMatchObject({ text: '', entered: false, pending: true })
    await settle()
    expect(playback.read('first').text).toBe('a')
    expect(playback.read('tail')).toMatchObject({ text: '', entered: false, pending: true })
    paint(2)
    await settle()
    expect(playback.read('first')).toMatchObject({ text: 'abc', pending: false })
    expect(playback.read('tail')).toMatchObject({ text: 'tail', entered: true, pending: false })
  })

  it('rehides completed successors when patch inserts a new preceding source', async () => {
    const playback = createPlayback()
    playback.upsert('owner', [segment('first', [1], 'a'), segment('card', [2], ''), segment('tail', [3], 'tail')], true)
    await settle()
    paint(10)
    await settle()
    playback.patch('owner', [segment('child', [1, 1], 'new')], [], true)
    await settle()
    expect(playback.read('card')).toMatchObject({ text: '', entered: false, pending: true })
    expect(playback.read('tail')).toMatchObject({ text: '', entered: false, pending: true })
    paint(3)
    await settle()
    expect(playback.read('child')).toMatchObject({ text: 'new', pending: false })
    expect(playback.read('card')).toMatchObject({ entered: true, pending: false })
    expect(playback.read('tail')).toMatchObject({ text: 'tail', pending: false })
  })

  it('routes source changes only to subscribers of dirty IDs and preserves equal-prefix notifications', async () => {
    const playback = createPlayback()
    playback.upsert('owner', [segment('tool-card', [1], 'tool result', false), segment('assistant-body', [2], 'body', false)], true)
    await settle()
    paint(1)
    await settle()
    const tool = vi.fn()
    const body = vi.fn()
    const stopTool = playback.subscribeSourceChanges(['tool-card'], tool)
    const stopBody = playback.subscribeSourceChanges(['assistant-body'], body)

    playback.updateSegments('owner', [segment('assistant-body', [2], 'body expanded', false)], true)
    await settle()
    expect(tool).not.toHaveBeenCalled()
    expect(body).toHaveBeenCalledOnce()
    expect(body.mock.calls[0]![0]).toEqual(['assistant-body'])

    // A host rewrite can dirty a source while the visible prefix is unchanged.
    body.mockClear()
    playback.updateSegments('owner', [segment('assistant-body', [2], 'body expanded again', false)], true)
    await settle()
    expect(body).toHaveBeenCalledOnce()
    expect(body.mock.calls[0]![0]).toEqual(['assistant-body'])

    playback.updateSegments('owner', [segment('tool-card', [1], 'tool result updated', false)], true)
    await settle()
    expect(tool).toHaveBeenCalledOnce()
    expect(body).toHaveBeenCalledOnce()

    stopTool()
    stopBody()
    playback.updateSegments('owner', [segment('tool-card', [1], 'tool result final', false)], true)
    await settle()
    expect(tool).toHaveBeenCalledOnce()
    expect(body).toHaveBeenCalledOnce()
  })

  it('skips a source subscription removed by an earlier callback in the same publish', async () => {
    const playback = createPlayback()
    let stopLater = () => {}
    const first = vi.fn(() => { stopLater() })
    const later = vi.fn()
    playback.subscribeSourceChanges(['body'], first)
    stopLater = playback.subscribeSourceChanges(['body'], later)

    playback.upsert('owner', [segment('body', [1], 'body')], false)
    await settle()
    expect(first).toHaveBeenCalledExactlyOnceWith(['body'])
    expect(later).not.toHaveBeenCalled()
    stopLater()
  })

  it('stops source notifications when an earlier callback disposes the playback', async () => {
    const playback = createPlayback()
    const first = vi.fn(() => { playback.dispose() })
    const later = vi.fn()
    const allChanges = vi.fn()
    playback.subscribeSourceChanges(['body'], first)
    playback.subscribeSourceChanges(['body'], later)
    playback.subscribeChanges(allChanges)

    playback.upsert('owner', [segment('body', [1], 'body')], false)
    await settle()
    expect(first).toHaveBeenCalledExactlyOnceWith(['body'])
    expect(later).not.toHaveBeenCalled()
    expect(allChanges).not.toHaveBeenCalled()
    expect(frames.size).toBe(0)
  })

  it('batches matching dirty IDs once for a source subscription with duplicate IDs', async () => {
    const playback = createPlayback()
    const matching = vi.fn()
    const unrelated = vi.fn()
    playback.subscribeSourceChanges(['second', 'first', 'first', 'unused'], matching)
    playback.subscribeSourceChanges(['unrelated'], unrelated)

    playback.upsert('owner', [
      segment('first', [1], 'first'),
      segment('second', [2], 'second'),
      segment('outside', [3], 'outside'),
    ], false)
    await settle()
    expect(matching).toHaveBeenCalledExactlyOnceWith(['first', 'second'])
    expect(unrelated).not.toHaveBeenCalled()
  })

  it('notifies source subscribers when a completed source is removed and remounted', async () => {
    const playback = createPlayback()
    const source = segment('history', [1], 'done')
    playback.upsert('owner', [source], false)
    await settle()
    const changes = vi.fn()
    playback.subscribeSourceChanges(['history'], changes)

    playback.remove('owner')
    await settle()
    expect(changes).toHaveBeenCalledExactlyOnceWith(['history'])
    expect(playback.read('history')).toMatchObject({ text: '', entered: false, pending: false })

    changes.mockClear()
    playback.upsert('remount', [source], true)
    await settle()
    expect(changes).toHaveBeenCalledExactlyOnceWith(['history'])
    expect(playback.read('history')).toMatchObject({ text: 'done', entered: true, pending: false })
    expect(frames.size).toBe(0)
  })

  it('notifies source subscribers for equal nonempty prefixes without publishing a new snapshot', async () => {
    const playback = createPlayback()
    playback.upsert('owner', [segment('body', [1], 'ab', false)], true)
    await settle()
    paint(1)
    await settle()
    const snapshot = playback.read('body')
    expect(snapshot.text).toBe('a')
    const revision = playback.getRevision()
    const sourceChanges = vi.fn()
    const displayChanges = vi.fn()
    playback.subscribeSourceChanges(['body'], sourceChanges)
    playback.subscribe(displayChanges)

    playback.updateSegments('owner', [segment('body', [1], 'abc', false)], true)
    await settle()
    expect(sourceChanges).toHaveBeenCalledExactlyOnceWith(['body'])
    expect(displayChanges).not.toHaveBeenCalled()
    expect(playback.getRevision()).toBe(revision)
    expect(playback.read('body')).toBe(snapshot)
  })

  it('publishes retained completed state when patch reactivates a removed source', async () => {
    const playback = createPlayback()
    const source = segment('history', [1], 'done')
    playback.upsert('owner', [source], false)
    await settle()
    playback.patch('owner', [], ['history'], true)
    await settle()
    expect(playback.read('history')).toMatchObject({ text: '', entered: false, pending: false })
    const changes = vi.fn()
    playback.subscribeChanges(changes)

    playback.patch('owner', [source], [], true)
    expect(playback.readCurrent('history')).toMatchObject({ text: 'done', entered: true, pending: false })
    await settle()
    expect(playback.read('history')).toMatchObject({ text: 'done', entered: true, pending: false })
    expect(changes).toHaveBeenCalledExactlyOnceWith(['history'])
    expect(frames.size).toBe(0)
  })

  it('notifies changed source IDs without incrementing the revision when its visible prefix stays equal', async () => {
    const playback = createPlayback()
    playback.upsert('owner', [segment('body', [1], 'ab', false), segment('tail', [2], 'tail')], true)
    await settle()
    paint(1)
    await settle()
    const snapshot = playback.read('body')
    const tail = playback.read('tail')
    const revision = playback.getRevision()
    const changed = vi.fn()
    const listener = vi.fn()
    const stop = playback.subscribeChanges(changed)
    playback.subscribe(listener)

    playback.updateSegments('owner', [segment('body', [1], 'abc', false)], true)
    await settle()
    expect(changed).toHaveBeenCalledExactlyOnceWith(['body'])
    expect(listener).not.toHaveBeenCalled()
    expect(playback.getRevision()).toBe(revision)
    expect(playback.read('body')).toBe(snapshot)
    expect(playback.read('tail')).toBe(tail)
    changed.mockClear()
    playback.updateSegments('owner', [segment('body', [1], 'abc', false)], true)
    await settle()
    expect(changed).not.toHaveBeenCalled()
    stop()
    playback.updateSegments('owner', [segment('body', [1], 'abcd', false)], true)
    await settle()
    expect(changed).not.toHaveBeenCalled()
  })

  it('reads synchronous localized state before publishing and clears removed or disposed sources', async () => {
    const playback = createPlayback()
    playback.patch('owner', [segment('body', [1], 'body')], [], false)
    expect(playback.read('body')).toMatchObject({ text: '', entered: false, pending: false })
    expect(playback.readCurrent('body')).toMatchObject({ text: 'body', entered: true, pending: false })
    await settle()
    playback.patch('owner', [], ['body'], true)
    expect(playback.read('body').text).toBe('body')
    expect(playback.readCurrent('body')).toMatchObject({ text: '', entered: false, pending: false })
    await settle()
    expect(playback.read('body')).toEqual(playback.readCurrent('body'))
    playback.dispose()
    expect(playback.readCurrent('body')).toMatchObject({ text: '', entered: false, pending: false })
  })

  it('applies patched ordering and removals without replacing untouched owner sources', async () => {
    const playback = createPlayback()
    playback.upsert('owner', [segment('open', [1], 'a', false), segment('later', [2], 'b')], true)
    playback.upsert('other', [segment('history', [0], 'past')], false)
    await settle()
    paint(1)
    await settle()
    const history = playback.read('history')
    expect(playback.read('later').entered).toBe(false)
    expect(frames.size).toBe(0)

    playback.patch('owner', [segment('later', [0, 1], 'b')], [], true)
    await settle()
    paint(1)
    await settle()
    expect(playback.read('later')).toMatchObject({ text: 'b', pending: false })
    playback.patch('owner', [], ['open'], true)
    await settle()
    expect(playback.read('open')).toMatchObject({ text: '', entered: false, pending: false })
    expect(playback.read('history')).toBe(history)
    expect(frames.size).toBe(0)
  })

  it('caps ordinary reveal bursts at 256 code points even when configured lower', async () => {
    const playback = createPlayback(1_000_000, 3)
    playback.upsert('owner', [segment('long', [1], 'x'.repeat(600))], true)
    await settle()
    paint(1)
    await settle()
    expect(playback.read('long').text).toHaveLength(256)
    paint(1)
    await settle()
    expect(playback.read('long').text).toHaveLength(512)
  })

  it('cancels its sole frame on repeated dispose and fast-forwards without crossing an open seal', async () => {
    const cancel = vi.fn((id: number) => { frames.delete(id) })
    const playback = new SessionPlayback({
      requestFrame: callback => {
        const id = nextFrame++
        frames.set(id, callback)
        return id
      },
      cancelFrame: cancel,
      now: () => time,
      charsPerSecond: 1000,
    })
    engines.push(playback)
    playback.upsert('owner', [
      segment('open', [1], 'open', false),
      segment('later', [2], 'later'),
    ], true)
    await settle()
    playback.fastForward()
    await settle()
    expect(playback.read('open')).toMatchObject({ text: 'open', entered: true, pending: true })
    expect(playback.read('later')).toMatchObject({ text: '', entered: false, pending: true })
    playback.setEnabled(false)
    await settle()
    expect(frames.size).toBe(0)
    playback.dispose()
    playback.dispose()
    expect(frames.size).toBe(0)
  })

  it('resets an unsealed same-prefix source when its explicit generation changes', async () => {
    const playback = createPlayback()
    playback.upsert('owner', [{ ...segment('retry', [1], 'abcdef', false), generation: 1 }], true)
    await settle()
    paint(2)
    await settle()
    expect(playback.read('retry').text).toBe('ab')

    playback.upsert('owner', [{ ...segment('retry', [1], 'abcdefg', false), generation: 1 }], true)
    await settle()
    expect(playback.read('retry').text).toBe('ab')
    playback.upsert('owner', [{ ...segment('retry', [1], 'abcdefg', false), generation: 2 }], true)
    await settle()
    expect(playback.read('retry')).toMatchObject({ text: '', entered: false, pending: true })
    paint(1)
    await settle()
    expect(playback.read('retry').text).toBe('a')
  })

  it('updates base speed, reveal scale, speed ceiling, and cadence cap without resetting progress', async () => {
    const playback = createPlayback(100)
    playback.upsert('owner', [segment('body', [1], 'x'.repeat(100), false)], true)
    await settle()
    paint(10)
    await settle()
    expect(playback.read('body').text).toHaveLength(1)
    playback.configure({ charsPerSecond: 100, tuning: { revealScale: 2, maxRevealCps: 1000, cadenceClamp: 100 } })
    await settle()
    paint(10)
    await settle()
    expect(playback.read('body').text).toHaveLength(3)
    playback.configure({ tuning: { maxRevealCps: 150 } })
    await settle()
    paint(20)
    await settle()
    expect(playback.read('body').text).toHaveLength(6)
    playback.configure({ tuning: { maxRevealCps: 1000, cadenceClamp: 2 } })
    await settle()
    paint(100)
    await settle()
    expect(playback.read('body').text).toHaveLength(8)
    playback.configure({ charsPerSecond: 50, tuning: { revealScale: 1, cadenceClamp: 100 } })
    await settle()
    paint(20)
    await settle()
    expect(playback.read('body').text).toHaveLength(9)
  })

  it.each([16, 60, 120, 500, 1000])('credits at most %ims after a long frame without retaining time debt', async (maxFrameDeltaMs: number) => {
    const playback = createPlayback(100)
    playback.configure({ tuning: { maxFrameDeltaMs, cadenceClamp: 1000, revealScale: 1 } })
    playback.upsert('owner', [segment('body', [1], 'x'.repeat(1000), false)], true)
    await settle()
    paint(30_000)
    await settle()
    expect(playback.read('body').text).toHaveLength(Math.floor(maxFrameDeltaMs / 10))
    paint(10)
    await settle()
    expect(playback.read('body').text).toHaveLength(Math.floor(maxFrameDeltaMs / 10) + 1)
  })

  it('changes the time limit live, preserves normal frames, and still obeys the character cap', async () => {
    const playback = createPlayback(100)
    playback.configure({ tuning: { revealScale: 1 } })
    playback.upsert('owner', [segment('body', [1], 'x'.repeat(1000), false)], true)
    await settle()
    paint(1000)
    await settle()
    expect(playback.read('body').text).toHaveLength(12)
    playback.configure({ tuning: { maxFrameDeltaMs: 500 } })
    await settle()
    expect(playback.read('body').text).toHaveLength(12)
    paint(10)
    await settle()
    expect(playback.read('body').text).toHaveLength(13)
    paint(1000)
    await settle()
    expect(playback.read('body').text).toHaveLength(63)
    playback.configure({ tuning: { cadenceClamp: 4 } })
    await settle()
    paint(1000)
    await settle()
    expect(playback.read('body').text).toHaveLength(67)
  })

  it('ignores invalid frame time limits without losing the previous value', async () => {
    const playback = createPlayback(100)
    playback.configure({ tuning: { revealScale: 1, maxFrameDeltaMs: 200 } })
    playback.upsert('owner', [segment('body', [1], 'x'.repeat(1000), false)], true)
    await settle()
    for (const maxFrameDeltaMs of [0, -1, 15, 1001, 120.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const before = playback.read('body').text.length
      playback.configure({ tuning: { maxFrameDeltaMs } })
      await settle()
      paint(1000)
      await settle()
      expect(playback.read('body').text).toHaveLength(before + 20)
    }
  })

  it('applies shared reveal scale per frame without publishing or resetting progress', async () => {
    const fullSpeed = createPlayback(100)
    const reducedSpeed = createPlayback(100)
    fullSpeed.upsert('owner', [segment('full', [1], 'x'.repeat(100), false)], true)
    reducedSpeed.upsert('owner', [segment('reduced', [1], 'x'.repeat(100), false)], true)
    await settle()

    const fullListener = vi.fn()
    const reducedListener = vi.fn()
    fullSpeed.subscribe(fullListener)
    reducedSpeed.subscribe(reducedListener)
    fullListener.mockClear()
    reducedListener.mockClear()
    reducedSpeed.setRevealScale(0.55)
    expect(fullListener).not.toHaveBeenCalled()
    expect(reducedListener).not.toHaveBeenCalled()

    time += 100
    const callbacks = [...frames.values()]
    frames.clear()
    for (const callback of callbacks) callback(time)
    await settle()
    expect(fullSpeed.read('full').text).toHaveLength(10)
    expect(reducedSpeed.read('reduced').text).toHaveLength(5)

    reducedSpeed.setRevealScale(1)
    time += 100
    const resumedCallbacks = [...frames.values()]
    frames.clear()
    for (const callback of resumedCallbacks) callback(time)
    await settle()
    expect(reducedSpeed.read('reduced').text).toHaveLength(15)
  })

  it('clamps shared reveal scale, ignores non-finite values, and retains the speed ceiling', async () => {
    const playback = createPlayback(1000)
    playback.configure({ tuning: { maxRevealCps: 120 } })
    playback.setRevealScale(Number.NaN)
    playback.setRevealScale(Number.POSITIVE_INFINITY)
    playback.upsert('owner', [segment('body', [1], 'x'.repeat(100), false)], true)
    await settle()
    paint(100)
    await settle()
    expect(playback.read('body').text).toHaveLength(12)

    playback.setRevealScale(100)
    paint(100)
    await settle()
    expect(playback.read('body').text).toHaveLength(24)

    playback.configure({ charsPerSecond: 60 })
    await settle()
    playback.setRevealScale(-1)
    for (let frame = 0; frame < 10; frame++) paint(120)
    await settle()
    expect(playback.read('body').text).toHaveLength(27)
  })

  it('keeps frame work bounded after a long completed prefix and skips unchanged owner rebuilds', async () => {
    const playback = createPlayback(1000)
    const history = Array.from({ length: 10_000 }, (_, index) => segment(`history:${index}`, [index], 'done'))
    const live = { ...segment('live', [10_000], 'stream', false), generation: 1 }
    playback.upsert('history', history, false)
    playback.upsert('live', [live], true)
    await settle()

    const rebuildOrder = vi.spyOn(playback as unknown as { rebuildOrder: () => void }, 'rebuildOrder')
    playback.upsert('history', history, false)
    playback.upsert('live', [live], true)
    await settle()
    expect(rebuildOrder).not.toHaveBeenCalled()

    const isComplete = vi.spyOn(playback as unknown as { isComplete: (state: unknown) => boolean }, 'isComplete')
    paint()
    await settle()
    expect(playback.read('live').text).toBe('s')
    expect(isComplete.mock.calls.length).toBeLessThanOrEqual(16)
  })

  it.each(['upsert', 'updateSegments', 'patch'] as const)('does not scan the ledger during active tail appends through %s', async (method: 'upsert' | 'updateSegments' | 'patch') => {
    const playback = createPlayback()
    const history = Array.from({ length: 3000 }, (_, index) => segment(`history:${index}`, [index], 'done'))
    playback.upsert('history', history, false)
    playback.upsert('live', [segment('live', [3000], 'a', false)], true)
    await settle()
    const internals = playback as unknown as { states: Map<string, unknown>; active: Map<string, unknown> }
    const entries = vi.spyOn(internals.states, 'entries')
    const activeKeys = vi.spyOn(internals.active, 'keys')

    for (let index = 1; index <= 20; index++) {
      const updates = [segment('live', [3000], 'a'.repeat(index + 1), false)]
      if (method === 'patch') playback.patch('live', updates, [], true)
      else playback[method]('live', updates, true)
      await settle()
      paint()
      await settle()
    }

    expect(entries).not.toHaveBeenCalled()
    expect(activeKeys).not.toHaveBeenCalled()
    expect(internals.states.size).toBe(3001)
    expect(playback.read('live').text).toBe('a'.repeat(20))
    expect(playback.read('history:0').text).toBe('done')
  })

  it.each(['remove', 'upsert', 'patch'] as const)('evicts retired states by last touch while protecting active states after %s', async (method: 'remove' | 'upsert' | 'patch') => {
    const playback = createPlayback()
    // The oldest state stays active even though all 2049 states exceed the cap.
    playback.upsert('protected', [segment('protected', [-1], 'keep')], false)
    const history = Array.from({ length: 2048 }, (_, index) => segment(`history:${index}`, [index], 'done'))
    playback.upsert('history', history, false)
    playback.updateSegments('history', [history[0]!], false)
    await settle()
    const internals = playback as unknown as { states: Map<string, unknown> }
    expect(internals.states.size).toBe(2049)

    if (method === 'remove') playback.remove('history')
    else if (method === 'patch') playback.patch('history', [], history.map(source => source.id), false)
    else playback.upsert('history', [], false)
    await settle()

    expect(internals.states.size).toBe(2048)
    expect(internals.states.has('protected')).toBe(true)
    expect(internals.states.has('history:0')).toBe(true)
    expect(internals.states.has('history:1')).toBe(false)
    expect(internals.states.has('history:2')).toBe(true)
    expect(playback.read('protected').text).toBe('keep')

    playback.upsert('remount', [history[0]!], true)
    await settle()
    expect(playback.read('history:0')).toMatchObject({ text: 'done', entered: true, pending: false })
  })

  it('refreshes retained state recency on remount before later eviction', async () => {
    const playback = createPlayback()
    playback.upsert('protected', [segment('protected', [-1], 'keep')], false)
    const history = Array.from({ length: 2047 }, (_, index) => segment(`history:${index}`, [index], 'done'))
    playback.upsert('history', history, false)
    playback.remove('history')
    await settle()
    playback.upsert('refresh', [history[0]!], true)
    await settle()
    expect(playback.read('history:0').text).toBe('done')
    playback.remove('refresh')
    playback.upsert('new', [segment('new', [3000], 'new')], false)
    await settle()

    const internals = playback as unknown as { states: Map<string, unknown> }
    expect(internals.states.size).toBe(2048)
    expect(internals.states.has('history:0')).toBe(true)
    expect(internals.states.has('history:1')).toBe(false)
    expect(internals.states.has('protected')).toBe(true)
    expect(playback.read('new').text).toBe('new')
  })

  it('rewinds the queue cursor when an earlier completed source reopens', async () => {
    const playback = createPlayback()
    playback.upsert('early', [{ ...segment('early', [1], 'early'), generation: 1 }], false)
    playback.upsert('middle', [segment('middle', [2], 'middle')], false)
    playback.upsert('live', [segment('live', [3], 'later', false)], true)
    await settle()
    expect(playback.read('early').pending).toBe(false)
    expect(playback.read('middle').pending).toBe(false)

    playback.upsert('early', [{ ...segment('early', [1], 'early'), generation: 2 }], true)
    await settle()
    expect(playback.read('early')).toMatchObject({ text: '', entered: false, pending: true })
    expect(playback.read('live').text).toBe('')
    paint()
    await settle()
    expect(playback.read('early').text).toBe('e')
    expect(playback.read('live').text).toBe('')
  })

  it('rewinds the queue cursor when a non-active owner updates a shared source', async () => {
    const playback = createPlayback(1000)
    const shared = (generation: number): PlaybackSegment => ({ ...segment('shared', [1], 'shared'), generation })
    playback.upsert('older', [shared(1)], false)
    playback.upsert('newer', [shared(1)], false)
    playback.upsert('tail', [segment('tail', [2], 'later')], true)
    await settle()
    paint(10)
    await settle()
    expect(playback.read('tail')).toMatchObject({ text: 'later', pending: false })
    expect(frames.size).toBe(0)

    playback.upsert('older', [shared(2)], true)
    await settle()
    expect(playback.read('shared')).toMatchObject({ text: '', entered: false, pending: true })
    expect(playback.read('tail')).toMatchObject({ text: '', entered: false, pending: true })
    paint()
    await settle()
    expect(playback.read('shared').text).toBe('s')
    expect(playback.read('tail').text).toBe('')
  })

  it('honors production tuning defaults instead of an uncapped constructor speed', async () => {
    const playback = createPlayback(1000)
    playback.configure({ tuning: DEFAULT_STREAM_DEBUG_TUNING })
    playback.upsert('owner', [segment('body', [1], 'x'.repeat(100), false)], true)
    await settle()
    paint(100)
    await settle()
    expect(playback.read('body').text).toHaveLength(DEFAULT_STREAM_DEBUG_TUNING.cadenceClamp)
  })

  it('ignores unchanged or invalid configuration without repeatedly resetting the frame clock', async () => {
    const playback = createPlayback(100)
    playback.upsert('owner', [segment('body', [1], 'abcd', false)], true)
    await settle()
    time += 5
    playback.configure({ charsPerSecond: 100, tuning: { revealScale: 1, queuePressure: 0 } })
    playback.configure({ charsPerSecond: Number.NaN, tuning: { revealScale: -1, maxRevealCps: Number.POSITIVE_INFINITY } })
    paint(5)
    await settle()
    expect(playback.read('body').text).toBe('a')
  })

  it('requires a protocol seal after an open source has consumed all current text', async () => {
    const playback = createPlayback()
    playback.upsert('owner', [segment('open', [1], 'a', false), segment('card', [2], '')], true)
    await settle()
    paint(1)
    await settle()
    expect(playback.read('open')).toMatchObject({ text: 'a', pending: true })
    expect(playback.read('card').entered).toBe(false)
    expect(frames.size).toBe(0)

    playback.upsert('owner', [segment('open', [1], 'a'), segment('card', [2], '')], true)
    await settle()
    expect(playback.read('open').pending).toBe(false)
    expect(playback.read('card')).toMatchObject({ entered: true, pending: false })
    expect(frames.size).toBe(0)
  })

  it('keeps static history, hidden reasoning, and empty atomic cards outside text reveal', async () => {
    const playback = createPlayback()
    playback.upsert('history', [segment('history', [0], 'history')], false)
    playback.upsert('live', [segment('hidden', [1], 'thought', true, true), segment('card', [2], ''), segment('text', [3], 'x')], true)
    await settle()
    expect(playback.read('history').pending).toBe(false)
    expect(playback.read('hidden')).toMatchObject({ text: 'thought', entered: true, pending: false })
    expect(playback.read('card')).toMatchObject({ entered: true, pending: false })
    expect(playback.read('text').entered).toBe(false)
    paint(1)
    await settle()
    expect(playback.read('text')).toMatchObject({ text: 'x', pending: false })
  })

  it.each(['hidden', 'static'] as const)('adopts an existing source when it becomes %s without replaying it', async (mode: 'hidden' | 'static') => {
    const playback = createPlayback()
    playback.upsert('body', [segment('body', [1], 'a')], true)
    playback.upsert('card', [segment('card', [2], '')], true)
    await settle()
    paint(1)
    await settle()
    playback.upsert('body', [segment('body', [1], 'a', true, mode === 'hidden')], mode !== 'static')
    await settle()
    expect(playback.read('body').pending).toBe(false)
    expect(playback.read('card').entered).toBe(true)
    expect(frames.size).toBe(0)
    playback.upsert('body', [segment('body', [1], 'a')], true)
    await settle()
    expect(playback.read('body').pending).toBe(false)
    expect(frames.size).toBe(0)
  })

  it('fast-forwards visible content while preserving an explicit unsealed barrier', async () => {
    const playback = createPlayback()
    playback.upsert('owner', [segment('first', [1], 'a'), segment('open', [2], 'b', false), segment('card', [3], '')], true)
    await settle()
    paint(1)
    await settle()
    playback.fastForward()
    await settle()
    expect(playback.read('first').pending).toBe(false)
    expect(playback.read('open')).toMatchObject({ text: 'b', pending: true })
    expect(playback.read('card').entered).toBe(false)
    expect(frames.size).toBe(0)
    playback.upsert('owner', [segment('first', [1], 'a'), segment('open', [2], 'b'), segment('card', [3], '')], true)
    await settle()
    expect(playback.read('open').pending).toBe(false)
    expect(playback.read('card').entered).toBe(true)
    expect(frames.size).toBe(0)
  })

  it('resets reveal progress for a replacement generation', async () => {
    const playback = createPlayback()
    playback.upsert('owner', [{ ...segment('body', [1], 'a'), generation: 1 }, segment('card', [2], '')], true)
    await settle()
    paint(1)
    await settle()
    expect(playback.read('body').text).toBe('a')
    expect(playback.read('card').entered).toBe(true)

    playback.upsert('owner', [{ ...segment('body', [1], 'b'), generation: 2 }, segment('card', [2], '')], true)
    await settle()
    expect(playback.read('body')).toMatchObject({ text: '', entered: false, pending: true })
    paint(1)
    await settle()
    expect(playback.read('body')).toMatchObject({ text: 'b', entered: true, pending: false })
    expect(playback.read('card')).toMatchObject({ entered: true, pending: false })
  })

  it('adopts every disabled native row across open barriers without rollback', async () => {
    const playback = createPlayback()
    const values = [segment('open', [1], 'abcdef', false), segment('card', [2], ''), segment('later', [3], 'later')]
    playback.upsert('owner', values, true)
    await settle()
    paint(1)
    await settle()
    playback.setEnabled(false)
    await settle()
    expect(playback.read('open')).toMatchObject({ text: 'abcdef', pending: true })
    expect(playback.read('card')).toMatchObject({ entered: true, pending: false })
    expect(playback.read('later')).toMatchObject({ text: 'later', entered: true, pending: false })
    expect(frames.size).toBe(0)
    playback.upsert('new', [segment('new-card', [4], ''), segment('new-text', [5], 'new text')], true)
    await settle()
    expect(playback.read('new-card').entered).toBe(true)
    expect(playback.read('new-text').text).toBe('new text')
    playback.setEnabled(true)
    playback.upsert('owner', values, true)
    await settle()
    expect(playback.read('card').entered).toBe(true)
    expect(playback.read('later')).toMatchObject({ text: 'later', entered: true, pending: false })
    expect(playback.read('new-card').entered).toBe(true)
    expect(playback.read('new-text')).toMatchObject({ text: 'new text', pending: false })
    expect(frames.size).toBe(0)
  })

  it('serializes presentation acknowledgements across atomic cards before revealing following text', async () => {
    const playback = createPlayback()
    const first = { ...segment('first-card', [1], ''), awaitPresentation: true }
    const second = { ...segment('second-card', [2], ''), awaitPresentation: true }
    playback.upsert('cards', [first, second, segment('body', [3], 'text')], true)
    await settle()
    expect(playback.read('first-card')).toMatchObject({ entered: true, pending: true })
    expect(playback.read('second-card')).toMatchObject({ entered: false, pending: true })
    expect(playback.read('body').entered).toBe(false)
    expect(frames.size).toBe(0)

    playback.acknowledgePresentation('first-card')
    await settle()
    expect(playback.read('first-card').pending).toBe(false)
    expect(playback.read('second-card')).toMatchObject({ entered: true, pending: true })
    expect(playback.read('body').entered).toBe(false)
    expect(frames.size).toBe(0)
    playback.acknowledgePresentation('second-card')
    await settle()
    expect(playback.read('second-card').pending).toBe(false)
    expect(frames.size).toBe(1)
    paint(1)
    await settle()
    expect(playback.read('body').text).toBe('t')
  })

  it('ignores acknowledgements before entry and from obsolete source generations', async () => {
    const playback = createPlayback()
    const first = { ...segment('first', [1], ''), awaitPresentation: true, generation: 'a' }
    const later = { ...segment('later', [2], ''), awaitPresentation: true, generation: 1 }
    playback.upsert('cards', [first, later, segment('body', [3], 'x')], true)
    playback.acknowledgePresentation('first', 'a')
    playback.acknowledgePresentation('later', 1)
    await settle()
    expect(playback.read('first').pending).toBe(true)
    playback.acknowledgePresentation('later', 1)
    playback.acknowledgePresentation('first')
    await settle()
    expect(playback.read('first').pending).toBe(true)
    playback.acknowledgePresentation('first', 'a')
    await settle()
    expect(playback.read('later')).toMatchObject({ entered: true, pending: true })

    playback.upsert('cards', [first, { ...later, generation: 2 }, segment('body', [3], 'x')], true)
    playback.acknowledgePresentation('later', 2)
    await settle()
    expect(playback.read('later')).toMatchObject({ entered: true, pending: true })
    playback.acknowledgePresentation('later', 1)
    await settle()
    expect(playback.read('later').pending).toBe(true)
    expect(playback.read('body').entered).toBe(false)
    playback.acknowledgePresentation('later', 2)
    await settle()
    paint(1)
    await settle()
    expect(playback.read('body').text).toBe('x')
  })

  it.each(['hidden', 'static', 'disabled', 'fast-forward', 'removed'] as const)(
    'releases a pending atomic predecessor when it becomes %s', async (mode: 'hidden' | 'static' | 'disabled' | 'fast-forward' | 'removed') => {
      const playback = createPlayback()
      const card = { ...segment('card', [1], ''), awaitPresentation: true }
      playback.upsert('card', [card], true)
      playback.upsert('body', [segment('body', [2], 'x')], true)
      await settle()
      expect(playback.read('card')).toMatchObject({ entered: true, pending: true })
      if (mode === 'hidden') playback.upsert('card', [{ ...card, hidden: true }], true)
      else if (mode === 'static') playback.upsert('card', [card], false)
      else if (mode === 'disabled') playback.setEnabled(false)
      else if (mode === 'fast-forward') playback.fastForward()
      else playback.remove('card')
      await settle()
      expect(playback.read('card').pending).toBe(false)
      if (frames.size) {
        paint(1)
        await settle()
      }
      expect(playback.read('body')).toMatchObject({ text: 'x', entered: true, pending: false })
      if (mode === 'hidden' || mode === 'static' || mode === 'disabled') {
        playback.setEnabled(true)
        playback.upsert('card', [card], true)
        await settle()
        expect(playback.read('card').pending).toBe(false)
        expect(frames.size).toBe(0)
      }
    },
  )

  it.each(['hidden', 'static'] as const)('never arms presentation for an initially %s atomic source', async (mode: 'hidden' | 'static') => {
    const playback = createPlayback()
    playback.upsert('card', [{ ...segment('card', [1], '', true, mode === 'hidden'), awaitPresentation: true }], mode !== 'static')
    playback.upsert('body', [segment('body', [2], 'x')], true)
    await settle()
    expect(playback.read('card')).toMatchObject({ entered: true, pending: false })
    paint(1)
    await settle()
    expect(playback.read('body').text).toBe('x')
  })

  it('preserves completed acknowledgements across ordinary source updates', async () => {
    const playback = createPlayback()
    const card = { ...segment('card', [1], ''), awaitPresentation: true, generation: 1 }
    playback.upsert('owner', [card], true)
    await settle()
    playback.acknowledgePresentation('card', 1)
    await settle()
    playback.upsert('owner', [{ ...card, text: 'label' }, segment('body', [2], 'x')], true)
    await settle()
    paint(5)
    await settle()
    expect(playback.read('card')).toMatchObject({ text: 'label', entered: true, pending: false })
    paint(1)
    await settle()
    expect(playback.read('body').text).toBe('x')
  })

  it('requires both presentation acknowledgement and the existing protocol seal', async () => {
    const playback = createPlayback()
    const card = { ...segment('card', [1], '', false), awaitPresentation: true }
    playback.upsert('owner', [card, segment('body', [2], 'x')], true)
    await settle()
    playback.acknowledgePresentation('card')
    await settle()
    expect(playback.read('card').pending).toBe(true)
    expect(playback.read('body').entered).toBe(false)
    playback.upsert('owner', [{ ...card, sealed: true }, segment('body', [2], 'x')], true)
    await settle()
    paint(1)
    await settle()
    expect(playback.read('body').text).toBe('x')
  })

  it('ignores removed presentation callbacks before and after the id is reused by a new generation', async () => {
    const playback = createPlayback()
    const card = { ...segment('card', [1], ''), awaitPresentation: true, generation: 1 }
    playback.upsert('old-owner', [card], true)
    await settle()
    playback.remove('old-owner')
    playback.acknowledgePresentation('card', 1)
    playback.upsert('new-owner', [{ ...card, generation: 2 }, segment('body', [2], 'x')], true)
    await settle()
    playback.acknowledgePresentation('card', 1)
    await settle()
    expect(playback.read('card')).toMatchObject({ entered: true, pending: true })
    expect(playback.read('body').entered).toBe(false)
    playback.acknowledgePresentation('card', 2)
    await settle()
    paint(1)
    await settle()
    expect(playback.read('body').text).toBe('x')
  })

  it('fast-forward clears only gates reached before an unsealed predecessor', async () => {
    const playback = createPlayback()
    const values = [
      { ...segment('first', [1], ''), awaitPresentation: true },
      segment('open', [2], '', false),
      { ...segment('second', [3], ''), awaitPresentation: true },
      segment('body', [4], 'x'),
    ]
    playback.upsert('owner', values, true)
    await settle()
    playback.fastForward()
    await settle()
    expect(playback.read('first').pending).toBe(false)
    expect(playback.read('open')).toMatchObject({ entered: true, pending: true })
    expect(playback.read('second').entered).toBe(false)
    playback.upsert('owner', values.map(value => value.id === 'open' ? { ...value, sealed: true } : value), true)
    await settle()
    expect(playback.read('second')).toMatchObject({ entered: true, pending: true })
    expect(playback.read('body').entered).toBe(false)
    playback.acknowledgePresentation('second')
    await settle()
    paint(1)
    await settle()
    expect(playback.read('body').text).toBe('x')
  })

  it('adopts a running history baseline without sealing it and animates later appends', async () => {
    const playback = createPlayback()
    const source = { ...segment('body', [1], 'history', false), baselineChars: 7 }
    playback.upsert('owner', [source, segment('card', [2], '')], true)
    await settle()
    expect(playback.read('body')).toMatchObject({ text: 'history', entered: true, pending: true })
    expect(playback.read('card').entered).toBe(false)
    expect(frames.size).toBe(0)

    playback.upsert('owner', [{ ...source, text: 'historyab' }, segment('card', [2], '')], true)
    await settle()
    expect(playback.read('body').text).toBe('history')
    paint(1)
    await settle()
    expect(playback.read('body').text).toBe('historya')
    paint(1)
    await settle()
    expect(playback.read('body')).toMatchObject({ text: 'historyab', pending: true })
    playback.upsert('owner', [{ ...source, text: 'historyab', sealed: true }, segment('card', [2], '')], true)
    await settle()
    expect(playback.read('body')).toMatchObject({ text: 'historyab', pending: false })
    expect(playback.read('card')).toMatchObject({ entered: true, pending: false })
    expect(frames.size).toBe(0)
  })

  it('shows only the entry prefix when history and the first live packet merge before registration', async () => {
    const playback = createPlayback()
    playback.upsert('owner', [
      { ...segment('body', [1], 'oldnew'), baselineChars: 3 },
      { ...segment('history-card', [2], ''), baselineChars: 0, awaitPresentation: true },
      { ...segment('live-card', [3], ''), awaitPresentation: true },
      segment('tail', [4], 'x'),
    ], true)
    await settle()
    expect(playback.read('body')).toMatchObject({ text: 'old', entered: true, pending: true })
    expect(playback.read('history-card')).toMatchObject({ entered: true, pending: false })
    expect(playback.read('live-card').entered).toBe(false)
    paint(3)
    await settle()
    expect(playback.read('body')).toMatchObject({ text: 'oldnew', pending: false })
    expect(playback.read('live-card')).toMatchObject({ entered: true, pending: true })
    expect(playback.read('tail').entered).toBe(false)
    playback.acknowledgePresentation('live-card')
    await settle()
    paint(1)
    await settle()
    expect(playback.read('tail').text).toBe('x')
  })

  it('adopts complete history baselines without a presentation barrier', async () => {
    const playback = createPlayback()
    playback.upsert('owner', [
      { ...segment('history', [1], 'past'), baselineChars: 4 },
      { ...segment('card', [2], ''), baselineChars: 0, awaitPresentation: true },
      segment('live', [3], 'now'),
    ], true)
    await settle()
    expect(playback.read('history')).toMatchObject({ text: 'past', entered: true, pending: false })
    expect(playback.read('card')).toMatchObject({ entered: true, pending: false })
    expect(playback.read('live')).toMatchObject({ text: '', entered: false, pending: true })
    paint(1)
    await settle()
    expect(playback.read('live').text).toBe('n')
  })

  it('distinguishes an empty history baseline from an unmarked live atomic card', async () => {
    const playback = createPlayback()
    playback.upsert('owner', [
      segment('open', [1], 'a', false),
      { ...segment('history-card', [2], ''), baselineChars: 0, awaitPresentation: true },
      { ...segment('live-card', [3], ''), awaitPresentation: true },
    ], true)
    await settle()
    expect(playback.read('history-card')).toMatchObject({ entered: true, pending: false })
    expect(playback.read('live-card')).toMatchObject({ entered: false, pending: true })
    paint(1)
    await settle()
    expect(playback.read('live-card').entered).toBe(false)
    playback.upsert('owner', [
      segment('open', [1], 'a'),
      { ...segment('history-card', [2], ''), baselineChars: 0, awaitPresentation: true },
      { ...segment('live-card', [3], ''), awaitPresentation: true },
    ], true)
    await settle()
    expect(playback.read('live-card')).toMatchObject({ entered: true, pending: true })
  })

  it('does not let a zero baseline enter nonempty live text before an open predecessor', async () => {
    const playback = createPlayback()
    playback.upsert('owner', [
      segment('open', [1], 'a', false),
      { ...segment('live', [2], 'new'), baselineChars: 0 },
    ], true)
    await settle()
    expect(playback.read('live')).toMatchObject({ text: '', entered: false, pending: true })
    paint(1)
    await settle()
    expect(playback.read('live')).toMatchObject({ text: '', entered: false, pending: true })
    expect(frames.size).toBe(0)
  })

  it('counts baseline prefixes as Unicode code points and animates whole suffix points', async () => {
    const playback = createPlayback()
    playback.upsert('owner', [{ ...segment('body', [1], '😀中🚀x'), baselineChars: 2 }], true)
    await settle()
    expect(playback.read('body').text).toBe('😀中')
    paint(1)
    await settle()
    expect(playback.read('body').text).toBe('😀中🚀')
    paint(1)
    await settle()
    expect(playback.read('body')).toMatchObject({ text: '😀中🚀x', pending: false })
  })

  it('clamps oversized baselines to the current code point length', async () => {
    const playback = createPlayback()
    playback.upsert('owner', [{ ...segment('body', [1], '😀x'), baselineChars: 999 }], true)
    await settle()
    expect(playback.read('body')).toMatchObject({ text: '😀x', entered: true, pending: false })
    expect(frames.size).toBe(0)
  })

  it('never rolls back ordinary reveal progress when baselines become smaller', async () => {
    const playback = createPlayback()
    const source = { ...segment('body', [1], 'oldnew'), baselineChars: 3 }
    playback.upsert('owner', [source, segment('card', [2], '')], true)
    await settle()
    paint(2)
    await settle()
    expect(playback.read('body').text).toBe('oldne')
    playback.upsert('owner', [{ ...source, baselineChars: 1 }, segment('card', [2], '')], true)
    await settle()
    expect(playback.read('body').text).toBe('oldne')
    paint(1)
    await settle()
    playback.upsert('owner', [source, segment('card', [2], '')], true)
    await settle()
    expect(playback.read('body')).toMatchObject({ text: 'oldnew', pending: false })
    expect(playback.read('card')).toMatchObject({ entered: true, pending: false })
  })

  it('does not inherit a baseline across generations and applies a replacement generation baseline after reset', async () => {
    const playback = createPlayback()
    const source = { ...segment('body', [1], 'oldnew', false), baselineChars: 3, generation: 1 }
    playback.upsert('owner', [source], true)
    await settle()
    paint(1)
    await settle()
    expect(playback.read('body').text).toBe('oldn')
    playback.upsert('owner', [{ ...segment('body', [1], 'oldnew', false), generation: 2 }], true)
    await settle()
    expect(playback.read('body')).toMatchObject({ text: '', entered: false, pending: true })
    paint(1)
    await settle()
    expect(playback.read('body').text).toBe('o')
    playback.upsert('owner', [{ ...source, text: 'replacement', baselineChars: 2, generation: 3 }], true)
    await settle()
    expect(playback.read('body')).toMatchObject({ text: 're', entered: true, pending: true })
  })

  it('applies a new baseline after a non-prefix text reset', async () => {
    const playback = createPlayback()
    playback.upsert('owner', [{ ...segment('body', [1], 'oldnew', false), baselineChars: 3 }], true)
    await settle()
    playback.upsert('owner', [{ ...segment('body', [1], 'replacement', false), baselineChars: 2 }], true)
    await settle()
    expect(playback.read('body').text).toBe('re')
    paint(1)
    await settle()
    expect(playback.read('body').text).toBe('rep')
  })

  it('keeps a small baseline from limiting immediate static history', async () => {
    const playback = createPlayback()
    playback.upsert('owner', [{ ...segment('body', [1], 'history'), baselineChars: 2 }], false)
    await settle()
    expect(playback.read('body')).toMatchObject({ text: 'history', entered: true, pending: false })
    expect(frames.size).toBe(0)
  })

  it('shows a new generation baseline before an open predecessor seals while its suffix waits in order', async () => {
    const playback = createPlayback()
    playback.upsert('owner', [
      segment('open', [1], 'a', false),
      { ...segment('body', [2], 'oldnew', false), baselineChars: 3, generation: 1 },
    ], true)
    await settle()
    expect(playback.read('body')).toMatchObject({ text: 'old', entered: true, pending: true })
    paint(1)
    await settle()
    expect(frames.size).toBe(0)
    playback.upsert('owner', [
      segment('open', [1], 'a', false),
      { ...segment('body', [2], 'retrytail', false), baselineChars: 5, generation: 2 },
    ], true)
    await settle()
    expect(playback.read('body')).toMatchObject({ text: 'retry', entered: true, pending: true })
    expect(frames.size).toBe(0)
    playback.upsert('owner', [
      segment('open', [1], 'a'),
      { ...segment('body', [2], 'retrytail', false), baselineChars: 5, generation: 2 },
    ], true)
    await settle()
    paint(1)
    await settle()
    expect(playback.read('body').text).toBe('retryt')
  })

  it('shares the ordinary Unicode frame budget across owners', async () => {
    const playback = createPlayback()
    playback.configure({ tuning: { cadenceClamp: 3 } })
    playback.upsert('first', [segment('first', [1], '😀中')], true)
    playback.upsert('second', [segment('second', [2], '🚀abc', false)], true)
    await settle()
    paint(10_000)
    await settle()
    expect(playback.read('first')).toMatchObject({ text: '😀中', pending: false })
    expect(playback.read('second').text).toBe('🚀')
    paint(1)
    await settle()
    expect(playback.read('second').text).toBe('🚀a')
  })

  it('limits long frame gaps to ordinary elapsed and per-frame budgets without recovery debt', async () => {
    const playback = createPlayback(100)
    playback.upsert('owner', [{ ...segment('body', [1], 'old' + 'x'.repeat(500), false), baselineChars: 3 }], true)
    await settle()
    paint(60_000)
    await settle()
    expect(playback.read('body').text).toBe('old' + 'x'.repeat(12))
    paint(10)
    await settle()
    expect(playback.read('body').text).toBe('old' + 'x'.repeat(13))
    playback.configure({ tuning: { cadenceClamp: 3 } })
    await settle()
    paint(60_000)
    await settle()
    expect(playback.read('body').text).toBe('old' + 'x'.repeat(16))
    paint(10)
    await settle()
    expect(playback.read('body').text).toBe('old' + 'x'.repeat(17))
  })
})
