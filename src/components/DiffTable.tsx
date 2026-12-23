import { useCallback, useRef, type ReactNode } from 'react'
import { ArrowDown, ArrowUp } from 'lucide-react'
import type { DiffRow, WordPart } from '../lib/diff'
import { highlightLine } from '../lib/highlight'

interface Props {
  rows: DiffRow[]
  language: string
  highlight: boolean
  view: 'split' | 'unified'
  filter: string
  activeGroup: number
  /** Rendered inside the gutter of the first row of each change group. */
  groupAction?: (groupRows: DiffRow[]) => ReactNode
  onGroupSelect: (group: number) => void
  syncScroll?: boolean
}

function WordSpan({ parts, side }: { parts: WordPart[]; side: 'left' | 'right' }) {
  return (
    <>
      {parts.map((p, i) =>
        side === 'left' && p.removed ? (
          <mark key={i} className="diff-word-del">{p.text}</mark>
        ) : side === 'right' && p.added ? (
          <mark key={i} className="diff-word-add">{p.text}</mark>
        ) : (
          <span key={i}>{p.text}</span>
        ),
      )}
    </>
  )
}

function CodeCell({ text, words, side, lang, highlight, changed }: { text: string; words?: WordPart[]; side: 'left' | 'right'; lang: string; highlight: boolean; changed: boolean }) {
  if (words && changed) {
    // Word-level marks take precedence; still render plain text (no per-token HL).
    return <code className="whitespace-pre px-3"><WordSpan parts={words} side={side} /></code>
  }
  if (!text) return <code className="whitespace-pre px-3">{' '}</code>
  if (!highlight) return <code className="whitespace-pre px-3">{text}</code>
  return <code className="hljs whitespace-pre px-3" dangerouslySetInnerHTML={{ __html: highlightLine(text, lang) }} />
}

export default function DiffTable({ rows, language, highlight, view, filter, activeGroup, groupAction, onGroupSelect, syncScroll = true }: Props) {
  const leftRef = useRef<HTMLDivElement>(null)
  const rightRef = useRef<HTMLDivElement>(null)
  const locking = useRef(false)

  const sync = useCallback((from: 'left' | 'right') => {
    if (!syncScroll || view !== 'split' || locking.current) return
    const src = from === 'left' ? leftRef.current : rightRef.current
    const dst = from === 'left' ? rightRef.current : leftRef.current
    if (!src || !dst) return
    locking.current = true
    const ratio = src.scrollHeight <= src.clientHeight ? 0 : src.scrollTop / (src.scrollHeight - src.clientHeight)
    dst.scrollTop = ratio * Math.max(0, dst.scrollHeight - dst.clientHeight)
    requestAnimationFrame(() => { locking.current = false })
  }, [syncScroll, view])

  const matches = (r: DiffRow) => !filter || (r.left + ' ' + r.right).toLowerCase().includes(filter.toLowerCase())
  const groups = new Map<number, DiffRow[]>()
  for (const r of rows) {
    if (r.group < 0) continue
    const g = groups.get(r.group)
    if (g) g.push(r); else groups.set(r.group, [r])
  }

  const rowCls = (r: DiffRow) => {
    const base = 'flex items-stretch font-mono text-[13px] leading-[1.55] hover:brightness-110'
    if (r.type === 'added') return `${base} diff-add`
    if (r.type === 'removed') return `${base} diff-del`
    if (r.type === 'changed') return `${base} diff-chg`
    return base
  }
  const gutter = (no: number | null) => (
    <span className="w-12 shrink-0 select-none pr-2 text-right text-xs leading-[1.55] text-zinc-400 tabular-nums dark:text-zinc-500">{no ?? ''}</span>
  )

  if (view === 'unified') {
    return (
      <div className="scroll-thin h-full overflow-auto bg-white dark:bg-zinc-900/60">
        {rows.map((r) => {
          if (r.type === 'blank') {
            return <div key={r.id} className="px-3 py-1 text-center text-xs text-zinc-400">··· unchanged lines hidden ···</div>
          }
          const active = r.group === activeGroup
          const cls = `cursor-pointer ${active ? 'diff-active' : ''} ${matches(r) ? '' : 'diff-dim'}`
          const select = () => r.group >= 0 && onGroupSelect(r.group)
          const signCls = (sign: string) => `w-6 shrink-0 select-none text-center font-bold ${sign === '+' ? 'text-green-600 dark:text-green-400' : sign === '−' ? 'text-red-600 dark:text-red-400' : 'text-zinc-400'}`
          const lineNo = (no: number | null) => <span className="w-12 shrink-0 select-none pr-2 text-right text-xs text-zinc-400 tabular-nums">{no ?? ''}</span>
          if (r.type === 'changed') {
            // A changed line is shown as the old line (−) followed by the new line (+).
            return (
              <div key={r.id}>
                <div onClick={select} className={`${rowCls({ ...r, type: 'removed' })} ${cls}`}>
                  {lineNo(r.leftNo)}<span className={signCls('−')}>−</span>
                  <CodeCell text={r.left} words={r.leftWords} side="left" lang={language} highlight={highlight} changed />
                </div>
                <div onClick={select} className={`${rowCls({ ...r, type: 'added' })} ${cls}`}>
                  {lineNo(r.rightNo)}<span className={signCls('+')}>+</span>
                  <CodeCell text={r.right} words={r.rightWords} side="right" lang={language} highlight={highlight} changed />
                </div>
              </div>
            )
          }
          const sign = r.type === 'added' ? '+' : r.type === 'removed' ? '−' : ' '
          const text = r.type === 'removed' ? r.left : r.right
          return (
            <div key={r.id} onClick={select} className={`${rowCls(r)} ${cls}`}>
              {lineNo(r.type === 'added' ? r.rightNo : r.leftNo)}<span className={signCls(sign)}>{sign}</span>
              <CodeCell text={text} lang={language} highlight={highlight} changed={false} side={r.type === 'added' ? 'right' : 'left'} />
            </div>
          )
        })}
      </div>
    )
  }

  const leftRows = rows
  return (
    <div className="grid h-full min-h-0 flex-1 grid-cols-2 divide-x divide-zinc-200 dark:divide-zinc-800">
      <div ref={leftRef} onScroll={() => sync('left')} className="scroll-thin min-h-0 overflow-auto bg-white dark:bg-zinc-900/60">
        {leftRows.map((r) => {
          if (r.type === 'blank') return <div key={`l${r.id}`} className="py-1 text-center text-xs text-zinc-400">···</div>
          const isFirstOfGroup = r.group >= 0 && groups.get(r.group)?.[0]?.id === r.id
          return (
            <div key={`l${r.id}`} onClick={() => r.group >= 0 && onGroupSelect(r.group)} className={`${rowCls(r)} cursor-pointer ${r.group === activeGroup ? 'diff-active' : ''} ${matches(r) ? '' : 'diff-dim'}`}>
              {isFirstOfGroup && groupAction ? <span className="flex shrink-0 items-center gap-1 pr-1">{groupAction(groups.get(r.group)!)}</span> : null}
              {gutter(r.leftNo)}
              {r.type === 'added' ? <code className="whitespace-pre px-3">{' '}</code> : <CodeCell text={r.left} words={r.leftWords} side="left" lang={language} highlight={highlight} changed={r.type === 'changed'} />}
            </div>
          )
        })}
      </div>
      <div ref={rightRef} onScroll={() => sync('right')} className="scroll-thin min-h-0 overflow-auto bg-white dark:bg-zinc-900/60">
        {leftRows.map((r) => {
          if (r.type === 'blank') return <div key={`r${r.id}`} className="py-1 text-center text-xs text-zinc-400">···</div>
          return (
            <div key={`r${r.id}`} onClick={() => r.group >= 0 && onGroupSelect(r.group)} className={`${rowCls(r)} cursor-pointer ${r.group === activeGroup ? 'diff-active' : ''} ${matches(r) ? '' : 'diff-dim'}`}>
              {gutter(r.rightNo)}
              {r.type === 'removed' ? <code className="whitespace-pre px-3">{' '}</code> : <CodeCell text={r.right} words={r.rightWords} side="right" lang={language} highlight={highlight} changed={r.type === 'changed'} />}
            </div>
          )
        })}
      </div>
    </div>
  )
}

export function ChangeNav({ count, active, onPrev, onNext }: { count: number; active: number; onPrev: () => void; onNext: () => void }) {
  return (
    <div className="flex items-center gap-1">
      <button onClick={onPrev} disabled={count === 0} className="rounded-md border border-zinc-300 p-1.5 hover:bg-zinc-100 disabled:opacity-40 dark:border-zinc-700 dark:hover:bg-zinc-800" title="Previous change (Alt+↑)"><ArrowUp size={14} /></button>
      <span className="min-w-14 text-center text-xs tabular-nums text-zinc-500">{count === 0 ? '0 / 0' : `${active + 1} / ${count}`}</span>
      <button onClick={onNext} disabled={count === 0} className="rounded-md border border-zinc-300 p-1.5 hover:bg-zinc-100 disabled:opacity-40 dark:border-zinc-700 dark:hover:bg-zinc-800" title="Next change (Alt+↓)"><ArrowDown size={14} /></button>
    </div>
  )
}
