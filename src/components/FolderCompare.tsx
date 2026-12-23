import { useCallback, useMemo, useRef, useState } from 'react'
import { FolderOpen, File, FileDiff, Plus, Minus, Equal, Search, Loader2, AlertTriangle } from 'lucide-react'
import { formatBytes, hashText, isBinaryName } from '../lib/diff'
import { entriesFromDataTransfer, fromDroppedEntries, fromInputFiles, type RelFile } from '../lib/files'

export interface FolderEntry { path: string; size: number; text: string | null; hash: string; binary: boolean }

export type FileStatus = 'same' | 'changed' | 'added' | 'removed' | 'binary'

export interface FolderComparison {
  left: Map<string, FolderEntry>
  right: Map<string, FolderEntry>
  rows: { path: string; status: FileStatus; left?: FolderEntry; right?: FolderEntry }[]
}

async function readDirectory(files: RelFile[]): Promise<Map<string, FolderEntry>> {
  const entries = new Map<string, FolderEntry>()
  for (const { file, path } of files) {
    const binary = isBinaryName(file.name)
    let text: string | null = null
    let hash = ''
    if (binary || file.size > 2 * 1024 * 1024) {
      hash = '' // hashed lazily / shown as size-only comparison
    } else {
      text = await file.text()
      hash = await hashText(text)
    }
    entries.set(path, { path, size: file.size, text, hash, binary })
  }
  return entries
}

export function compareFolders(left: Map<string, FolderEntry>, right: Map<string, FolderEntry>): FolderComparison {
  const paths = [...new Set([...left.keys(), ...right.keys()])].sort()
  const rows = paths.map((path) => {
    const l = left.get(path)
    const r = right.get(path)
    if (l && !r) return { path, status: 'removed' as const, left: l }
    if (!l && r) return { path, status: 'added' as const, right: r }
    if (l!.binary || r!.binary || !l!.hash || !r!.hash) return { path, status: 'binary' as const, left: l, right: r }
    return { path, status: l!.hash === r!.hash ? ('same' as const) : ('changed' as const), left: l, right: r }
  })
  return { left, right, rows }
}

const STATUS_META: Record<FileStatus, { label: string; icon: typeof Equal; cls: string }> = {
  same: { label: 'Identical', icon: Equal, cls: 'text-zinc-400' },
  changed: { label: 'Modified', icon: FileDiff, cls: 'text-amber-600 dark:text-amber-400' },
  added: { label: 'Only in right', icon: Plus, cls: 'text-green-600 dark:text-green-400' },
  removed: { label: 'Only in left', icon: Minus, cls: 'text-red-600 dark:text-red-400' },
  binary: { label: 'Binary / large', icon: File, cls: 'text-sky-600 dark:text-sky-400' },
}

export default function FolderCompare({ onOpenFile }: { onOpenFile: (path: string, left: string, right: string, leftName: string, rightName: string) => void }) {
  const [leftMap, setLeftMap] = useState<Map<string, FolderEntry> | null>(null)
  const [rightMap, setRightMap] = useState<Map<string, FolderEntry> | null>(null)
  const [busy, setBusy] = useState<'left' | 'right' | null>(null)
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<'all' | FileStatus>('all')
  const leftInput = useRef<HTMLInputElement>(null)
  const rightInput = useRef<HTMLInputElement>(null)

  const load = useCallback(async (side: 'left' | 'right', source: RelFile[] | Promise<RelFile[]>) => {
    setBusy(side)
    try {
      const files = await source
      if (!files.length) return
      const map = await readDirectory(files)
      if (side === 'left') setLeftMap(map); else setRightMap(map)
    } finally { setBusy(null) }
  }, [])

  const comparison = useMemo(() => (leftMap && rightMap ? compareFolders(leftMap, rightMap) : null), [leftMap, rightMap])
  const counts = useMemo(() => {
    const c: Record<FileStatus, number> = { same: 0, changed: 0, added: 0, removed: 0, binary: 0 }
    comparison?.rows.forEach((r) => c[r.status]++)
    return c
  }, [comparison])

  const visible = comparison?.rows.filter((r) =>
    (filter === 'all' || r.status === filter) &&
    (!query || r.path.toLowerCase().includes(query.toLowerCase())),
  ) ?? []

  const dropZone = (side: 'left' | 'right', title: string, map: Map<string, FolderEntry> | null) => (
    <button
      onClick={() => (side === 'left' ? leftInput : rightInput).current?.click()}
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => { e.preventDefault(); void load(side, fromDroppedEntries(entriesFromDataTransfer(e.dataTransfer))) }}
      className="flex h-32 w-full flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed border-zinc-300 bg-white text-sm text-zinc-500 transition hover:border-sky-500 hover:text-sky-600 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:border-sky-400"
    >
      {busy === side ? <Loader2 className="animate-spin" /> : <FolderOpen size={22} />}
      <span className="font-medium">{title}</span>
      <span>{map ? `${map.size} files loaded` : 'Click or drop a folder'}</span>
    </button>
  )

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 p-4">
      <input ref={leftInput} type="file" hidden multiple {...({ webkitdirectory: '', directory: '' } as Record<string, string>)} onChange={(e) => e.target.files && void load('left', fromInputFiles(e.target.files))} />
      <input ref={rightInput} type="file" hidden multiple {...({ webkitdirectory: '', directory: '' } as Record<string, string>)} onChange={(e) => e.target.files && void load('right', fromInputFiles(e.target.files))} />
      <div className="grid gap-4 md:grid-cols-2">
        {dropZone('left', 'Left folder', leftMap)}
        {dropZone('right', 'Right folder', rightMap)}
      </div>
      <p className="flex items-center gap-2 text-xs text-zinc-500"><AlertTriangle size={13} /> Files are hashed locally in your browser (SHA-256). Text files up to 2&nbsp;MB are compared by content; larger/binary files are listed by size only.</p>

      {comparison && (
        <>
          <div className="flex flex-wrap items-center gap-2">
            {(['all', 'changed', 'added', 'removed', 'same', 'binary'] as const).map((f) => (
              <button key={f} onClick={() => setFilter(f)} className={`rounded-full border px-3 py-1 text-xs capitalize ${filter === f ? 'border-sky-500 bg-sky-500 text-white' : 'border-zinc-300 dark:border-zinc-700'}`}>
                {f === 'all' ? `All (${comparison.rows.length})` : `${f} (${counts[f]})`}
              </button>
            ))}
            <label className="ml-auto flex items-center gap-2 rounded-lg border border-zinc-300 px-2 py-1 dark:border-zinc-700">
              <Search size={14} className="text-zinc-400" />
              <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Filter paths…" className="w-44 bg-transparent text-sm outline-none" />
            </label>
          </div>
          <div className="scroll-thin min-h-0 flex-1 overflow-auto rounded-xl border border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900/60">
            <table className="w-full text-sm">
              <thead className="sticky top-0 bg-zinc-50 dark:bg-zinc-900"><tr>
                <th className="px-3 py-2 text-left text-xs font-semibold uppercase tracking-wide text-zinc-500">Status</th>
                <th className="px-3 py-2 text-left text-xs font-semibold uppercase tracking-wide text-zinc-500">Path</th>
                <th className="px-3 py-2 text-right text-xs font-semibold uppercase tracking-wide text-zinc-500">Left</th>
                <th className="px-3 py-2 text-right text-xs font-semibold uppercase tracking-wide text-zinc-500">Right</th>
              </tr></thead>
              <tbody>
                {visible.map((r) => {
                  const meta = STATUS_META[r.status]
                  const Icon = meta.icon
                  const openable = r.left?.text != null || r.right?.text != null
                  return (
                    <tr key={r.path} onClick={() => openable && onOpenFile(r.path, r.left?.text ?? '', r.right?.text ?? '', r.path, r.path)}
                        className={`border-t border-zinc-100 dark:border-zinc-800 ${openable ? 'cursor-pointer hover:bg-zinc-50 dark:hover:bg-zinc-800/60' : ''}`}>
                      <td className={`px-3 py-2 ${meta.cls}`}><span className="flex items-center gap-1.5"><Icon size={14} />{meta.label}</span></td>
                      <td className="px-3 py-2 font-mono text-[13px]">{r.path}</td>
                      <td className="px-3 py-2 text-right tabular-nums text-zinc-500">{r.left ? formatBytes(r.left.size) : '—'}</td>
                      <td className="px-3 py-2 text-right tabular-nums text-zinc-500">{r.right ? formatBytes(r.right.size) : '—'}</td>
                    </tr>
                  )
                })}
                {visible.length === 0 && <tr><td colSpan={4} className="px-3 py-8 text-center text-zinc-400">No files match.</td></tr>}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  )
}
