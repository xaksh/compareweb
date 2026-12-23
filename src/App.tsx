import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowLeft, ArrowLeftRight, ArrowRight, Check, ChevronDown, Columns2, Copy, Download, Eraser, FileUp, GitCompareArrows,
  Keyboard, Layers, Lightbulb, Moon, Search, Sun, Trash2, X,
} from 'lucide-react'
import { computeDiff, defaultDiffOptions, languageFromName, splitLines, unifiedPatch, type DiffOptions, type DiffRow } from './lib/diff'
import { applyGroup } from './lib/merge'
import { SAMPLES } from './lib/samples'
import DiffTable, { ChangeNav } from './components/DiffTable'
import FolderCompare from './components/FolderCompare'

type Mode = 'text' | 'merge' | 'folders'
type View = 'split' | 'unified' | 'edit'

const LS_KEY = 'compareweb:session:v1'

function loadSession(): { left: string; right: string; leftName: string; rightName: string } | null {
  try { return JSON.parse(localStorage.getItem(LS_KEY) ?? 'null') } catch { return null }
}

function download(name: string, content: string, mime = 'text/plain') {
  const url = URL.createObjectURL(new Blob([content], { type: mime }))
  const a = document.createElement('a')
  a.href = url; a.download = name; a.click()
  URL.revokeObjectURL(url)
}

const btn = 'inline-flex items-center gap-1.5 rounded-lg border border-zinc-300 px-2.5 py-1.5 text-xs font-medium hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800 disabled:opacity-40'
const toggleCls = (on: boolean) => `inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium ${on ? 'border-sky-500 bg-sky-500/10 text-sky-600 dark:text-sky-400' : 'border-zinc-300 text-zinc-500 dark:border-zinc-700'} hover:brightness-110`

export default function App() {
  const saved = useRef(loadSession())
  const [mode, setMode] = useState<Mode>('text')
  const [view, setView] = useState<View>('split')
  const [left, setLeft] = useState(saved.current?.left ?? SAMPLES[0].left)
  const [right, setRight] = useState(saved.current?.right ?? SAMPLES[0].right)
  const [leftName, setLeftName] = useState(saved.current?.leftName ?? SAMPLES[0].leftName)
  const [rightName, setRightName] = useState(saved.current?.rightName ?? SAMPLES[0].rightName)
  const [opts, setOpts] = useState<DiffOptions>(defaultDiffOptions)
  const [highlight, setHighlight] = useState(true)
  const [filter, setFilter] = useState('')
  const [activeGroup, setActiveGroup] = useState(0)
  const [dark, setDark] = useState(() => localStorage.getItem('compareweb:dark') !== '0')
  const [showHelp, setShowHelp] = useState(false)
  const [copied, setCopied] = useState('')
  const leftFileRef = useRef<HTMLInputElement>(null)
  const rightFileRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark)
    localStorage.setItem('compareweb:dark', dark ? '1' : '0')
  }, [dark])
  useEffect(() => {
    const t = setTimeout(() => {
      // Very large inputs can exceed the storage quota; session restore is best-effort.
      try { localStorage.setItem(LS_KEY, JSON.stringify({ left, right, leftName, rightName })) } catch { /* ignore */ }
    }, 400)
    return () => clearTimeout(t)
  }, [left, right, leftName, rightName])

  const diff = useMemo(() => computeDiff(left, right, opts), [left, right, opts])
  const language = languageFromName(rightName || leftName)
  const groupCount = diff.stats.groups

  useEffect(() => { setActiveGroup(0) }, [left, right, opts, view])

  useEffect(() => {
    if (activeGroup < 0 || groupCount === 0) return
    const el = document.querySelector('.diff-active')
    el?.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }, [activeGroup, groupCount])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.altKey && e.key === 'ArrowDown') { e.preventDefault(); setActiveGroup((g) => Math.min(g + 1, Math.max(0, groupCount - 1))) }
      if (e.altKey && e.key === 'ArrowUp') { e.preventDefault(); setActiveGroup((g) => Math.max(0, g - 1)) }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [groupCount])

  const readFile = async (side: 'left' | 'right', file: File) => {
    const text = await file.text()
    if (side === 'left') { setLeft(text); setLeftName(file.name) } else { setRight(text); setRightName(file.name) }
  }

  const loadSample = (id: string) => {
    const s = SAMPLES.find((x) => x.id === id)!
    setLeft(s.left); setRight(s.right); setLeftName(s.leftName); setRightName(s.rightName); setMode('text')
  }

  const openFolderFile = useCallback((_path: string, l: string, r: string, ln: string, rn: string) => {
    setLeft(l); setRight(r); setLeftName(ln); setRightName(rn); setMode('text'); setView('split')
  }, [])

  const copyText = async (label: string, value: string) => {
    await navigator.clipboard.writeText(value)
    setCopied(label)
    setTimeout(() => setCopied(''), 1600)
  }

  /** Merge: copy one change group from `source` into the other side. */
  const takeGroup = (rows: DiffRow[], source: 'left' | 'right') => {
    const group = rows[0]?.group ?? -1
    if (group < 0) return
    if (source === 'left') setRight(applyGroup(right, diff.rows, group, 'left'))
    else setLeft(applyGroup(left, diff.rows, group, 'right'))
  }

  const groupAction = useCallback((rows: DiffRow[]) => (
    <span className="flex gap-1" onClick={(e) => e.stopPropagation()}>
      <button title="Take left into right" aria-label="Take left into right" onClick={() => takeGroup(rows, 'left')} className="rounded bg-zinc-800/80 p-1 text-white hover:bg-sky-600 dark:bg-zinc-700/80"><ArrowRight size={12} /></button>
      <button title="Take right into left" aria-label="Take right into left" onClick={() => takeGroup(rows, 'right')} className="rounded bg-zinc-800/80 p-1 text-white hover:bg-sky-600 dark:bg-zinc-700/80"><ArrowLeft size={12} /></button>
    </span>
    // eslint-disable-next-line react-hooks/exhaustive-deps
  ), [left, right, diff.rows])

  const headerBtn = (label: string, on: boolean, onClick: () => void, icon?: React.ReactNode) => (
    <button onClick={onClick} className={toggleCls(on)}>{icon}{label}</button>
  )

  return (
    <div className="flex h-full flex-col">
      {/* Header */}
      <header className="flex flex-wrap items-center gap-3 border-b border-zinc-200 bg-white px-4 py-2.5 dark:border-zinc-800 dark:bg-zinc-900">
        <div className="flex items-center gap-2 font-semibold tracking-tight">
          <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-gradient-to-br from-sky-500 to-violet-600 text-white"><GitCompareArrows size={18} /></span>
          CompareWeb
          <span className="rounded-full bg-zinc-100 px-2 py-0.5 text-[11px] font-medium text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400">private · runs in your browser</span>
        </div>
        <nav className="flex rounded-lg border border-zinc-300 p-0.5 dark:border-zinc-700" aria-label="Mode">
          {([['text', 'Text'], ['merge', 'Merge'], ['folders', 'Folders']] as [Mode, string][]).map(([m, label]) => (
            <button key={m} onClick={() => setMode(m)} className={`rounded-md px-3 py-1.5 text-sm font-medium ${mode === m ? 'bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900' : 'text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100'}`}>{label}</button>
          ))}
        </nav>
        <div className="ml-auto flex items-center gap-2">
          <label className="relative flex items-center gap-1.5 rounded-lg border border-zinc-300 px-2.5 py-1.5 text-xs dark:border-zinc-700">
            <ChevronDown size={14} className="text-zinc-400" />
            <select value="" onChange={(e) => e.target.value && loadSample(e.target.value)} className="cursor-pointer appearance-none bg-transparent text-xs font-medium outline-none">
              <option value="" disabled>Load sample…</option>
              {SAMPLES.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
            </select>
          </label>
          <a href="https://github.com/xaksh/compareweb/issues/new/choose" target="_blank" rel="noopener noreferrer" className={btn} title="Suggest a feature or report a bug on GitHub"><Lightbulb size={14} /> Suggest a feature</a>
          <button onClick={() => setShowHelp((v) => !v)} className={btn} title="Keyboard shortcuts"><Keyboard size={14} /> Shortcuts</button>
          <button onClick={() => setDark((d) => !d)} className={btn} title="Toggle theme">{dark ? <Sun size={14} /> : <Moon size={14} />} {dark ? 'Light' : 'Dark'}</button>
        </div>
      </header>

      {showHelp && (
        <div className="border-b border-zinc-200 bg-sky-50 px-4 py-3 text-sm dark:border-zinc-800 dark:bg-sky-950/40">
          <div className="flex items-start justify-between gap-4">
            <ul className="grid gap-1 sm:grid-cols-2">
              <li><kbd className="rounded border border-zinc-300 px-1.5 py-0.5 font-mono text-xs dark:border-zinc-600">Alt + ↓ / ↑</kbd> next / previous change</li>
              <li><kbd className="rounded border border-zinc-300 px-1.5 py-0.5 font-mono text-xs dark:border-zinc-600">Click a row</kbd> highlight its change group</li>
              <li><kbd className="rounded border border-zinc-300 px-1.5 py-0.5 font-mono text-xs dark:border-zinc-600">Drag &amp; drop</kbd> files onto a pane or the folder zones</li>
              <li><kbd className="rounded border border-zinc-300 px-1.5 py-0.5 font-mono text-xs dark:border-zinc-600">Merge</kbd> arrows copy a change group to the other side</li>
            </ul>
            <button onClick={() => setShowHelp(false)}><X size={16} /></button>
          </div>
        </div>
      )}

      {mode === 'folders' ? (
        <FolderCompare onOpenFile={openFolderFile} />
      ) : (
        <>
          {/* Toolbar */}
          <div className="flex flex-wrap items-center gap-2 border-b border-zinc-200 bg-zinc-50 px-4 py-2 dark:border-zinc-800 dark:bg-zinc-900/70">
            {headerBtn('Ignore whitespace', opts.ignoreWhitespace, () => setOpts({ ...opts, ignoreWhitespace: !opts.ignoreWhitespace }))}
            {headerBtn('Ignore case', opts.ignoreCase, () => setOpts({ ...opts, ignoreCase: !opts.ignoreCase }))}
            {headerBtn('Ignore blank lines', opts.ignoreBlankLines, () => setOpts({ ...opts, ignoreBlankLines: !opts.ignoreBlankLines }))}
            <label className="flex items-center gap-1.5 text-xs text-zinc-500">Context
              <select value={opts.contextLines} onChange={(e) => setOpts({ ...opts, contextLines: Number(e.target.value) })} className="rounded-lg border border-zinc-300 bg-transparent px-1.5 py-1.5 dark:border-zinc-700">
                <option value={0}>All lines</option><option value={3}>± 3 lines</option><option value={5}>± 5 lines</option><option value={10}>± 10 lines</option>
              </select>
            </label>
            <span className="mx-1 h-5 w-px bg-zinc-300 dark:bg-zinc-700" />
            <div className="flex rounded-lg border border-zinc-300 p-0.5 dark:border-zinc-700">
              {([['split', Columns2, 'Side by side'], ['unified', Layers, 'Unified'], ['edit', Search, 'Edit']] as [View, typeof Columns2, string][]).map(([v, Icon, label]) => (
                <button key={v} onClick={() => setView(v)} title={label} className={`flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium ${view === v ? 'bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900' : 'text-zinc-500'}`}><Icon size={13} />{label}</button>
              ))}
            </div>
            {headerBtn('Syntax highlight', highlight, () => setHighlight((h) => !h))}
            <label className="ml-auto flex items-center gap-2 rounded-lg border border-zinc-300 px-2 py-1.5 dark:border-zinc-700">
              <Search size={14} className="text-zinc-400" />
              <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Dim non-matching rows…" className="w-40 bg-transparent text-xs outline-none" />
            </label>
          </div>

          {/* Stats + actions */}
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-zinc-200 px-4 py-1.5 text-xs dark:border-zinc-800">
            <span className="font-medium">{diff.stats.added + diff.stats.removed + diff.stats.changed === 0 ? '✓ Files are identical' : `${diff.stats.groups} change${diff.stats.groups === 1 ? '' : 's'}`}</span>
            <span className="text-green-600 dark:text-green-400">+{diff.stats.added} added</span>
            <span className="text-red-600 dark:text-red-400">−{diff.stats.removed} removed</span>
            <span className="text-amber-600 dark:text-amber-400">~{diff.stats.changed} changed</span>
            <span className="text-zinc-500">{diff.stats.equal} unchanged{diff.truncated ? ' · context-filtered' : ''}</span>
            <div className="ml-auto flex items-center gap-2">
              <ChangeNav count={groupCount} active={activeGroup} onPrev={() => setActiveGroup((g) => Math.max(0, g - 1))} onNext={() => setActiveGroup((g) => Math.min(g + 1, Math.max(0, groupCount - 1)))} />
              <button className={btn} onClick={() => { setLeft(right); setRight(left); setLeftName(rightName); setRightName(leftName) }}><ArrowLeftRight size={13} /> Swap</button>
              <button className={btn} onClick={async () => copyText('patch', unifiedPatch(left, right, leftName, rightName))}>{copied === 'patch' ? <Check size={13} /> : <Copy size={13} />} Unified patch</button>
              <button className={btn} onClick={() => download(leftName || 'left.txt', left)}><Download size={13} /> Left</button>
              <button className={btn} onClick={() => download(rightName || 'right.txt', right)}><Download size={13} /> Right</button>
              <button className={btn} onClick={() => { setLeft(''); setRight('') }}><Eraser size={13} /> Clear</button>
            </div>
          </div>

          {mode === 'merge' && (
            <p className="border-b border-zinc-200 bg-amber-50 px-4 py-1.5 text-xs text-amber-800 dark:border-zinc-800 dark:bg-amber-950/40 dark:text-amber-300">
              Merge mode — use the arrows on the first row of each change to take that block from one side into the other, then download the result.
            </p>
          )}

          {/* Body */}
          <div className="flex min-h-0 flex-1 flex-col">
            <input ref={leftFileRef} type="file" hidden onChange={(e) => e.target.files?.[0] && void readFile('left', e.target.files[0])} />
            <input ref={rightFileRef} type="file" hidden onChange={(e) => e.target.files?.[0] && void readFile('right', e.target.files[0])} />
            <div className="flex items-stretch divide-x divide-zinc-200 dark:divide-zinc-800">
              {(['left', 'right'] as const).map((side) => (
                <div key={side} className="flex min-w-0 flex-1 items-center gap-2 px-4 py-1.5">
                  <input value={side === 'left' ? leftName : rightName} onChange={(e) => side === 'left' ? setLeftName(e.target.value) : setRightName(e.target.value)} className="min-w-0 flex-1 rounded-md border border-transparent bg-transparent px-1 py-1 font-mono text-xs outline-none hover:border-zinc-300 focus:border-sky-500 dark:hover:border-zinc-600" aria-label={`${side} file name`} />
                  <span className="shrink-0 text-xs tabular-nums text-zinc-400">{splitLines(side === 'left' ? left : right).length} lines</span>
                  <button className={btn} onClick={() => (side === 'left' ? leftFileRef : rightFileRef).current?.click()}><FileUp size={13} /> Open</button>
                  <button className={btn} onClick={() => side === 'left' ? setLeft('') : setRight('')}><Trash2 size={13} /></button>
                </div>
              ))}
              <span className="flex items-center px-3 text-xs text-zinc-400">vs</span>
            </div>

            {view === 'edit' ? (
              <div className="grid min-h-0 flex-1 grid-cols-2 divide-x divide-zinc-200 dark:divide-zinc-800">
                {(['left', 'right'] as const).map((side) => (
                  <textarea key={side} value={side === 'left' ? left : right} onChange={(e) => side === 'left' ? setLeft(e.target.value) : setRight(e.target.value)}
                    onDragOver={(e) => e.preventDefault()} onDrop={(e) => { e.preventDefault(); const f = e.dataTransfer.files[0]; if (f) void readFile(side, f) }}
                    placeholder={`Paste or drop ${side} text…`} spellCheck={false}
                    className="scroll-thin min-h-0 resize-none bg-white p-4 font-mono text-[13px] leading-[1.55] outline-none dark:bg-zinc-900/60" />
                ))}
              </div>
            ) : (
              <div className="min-h-0 flex-1 animate-fade-up">
                <DiffTable rows={diff.rows} language={language} highlight={highlight} view={view} filter={filter} activeGroup={activeGroup}
                  groupAction={mode === 'merge' ? groupAction : undefined} onGroupSelect={setActiveGroup} />
              </div>
            )}
          </div>
          <p className="flex items-center gap-1.5 px-4 py-1 text-[11px] text-zinc-400">Drop a file onto either editor pane to load it. Nothing is uploaded — all diffing happens locally.</p>
        </>
      )}
    </div>
  )
}
