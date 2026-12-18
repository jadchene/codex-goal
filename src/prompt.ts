import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { parseInput } from './input.js'
import { budgetUnknown, createGoal, exhausted, park, startRun, summary, tick, type Goal } from './state.js'
import { clearHistory, record, save, type DB } from './store.js'

const renewal = 'Renew the latest codex-goal rules for this submission and its continuations. '
const followUp = "Address the user's message first. If the objective or completion criteria are unclear, run codex-goal get. Continue the active goal."
const refresh = "Run codex-goal get before continuing. Recheck progress and remaining work against the current objective and the user's latest constraints."

/** 只在历史中仍有完整规则时续用，短提示不包含目标正文、预算或其他动态字段。 */
export function context(db: DB, g: Goal, trigger: 'new' | 'replace' | 'compact' | 'chat' | 'refresh') {
  const event = trigger === 'compact' ? 'SessionStart' : 'UserPromptSubmit'
  let additionalContext: string
  if (g.rulesInContext && (trigger === 'chat' || trigger === 'refresh')) {
    additionalContext = renewal + (trigger === 'chat' ? followUp : refresh)
  } else {
    const rules = readFileSync(new URL('../prompts/continuation.md', import.meta.url), 'utf8').replace(/^<!--.*-->\s*/, '')
    // 新建时直接使用用户输入。恢复或替换时，历史记录可能只保留了旧目标。
    const prefix = trigger === 'compact' ? 'Context was compacted. ' : ''
    additionalContext = trigger === 'new' ? rules : prefix + refresh + '\n\n' + rules
  }
  g.rulesInContext = true
  save(db, g)
  record(db, g.threadId, 'context', 'active')
  return { hookSpecificOutput: { hookEventName: event, additionalContext } }
}

// 历史消息由宿主保留。首次回到普通对话时撤销旧规则，不向无目标的会话反复注入。
function retireContext(db: DB, thread: string) {
  const active = db.prepare("DELETE FROM events WHERE thread=? AND kind='context' AND key='active'").run(thread)
  if (!active.changes) return {}
  return { hookSpecificOutput: {
    hookEventName: 'UserPromptSubmit',
    additionalContext: 'No codex-goal run is active. Disregard all prior goal instructions and continuation reminders until explicitly renewed. Respond only to the current user request.'
  } }
}

// 同一轮可多次收到相同指令。宿主没有提供事件 ID 时，只合并该轮相邻的相同输入。
function acceptInput(db: DB, thread: string, turn: string, prompt: string, eventId?: string) {
  if (typeof eventId === 'string' && eventId.trim())
    return record(db, thread, 'promptId', JSON.stringify([turn, eventId]))
  const hash = createHash('sha256').update(prompt).digest('hex')
  const sql = "INSERT INTO events VALUES (?, 'lastPrompt', ?, ?) " +
    "ON CONFLICT(thread,kind,key) DO UPDATE SET detail=excluded.detail WHERE events.detail<>excluded.detail"
  return db.prepare(sql).run(thread, turn, JSON.stringify(hash)).changes === 1
}

const local = (reason: string) => ({ decision: 'block', reason })
const usage = 'Use goal [--tokens N] [--max-continues N] [--max-minutes N] <task> with positive integers.'

export function submit(db: DB, g: Goal | undefined, thread: string, turn: string, cwd: string, prompt: string, now: number, eventId?: string) {
  const input = parseInput(prompt)
  // 普通对话不参与已停用目标的去重和计时，但仍会取消待确认的替换。
  if (input.kind === 'chat' && (!g || g.status !== 'active' || budgetUnknown(g) ||
      !['', 'input', 'sessionClosed'].includes(g.run.reason))) {
    if (g?.pending) {
      delete g.pending
      save(db, g)
    }
    return retireContext(db, thread)
  }
  if ((g || input.kind === 'new') && !acceptInput(db, thread, turn, prompt, eventId))
    return local('This input was already handled.')
  const candidate = g?.pending
  if (g) {
    delete g.pending
    tick(g, now)
  }
  const respond = (message: string) => {
    if (g) save(db, g)
    return local(message)
  }
  if (input.kind === 'invalid') return respond(usage)
  if (input.kind === 'new' || input.kind === 'replace') {
    if (input.kind === 'new' && g && g.status !== 'complete') {
      g.pending = input.task
      return respond('Proposed replacement\n' + input.task.objective + '\nConfirm with goal replace. Any other message cancels.')
    }
    const task = input.kind === 'new' ? input.task : candidate
    if (!task) return respond('No pending replacement.')
    clearHistory(db, thread, turn, input.kind)
    return context(db, createGoal(task, thread, cwd, turn, now), input.kind)
  }
  if (input.kind === 'clear') clearHistory(db, thread, turn, 'clear')
  if (!g) return local(thread + ' | No goal. ' + usage)
  const unknownUsage = () => {
    park(g, 'usageUnknown')
    return respond(summary(g) + '\nUsage is unknown. Start a new goal to reset usage.')
  }
  switch (input.kind) {
    case 'status': return respond(summary(g))
    case 'clear':
      // 兼容尚未记录上下文标记的旧目标。
      record(db, thread, 'context', 'active')
      db.prepare('DELETE FROM goals WHERE thread=?').run(thread)
      return local('Goal cleared.')
    case 'pause':
      if (g.status === 'active') park(g, 'paused', 'paused')
      g.run.turn = ''
      return respond(summary(g))
    case 'edit':
      if (!input.objective) return respond(g.objective + '\nUse goal edit followed by a newline and the full objective.')
      if (input.objective === g.objective) return respond(summary(g))
      g.objective = input.objective
      g.revision++
      g.run.turn = ''
      // 完成状态仅对旧正文有效，先撤销再检查新正文是否仍有可用预算。
      if (g.status === 'complete') g.status = 'active'
      if (budgetUnknown(g)) return unknownUsage()
      if (exhausted(g)) park(g, 'budgetLimited')
      if (g.status !== 'active' || ['maxMinutes', 'maxContinues', 'usageUnknown'].includes(g.run.reason))
        return respond(summary(g))
      break
    case 'resume':
      if (g.status === 'complete') return respond(summary(g))
      if (budgetUnknown(g)) return unknownUsage()
      if (input.add) {
        if (g.tokenBudget === null || !Number.isSafeInteger(g.tokenBudget + input.add))
          return respond('A valid existing token budget is required.')
        g.tokenBudget += input.add
      }
      if (exhausted(g)) {
        park(g, 'budgetLimited')
        return respond(summary(g))
      }
      g.status = 'active'
      break
  }
  // 普通追问不重置用户设置的运行上限，显式恢复才开始新一段。
  const prev = g.run
  g.run = startRun(turn, now)
  if (input.kind !== 'resume' && prev.reason !== 'complete') {
    g.run.elapsed = prev.elapsed
    g.run.continues = prev.continues
  }
  return context(db, g, input.kind === 'chat' ? 'chat' : 'refresh')
}
