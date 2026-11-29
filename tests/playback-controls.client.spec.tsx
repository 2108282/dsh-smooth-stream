import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChatNode } from '@deepseek-ai/dsh-client-ui-chat/client'
import { createEntryBaseline } from '../src/client/entryBaseline.ts'
import { PlaybackScope } from '../src/client/sessionPlaybackReact.tsx'

const scopes: PlaybackScope[] = []
afterEach(() => {
  for (const scope of scopes.splice(0)) { scope.playback.dispose(); scope.baseline.dispose() }
})

function scope(): PlaybackScope {
  const value = new PlaybackScope(createEntryBaseline('control-routing'))
  scopes.push(value)
  return value
}

function tool(key: string, step: number, anchorSeq: number): ChatNode {
  return { key, kind: 'tool-call', anchorSeq,
    location: { kind: 'step', turn: { turn: 1 }, step: { turn: 1, step } },
  } as ChatNode
}

function register(value: PlaybackScope, owner: string, node: ChatNode): void {
  value.register(owner, [{ id: owner, text: '', sealed: true, live: false, order: [node.anchorSeq], baselineChars: 0 }], node)
}

describe('playback control routing', () => {
  it.each([100, 400])('routes %i historical tool registrations only to their own steps', (count: number) => {
    const value = scope()
    const listeners = Array.from({ length: count }, () => vi.fn())
    const unrelated = vi.fn()
    value.subscribeControls(['hidden:unrelated', 'group:unrelated'], unrelated)
    for (let step = 0; step < count; step++) {
      value.subscribeControls([value.toolControl(tool(`tool:${step}`, step, step * 10))!], listeners[step]!)
    }
    for (let step = 0; step < count; step++) register(value, `owner:${step}`, tool(`tool:${step}`, step, step * 10))
    expect(listeners.reduce((total, listener) => total + listener.mock.calls.length, 0)).toBe(count)
    expect(unrelated).not.toHaveBeenCalled()
    for (let step = 0; step < count; step++) {
      expect(value.toolBoundary(tool('assistant', step, 0))).toBe(step * 10)
    }
  })

  it('notifies a step only when its earliest tool boundary changes, including removals and step moves', async () => {
    const value = scope()
    const first = tool('first', 1, 10)
    const later = tool('later', 1, 20)
    const moved = tool('first', 2, 30)
    const one = vi.fn()
    const two = vi.fn()
    value.subscribeControls([value.toolControl(first)!], one)
    value.subscribeControls([value.toolControl(moved)!], two)
    register(value, 'first-owner', first)
    register(value, 'later-owner', later)
    expect(one).toHaveBeenCalledTimes(1)
    register(value, 'first-owner', moved)
    expect(value.toolBoundary(first)).toBe(20)
    expect(value.toolBoundary(moved)).toBe(30)
    expect(one).toHaveBeenCalledTimes(2)
    expect(two).toHaveBeenCalledTimes(1)
    const release = value.retain('later-owner')
    release()
    await Promise.resolve()
    expect(value.toolBoundary(first)).toBe(Infinity)
    expect(one).toHaveBeenCalledTimes(3)
    expect(two).toHaveBeenCalledTimes(1)
  })

  it('publishes only effective flag changes and releases exact subscriptions', () => {
    const value = scope()
    const owner = vi.fn()
    const other = vi.fn()
    const keys = ['expanded:body', 'disclosure-known:body']
    const off = value.subscribeControls(keys, owner)
    value.subscribeControls(['expanded:other'], other)
    expect(value.controlSnapshot(keys)).toBe(0)
    const first = value.setFlag(keys[0]!, 'first', true)
    const second = value.setFlag(keys[0]!, 'second', true)
    expect(owner).toHaveBeenCalledTimes(1)
    first()
    expect(value.flag(keys[0]!)).toBe(true)
    expect(owner).toHaveBeenCalledTimes(1)
    second()
    expect(value.controlSnapshot(keys)).toBe(2)
    expect(owner).toHaveBeenCalledTimes(2)
    off()
    value.setFlag(keys[1]!, 'known', true)
    expect(owner).toHaveBeenCalledTimes(2)
    expect(other).not.toHaveBeenCalled()
  })
})
