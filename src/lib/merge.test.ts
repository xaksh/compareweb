import { describe, expect, it } from 'vitest'
import { computeDiff, defaultDiffOptions } from './diff'
import { applyGroup } from './merge'

const groupOf = (left: string, right: string, text: string, side: 'left' | 'right') => {
  const d = computeDiff(left, right, defaultDiffOptions)
  const row = d.rows.find((r) => (side === 'left' ? r.left : r.right) === text && r.group >= 0)!
  return { rows: d.rows, group: row.group }
}

describe('applyGroup', () => {
  it('inserts a right-only block after the matching line even when earlier lines shifted', () => {
    const left = '1\n2\n3\n4\n'
    const right = 'h1\nh2\nh3\n1\n2\nNEW\n3\n4\n'
    const { rows, group } = groupOf(left, right, 'NEW', 'right')
    expect(applyGroup(left, rows, group, 'right')).toBe('1\n2\nNEW\n3\n4\n')
  })

  it('inserts a left-only block into the right side at the right place', () => {
    const left = 'a\nOLD\nb\n'
    const right = 'x\ny\na\nb\n'
    const { rows, group } = groupOf(left, right, 'OLD', 'left')
    expect(applyGroup(right, rows, group, 'left')).toBe('x\ny\na\nOLD\nb\n')
  })

  it('inserts at the top when nothing precedes the block', () => {
    const { rows, group } = groupOf('b\n', 'a\nb\n', 'a', 'right')
    expect(applyGroup('b\n', rows, group, 'right')).toBe('a\nb\n')
  })

  it('replaces a changed block', () => {
    const left = 'keep\nold one\nold two\nend\n'
    const right = 'keep\nnew one\nend\n'
    const { rows, group } = groupOf(left, right, 'new one', 'right')
    expect(applyGroup(left, rows, group, 'right')).toBe('keep\nnew one\nend\n')
  })

  it('removes a block when taking the side that does not have it', () => {
    const left = 'a\nGONE\nb\n'
    const right = 'a\nb\n'
    const { rows, group } = groupOf(left, right, 'GONE', 'left')
    expect(applyGroup(left, rows, group, 'right')).toBe('a\nb\n')
  })

  it('keeps the absence of a trailing newline', () => {
    const { rows, group } = groupOf('a\nb', 'a\nX\nb', 'X', 'right')
    expect(applyGroup('a\nb', rows, group, 'right')).toBe('a\nX\nb')
  })

  it('makes both sides identical after taking every group', () => {
    const left = 'p\nq\nr\ns\nt\n'
    const right = 'p\nQ\nr\nnew\ns\n'
    let cur = left
    for (;;) {
      const d = computeDiff(cur, right, defaultDiffOptions)
      if (d.stats.groups === 0) break
      cur = applyGroup(cur, d.rows, 0, 'right')
    }
    expect(cur).toBe(right)
  })
})
