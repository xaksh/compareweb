import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { FolderOpen, File, FileDiff, Plus, Minus, Equal, Search, Loader2, AlertTriangle, Settings2, MoveRight, Download } from 'lucide-react'
import { formatBytes } from '../lib/diff'
import { entriesFromDataTransfer, fromDroppedEntries, fromInputFiles, type RelFile } from '../lib/files'
import { ARCHIVE_EXTENSIONS, ArchiveError, LIMIT_PRESETS, PRESET_ORDER, isArchiveName, largerPresets, readArchive, type ArchiveErrorCode, type LimitPreset } from '../lib/archive'
import { deviceMemoryBytes, formatMemory, presetFits, safeArchiveBytes } from '../lib/device'
import { compareFolders, readText, scanFiles, TEXT_LIMIT, type CompareMode, type CompareResult, type FileStatus, type FolderEntry } from '../lib/folder'

const STATUS_META: Record<FileStatus, { label: string; icon: typeof Equal; cls: string }> = {
  same: { label: 'Identical', icon: Equal, cls: 'text-zinc-400' },
  changed: { label: 'Modified', icon: FileDiff, cls: 'text-amber-600 dark:text-amber-400' },
  added: { label: 'Only in right', icon: Plus, cls: 'text-green-600 dark:text-green-400' },
  removed: { label: 'Only in left', icon: Minus, cls: 'text-red-600 dark:text-red-400' },
  moved: { label: 'Moved', icon: MoveRight, cls: 'text-violet-600 dark:text-violet-400' },
  unchecked: { label: 'Not compared', icon: File, cls: 'text-sky-600 dark:text-sky-400' },
}

const DECIDED_BY_TITLE: Record<string, string> = {
  size: 'Sizes differ (not read)',
  date: 'Same size and modified date (not read)',
  content: 'Compared by SHA-256',
}

export interface ArchiveSettings { expandInFolders: boolean; nested: boolean; detectMoves: boolean; limitPreset: LimitPreset }
type LimitPrompt = { file: File; used: LimitPreset; code: ArchiveErrorCode | 'device' }
const DEFAULT_ARCHIVE_SETTINGS: ArchiveSettings = { expandInFolders: false, nested: true, detectMoves: true, limitPreset: 'standard' }
const ARCHIVE_SETTINGS_KEY = 'compareweb.archiveSettings'

function loadArchiveSettings(): ArchiveSettings {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(ARCHIVE_SETTINGS_KEY) ?? '')
    if (parsed && typeof parsed === 'object') {
      const p = parsed as Partial<ArchiveSettings>
      return {
        expandInFolders: typeof p.expandInFolders === 'boolean' ? p.expandInFolders : DEFAULT_ARCHIVE_SETTINGS.expandInFolders,
        nested: typeof p.nested === 'boolean' ? p.nested : DEFAULT_ARCHIVE_SETTINGS.nested,
        detectMoves: typeof p.detectMoves === 'boolean' ? p.detectMoves : DEFAULT_ARCHIVE_SETTINGS.detectMoves,
        limitPreset: PRESET_ORDER.includes(p.limitPreset as LimitPreset) ? (p.limitPreset as LimitPreset) : DEFAULT_ARCHIVE_SETTINGS.limitPreset,
      }
    }
  } catch { /* fall back to defaults */ }
  return { ...DEFAULT_ARCHIVE_SETTINGS }
}

export default function FolderCompare({ onOpenFile }: { onOpenFile: (path: string, left: string, right: string, leftName: string, rightName: string) => void }) {
  const [settings, setSettings] = useState<ArchiveSettings>(loadArchiveSettings)
  const [optionsOpen, setOptionsOpen] = useState(false)
  useEffect(() => {
    try { localStorage.setItem(ARCHIVE_SETTINGS_KEY, JSON.stringify(settings)) } catch { /* storage unavailable */ }
  }, [settings])
  const [leftMap, setLeftMap] = useState<Map<string, FolderEntry> | null>(null)
  const [rightMap, setRightMap] = useState<Map<string, FolderEntry> | null>(null)
  const [busy, setBusy] = useState<'left' | 'right' | null>(null)
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<'all' | FileStatus>('all')
  const [mode, setMode] = useState<CompareMode>('content')
  const [result, setResult] = useState<CompareResult | null>(null)
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null)
  const [compareError, setCompareError] = useState<string | null>(null)
  const leftInput = useRef<HTMLInputElement>(null)
  const rightInput = useRef<HTMLInputElement>(null)
  const leftArchiveInput = useRef<HTMLInputElement>(null)
  const rightArchiveInput = useRef<HTMLInputElement>(null)
  const [leftSource, setLeftSource] = useState<{ label: string; skipped: { path: string; reason: string }[] } | null>(null)
  const [rightSource, setRightSource] = useState<{ label: string; skipped: { path: string; reason: string }[] } | null>(null)
  const [leftError, setLeftError] = useState<string | null>(null)
  const [rightError, setRightError] = useState<string | null>(null)
  const [leftLimitPrompt, setLeftLimitPrompt] = useState<LimitPrompt | null>(null)
  const [rightLimitPrompt, setRightLimitPrompt] = useState<LimitPrompt | null>(null)
  const [leftArchiveReload, setLeftArchiveReload] = useState<{ file: File; used: LimitPreset } | null>(null)
  const [rightArchiveReload, setRightArchiveReload] = useState<{ file: File; used: LimitPreset } | null>(null)

  const setLimitPrompt = useCallback((side: 'left' | 'right', prompt: LimitPrompt | null) => {
    if (side === 'left') setLeftLimitPrompt(prompt); else setRightLimitPrompt(prompt)
  }, [])
  const setArchiveReload = useCallback((side: 'left' | 'right', reload: { file: File; used: LimitPreset } | null) => {
    if (side === 'left') setLeftArchiveReload(reload); else setRightArchiveReload(reload)
  }, [])

  const setSource = useCallback((side: 'left' | 'right', source: { label: string; skipped: { path: string; reason: string }[] } | null) => {
    if (side === 'left') setLeftSource(source); else setRightSource(source)
  }, [])
  const setArchiveError = useCallback((side: 'left' | 'right', message: string | null) => {
    if (side === 'left') setLeftError(message); else setRightError(message)
  }, [])

  const memory = useMemo(() => deviceMemoryBytes(), [])
  const safeBytes = useMemo(() => safeArchiveBytes(deviceMemoryBytes()), [])
  const effectiveLimitPreset = presetFits(settings.limitPreset, safeBytes) ? settings.limitPreset : 'standard'

  const load = useCallback(async (side: 'left' | 'right', source: RelFile[] | Promise<RelFile[]>) => {
    setBusy(side)
    setArchiveError(side, null)
    setLimitPrompt(side, null)
    setArchiveReload(side, null)
    try {
      const files = await source
      if (!files.length) return
      let expanded = files
      const skipped: { path: string; reason: string }[] = []
      const archiveInnerPaths = new Set<string>()
      if (settings.expandInFolders) {
        expanded = []
        for (const item of files) {
          if (!isArchiveName(item.file.name)) { expanded.push(item); continue }
          try {
            const result = await readArchive(item.file, LIMIT_PRESETS[effectiveLimitPreset].limits, { nested: settings.nested })
            for (const inner of result.files) {
              const path = `${item.path}/${inner.path}`
              archiveInnerPaths.add(path)
              expanded.push({ ...inner, path })
            }
            for (const s of result.skipped) skipped.push({ path: `${item.path}/${s.path}`, reason: s.reason })
          } catch (err) {
            expanded.push(item)
            skipped.push({ path: item.path, reason: `could not open archive: ${err instanceof Error && err.message ? err.message : 'unknown error'}` })
          }
        }
      }
      const map = scanFiles(expanded, { trustDates: true })
      for (const path of archiveInnerPaths) { const e = map.get(path); if (e) e.lastModified = null }
      setSource(side, { label: `${map.size} files loaded`, skipped })
      if (side === 'left') setLeftMap(map); else setRightMap(map)
    } finally { setBusy(null) }
  }, [setArchiveError, setArchiveReload, setLimitPrompt, setSource, settings.expandInFolders, effectiveLimitPreset, settings.nested])

  const loadArchive = useCallback(async (side: 'left' | 'right', file: File, preset?: LimitPreset) => {
    const used = preset ?? effectiveLimitPreset
    setBusy(side)
    setArchiveError(side, null)
    setLimitPrompt(side, null)
    setArchiveReload(side, null)
    try {
      if (file.size > safeBytes) {
        setLimitPrompt(side, { file, used, code: 'device' })
        return
      }
      const result = await readArchive(file, LIMIT_PRESETS[used].limits, { nested: settings.nested })
      if (!result.files.length) {
        // Keep whatever this side showed before; an empty archive is not a useful comparison.
        setArchiveError(side, result.skipped.length ? `No readable files (${result.skipped.length} skipped)` : 'This archive has no files')
        return
      }
      const map = scanFiles(result.files, { trustDates: false })
      if (side === 'left') setLeftMap(map); else setRightMap(map)
      setSource(side, { label: `${file.name} · ${result.files.length} files`, skipped: result.skipped })
      if (result.skipped.some((s) => s.reason === 'too large') && largerPresets(used).some((p) => presetFits(p, safeBytes))) {
        setArchiveReload(side, { file, used })
      }
    } catch (err) {
      if (err instanceof ArchiveError && err.code === 'bomb') {
        setArchiveError(side, `${file.name} looks like a decompression bomb (it expands far more than real files do), so it was not opened. If you trust it, unpack it on your computer and compare the folders instead.`)
      } else if (err instanceof ArchiveError && (err.code === 'too-large' || err.code === 'too-many-entries')) {
        setLimitPrompt(side, { file, used, code: err.code })
      } else {
        setArchiveError(side, err instanceof ArchiveError ? err.message : 'Could not open this archive')
      }
    } finally { setBusy(null) }
  }, [setArchiveError, setArchiveReload, setLimitPrompt, setSource, effectiveLimitPreset, settings.nested, safeBytes])

  useEffect(() => {
    if (!leftMap || !rightMap) return
    const controller = new AbortController()
    setResult(null)
    setProgress(null)
    setCompareError(null)
    compareFolders(leftMap, rightMap, mode, {
      signal: controller.signal,
      detectMoves: settings.detectMoves,
      onProgress: (done, total) => setProgress({ done, total }),
    }).then(
      (res) => {
        if (controller.signal.aborted) return
        setResult(res)
        setProgress(null)
      },
      (err: unknown) => {
        if (controller.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) return
        setProgress(null)
        setCompareError(err instanceof Error && err.message ? `Comparison failed: ${err.message}` : 'Comparison failed')
      },
    )
    return () => controller.abort()
  }, [leftMap, rightMap, mode, settings.detectMoves])

  const counts = useMemo(() => {
    const c: Record<FileStatus, number> = { same: 0, changed: 0, added: 0, removed: 0, moved: 0, unchecked: 0 }
    result?.rows.forEach((r) => c[r.status]++)
    return c
  }, [result])

  const visible = result?.rows.filter((r) =>
    (filter === 'all' || r.status === filter) &&
    (!query || r.path.toLowerCase().includes(query.toLowerCase())),
  ) ?? []

  const dropZone = (side: 'left' | 'right', title: string, map: Map<string, FolderEntry> | null) => {
    const source = side === 'left' ? leftSource : rightSource
    const error = side === 'left' ? leftError : rightError
    const limitPrompt = side === 'left' ? leftLimitPrompt : rightLimitPrompt
    const archiveReload = side === 'left' ? leftArchiveReload : rightArchiveReload
    const reloadPreset = archiveReload ? largerPresets(archiveReload.used).find((p) => presetFits(p, safeBytes)) : undefined
    const fittingPresets = limitPrompt ? largerPresets(limitPrompt.used).filter((p) => presetFits(p, safeBytes)) : []
    const status = source
      ? `${source.label}${source.skipped.length ? ` · ${source.skipped.length} skipped` : ''}`
      : map ? `${map.size} files loaded` : 'Click or drop a folder or archive'
    return (
    <div className="flex flex-col gap-2">
      <button
        onClick={() => (side === 'left' ? leftInput : rightInput).current?.click()}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault()
          const dropped = e.dataTransfer.files
          if (dropped.length === 1 && isArchiveName(dropped[0]!.name)) void loadArchive(side, dropped[0]!)
          else void load(side, fromDroppedEntries(entriesFromDataTransfer(e.dataTransfer)))
        }}
        className="flex h-32 w-full flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed border-zinc-300 bg-white text-sm text-zinc-500 transition hover:border-sky-500 hover:text-sky-600 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:border-sky-400"
      >
        {busy === side ? <Loader2 className="animate-spin" /> : <FolderOpen size={22} />}
        <span className="font-medium">{title}</span>
        <span title={source && source.skipped.length ? source.skipped.slice(0, 20).map((s) => `${s.path}: ${s.reason}`).join('\n') : undefined}>{status}</span>
      </button>
      <button onClick={() => (side === 'left' ? leftArchiveInput : rightArchiveInput).current?.click()}
        className="self-center text-xs text-sky-600 hover:text-sky-500 dark:text-sky-400 dark:hover:text-sky-300">Open archive…</button>
      {reloadPreset && archiveReload && (
        <button onClick={() => void loadArchive(side, archiveReload.file, reloadPreset)}
          className="self-center text-xs text-sky-600 hover:text-sky-500 dark:text-sky-400 dark:hover:text-sky-300">Reload with a higher limit</button>
      )}
      {limitPrompt && (limitPrompt.code === 'device' || fittingPresets.length === 0 ? (
        <div className="rounded-lg border border-amber-300 bg-amber-50 p-2 text-xs text-amber-900 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-200">
          <p>{`${limitPrompt.file.name} is too big to open in the browser on this device${memory ? ` (about ${formatMemory(memory)} of memory reported)` : ''}.`}</p>
          <p>Unpack it on your computer, then compare the unpacked folders here. Folders are read one file at a time, so they are not limited by memory the same way.</p>
          <div className="mt-2 flex flex-wrap gap-2">
            <button onClick={() => setLimitPrompt(side, null)} className="rounded border border-amber-400 px-2 py-1 hover:bg-amber-100 dark:border-amber-600 dark:hover:bg-amber-900/40">Close</button>
          </div>
        </div>
      ) : (
        <div className="rounded-lg border border-amber-300 bg-amber-50 p-2 text-xs text-amber-900 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-200">
          <p>{limitPrompt.code === 'too-many-entries'
            ? `${limitPrompt.file.name} has more files than the current limit (${LIMIT_PRESETS[limitPrompt.used].label}) allows.`
            : `${limitPrompt.file.name} is larger than the current limit (${LIMIT_PRESETS[limitPrompt.used].label}).`}</p>
          <p>Bigger archives can be slow, and the tab may run out of memory.</p>
          <div className="mt-2 flex flex-wrap gap-2">
            {fittingPresets.map((preset) => (
              <button key={preset} onClick={() => void loadArchive(side, limitPrompt.file, preset)}
                className="rounded border border-amber-400 px-2 py-1 hover:bg-amber-100 dark:border-amber-600 dark:hover:bg-amber-900/40">Open with {LIMIT_PRESETS[preset].label}</button>
            ))}
            <button onClick={() => setLimitPrompt(side, null)} className="rounded border border-amber-400 px-2 py-1 hover:bg-amber-100 dark:border-amber-600 dark:hover:bg-amber-900/40">Cancel</button>
          </div>
        </div>
      ))}
      {error && <p className="text-center text-xs text-red-600 dark:text-red-400">{error}</p>}
    </div>
    )
  }

  const downloadEntry = (entry: FolderEntry) => {
    const url = URL.createObjectURL(entry.file)
    const a = document.createElement('a')
    a.href = url
    a.download = entry.path.split('/').pop() ?? entry.path
    document.body.appendChild(a)
    a.click()
    a.remove()
    // Revoking synchronously can cancel the download in some browsers.
    setTimeout(() => URL.revokeObjectURL(url), 30_000)
  }

  const sizeCell = (entry: FolderEntry | undefined) => (
    <td className="px-3 py-2 text-right tabular-nums text-zinc-500">
      {entry ? (
        <span className="inline-flex items-center justify-end gap-1">
          {formatBytes(entry.size)}
          <button type="button" title="Save this file" aria-label="Save this file"
            onClick={(e) => { e.stopPropagation(); downloadEntry(entry) }}
            className="p-0.5 text-zinc-400 hover:text-sky-600 dark:hover:text-sky-400">
            <Download size={13} />
          </button>
        </span>
      ) : '—'}
    </td>
  )

  const openFile = async (r: { path: string; left?: FolderEntry; right?: FolderEntry }) => {
    try {
      const [leftText, rightText] = await Promise.all([readText(r.left), readText(r.right)])
      onOpenFile(r.path, leftText ?? '', rightText ?? '', r.path, r.path)
    } catch {
      setCompareError(`Could not read ${r.path}. It may have changed on disk; load the folder again.`)
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 p-4">
      <input ref={leftInput} type="file" hidden multiple {...({ webkitdirectory: '', directory: '' } as Record<string, string>)} onChange={(e) => e.target.files && void load('left', fromInputFiles(e.target.files))} />
      <input ref={rightInput} type="file" hidden multiple {...({ webkitdirectory: '', directory: '' } as Record<string, string>)} onChange={(e) => e.target.files && void load('right', fromInputFiles(e.target.files))} />
      <input ref={leftArchiveInput} type="file" hidden accept={ARCHIVE_EXTENSIONS.join(',')} onChange={(e) => { const f = e.target.files?.[0]; if (f) void loadArchive('left', f); e.target.value = '' }} />
      <input ref={rightArchiveInput} type="file" hidden accept={ARCHIVE_EXTENSIONS.join(',')} onChange={(e) => { const f = e.target.files?.[0]; if (f) void loadArchive('right', f); e.target.value = '' }} />
      <div className="grid gap-4 md:grid-cols-2">
        {dropZone('left', 'Left folder', leftMap)}
        {dropZone('right', 'Right folder', rightMap)}
      </div>
      <p className="flex items-center gap-2 text-xs text-zinc-500"><AlertTriangle size={13} /> Files are compared locally in your browser. Different sizes are marked modified without reading; same-size files are hashed (SHA-256) unless Quick mode trusts their modified date (dates are not used for archives). Files over 256 MB are not compared.</p>

      <>
        <div className="flex flex-wrap items-center gap-2">
          {leftMap && rightMap && (
          <div className="flex rounded-full border border-zinc-300 p-0.5 dark:border-zinc-700">
            <button onClick={() => setMode('content')} title="Different sizes are marked modified without reading; same-size files are compared by SHA-256."
              className={`rounded-full px-3 py-1 text-xs ${mode === 'content' ? 'border border-sky-500 bg-sky-500 text-white' : 'border border-transparent'}`}>Verify contents</button>
            <button onClick={() => setMode('quick')} title="Also treats files with the same size and modified date as identical without reading them. Faster, but can miss edits that kept the date."
              className={`rounded-full px-3 py-1 text-xs ${mode === 'quick' ? 'border border-sky-500 bg-sky-500 text-white' : 'border border-transparent'}`}>Quick: size + date</button>
          </div>
          )}
          <button onClick={() => setOptionsOpen((v) => !v)} aria-expanded={optionsOpen}
            className={`flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs ${optionsOpen ? 'border-sky-500 bg-sky-500 text-white' : 'border-zinc-300 dark:border-zinc-700'}`}>
            <Settings2 size={13} /> Options
          </button>
          {progress && !result && (
            <span className="flex items-center gap-2 text-xs text-zinc-500"><Loader2 size={13} className="animate-spin" /> Comparing… {progress.done.toLocaleString()} / {progress.total.toLocaleString()}</span>
          )}
          {compareError && <span className="text-xs text-red-600 dark:text-red-400">{compareError}</span>}
        </div>
        {optionsOpen && (
          <div className="flex flex-col gap-2 rounded-xl border border-zinc-300 p-3 text-sm dark:border-zinc-700">
            <label className="flex items-center gap-2" title="Reads every archive in a picked folder and compares its contents as a subfolder. Slower for big folders.">
              <input type="checkbox" checked={settings.expandInFolders} onChange={(e) => setSettings((s) => ({ ...s, expandInFolders: e.target.checked }))} />
              Open archives found inside folders
            </label>
            <label className="flex items-center gap-2" title="For example a .jar inside a .war. Up to 3 levels.">
              <input type="checkbox" checked={settings.nested} onChange={(e) => setSettings((s) => ({ ...s, nested: e.target.checked }))} />
              Open archives inside archives
            </label>
            <label className="flex flex-col gap-1">
              Archive size limit
              <select value={effectiveLimitPreset} onChange={(e) => { if (PRESET_ORDER.includes(e.target.value as LimitPreset)) setSettings((s) => ({ ...s, limitPreset: e.target.value as LimitPreset })) }} className="rounded-lg border border-zinc-300 bg-transparent px-2 py-1 dark:border-zinc-700">
                {PRESET_ORDER.map((preset) => (
                  <option key={preset} value={preset} disabled={!presetFits(preset, safeBytes)}>{presetFits(preset, safeBytes) ? LIMIT_PRESETS[preset].label : `${LIMIT_PRESETS[preset].label} — too big for this device`}</option>
                ))}
              </select>
              <span className="text-xs text-zinc-500">Archives are opened in memory. Bigger limits allow bigger archives, but they can be slow, and the tab can crash if your device runs out of memory.</span>
              {memory !== null && <span className="text-xs text-zinc-500">This device reports about {formatMemory(memory)} of memory.</span>}
            </label>
            <p className="text-xs text-zinc-500">The two archive options apply the next time a folder or archive is loaded.</p>
            <label className="flex items-center gap-2" title="Files that disappeared on one side and appeared under another path with identical contents.">
              <input type="checkbox" checked={settings.detectMoves} onChange={(e) => setSettings((s) => ({ ...s, detectMoves: e.target.checked }))} />
              Detect moved and renamed files
            </label>
          </div>
        )}
      </>

      {result && (
        <>
          <div className="flex flex-wrap items-center gap-2">
            {(['all', 'changed', 'added', 'removed', 'moved', 'same', 'unchecked'] as const).map((f) => (
              <button key={f} onClick={() => setFilter(f)} className={`rounded-full border px-3 py-1 text-xs capitalize ${filter === f ? 'border-sky-500 bg-sky-500 text-white' : 'border-zinc-300 dark:border-zinc-700'}`}>
                {f === 'all' ? `All (${result.rows.length})` : `${f} (${counts[f]})`}
              </button>
            ))}
            <label className="ml-auto flex items-center gap-2 rounded-lg border border-zinc-300 px-2 py-1 dark:border-zinc-700">
              <Search size={14} className="text-zinc-400" />
              <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Filter paths…" className="w-44 bg-transparent text-sm outline-none" />
            </label>
          </div>
          <p className="text-xs text-zinc-500">
            Read {result.stats.hashed} files ({formatBytes(result.stats.bytesRead)}) · {(result.stats.bySize + result.stats.byDate).toLocaleString()} decided without reading{result.stats.moved > 0 ? ` · ${result.stats.moved} moved` : ''}
          </p>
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
                  const openable = [r.left, r.right].some((e) => e && !e.binary && e.size <= TEXT_LIMIT)
                  const statusTitle = r.status === 'moved' && r.movedFrom ? `Same contents, moved from ${r.movedFrom}` : r.error ? `Could not read: ${r.error}` : r.decidedBy ? DECIDED_BY_TITLE[r.decidedBy] : r.status === 'unchecked' ? 'Larger than 256 MB, not compared' : undefined
                  return (
                    <tr key={r.path} onClick={() => openable && void openFile(r)}
                        className={`border-t border-zinc-100 dark:border-zinc-800 ${openable ? 'cursor-pointer hover:bg-zinc-50 dark:hover:bg-zinc-800/60' : ''}`}>
                      <td className={`px-3 py-2 ${meta.cls}`} title={statusTitle}><span className="flex items-center gap-1.5"><Icon size={14} />{meta.label}</span></td>
                      <td className="px-3 py-2 font-mono text-[13px]">{r.status === 'moved' && r.movedFrom ? <><span className="text-zinc-400">{r.movedFrom}</span> → {r.path}</> : r.path}</td>
                      {sizeCell(r.left)}
                      {sizeCell(r.right)}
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
