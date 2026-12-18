import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import type { Goal } from './state.js'
import { blockedAuditError, canWrite, park, result, tick } from './state.js'

// Codex 合并命令的标准输出和错误输出。仅在同步加载 SQLite 时过滤 Node 24 的实验警告。
function loadSQLite() {
  const emit = process.emitWarning
  try {
    process.emitWarning = (warning: string | Error, ...args: unknown[]) => {
      if (args[0] === 'ExperimentalWarning' && typeof warning === 'string' && warning.startsWith('SQLite is an experimental feature')) return
      Reflect.apply(emit, process, [warning, ...args])
    }
    return process.getBuiltinModule('node:sqlite')
  } finally {
    process.emitWarning = emit
  }
}

const { DatabaseSync } = loadSQLite()

export function paths() {
  const home = resolve(process.env.CODEX_HOME || join(homedir(), '.codex'))
  const dir = join(home, 'codex-goal')
  return { dir, db: join(dir, 'goals.db'), manifest: join(dir, 'hooks-manifest.json'),
    config: join(home, 'config.toml'), hooks: join(home, 'hooks.json') }
}

export type DB = import('node:sqlite').DatabaseSync
const schema = [
  'CREATE TABLE IF NOT EXISTS goals (thread TEXT PRIMARY KEY, state TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS events (thread TEXT, kind TEXT, key TEXT, detail TEXT, PRIMARY KEY(thread,kind,key))',
  'CREATE TABLE IF NOT EXISTS calls (thread TEXT, id TEXT, binding TEXT, action TEXT, nonce TEXT, closed INTEGER DEFAULT 0, receipt TEXT, PRIMARY KEY(thread,id))',
  'CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value INTEGER)'
]

/** 串行化每次状态校验和写入。关闭连接自动回滚未提交的事务。 */
export function transaction<T>(fn: (db: DB) => T): T {
  const p = paths()
  mkdirSync(p.dir, { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(p.db, { timeout: 3000 })
  try {
    db.exec('PRAGMA secure_delete=ON; BEGIN IMMEDIATE')
    for (const sql of schema) db.exec(sql)
    const value = fn(db)
    db.exec('COMMIT')
    return value
  } finally {
    db.close()
  }
}

export function loadGoal(db: DB, thread: string): Goal | undefined {
  const row = db.prepare('SELECT state FROM goals WHERE thread=?').get(thread)
  if (row) return JSON.parse(String(row.state))
}

export function get(thread: string) {
  const { db: file } = paths()
  if (!existsSync(file)) return result()
  const db = new DatabaseSync(file, { readOnly: true, timeout: 3000 })
  try {
    const g = loadGoal(db, thread)
    if (g && !g.run.reason) g.elapsed += Math.max(0, Math.floor(Date.now() / 1000) - g.run.since)
    return result(g)
  } finally { db.close() }
}

export function save(db: DB, g: Goal) {
  db.prepare('INSERT OR REPLACE INTO goals VALUES (?,?)').run(g.threadId, JSON.stringify(g))
}

export function enabled(db: DB) {
  return db.prepare("SELECT value FROM settings WHERE key='enabled'").get()?.value !== 0
}

export function enable(db: DB, value: boolean) {
  db.prepare("INSERT OR REPLACE INTO settings VALUES ('enabled',?)").run(Number(value))
  if (value) return
  for (const row of db.prepare('SELECT state FROM goals').all()) {
    const g: Goal = JSON.parse(String(row.state))
    delete g.pending
    g.rulesInContext = false
    if (!g.run.reason && g.status === 'active') {
      tick(g, Math.floor(Date.now() / 1000))
      park(g, 'hooksDeleted')
    }
    g.run.turn = ''
    save(db, g)
  }
  db.exec('UPDATE calls SET closed=1 WHERE closed=0')
}

export function record(db: DB, thread: string, kind: string, key: string, detail: unknown = null) {
  return db.prepare('INSERT OR IGNORE INTO events VALUES (?,?,?,?)')
    .run(thread, kind, key, JSON.stringify(detail)).changes === 1
}

/** 清除旧目标的调用和历史事件，保留本轮的指令防重记录，避免重放误操作新目标。 */
export function clearHistory(db: DB, thread: string, turn: string, action: 'clear' | 'new' | 'replace') {
  db.prepare('DELETE FROM calls WHERE thread=?').run(thread)
  db.prepare(
    "DELETE FROM events WHERE thread=? AND CASE kind " +
    "WHEN 'context' THEN 0 " +
    "WHEN 'promptId' THEN json_extract(key, '$[0]') IS NOT ? " +
    "WHEN 'lastPrompt' THEN key IS NOT ? ELSE 1 END"
  ).run(thread, turn, action === 'clear' ? null : turn)
}

function binding(g: Goal) {
  return JSON.stringify([g.id, g.revision, g.run.id, g.run.turn])
}

export function register(db: DB, g: Goal, id: string, action: string) {
  if (id && canWrite(g, action))
    db.prepare('INSERT OR IGNORE INTO calls(thread,id,binding,action,nonce) VALUES (?,?,?,?,?)')
      .run(g.threadId, id, binding(g), action, randomUUID())
}

export function closeCall(db: DB, g: Goal, id: string) {
  return db.prepare('UPDATE calls SET closed=1 WHERE thread=? AND id=? AND binding=? AND closed=0 AND receipt IS NULL')
    .run(g.threadId, id, binding(g)).changes === 1
}

// 调用资格和写入共用一个短事务。回执只存计量和状态，避免额外复制目标正文。
export function write(thread: string, id: string | undefined, action: string) {
  if (!id || !existsSync(paths().db)) throw Error('No registered tool call.')
  try {
    return transaction(db => apply(db, loadGoal(db, thread), id, action))
  } catch (error) {
    // 只读沙箱只能交回本次调用的凭据，由受信任的 PostToolUse 重新核对并落库。
    const code = error as { errcode?: number, code?: string }
    if (![8, 14].includes((code.errcode ?? 0) & 255) && !['EPERM','EACCES'].includes(code.code ?? '')) throw error
    const db = new DatabaseSync(paths().db, { readOnly: true, timeout: 3000 })
    try {
      return apply(db, loadGoal(db, thread), id, action, 'request')
    } finally { db.close() }
  }
}

export function apply(db: DB, g: Goal | undefined, id: string, action: string, mode: 'direct' | 'request' | 'confirm' = 'direct', nonce?: string) {
  if (!g) throw Error('No current goal.')
  const thread = g.threadId
  const call = db.prepare('SELECT * FROM calls WHERE thread=? AND id=?').get(thread, id)
  if (!enabled(db) || !call || call.binding !== binding(g) || call.action !== action ||
      (mode === 'confirm' && (!nonce || nonce !== call.nonce)))
    throw Error('Unregistered or stale command. Read the current goal and reassess.')
  if (call.receipt) {
    const receipt = JSON.parse(String(call.receipt))
    receipt.goal.objective = g.objective
    return receipt
  }
  if (call.closed || !canWrite(g, action)) throw Error('This tool call is no longer active.')
  const auditError = blockedAuditError(g, action)
  if (auditError) throw Error(auditError)
  if (mode === 'request') return { pending: action, nonce: call.nonce,
    message: 'Pending PostToolUse confirmation. Run codex-goal get to verify the result before reporting success.' }
  tick(g, Math.floor(Date.now() / 1000))
  switch (action) {
    case 'complete': case 'paused': case 'blocked': park(g, action, action); break
    case 'input': park(g, 'input'); break
    default: throw Error('Unsupported operation.')
  }
  save(db, g)
  const response = result(g, action === 'complete')
  db.prepare('UPDATE calls SET closed=1, receipt=? WHERE thread=? AND id=?')
    .run(JSON.stringify(response, (key, value) => key === 'objective' ? undefined : value), thread, id)
  return response
}
