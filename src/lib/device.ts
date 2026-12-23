import { LIMIT_PRESETS, type LimitPreset } from './archive'

export const ABSOLUTE_MAX_BYTES = 2_000_000_000

export function deviceMemoryBytes(): number | null {
  if (typeof navigator === 'undefined') return null
  const gb = (navigator as Navigator & { deviceMemory?: number }).deviceMemory
  if (typeof gb !== 'number' || !Number.isFinite(gb) || gb <= 0) return null
  return gb * 1024 ** 3
}

export function safeArchiveBytes(memoryBytes: number | null): number {
  if (memoryBytes === null) return ABSOLUTE_MAX_BYTES
  return Math.min(ABSOLUTE_MAX_BYTES, Math.floor(memoryBytes / 4))
}

export function presetFits(preset: LimitPreset, safeBytes: number): boolean {
  if (preset === 'standard') return true
  return LIMIT_PRESETS[preset].limits.maxTotalBytes <= safeBytes
}

export function formatMemory(bytes: number): string {
  const gb = bytes / 1024 ** 3
  if (gb >= 1) return Number.isInteger(gb) ? `${gb} GB` : `${gb.toFixed(1)} GB`
  const mb = bytes / 1024 ** 2
  return Number.isInteger(mb) ? `${mb} MB` : `${mb.toFixed(1)} MB`
}
