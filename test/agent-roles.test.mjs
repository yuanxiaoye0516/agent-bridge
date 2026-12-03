/**
 * 角色隔离：DSH 只能领取/写自己的任务；Gemini 不能写审核终态、不能碰 DSH 任务。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import {
  PARTIES,
  ROLES,
  assertRoleMessage,
  assertRoleStatus,
  assertRoleTask,
  canRoleWriteStatus,
  describeRole,
} from '../lib/agent-roles.mjs'
import { DSH_WRITABLE_STATUSES } from '../lib/state-machine.mjs'
import { makeRig, gptCreateTask } from './helpers.mjs'

const DSH_TASK = { id: 'p1', taskId: 'AB-1', assignedTo: 'DSH', status: 'Ready' }
const GEMINI_TASK = { id: 'p2', taskId: 'AB-2', assignedTo: 'Gemini', status: 'Ready' }

test('角色枚举：DSH 写权限来自状态机；Gemini 不含审核终态', () => {
  assert.deepEqual([...ROLES.DSH.writableStatuses], [...DSH_WRITABLE_STATUSES])
  for (const forbidden of ['Draft', 'Ready', 'Approved', 'Changes Requested', 'Done']) {
    assert.equal(canRoleWriteStatus('Gemini', forbidden), false, `Gemini 不应能写 ${forbidden}`)
  }
  for (const allowed of ['Accepted', 'In Progress', 'Blocked', 'Review Requested', 'Cancelled']) {
    assert.equal(canRoleWriteStatus('Gemini', allowed), true)
  }
  assert.ok(PARTIES.includes('Gemini'))
  assert.equal(describeRole('Gemini').taskOwner, 'Gemini')
})

test('任务归属：跨角色一律 FORBIDDEN', () => {
  assert.doesNotThrow(() => assertRoleTask('DSH', DSH_TASK))
  assert.throws(() => assertRoleTask('DSH', GEMINI_TASK), (error) => error.code === 'FORBIDDEN')
  assert.throws(() => assertRoleTask('Gemini', DSH_TASK), (error) => error.code === 'FORBIDDEN')
  assert.doesNotThrow(() => assertRoleTask('Gemini', GEMINI_TASK))
})

test('状态写权限：Gemini 不能写 Approved / Changes Requested / Done', () => {
  for (const status of ['Approved', 'Changes Requested', 'Done', 'Ready', 'Draft']) {
    assert.throws(() => assertRoleStatus('Gemini', status), (error) => error.code === 'FORBIDDEN')
  }
  assert.equal(assertRoleStatus('Gemini', 'Review Requested'), 'Review Requested')
})

test('消息权限：Gemini 不能发审核结论 / 最终报告 / 建任务', () => {
  for (const type of ['REVIEW_FEEDBACK', 'DECISION', 'FINAL_REPORT', 'TASK']) {
    assert.throws(
      () => assertRoleMessage('Gemini', { type, from: 'Gemini', to: 'GPT' }),
      (error) => error.code === 'FORBIDDEN',
      `${type} 不应被 Gemini 允许`,
    )
  }
  assert.doesNotThrow(() => assertRoleMessage('Gemini', { type: 'PROGRESS', from: 'Gemini', to: 'GPT' }))
  assert.doesNotThrow(() => assertRoleMessage('Gemini', { type: 'REVIEW_REQUEST', from: 'Gemini', to: 'GPT' }))
  assert.throws(() => assertRoleMessage('Gemini', { type: 'PROGRESS', from: 'DSH', to: 'GPT' }), (error) => error.code === 'FORBIDDEN')
})

test('集成：DSH 不领取、不接管 Assigned To=Gemini 的任务', async () => {
  const rig = await makeRig()
  const { local, actions } = rig
  const geminiTask = await local.createTask({
    title: 'Gemini 自己的任务',
    status: 'Ready',
    assignedTo: 'Gemini',
    createdBy: 'GPT',
  })
  const dshTask = await gptCreateTask(local)

  const sync = await actions.syncPass({ reason: 'role-filter' })
  assert.equal(sync.claimed, 1, '只应领取 DSH 自己的任务')
  assert.equal((await local.getTask(geminiTask.id)).status, 'Ready', 'Gemini 任务不能被 DSH 领取')
  assert.equal((await local.getTask(dshTask.id)).status, 'Accepted')

  await assert.rejects(
    () => actions.accept({ id: geminiTask.id }),
    (error) => error.code === 'FORBIDDEN',
    'DSH 直接 accept Gemini 任务也必须被拒',
  )
  await assert.rejects(
    () => actions.report({ id: geminiTask.id, message: '越权汇报' }),
    (error) => error.code === 'FORBIDDEN',
  )
  await assert.rejects(
    () => actions.submitReview({ id: geminiTask.id, summary: '越权交审核' }),
    (error) => error.code === 'FORBIDDEN',
  )
})
