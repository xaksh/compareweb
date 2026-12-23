import { describe, expect, it } from 'vitest'
import { computeDiff, defaultDiffOptions, splitLines } from './diff'

describe('splitLines', () => {
  it('handles trailing newline and CRLF', () => {
    expect(splitLines('a\r\nb\n')).toEqual(['a', 'b'])
    expect(splitLines('')).toEqual([])
  })
})

describe('computeDiff', () => {
  it('pairs adjacent changes into word-level changed rows', () => {
    const d = computeDiff('const x = 1\nfoo()\n', 'const x = 2\nfoo()\n', defaultDiffOptions)
    expect(d.stats.changed).toBe(1)
    expect(d.stats.equal).toBe(1)
    const row = d.rows[0]
    expect(row.type).toBe('changed')
    expect(row.leftWords?.some((w) => w.removed)).toBe(true)
    expect(row.rightWords?.some((w) => w.added)).toBe(true)
  })
  it('detects pure additions and removals', () => {
    const d = computeDiff('a\nb\n', 'a\n', defaultDiffOptions)
    expect(d.stats.removed).toBe(1)
    const d2 = computeDiff('a\n', 'a\nb\n', defaultDiffOptions)
    expect(d2.stats.added).toBe(1)
  })
  it('ignores case and whitespace when requested', () => {
    const d = computeDiff('  Foo  \n', 'foo\n', { ...defaultDiffOptions, ignoreWhitespace: true, ignoreCase: true })
    expect(d.stats.equal).toBe(1)
  })
  it('ignores blank-line differences when requested', () => {
    const d = computeDiff('a\n\nb\n', 'a\nb\n', { ...defaultDiffOptions, ignoreBlankLines: true })
    expect(d.stats.groups).toBe(0)
  })
  it('applies context filtering with separators', () => {
    const left = Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n')
    const right = left.replace('line 10', 'line TEN')
    const d = computeDiff(left, right, { ...defaultDiffOptions, contextLines: 2 })
    expect(d.truncated).toBe(true)
    expect(d.rows.some((r) => r.type === 'blank')).toBe(true)
    expect(d.rows.length).toBeLessThan(20)
  })
  it('reports identical inputs', () => {
    const d = computeDiff('same\n', 'same\n', defaultDiffOptions)
    expect(d.stats.groups).toBe(0)
  })
})
