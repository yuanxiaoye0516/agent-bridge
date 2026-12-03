import test from 'node:test'
import assert from 'node:assert/strict'
import {
  STATUSES,
  TRANSITIONS,
  TERMINAL_STATUSES,
  ACTIVE_STATUSES,
  DSH_WRITABLE_STATUSES,
  normalizeStatus,
  isTerminal,
  isActive,
  allowedFrom,
  canTransition,
  assertTransition,
  guidance,
} from '../lib/state-machine.mjs'
import { BridgeError } from '../lib/errors.mjs'

test('状态枚举与契约一致（10 个，带空格写法）', () => {
  assert.deepEqual([...STATUSES], [
    'Draft', 'Ready', 'Accepted', 'In Progress', 'Blocked',
    'Review Requested', 'Changes Requested', 'Approved', 'Done', 'Cancelled',
  ])
})

test('每条合法迁移都被 canTransition 接受', () => {
  const expected = [
    ['Draft', 'Ready'], ['Draft', 'Cancelled'],
    ['Ready', 'Accepted'], ['Ready', 'Cancelled'],
    ['Accepted', 'In Progress'], ['Accepted', 'Blocked'], ['Accepted', 'Cancelled'],
    ['In Progress', 'Blocked'], ['In Progress', 'Review Requested'], ['In Progress', 'Cancelled'],
    ['Blocked', 'In Progress'], ['Blocked', 'Cancelled'],
    ['Review Requested', 'Approved'], ['Review Requested', 'Changes Requested'], ['Review Requested', 'Cancelled'],
    ['Changes Requested', 'In Progress'], ['Changes Requested', 'Cancelled'],
    ['Approved', 'Done'],
  ]
  for (const [from, to] of expected) {
    assert.equal(canTransition(from, to), true, `${from} → ${to} 应该合法`)
    assert.doesNotThrow(() => assertTransition(from, to))
  }
})

test('非法迁移一律拒绝并抛 CONFLICT', () => {
  const illegal = [
    ['Ready', 'Done'],
    ['Ready', 'In Progress'],
    ['Accepted', 'Review Requested'],
    ['In Progress', 'Accepted'],
    ['In Progress', 'Done'],
    ['Review Requested', 'In Progress'],
    ['Approved', 'In Progress'],
    ['Done', 'Cancelled'],
    ['Cancelled', 'Ready'],
    ['Blocked', 'Review Requested'],
  ]
  for (const [from, to] of illegal) {
    assert.equal(canTransition(from, to), false, `${from} → ${to} 应该非法`)
    assert.throws(() => assertTransition(from, to), (error) => {
      assert.ok(error instanceof BridgeError)
      assert.equal(error.code, 'CONFLICT')
      return true
    })
  }
})

test('终态没有出边', () => {
  for (const status of TERMINAL_STATUSES) {
    assert.deepEqual(allowedFrom(status), [])
    assert.equal(isTerminal(status), true)
  }
  assert.equal(isTerminal('In Progress'), false)
})

test('同状态不算迁移', () => {
  for (const status of STATUSES) {
    assert.equal(canTransition(status, status), false)
    assert.throws(() => assertTransition(status, status), (error) => error.code === 'CONFLICT')
  }
})

test('活跃状态集合 = 重启后必须核对的状态', () => {
  assert.deepEqual([...ACTIVE_STATUSES], ['Accepted', 'In Progress', 'Blocked', 'Changes Requested'])
  for (const status of ACTIVE_STATUSES) assert.equal(isActive(status), true)
  assert.equal(isActive('Ready'), false)
})

test('DSH 不能写 Approved / Changes Requested / Done / Ready / Draft', () => {
  for (const forbidden of ['Draft', 'Ready', 'Approved', 'Changes Requested', 'Done']) {
    assert.equal(DSH_WRITABLE_STATUSES.includes(forbidden), false, `DSH 不该能写 ${forbidden}`)
  }
  for (const allowed of ['Accepted', 'In Progress', 'Blocked', 'Review Requested', 'Cancelled']) {
    assert.equal(DSH_WRITABLE_STATUSES.includes(allowed), true)
  }
})

test('宽松读：常见写法都能归一化', () => {
  assert.equal(normalizeStatus('InProgress'), 'In Progress')
  assert.equal(normalizeStatus('in progress'), 'In Progress')
  assert.equal(normalizeStatus('  REVIEW_REQUESTED '), 'Review Requested')
  assert.equal(normalizeStatus('changes-requested'), 'Changes Requested')
  assert.equal(normalizeStatus('done'), 'Done')
  assert.equal(normalizeStatus('不存在的状态'), null)
  assert.equal(normalizeStatus(undefined), null)
  assert.equal(normalizeStatus(''), null)
})

test('每个状态都有下一步提示', () => {
  for (const status of STATUSES) {
    assert.ok(guidance(status).length > 0, `${status} 应该有 guidance`)
  }
})

test('迁移表没有指向未知状态', () => {
  for (const [from, targets] of Object.entries(TRANSITIONS)) {
    assert.ok(STATUSES.includes(from), `未知来源状态 ${from}`)
    for (const to of targets) assert.ok(STATUSES.includes(to), `未知目标状态 ${to}`)
  }
})
