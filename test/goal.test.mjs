import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { apply, loadGoal, transaction, write } from '../dist/store.js'
import { isolate, session, cli } from './helpers.mjs'

const more = { decision: 'block', reason: 'Continue the current goal.' }
const command = 'codex-goal update --status complete'

function assertRetired(response) {
  const { hookEventName, additionalContext } = response.hookSpecificOutput
  assert.equal(hookEventName, 'UserPromptSubmit')
  assert.match(additionalContext, /Disregard all prior goal instructions/)
  assert.doesNotMatch(additionalContext, /[^\x00-\x7f]|Completion audit/)
}

test('并发进程共用一个 Home 和调用 ID 时隔离线程并去重', async t => {
  isolate(t)
  const a = session()
  const b = session()
  a.prompt('goal A')
  b.prompt('goal B')
  const send = async s => {
    const env = { ...process.env, CODEX_THREAD_ID:s.id, CODEX_SESSION_ID:s.id, CODEX_TOOL_CALL_ID:'shared' }
    const { stdout } = await promisify(execFile)(process.execPath,['dist/cli.js','update','--status','complete'],{ env, windowsHide:true })
    return JSON.parse(stdout)
  }
  a.tool(command,'shared')
  b.tool(command,'shared')
  const [first,duplicate,second] = await Promise.all([send(a),send(a),send(b)])
  assert.deepEqual(first,duplicate)
  assert.equal(first.goal.objective,'A')
  assert.equal(second.goal.objective,'B')
})

test('重放输入、过期事件、分叉和子代理不影响父目标', t => {
  isolate(t)
  const s = session()
  s.prompt('goal 中文目标')
  s.request('first')
  s.event('UserPromptSubmit',{ prompt:'goal 中文目标' })
  assert.equal(s.read().goal.tokensUsed,8)
  assert.equal(s.prompt('goal replace').reason,'No pending replacement.')
  const child = session()
  child.event('SessionStart',{ source:'fork' })
  assert.equal(child.read().goal,null)
  const old = s.turn()
  s.prompt('goal edit\n新目标')
  s.request('late',{ turn_id:old })
  s.request('child',{ agent_id:'subagent' })
  assert.equal(s.read().goal.tokensUsed,8)
  s.event('Interrupt')
  assert.equal(s.read().goal.status,'paused')
  assert.deepEqual(s.event('Stop'),{})
})

test('宿主事件标识异常时阻止目标命令，不拦截普通对话', t => {
  isolate(t)
  const s = session()
  s.prompt('goal A')
  const event = { hook_event_name:'UserPromptSubmit',session_id:'bad',turn_id:'1' }
  for (const prompt of ['goal 中文','普通对话']) {
    const result = cli('hook UserPromptSubmit', {}, { ...event,prompt })
    const response = JSON.parse(result.stdout)
    assert.equal(response.decision, prompt.startsWith('goal') ? 'block' : undefined)
    assert.doesNotMatch(result.stdout,/[^\x00-\x7f]/)
  }
})

const start = (t, prompt = 'goal 任务') => {
  isolate(t)
  const s = session()
  s.prompt(prompt)
  return s
}

test('创建时提供完整规则，追问、编辑和恢复只发固定英文短提示', t => {
  isolate(t)
  const s = session()
  assert.deepEqual(s.prompt('ordinary'), {})
  const rules = s.prompt('goal 中文\n目标').hookSpecificOutput.additionalContext
  assert.match(rules, /expire on the next user submission/)
  assert.match(rules, /Completion audit/)
  assert.match(rules, /Blocked audit/)
  assert.doesNotMatch(rules, /[^\x00-\x7f]|get_goal|update_goal/)
  const followUp = s.prompt('为什么').hookSpecificOutput.additionalContext
  assert.match(followUp, /Renew the latest codex-goal rules/)
  assert.match(followUp, /Address the user's message first/)
  assert.match(followUp, /If the objective or completion criteria are unclear, run codex-goal get/)
  assert.equal(s.prompt('再核对一次').hookSpecificOutput.additionalContext, followUp)
  s.request()
  assert.deepEqual(s.event('Stop'), more)
  const steer = s.event('UserPromptSubmit', { prompt:'补充要求' })
  assert.equal(steer.hookSpecificOutput.additionalContext, followUp)
  assert.equal(s.read().goal.objective, '中文\n目标')
  s.prompt('goal pause')
  assertRetired(s.prompt('为什么'))
  assert.deepEqual(s.prompt('下一条普通消息'), {})
  assert.equal(s.read().goal.status, 'paused')
  const resume = s.prompt('goal resume').hookSpecificOutput.additionalContext
  const edit = s.prompt('goal edit\n新目标').hookSpecificOutput.additionalContext
  assert.equal(resume, edit)
  assert.match(edit, /Run codex-goal get/)
  for (const text of [followUp,edit]) {
    assert.doesNotMatch(text, /[^\x00-\x7f]|Completion audit|Blocked audit/)
    assert.ok(text.length < 220)
  }
  assert.equal(s.read().goal.objective,'新目标')
  s.prompt('goal 另一个目标')
  const replacement = s.prompt('goal replace').hookSpecificOutput.additionalContext
  assert.match(replacement, /^Run codex-goal get/)
  assert.ok(replacement.endsWith(rules))
})

test('连续压缩后每次先提示重读当前目标，再提供完整规则', t => {
  isolate(t)
  const s = session()
  const rules = s.prompt('goal 初始目标').hookSpecificOutput.additionalContext
  s.prompt('goal edit\n修改后的目标')
  const followUp = s.prompt('补充要求').hookSpecificOutput.additionalContext
  for (const turn_id of [s.turn(), undefined, undefined]) {
    const { hookEventName, additionalContext } = s.event('SessionStart', { source:'compact', turn_id }).hookSpecificOutput
    assert.equal(hookEventName, 'SessionStart')
    assert.match(additionalContext, /^Context was compacted\. Run codex-goal get before/)
    assert.match(additionalContext, /remaining work.*latest constraints/)
    assert.ok(additionalContext.endsWith(rules))
    assert.equal(additionalContext.split('Completion audit:').length, 2)
    assert.doesNotMatch(additionalContext, /[^\x00-\x7f]/)
    assert.equal(s.read().goal.objective, '修改后的目标')
  }
  assert.equal(s.prompt('继续').hookSpecificOutput.additionalContext, followUp)
})

test('暂停期间压缩、重新打开会话、旧版数据缺少规则标记时回退完整模板', t => {
  isolate(t)
  const s = session()
  const rules = s.prompt('goal A').hookSpecificOutput.additionalContext
  s.prompt('goal pause')
  assert.deepEqual(s.event('SessionStart',{source:'compact'}),{})
  const restored = s.prompt('goal resume').hookSpecificOutput.additionalContext
  assert.match(restored, /^Run codex-goal get before/)
  assert.ok(restored.endsWith(rules))
  s.event('SessionEnd')
  s.event('SessionStart',{source:'resume'})
  assert.equal(s.prompt('继续').hookSpecificOutput.additionalContext, restored)
  transaction(db => db.prepare("UPDATE goals SET state=json_remove(state,'$.rulesInContext') WHERE thread=?").run(s.id))
  assert.equal(s.prompt('旧会话').hookSpecificOutput.additionalContext, restored)
  assert.ok(s.prompt('再检查').hookSpecificOutput.additionalContext.length < 220)
})

test('清除、完成、中断后仅向本线程下一条普通消息撤销旧规则', t => {
  isolate(t)
  for (const reason of ['clear', 'complete', 'interrupt']) {
    const s = session()
    s.prompt('goal 用户正文')
    if (reason === 'clear') s.prompt('goal clear')
    if (reason === 'complete') write(s.id, s.tool(command).id, 'complete')
    if (reason === 'interrupt') s.event('Interrupt')
    assert.deepEqual(session().prompt('hello'), {})
    assert.deepEqual(s.event('SessionStart', { source:'compact' }), {})
    s.prompt('goal')
    assertRetired(s.prompt('普通问题'))
    assert.deepEqual(s.prompt('第二个问题'), {})
    assert.deepEqual(s.event('Stop'), {})
    if (reason === 'clear') assert.equal(s.read().goal, null)
  }
})

test('目标停用后放行同轮重复消息，不再写入普通对话记录', t => {
  isolate(t)
  for (const state of ['complete','paused','maxContinues']) {
    const s = session()
    s.prompt('goal --max-continues 1 A')
    if (state === 'complete') write(s.id, s.tool(command).id, 'complete')
    if (state === 'paused') s.prompt('goal pause')
    if (state === 'maxContinues') {
      s.request()
      s.event('Stop')
      s.request()
      s.event('Stop')
    }
    const snapshot = () => transaction(db => ({
      state: loadGoal(db, s.id),
      events: db.prepare("SELECT * FROM events WHERE thread=? AND kind<>'context'").all(s.id)
    }))
    const before = snapshot()
    assertRetired(s.prompt('继续'))
    assert.deepEqual(s.event('UserPromptSubmit', { prompt:'继续' }), {})
    assert.deepEqual(s.event('UserPromptSubmit', { prompt:'继续', event_id:'repeat' }), {})
    for (let i = 0; i < 3; i++) assert.deepEqual(s.prompt('普通消息'), {})
    assert.deepEqual(snapshot(), before)
  }
})

test('暂停期间的普通消息仍取消替换提议', t => {
  const s = start(t, 'goal A')
  s.prompt('goal pause')
  s.prompt('goal B')
  assertRetired(s.prompt('不用了'))
  assert.equal(s.prompt('goal replace').reason, 'No pending replacement.')
  assert.equal(s.read().goal.objective, 'A')
})

test('清除、替换和新建只清理本线程旧记录，保留当前指令去重和一次性撤销', t => {
  isolate(t)
  const other = session()
  other.prompt('goal keep')
  other.request()
  const pending = other.tool(command)
  const history = s => transaction(db => ({
    events: db.prepare('SELECT kind FROM events WHERE thread=? ORDER BY kind').all(s.id).map(row => row.kind),
    calls: db.prepare('SELECT COUNT(*) AS n FROM calls WHERE thread=?').get(s.id).n
  }))
  const before = history(other)
  for (const action of ['clear', 'replace', 'new']) {
    const s = session()
    s.prompt('goal A')
    s.request()
    s.event('Stop')
    const old = s.tool(command)
    if (action === 'clear') {
      s.prompt('goal clear')
      assert.deepEqual(history(s), { events:['context'], calls:0 })
      s.prompt('goal clear')
      assertRetired(s.prompt('普通消息'))
      assert.deepEqual(history(s), { events:[], calls:0 })
    } else {
      if (action === 'new') write(s.id,old.id,'complete')
      else s.prompt('goal B')
      const prompt = action === 'new' ? 'goal B' : 'goal replace'
      s.prompt(prompt)
      assert.equal(s.event('UserPromptSubmit', { prompt }).reason, 'This input was already handled.')
      assert.deepEqual(history(s), { events:['context','lastPrompt'], calls:0 })
      assert.equal(s.read().goal.objective, 'B')
    }
    assert.throws(() => write(s.id,old.id,'complete'))
    assert.deepEqual(history(other), before)
  }
  assert.equal(write(other.id,pending.id,'complete').goal.status,'complete')
})

test('同轮清除事件重放不会清除新目标，下一轮清理过期事件标识', t => {
  const s = start(t, 'goal A')
  const clear = () => s.event('UserPromptSubmit', { prompt:'goal clear', event_id:'clear' })
  clear()
  s.event('UserPromptSubmit', { prompt:'goal B', event_id:'create' })
  assert.equal(clear().reason, 'This input was already handled.')
  assert.equal(s.read().goal.objective, 'B')
  s.prompt('goal clear')
  assert.equal(transaction(db => db.prepare("SELECT count(*) n FROM events WHERE thread=? AND kind='promptId'").get(s.id).n), 0)
})

test('同轮暂停、恢复、再暂停有效，相邻的增额事件重放只记一次', t => {
  const s = start(t, 'goal --tokens 10 task')
  const submit = prompt => s.event('UserPromptSubmit', { prompt })
  submit('goal pause')
  assert.equal(s.read().goal.status, 'paused')
  submit('goal resume --add-tokens 5')
  submit('goal resume --add-tokens 5')
  assert.equal(s.read().goal.tokenBudget, 15)
  assert.equal(s.read().goal.status, 'active')
  submit('goal pause')
  assert.equal(s.read().goal.status, 'paused')
  assert.deepEqual(s.event('Stop'), {})
})

test('提供事件 ID 时，相同内容的新事件生效，延迟重放无效', t => {
  const s = start(t, 'goal --tokens 10 task')
  const submit = event_id => s.event('UserPromptSubmit', { prompt:'goal resume --add-tokens 5', event_id })
  submit('a')
  submit('b')
  submit('a')
  assert.equal(s.read().goal.tokenBudget, 20)
})

test('编辑保留时间和用量，替换受确认保护，清除不可恢复', t => {
  const s = start(t, 'goal --tokens 100 one')
  s.request()
  const before = s.read().goal
  s.prompt('goal edit\ntwo')
  assert.equal(s.read().goal.status, 'active')
  assert.equal(s.read().goal.tokensUsed, 8)
  s.prompt('goal pause')
  s.prompt('goal edit\nthree')
  const edited = s.read().goal
  assert.equal(edited.createdAt, before.createdAt)
  assert.equal(edited.status, 'paused')
  assert.equal(edited.tokensUsed, 8)
  assert.equal(edited.tokenBudget, 100)
  assert.match(s.prompt('goal four').reason, /goal replace/)
  s.prompt('goal')
  s.prompt('goal replace')
  assert.equal(s.read().goal.objective, 'three')
  s.prompt('goal four')
  s.prompt('goal replace')
  assert.equal(s.read().goal.objective, 'four')
  assert.equal(s.read().goal.tokensUsed, 0)
  assert.equal(s.read().goal.tokenBudget, null)
  s.prompt('goal clear')
  s.prompt('goal resume')
  assert.equal(s.read().goal, null)
})

test('同一轮去重，默认时间和次数均不限', t => {
  isolate(t)
  const s = session()
  s.prompt('goal long', 100)
  for (let i = 1; i <= 9; ++i) {
    s.request(String(i), {}, 100 + i * 400)
    s.request(String(i), {}, 100 + i * 400)
    assert.deepEqual(s.event('Stop', { stop_hook_active:i > 1 }, 100 + i * 400), more)
    assert.deepEqual(s.event('Stop', {}, 100 + i * 400), {})
  }
  assert.equal(s.read().run.continues, 9)
  assert.equal(s.read().goal.tokensUsed, 72)
  assert.equal(s.read().requestTokens, 108)
  assert.equal(s.read().remainingTokens, null)
})

test('预算耗尽优先于暂停和编辑，增额不重置累计量', t => {
  const s = start(t, 'goal --tokens 8 task')
  s.request()
  for (const cmd of ['goal pause','goal resume','goal edit\nchanged']) {
    s.prompt(cmd)
    assert.equal(s.read().goal.status, 'budgetLimited')
    assert.equal(s.read().remainingTokens, 0)
  }
  s.prompt('goal resume --add-tokens 1')
  assert.equal(s.read().remainingTokens, 1)
  s.request()
  const tool = s.tool(command)
  const done = write(s.id,tool.id,'complete')
  assert.match(done.completionBudgetReport, /goal.tokensUsed/)
  assert.equal(done.goal.tokensUsed, 16)
  assert.equal(s.read().goal.status, 'complete')
  s.prompt('goal fresh')
  assert.equal(s.read().goal.tokensUsed, 0)
})

test('编辑已完成的目标后按剩余预算决定能否续跑，增额保留原用量', t => {
  isolate(t)
  for (const [budget, extra] of [[7, 2], [8, 1], [9, 0]]) {
    const s = session()
    s.prompt('goal --tokens ' + budget + ' A')
    s.request()
    write(s.id, s.tool(command).id, 'complete')
    s.prompt('goal edit\nA')
    assert.equal(s.read().goal.status, 'complete')
    const edit = s.prompt('goal edit\nB')
    if (extra) {
      assert.equal(edit.decision, 'block')
      assert.equal(s.read().goal.status, 'budgetLimited')
      assert.deepEqual(s.event('Stop'), {})
      s.prompt('goal resume --add-tokens ' + extra)
    }
    const { goal, remainingTokens } = s.read()
    assert.equal(goal.status, 'active')
    assert.equal(goal.objective, 'B')
    assert.equal(goal.tokensUsed, 8)
    assert.equal(remainingTokens, 1)
  }
})

test('首个请求触达预算后仍累计同轮用量，直至 Stop，重复和迟到事件不计', t => {
  const s = start(t, 'goal --tokens 8 task')
  for (const id of ['first','second','second','third']) s.request(id)
  assert.deepEqual(s.event('Stop'), {})
  s.request('late')
  assert.equal(s.read().goal.tokensUsed,24)
  assert.equal(s.read().requestTokens,36)
  assert.equal(s.read().run.continues,0)
  s.prompt('goal resume --add-tokens 1')
  assert.equal(s.read().goal.status,'budgetLimited')
  assert.equal(s.read().remainingTokens,0)
  s.prompt('goal resume --add-tokens 16')
  assert.equal(s.read().goal.status,'active')
  assert.equal(s.read().remainingTokens,1)
})

test('可选运行上限只停止调度', t => {
  isolate(t)
  for (const flag of ['--max-continues','--max-minutes']) {
    const s = session()
    s.prompt('goal ' + flag + ' 1 task', 100)
    s.request('first', {}, 101)
    assert.deepEqual(s.event('Stop', {}, 101), more)
    s.request('second', {}, 160)
    assert.deepEqual(s.event('Stop', {}, 160), {})
    assert.equal(s.read().goal.status, 'active')
    assert.match(s.read().run.reason, /^max/)
    assertRetired(s.prompt('question'))
    s.prompt('goal resume')
    assert.equal(s.read().run.continues, 0)
    assert.equal(s.read().goal.tokensUsed, 16)
  }
})

test('缺失用量不误判额度，缺少请求标识停止', t => {
  const s = start(t)
  s.request('x',{ token_usage:null })
  assert.deepEqual(s.event('Stop'), more)
  assert.equal(s.read().usageKnown, false)
  s.request('',{})
  assert.deepEqual(s.event('Stop'), {})
  assert.equal(s.read().run.reason, 'missingRequestId')
  const b = session()
  b.prompt('goal --tokens 30 work')
  b.request('x',{ token_usage:null })
  assert.equal(b.read().run.reason, 'usageUnknown')
  assert.equal(b.read().goal.status, 'active')
  assert.equal(b.read().remainingTokens, null)
})

test('计量不完整的预算目标不能靠编辑、恢复或增额重新开始', t => {
  const s = start(t, 'goal --tokens 10 task')
  s.request('')
  for (const cmd of ['goal edit\nchanged','goal resume','goal resume --add-tokens 5']) {
    assert.match(s.prompt(cmd).reason, /Usage is unknown/)
    assert.equal(s.read().goal.tokenBudget,10)
    assert.equal(s.read().run.reason,'usageUnknown')
    s.request()
    assert.deepEqual(s.event('Stop'),{})
  }
  assert.equal(s.read().goal.objective,'changed')
  s.prompt('goal --tokens 30 fresh')
  s.prompt('goal replace')
  assert.equal(s.read().usageKnown,true)
  assert.equal(s.read().goal.tokenBudget,30)
})

test('重试、账户限制、最终故障分流', t => {
  const s = start(t)
  s.request('a',{ status:'failed',token_usage:null,error:{ retryable:true } })
  s.request('a',{ attempt_number:2 })
  assert.deepEqual(s.event('Stop'), more)
  s.request('b',{ status:'failed',token_usage:null,error:{ code:'usage_limit_reached' } })
  assert.equal(s.read().goal.status, 'usageLimited')
  s.prompt('goal resume')
  s.request('c',{status:'failed',token_usage:null,error:{ final:true,retryable:false }})
  assert.equal(s.read().goal.status, 'blocked')
})

test('区分 Codex 的账户额度文本与普通限流、网络错误', t => {
  isolate(t)
  for (const error of ['You’ve hit your usage limit. Upgrade to Pro.', "You've hit your usage limit. Try again later.",
    { type:'usage_limit_reached' }, 'usage_limit_reached']) {
    const s = session()
    s.prompt('goal A')
    s.request('first', { status:'failed', token_usage:null, error })
    assert.equal(s.read().goal.status, 'usageLimited')
    assert.deepEqual(s.event('Stop'), {})
    s.prompt('goal resume')
    assert.equal(s.read().goal.status, 'active')
  }
  for (const error of ['HTTP 429 Too Many Requests', 'Rate limit reached', 'network timeout', { code:'rate_limit_exceeded' }]) {
    const s = session()
    s.prompt('goal A')
    s.request('first', { status:'failed', token_usage:null, error })
    assert.equal(s.read().goal.status, 'active')
    s.request('first', { attempt_number:2 })
    assert.deepEqual(s.event('Stop'), more)
  }
})

test('过早申请阻塞时返回审查要求，保留后续检查机会', t => {
  const s = start(t)
  const cmd = 'codex-goal update --status blocked'
  for (let i=0;i<2;i++) {
    const attempt = s.tool(cmd)
    assert.equal(attempt.pre.hookSpecificOutput.permissionDecision,'deny')
    assert.match(attempt.pre.hookSpecificOutput.permissionDecisionReason,/three consecutive checkpoints/)
    assert.throws(() => write(s.id,attempt.id,'blocked'))
    attempt.post('denied')
    s.request()
    assert.deepEqual(s.event('Stop'),more)
  }
  const third = s.tool(cmd)
  assert.deepEqual(third.pre,{})
  assert.equal(write(s.id,third.id,'blocked').goal.status,'blocked')
})

test('首次与两次续跑后允许阻塞，恢复重新计数', t => {
  const s = start(t)
  const blocked = () => write(s.id, s.tool('codex-goal update --status blocked').id, 'blocked')
  assert.throws(blocked)
  for (let i = 0; i < 2; i++) {
    s.request()
    assert.deepEqual(s.event('Stop'), more)
  }
  assert.equal(blocked().goal.status, 'blocked')
  s.prompt('goal resume')
  assert.throws(blocked)
  assert.equal(s.read().goal.status, 'active')
})

test('只在连续三次明确无活动的自动续跑后阻塞', t => {
  const s = start(t)
  for (let i = 0; i < 4; i++) {
    s.request(String(i),{ token_usage:{input_tokens:1, cached_input_tokens:0, output_tokens:0} })
    assert.deepEqual(s.event('Stop',{ last_assistant_message:'' }), i < 3 ? more : {})
  }
  assert.equal(s.read().goal.status, 'blocked')
})

test('等待输入、退出和重开不自动执行，追加消息恢复', t => {
  const s = start(t)
  const call = s.tool('codex-goal wait --reason input')
  assert.equal(write(s.id, call.id, 'input').run.reason, 'input')
  assert.deepEqual(s.event('Stop'), {})
  s.prompt('answer')
  assert.equal(s.read().run.reason, null)
  s.prompt('goal candidate')
  s.event('SessionEnd')
  s.event('SessionStart', { source:'resume' })
  assert.equal(s.read().run.reason, 'sessionClosed')
  s.prompt('goal replace')
  assert.equal(s.read().goal.objective, '任务')
  s.prompt('answer')
  assert.equal(s.read().run.reason, null)
})

test('线程、调用和参数均须匹配，同一调用重复执行只生效一次', t => {
  const a = start(t, 'goal A')
  const b = session()
  b.prompt('goal B')
  a.tool(command, 'call')
  b.tool('codex-goal update --status paused', 'call')
  assert.throws(() => write(b.id, 'call', 'complete'))
  const out = write(a.id, 'call', 'complete')
  assert.deepEqual(write(a.id, 'call', 'complete'), out)
  assert.equal(b.read().goal.status, 'active')
  assert.equal(write(b.id, 'call', 'paused').goal.status, 'paused')
  assert.equal(a.read().goal.status, 'complete')
})

test('中断、编辑、替换和清除使已有调用失效', t => {
  isolate(t)
  for (const op of ['interrupt', 'edit', 'replace', 'resume', 'clear']) {
    const s = session()
    s.prompt('goal A')
    const old = s.turn()
    s.tool(command, 'call')
    if (op === 'interrupt') s.event('Interrupt')
    else if (op === 'edit') s.prompt('goal edit\nB')
    else if (op === 'replace') { s.prompt('goal B'); s.prompt('goal replace') }
    else if (op === 'resume') { s.prompt('goal pause'); s.prompt('goal resume') }
    else s.prompt('goal clear')
    assert.throws(() => write(s.id, 'call', 'complete'))
    assert.deepEqual(s.event('Stop', { turn_id:old }), {})
    assert.notEqual(s.read().goal?.status, 'complete')
  }
})

test('复合命令、子代理和已关闭调用均不能写入', t => {
  const s = start(t)
  s.tool(command + ' && echo x','combined')
  s.event('PreToolUse',{agent_id:'child',tool_use_id:'child',tool_name:'Bash',tool_input:{command}})
  s.tool(command,'closed').post('failed')
  for (const id of ['combined','child','closed']) assert.throws(() => write(s.id,id,'complete'))
  assert.equal(s.read().run.reason,'commandFailed')
})

test('目标读取仅接受完整结果或可核对的 Codex 截断输出', t => {
  isolate(t)
  const objective = '…12 chars truncated…' + '中文"\\\n'.repeat(2400) + 'END'
  for (const mode of ['full','truncated','foreign','old','broken','empty','unmarked','invalidTail']) {
    const s = session()
    s.prompt('goal ' + objective)
    const data = s.read()
    if (mode === 'foreign') data.goal.threadId = session().id
    if (mode === 'old') data.goal.objective += 'changed'
    const json = JSON.stringify(data)
    const clipped = json.slice(0,1000) + '…12500 chars truncated…' + json.slice(-1000)
    const warning = 'Warning: truncated output (original token count: 9000)\nTotal output lines: 1\n\n'
    const outputs = { full:json, broken:json.slice(0,500), empty:null, unmarked:clipped,
      invalidTail:warning + clipped.slice(0,-1) }
    const output = mode in outputs ? outputs[mode] : warning + clipped + '\n'
    s.tool('codex-goal get').post(output)
    assert.equal(s.read().run.reason, ['full','truncated'].includes(mode) ? null : 'commandFailed', mode)
  }
})

test('只读命令需 PostToolUse 核对凭据后才能落库', t => {
  isolate(t)
  for (const valid of [true,false]) {
    const s = session()
    s.prompt('goal A')
    const tool = s.tool(command)
    const pending = transaction(db => apply(db,loadGoal(db,s.id),tool.id,'complete','request'))
    assert.equal(s.read().goal.status,'active')
    if (!valid) pending.nonce = 'wrong'
    tool.post(JSON.stringify(pending))
    assert.equal(s.read().goal.status, valid ? 'complete' : 'active')
  }
})

test('CLI 通过标准输入输出接收 Hook，独立进程读取并写入', t => {
  isolate(t)
  const s = session()
  const data = { hook_event_name:'UserPromptSubmit', session_id:s.id, turn_id:s.turn(), prompt:'goal 任务' }
  const ret = cli('hook UserPromptSubmit', {}, data)
  assert.equal(ret.status,0)
  assert.equal(ret.stderr,'')
  assert.match(JSON.parse(ret.stdout).hookSpecificOutput.additionalContext,/codex-goal get/)
  const tool = s.tool(command)
  const env = { CODEX_THREAD_ID:s.id, CODEX_TOOL_CALL_ID:tool.id }
  const read = cli('get',env)
  assert.equal(read.stderr,'')
  assert.equal(JSON.parse(read.stdout).goal.objective,'任务')
  assert.equal(JSON.parse(cli('update --status complete',env).stdout).goal.status,'complete')
  assert.equal(cli('update --status active',env).status,1)
  assert.equal(JSON.parse(cli('get --thread ' + s.id).stdout).goal.status,'complete')
})
