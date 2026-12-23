import type { RelFile } from './files'
import { isBinaryName } from './diff'

export type CompareMode = 'content' | 'quick'
export type FileStatus = 'same' | 'changed' | 'added' | 'removed' | 'unchecked'
export type DecidedBy = 'size' | 'date' | 'content'
export const HASH_LIMIT = 256 * 1024 * 1024
export const TEXT_LIMIT = 2 * 1024 * 1024

export interface FolderEntry { path: string; size: number; lastModified: number | null; file: File; binary: boolean }
export interface FolderRow {
  path: string
  status: FileStatus
  decidedBy: DecidedBy | null
  left?: FolderEntry
  right?: FolderEntry
  /** Set when a file could not be read (e.g. it changed on disk after it was picked). */
  error?: string
}
export interface CompareStats { hashed: number; bytesRead: number; bySize: number; byDate: number; unchecked: number }
export interface CompareResult { rows: FolderRow[]; stats: CompareStats }
export interface CompareOptions {
  hasher?: (file: File) => Promise<string>
  onProgress?: (done: number, total: number) => void
  signal?: AbortSignal
  concurrency?: number
}

export function scanFiles(files: RelFile[], opts: { trustDates: boolean }): Map<string, FolderEntry> {
  const entries = new Map<string, FolderEntry>()
  for (const { file, path } of files) {
    entries.set(path, {
      path,
      size: file.size,
      lastModified: opts.trustDates ? file.lastModified : null,
      file,
      binary: isBinaryName(file.name),
    })
  }
  return entries
}

export function planRow(left: FolderEntry, right: FolderEntry, mode: CompareMode):
    { status: FileStatus; decidedBy: DecidedBy | null } | 'hash' {
  if (left.size !== right.size) return { status: 'changed', decidedBy: 'size' }
  if (left.size === 0) return { status: 'same', decidedBy: 'size' }
  if (mode === 'quick' && left.lastModified !== null && right.lastModified !== null && left.lastModified === right.lastModified) {
    return { status: 'same', decidedBy: 'date' }
  }
  if (left.size > HASH_LIMIT) return { status: 'unchecked', decidedBy: null }
  return 'hash'
}

export async function hashFile(file: File): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer())
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

const hashCache = new WeakMap<File, string>()

/**
 * Browsers can only hash a whole file in memory, so files above this size are hashed one at a
 * time (smaller files still run in parallel). Keeps peak memory near HASH_LIMIT instead of
 * concurrency x HASH_LIMIT.
 */
export const BIG_FILE = 32 * 1024 * 1024
let bigFileQueue: Promise<unknown> = Promise.resolve()
function oneBigFileAtATime<T>(task: () => Promise<T>): Promise<T> {
  const run = bigFileQueue.then(task, task)
  bigFileQueue = run.catch(() => undefined)
  return run
}

function abortError(signal: AbortSignal): unknown {
  return signal.reason !== undefined ? signal.reason : new DOMException('Aborted', 'AbortError')
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortError(signal)
}

export async function compareFolders(
  left: Map<string, FolderEntry>,
  right: Map<string, FolderEntry>,
  mode: CompareMode,
  opts: CompareOptions = {},
): Promise<CompareResult> {
  const hasher = opts.hasher ?? hashFile
  const signal = opts.signal
  const concurrency = Math.max(1, opts.concurrency ?? 4)
  const stats: CompareStats = { hashed: 0, bytesRead: 0, bySize: 0, byDate: 0, unchecked: 0 }

  throwIfAborted(signal)

  const rows: FolderRow[] = []
  const hashIndexes: number[] = []

  const paths = [...new Set([...left.keys(), ...right.keys()])].sort()
  for (const path of paths) {
    const l = left.get(path)
    const r = right.get(path)
    if (l && !r) {
      rows.push({ path, status: 'removed', decidedBy: null, left: l })
      continue
    }
    if (!l && r) {
      rows.push({ path, status: 'added', decidedBy: null, right: r })
      continue
    }
    const plan = planRow(l!, r!, mode)
    if (plan === 'hash') {
      hashIndexes.push(rows.length)
      rows.push({ path, status: 'unchecked', decidedBy: null, left: l, right: r })
    } else {
      rows.push({ path, status: plan.status, decidedBy: plan.decidedBy, left: l, right: r })
      if (plan.decidedBy === 'size') stats.bySize++
      else if (plan.decidedBy === 'date') stats.byDate++
      if (plan.status === 'unchecked') stats.unchecked++
    }
  }

  const total = hashIndexes.length
  if (total === 0) return { rows, stats }

  const runHasher = (file: File) => (file.size > BIG_FILE ? oneBigFileAtATime(() => hasher(file)) : hasher(file))
  const isAbort = (err: unknown) => signal?.aborted || (err instanceof DOMException && err.name === 'AbortError')

  const hashOne = async (file: File): Promise<string> => {
    throwIfAborted(signal)
    const cached = hashCache.get(file)
    if (cached !== undefined) return cached
    let hash: string
    if (signal) {
      let onAbort: (() => void) | null = null
      const abortPromise = new Promise<never>((_, reject) => {
        onAbort = () => reject(abortError(signal))
        signal.addEventListener('abort', onAbort, { once: true })
      })
      try {
        hash = await Promise.race([runHasher(file), abortPromise])
      } finally {
        if (onAbort) signal.removeEventListener('abort', onAbort)
      }
    } else {
      hash = await runHasher(file)
    }
    throwIfAborted(signal)
    stats.hashed++
    stats.bytesRead += file.size
    hashCache.set(file, hash)
    return hash
  }

  let next = 0
  let done = 0
  let stopped = false

  const worker = async (): Promise<void> => {
    for (;;) {
      if (stopped) return
      throwIfAborted(signal)
      const index = hashIndexes[next++]
      if (index === undefined) return
      try {
        const row = rows[index]!
        try {
          const leftHash = await hashOne(row.left!.file)
          throwIfAborted(signal)
          const rightHash = await hashOne(row.right!.file)
          throwIfAborted(signal)
          row.status = leftHash === rightHash ? 'same' : 'changed'
          row.decidedBy = 'content'
        } catch (err) {
          if (isAbort(err)) throw err
          // One unreadable file must not sink the whole comparison: report it on its row.
          row.status = 'unchecked'
          row.error = err instanceof Error && err.message ? err.message : 'Could not read this file'
          stats.unchecked++
        }
        done++
        opts.onProgress?.(done, total)
      } catch (err) {
        stopped = true
        throw err
      }
    }
  }

  const workers: Promise<void>[] = []
  for (let i = 0; i < Math.min(concurrency, total); i++) workers.push(worker())
  await Promise.all(workers)
  return { rows, stats }
}

export async function readText(entry: FolderEntry | undefined): Promise<string | null> {
  if (!entry || entry.binary || entry.size > TEXT_LIMIT) return null
  return entry.file.text()
}
