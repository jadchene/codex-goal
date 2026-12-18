import { existsSync } from 'node:fs'
import { operation, parseInput, threadId } from './input.js'
import { context, submit } from './prompt.js'
import { blockedAuditError, budgetUnknown, exhausted, park, tick, type Goal } from './state.js'
import { apply, closeCall, enabled, loadGoal, paths, record, register, save, transaction, type DB } from './store.js'

export const events = ['UserPromptSubmit','SessionStart','PreToolUse','PostToolUse','PostModelRequest','Stop','Interrupt','SessionEnd']
type Payload = {
  hook_event_name: string, session_id: string, thread_id?: string, turn_id?: string, event_id?: string, cwd?: string
  agent_id?: string, agent_type?: string, source?: string, prompt?: string
  kind?: string, request_id?: string, attempt_number?: number, status?: string
  error?: string | { code?: string, type?: string, retryable?: boolean, final?: boolean } | null
  token_usage?: Record<string, number>
  tool_name?: string, tool_input?: { command?: string }, tool_use_id?: string, tool_response?: unknown
  last_assistant_message?: string
}

// 0.178.0 会把账户额度错误格式化为文本。普通 429 和临时限流仍按请求失败处理。
function usageLimited(error: Payload['error']) {
  if (typeof error === 'string')
    return /^(?:you['’]ve hit your usage limit\b|usage_limit_reached\b)/i.test(error.trim())
  return error?.code === 'usage_limit_reached' || error?.type === 'usage_limit_reached'
}

function account(db: DB, g: Goal, e: Payload) {
  const run = g.run
  if (e.kind !== 'sampling') return
  if (typeof e.request_id !== 'string' || !e.request_id.trim() || !Number.isSafeInteger(e.attempt_number) || e.attempt_number! < 0) {
    g.unknown = true
    park(g, 'missingRequestId')
    return
  }
  const key = JSON.stringify([e.request_id, e.attempt_number])
  const { input_tokens: input, cached_input_tokens: cached, output_tokens: output, total_tokens: total } = e.token_usage ?? {}
  if (!record(db, g.threadId, 'request', key, { run: run.id, turn: run.turn, goalId: g.id,
    revision: g.revision, status: e.status, input, cached, output, total })) return
  if (e.status !== 'completed') {
    run.error = 'requestFailed'
    if (usageLimited(e.error)) park(g, 'usageLimited', 'usageLimited')
    else if (typeof e.error === 'object' && e.error?.final === true && e.error.retryable === false)
      park(g, 'requestFailed', 'blocked')
    if (!e.token_usage) return
  } else {
    run.request = key
    run.error = ''
  }
  if (![input, cached, output].every(v => Number.isSafeInteger(v) && v >= 0) || cached > input ||
      (total !== undefined && total !== input + output) || !Number.isSafeInteger(g.totalTokens + input + output)) {
    g.unknown = true
    run.output = -1
    if (g.tokenBudget !== null) park(g, 'usageUnknown')
    return
  }
  g.tokensUsed += input - cached + output
  g.totalTokens += input + output
  run.output = output
  if (output) run.activity = true
  if (exhausted(g)) park(g, 'budgetLimited')
}

function stop(db: DB, g: Goal) {
  const r = g.run
  if (r.reason || g.status !== 'active') return {}
  if (budgetUnknown(g)) park(g, 'usageUnknown')
  else if (r.error || !r.request) park(g, r.error || 'missingRequest')
  else if (r.lastStop === r.request) return {}
  else {
    r.lastStop = r.request
    if (g.maxMinutes !== null && r.elapsed / 60 >= g.maxMinutes) park(g, 'maxMinutes')
    else if (g.maxContinues !== null && r.continues >= g.maxContinues) park(g, 'maxContinues')
    else if (r.empty >= 3) park(g, 'emptyResponses', 'blocked')
  }
  record(db, g.threadId, 'stop', JSON.stringify([r.id, r.request]), r.reason || 'continue')
  if (r.reason) return {}
  r.continues++
  r.checkpoints++
  r.activity = false
  r.output = -1
  return { decision: 'block', reason: 'Continue the current goal.' }
}

// Codex 可能只在 PostToolUse 中截断输出。核对保留的两段正文，避免误认其他线程或旧目标。
function matchesGoal(output: string, g: Goal) {
  const truncated = /^Warning: truncated output \(original token count: \d+\)\r?\nTotal output lines: 1\r?\n\r?\n/.exec(output)
  if (truncated) {
    const body = output.slice(truncated[0].length).trimEnd()
    const prefix = '{"goal":{"threadId":"' + g.threadId + '","objective":'
    const end = body.indexOf('","status":"')
    if (!body.startsWith(prefix) || end <= prefix.length) return false
    const clipped = body.slice(prefix.length, end + 1)
    const original = JSON.stringify(g.objective)
    // 正文中也可能包含截断标记，只有两边都匹配的缺口才可补全。
    const matches = Array.from(clipped.matchAll(/…\d+ chars truncated…/g)).some(marker => {
      const head = clipped.slice(0, marker.index)
      const tail = clipped.slice(marker.index + marker[0].length)
      return head && tail && head.length + tail.length < original.length &&
        original.startsWith(head) && original.endsWith(tail)
    })
    if (!matches) return false
    output = prefix + original + body.slice(end + 1)
  }
  try {
    const goal = JSON.parse(output)?.goal
    return goal?.threadId === g.threadId && goal.objective === g.objective
  } catch { return false }
}

function tool(db: DB, g: Goal, e: Payload) {
  const cmd = e.tool_input?.command
  if (e.tool_name !== 'Bash' || typeof cmd !== 'string') return
  g.run.activity = true
  const action = operation(cmd.trim())
  // 在工具执行前返回审查要求，避免把正常的状态校验拒绝误记为命令失败。
  const auditError = blockedAuditError(g, action)
  if (auditError && !g.run.reason) {
    if (e.hook_event_name === 'PreToolUse') return { hookSpecificOutput: {
      hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: auditError
    } }
    return
  }
  if (e.hook_event_name === 'PreToolUse') {
    if (action && e.tool_use_id) register(db, g, e.tool_use_id, action)
    return
  }
  if (action && e.tool_use_id) {
    const row = db.prepare('SELECT nonce,closed FROM calls WHERE thread=? AND id=?').get(g.threadId, e.tool_use_id)
    if (!row) {
      if (!g.run.reason) park(g, 'commandFailed')
      return
    }
    if (row.closed) return
    let pending
    if (typeof e.tool_response === 'string') {
      try { pending = JSON.parse(e.tool_response) } catch { /* 命令出错时继续撤销本次凭据。 */ }
    }
    if (pending?.pending === action && row.nonce === pending.nonce) {
      apply(db, g, e.tool_use_id, action, 'confirm', pending.nonce)
      return
    }
  }
  const unused = e.tool_use_id && closeCall(db, g, e.tool_use_id)
  if (!g.run.reason && (unused || action && !e.tool_use_id)) park(g, 'commandFailed')
  if (!g.run.reason && cmd.trim() === 'codex-goal get' &&
      (typeof e.tool_response !== 'string' || !matchesGoal(e.tool_response, g))) park(g, 'commandFailed')
}

export function handle(name: string, e: Payload, now = Math.floor(Date.now() / 1000)) {
  if (name !== e.hook_event_name || !events.includes(name)) throw Error('Invalid hook event.')
  if (e.agent_id || e.agent_type || e.source === 'fork' || e.source === 'subagent') return {}
  const prompt = typeof e.prompt === 'string' ? e.prompt : ''
  const isGoal = name === 'UserPromptSubmit' && parseInput(prompt).kind !== 'chat'
  if (!existsSync(paths().db) && !isGoal) return {}
  const thread = threadId(e.session_id)
  if (e.thread_id !== undefined && threadId(e.thread_id) !== thread) throw Error('Conflicting session.')
  const turn = typeof e.turn_id === 'string' ? e.turn_id : ''
  return transaction(db => {
    if (!enabled(db)) return {}
    const g = loadGoal(db, thread)
    if (name === 'UserPromptSubmit') {
      if (!turn) throw Error('Missing turn.')
      return submit(db, g, thread, turn, e.cwd ?? '', prompt, now, e.event_id)
    }
    if (!g) return {}
    const r = g.run
    if (name === 'SessionStart' && e.source === 'compact') {
      if (turn && r.turn && turn !== r.turn) return {}
      if (!r.reason && g.status === 'active') return context(db, g, 'compact')
      // 暂停期间发生压缩时不唤醒目标，等恢复时再补回完整规则。
      g.rulesInContext = false
      save(db, g)
      return {}
    }
    if (name === 'SessionStart' || name === 'SessionEnd') {
      if (name === 'SessionEnd' && turn && turn !== r.turn) return {}
      if (name === 'SessionEnd') tick(g, now)
      g.rulesInContext = false
      delete g.pending
      if (!r.reason) park(g, 'sessionClosed')
      r.turn = ''
      save(db, g)
      return name === 'SessionStart' ? { systemMessage: 'Goal ' + g.status + '. Use goal to inspect available actions.' } : {}
    }
    if (!turn || turn !== r.turn) return {}
    if (name === 'Interrupt') {
      tick(g, now)
      if (g.status === 'active') park(g, 'paused', 'paused')
      r.turn = ''
      save(db, g)
      return {}
    }
    if (r.reason && r.reason !== 'budgetLimited') return {}
    tick(g, now)
    let response = {}
    // 预算耗尽只禁止续跑。同一轮的工具链仍可能产生请求，直到 Stop 关闭轮次。
    if (name === 'PostModelRequest') account(db, g, e)
    if (name === 'PreToolUse' || name === 'PostToolUse') response = tool(db, g, e) ?? {}
    if (name === 'Stop') {
      // 空回复需要同时具备明确的零输出、空消息和无工具活动。
      if (r.request && r.lastStop !== r.request)
        r.empty = r.checkpoints > 0 && !r.activity && r.output === 0 && e.last_assistant_message === '' ? r.empty + 1 : 0
      response = stop(db, g)
      if (r.reason) r.turn = ''
    }
    save(db, g)
    return response
  })
}
