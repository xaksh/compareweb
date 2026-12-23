import { afterEach, describe, expect, it, vi } from 'vitest'
import { deviceMemoryBytes, formatMemory, presetFits, safeArchiveBytes } from './device'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('deviceMemoryBytes', () => {
  it('deviceMemoryBytes reads navigator.deviceMemory', () => {
    vi.stubGlobal('navigator', { deviceMemory: 4 })
    expect(deviceMemoryBytes()).toBe(4 * 1024 ** 3)

    vi.stubGlobal('navigator', {})
    expect(deviceMemoryBytes()).toBeNull()

    vi.stubGlobal('navigator', { deviceMemory: 0 })
    expect(deviceMemoryBytes()).toBeNull()

    vi.unstubAllGlobals()
  })
})

describe('safeArchiveBytes', () => {
  it('safeArchiveBytes uses a quarter of memory up to the absolute max', () => {
    expect(safeArchiveBytes(8 * 1024 ** 3)).toBe(2_000_000_000)
    expect(safeArchiveBytes(4 * 1024 ** 3)).toBe(1024 ** 3)
    expect(safeArchiveBytes(2 * 1024 ** 3)).toBe(512 * 1024 ** 2)
    expect(safeArchiveBytes(null)).toBe(2_000_000_000)
  })
})

describe('presetFits', () => {
  it('presetFits keeps standard and filters bigger presets', () => {
    const halfGiB = 512 * 1024 ** 2
    expect(presetFits('standard', halfGiB)).toBe(true)
    expect(presetFits('large', halfGiB)).toBe(false)
    expect(presetFits('max', halfGiB)).toBe(false)
    expect(presetFits('standard', 256 * 1024 ** 2)).toBe(true) // the default always works, even on a 1 GB device

    const oneGiB = 1024 ** 3
    expect(presetFits('large', oneGiB)).toBe(true)
    expect(presetFits('max', oneGiB)).toBe(false)

    expect(presetFits('standard', 2_000_000_000)).toBe(true)
    expect(presetFits('large', 2_000_000_000)).toBe(true)
    expect(presetFits('max', 2_000_000_000)).toBe(true)
  })
})

describe('formatMemory', () => {
  it('formatMemory formats GB and MB', () => {
    expect(formatMemory(8 * 1024 ** 3)).toBe('8 GB')
    expect(formatMemory(4 * 1024 ** 3)).toBe('4 GB')
    expect(formatMemory(1.5 * 1024 ** 3)).toBe('1.5 GB')
    expect(formatMemory(512 * 1024 ** 2)).toBe('512 MB')
  })
})
