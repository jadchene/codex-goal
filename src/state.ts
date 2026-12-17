import { randomUUID } from 'node:crypto'
import type { Task } from './input.js'

type Status = 'active' | 'paused' | 'blocked' | 'usageLimited' | 'budgetLimited' | 'complete'
export type Goal = Task & {
  id: string, threadId: string, cwd: string, revision: number, status: Status
  tokensUsed: number, totalTokens: number, unknown: boolean
  createdAt: number, updatedAt: number, elapsed: number
  pending?: Task
  // 旧记录和重开后的会话不能假定模型仍能看到完整规则。
  rulesInContext?: boolean
  run: ReturnType<typeof startRun>
}

export function startRun(turn: string, now: number) {
  return {
    id: randomUUID(), turn, since: now, elapsed: 0, reason: '', continues: 0, checkpoints: 0, empty: 0,
    request: '', lastStop: '', activity: false, error: '', output: -1
  }
}

export function createGoal(task: Task, threadId: string, cwd: string, turn: string, now: number): Goal {
  return {
    ...task, threadId, cwd, id: randomUUID(), revision: 1, status: 'active',
    tokensUsed: 0, totalTokens: 0, unknown: false,
    createdAt: now, updatedAt: now, elapsed: 0, run: startRun(turn, now)
  }
}

// 仅累计已观测到的活动区间。异常退出后从最后一次事件截断。
export function tick(g: Goal, now: number) {
  if (!g.run.reason) {
    const seconds = Math.max(0, now - g.run.since)
    g.run.elapsed += seconds
    g.elapsed += seconds
    g.run.since = now
  }
  g.updatedAt = now
}

export function exhausted(g: Goal) {
  return g.tokenBudget !== null && g.tokensUsed >= g.tokenBudget
}

export function budgetUnknown(g: Goal) {
  return g.tokenBudget !== null && g.unknown
}

export function park(g: Goal, reason: string, status: Status = g.status) {
  g.status = status !== 'complete' && exhausted(g) ? 'budgetLimited' : status
  g.run.reason = g.status === 'budgetLimited' ? 'budgetLimited' : reason
  delete g.pending
}

export function canWrite(g: Goal, action: string) {
  return (!g.run.reason && g.status === 'active' && !budgetUnknown(g)) ||
    (action === 'complete' && g.status === 'budgetLimited' && g.run.reason === 'budgetLimited')
}

/** 首次执行算一个检查点，至少再经历两次续跑才允许报告阻塞。 */
export function blockedAuditError(g: Goal, action?: string) {
  if (action === 'blocked' && g.run.checkpoints < 2)
    return 'Blocked audit requires three consecutive checkpoints. Leave the goal active and recheck the blocker.'
}

export function result(g?: Goal, completed = false) {
  if (!g) return { goal: null, remainingTokens: null, completionBudgetReport: null }
  const { threadId, objective, status, tokenBudget, tokensUsed, createdAt, updatedAt, elapsed: timeUsedSeconds } = g
  const usage = { tokenBudget, tokensUsed, timeUsedSeconds }
  return {
    goal: { threadId, objective, status, ...usage, createdAt, updatedAt },
    remainingTokens: tokenBudget === null || g.unknown ? null : Math.max(0, tokenBudget - tokensUsed),
    completionBudgetReport: completed && (tokenBudget !== null || timeUsedSeconds > 0)
      ? 'Goal achieved. Report goal.tokensUsed and goal.tokenBudget if budgeted. Summarize positive goal.timeUsedSeconds in the response language. Note any incomplete usage.'
      : null,
    run: { reason: g.run.reason || null, continues: g.run.continues, maxContinues: g.maxContinues, maxMinutes: g.maxMinutes },
    usageScope: 'main', usageKnown: !g.unknown, requestTokens: g.totalTokens
  }
}

export function summary(g: Goal) {
  const available = g.status === 'complete' || budgetUnknown(g) ? 'goal <task>' : g.status === 'budgetLimited'
    ? 'goal resume --add-tokens <N>' : g.status === 'active' && !g.run.reason ? 'goal pause' : 'goal resume'
  return [
    g.threadId + ' | ' + g.status + ' | ' + (g.run.reason || 'running'),
    g.objective,
    g.elapsed + 's | main tokens ' + (g.unknown ? 'unknown (observed ' + g.tokensUsed + ')' : g.tokensUsed)
      + (g.tokenBudget === null ? '' : ' / ' + g.tokenBudget),
    available + ' | goal edit | goal clear'
  ].join('\n')
}
