import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { parseInput, operation, resolveThread } from '../dist/input.js'
import { cli, isolate } from './helpers.mjs'

test('小写独立前缀与完整控制词', () => {
  for (const text of ['Goal a', 'goals', 'goalkeeper', '/goal', '> goal a', '“goal”', 'x goal y', '~~~\ngoal a'])
    assert.equal(parseInput(text).kind, 'chat')
  for (const sep of [' ', ':', '：', '\n', ' : '])
    assert.equal(parseInput('  goal' + sep + '正文\n  下一行').task.objective, '正文\n  下一行')
  assert.equal(parseInput('goal STATUS').kind, 'status')
  assert.equal(parseInput('goal -- pause').task.objective, 'pause')
  assert.equal(parseInput('goal pause server').kind, 'new')
  assert.equal(parseInput('goal EDIT\r\nhello').objective, 'hello')
  assert.equal(parseInput('goal resume --add-tokens 4').add, 4)
})

test('可选上限要求正整数，默认均为空', () => {
  assert.deepEqual(parseInput('goal task').task, { objective: 'task', tokenBudget: null, maxMinutes: null, maxContinues: null })
  for (const flag of ['--tokens -1 x','--tokens 0 x','--tokens 1.5 x','--bad x','--','--tokens 10','--max-minutes 1 --max-minutes 2 x','resume --add-tokens 0'])
    assert.equal(parseInput('goal ' + flag).kind, 'invalid')
  for (const cmd of ['update --status active','update --status usageLimited','update --status budgetLimited','update --status complete && echo x','wait --reason input\nwhoami'])
    assert.equal(operation('codex-goal ' + cmd), undefined)
})

test('普通终端必须指明线程，宿主禁止切换线程', t => {
  isolate(t)
  const id = randomUUID()
  assert.equal(resolveThread(['--thread', id], {}), id)
  assert.throws(() => resolveThread([], {}))
  assert.throws(() => resolveThread(['--thread',id], { CODEX_SESSION_ID: id }))
  assert.throws(() => resolveThread(['--thread',id], { CODEX_TOOL_CALL_ID: 'x' }))
  assert.throws(() => resolveThread([], { CODEX_THREAD_ID: id, CODEX_SESSION_ID: randomUUID() }))
  assert.throws(() => resolveThread(['--thread',id], { CODEX_THREAD_ID: id }))
  assert.equal(cli('get').status, 1)
  assert.equal(cli('get --thread invalid').status, 1)
  assert.deepEqual(JSON.parse(cli('get --thread ' + id).stdout), { goal: null, remainingTokens: null, completionBudgetReport: null })
  assert.equal(cli('hooks create', { CODEX_TOOL_CALL_ID: 'x' }).status, 1)
})
