import type { RelFile } from './files'
import { isBinaryName } from './diff'

export type CompareMode = 'content' | 'quick'
export type FileStatus = 'same' | 'changed' | 'added' | 'removed' | 'moved' | 'unchecked'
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
  /** Old path, set only for 'moved' rows whose path is the new path. */
  movedFrom?: string
  /** Set when a file could not be read (e.g. it changed on disk after it was picked). */
  error?: string
}
export interface CompareStats { hashed: number; bytesRead: number; bySize: number; byDate: number; unchecked: number; moved: number }
export interface CompareResult { rows: FolderRow[]; stats: CompareStats }
export interface CompareOptions {
  hasher?: (file: File) => Promise<string>
  onProgress?: (done: number, total: number) => void
  signal?: AbortSignal
  concurrency?: number
  detectMoves?: boolean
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

/** Runs fn over items with a worker pool; a thrown (abort) error stops the pool and propagates. */
async function runPool<T>(items: readonly T[], concurrency: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0
  let stopped = false
  const worker = async (): Promise<void> => {
    for (;;) {
      if (stopped) return
      const item = items[next++]
      if (item === undefined) return
      try {
        await fn(item)
      } catch (err) {
        stopped = true
        throw err
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker))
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
  const stats: CompareStats = { hashed: 0, bytesRead: 0, bySize: 0, byDate: 0, unchecked: 0, moved: 0 }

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

  // Move candidates are known from the initial rows; count their hashes in the
  // progress total up front so the move pass continues the main pass's count.
  const removedAll = rows.filter((r) => r.status === 'removed' && r.left && r.left.size > 0 && r.left.size <= HASH_LIMIT)
  const addedAll = rows.filter((r) => r.status === 'added' && r.right && r.right.size > 0 && r.right.size <= HASH_LIMIT)
  const removedSizes = new Set(removedAll.map((r) => r.left!.size))
  const addedSizes = new Set(addedAll.map((r) => r.right!.size))
  const commonSizes = new Set([...removedSizes].filter((s) => addedSizes.has(s)))
  const removedCandidates = removedAll.filter((r) => commonSizes.has(r.left!.size))
  const addedCandidates = addedAll.filter((r) => commonSizes.has(r.right!.size))
  const detectMoves = opts.detectMoves !== false
  const moveHashes = detectMoves ? removedCandidates.length + addedCandidates.length : 0
  const total = hashIndexes.length + moveHashes
  let done = 0

  if (hashIndexes.length > 0) {
    await runPool(hashIndexes, concurrency, async (index) => {
      throwIfAborted(signal)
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
    })
  }

  if (!detectMoves || moveHashes === 0) return { rows, stats }

  const removedHashes = new Map<FolderRow, string>()
  const addedHashes = new Map<FolderRow, string>()
  const hashCandidates = async (candidates: FolderRow[], target: Map<FolderRow, string>) => {
    await runPool(candidates, concurrency, async (row) => {
      const entry = row.status === 'removed' ? row.left : row.right
      try {
        target.set(row, await hashOne(entry!.file))
      } catch (err) {
        if (isAbort(err)) throw err
        // A candidate that cannot be read stays a normal removed/added row.
      } finally {
        done++
        opts.onProgress?.(done, total)
      }
    })
  }
  // Hash removed first, then added; progress still continues monotonically.
  await hashCandidates(removedCandidates, removedHashes)
  await hashCandidates(addedCandidates, addedHashes)

  // Added candidates grouped by hash, each group in sorted path order, consumed one-to-one.
  const addedByHash = new Map<string, FolderRow[]>()
  for (const r of addedCandidates) {
    const h = addedHashes.get(r)
    if (h === undefined) continue
    const group = addedByHash.get(h)
    if (group) group.push(r); else addedByHash.set(h, [r])
  }
  const paired = new Set<FolderRow>()
  const movedRows: FolderRow[] = []
  for (const removed of removedCandidates) { // rows are in sorted path order
    const hash = removedHashes.get(removed)
    if (hash === undefined) continue
    const added = addedByHash.get(hash)?.shift()
    if (!added) continue
    paired.add(removed)
    paired.add(added)
    movedRows.push({
      path: added.path,
      status: 'moved',
      decidedBy: 'content',
      left: removed.left,
      right: added.right,
      movedFrom: removed.path,
    })
  }
  if (movedRows.length === 0) return { rows, stats }
  stats.moved = movedRows.length
  return { rows: [...rows.filter((r) => !paired.has(r)), ...movedRows].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)), stats }
}

export async function readText(entry: FolderEntry | undefined): Promise<string | null> {
  if (!entry || entry.binary || entry.size > TEXT_LIMIT) return null
  return entry.file.text()
}
