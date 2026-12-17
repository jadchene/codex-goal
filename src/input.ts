export type Task = {
  objective: string
  tokenBudget: number | null
  maxContinues: number | null
  maxMinutes: number | null
}

type Input =
  | { kind: 'chat' | 'status' | 'pause' | 'replace' | 'clear' | 'invalid' }
  | { kind: 'resume', add: number }
  | { kind: 'edit', objective: string }
  | { kind: 'new', task: Task }

function positive(text: string) {
  return /^[1-9]\d*$/.test(text) && Number.isSafeInteger(Number(text)) ? Number(text) : 0
}

/** 控制词只匹配整条输入，保留正文中的换行和缩进。 */
export function parseInput(prompt: string): Input {
  const match = /^\s*goal(?=$|[\s:：])(?:[ \t]*[:：])?\s*/.exec(prompt)
  if (!match) return { kind: 'chat' }
  let body = prompt.slice(match[0].length)
  const control = body.trim().toLowerCase()
  if (!control || control === 'status') return { kind: 'status' }
  if (control === 'pause' || control === 'clear' || control === 'replace') return { kind: control }
  if (control === 'resume') return { kind: 'resume', add: 0 }
  if (/^resume\s+--/i.test(control)) {
    const add = positive(/^resume\s+--add-tokens\s+(\d+)$/.exec(control)?.[1] ?? '')
    return add ? { kind: 'resume', add } : { kind: 'invalid' }
  }
  if (control === 'edit') return { kind: 'edit', objective: '' }
  const edit = /^edit[ \t]*\r?\n([\s\S]*)$/i.exec(body)
  if (edit) return { kind: 'edit', objective: edit[1] }

  const task: Task = { objective: '', tokenBudget: null, maxContinues: null, maxMinutes: null }
  while (body.startsWith('--')) {
    if (/^--\s/.test(body)) {
      body = body.slice(2).trimStart()
      break
    }
    const flag = /^--(tokens|max-continues|max-minutes)\s+(\d+)\s+/.exec(body)
    if (!flag || !positive(flag[2])) return { kind: 'invalid' }
    const key = flag[1] === 'tokens' ? 'tokenBudget' : flag[1] === 'max-minutes' ? 'maxMinutes' : 'maxContinues'
    if (task[key] !== null) return { kind: 'invalid' }
    task[key] = Number(flag[2])
    body = body.slice(flag[0].length)
  }
  return body.trim() ? { kind: 'new', task: { ...task, objective: body } } : { kind: 'invalid' }
}

export function operation(command: string) {
  if (/^codex-goal[ \t]+wait[ \t]+--reason[ \t]+input$/.test(command)) return 'input'
  return /^codex-goal[ \t]+update[ \t]+--status[ \t]+(complete|paused|blocked)$/.exec(command)?.[1]
}

export function threadId(value: unknown): string {
  if (typeof value !== 'string' || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(value))
    throw Error('A valid thread UUID is required.')
  return value.toLowerCase()
}

export function resolveThread(args: string[], env = process.env) {
  if (env.CODEX_THREAD_ID !== undefined || env.CODEX_SESSION_ID !== undefined || env.CODEX_TOOL_CALL_ID !== undefined) {
    const id = threadId(env.CODEX_THREAD_ID)
    if (args.length || (env.CODEX_SESSION_ID !== undefined && threadId(env.CODEX_SESSION_ID) !== id))
      throw Error('Conflicting thread identifiers or thread override.')
    return id
  }
  if (args.length === 2 && args[0] === '--thread') return threadId(args[1])
  throw Error('Outside Codex, use codex-goal get --thread <UUID>.')
}
