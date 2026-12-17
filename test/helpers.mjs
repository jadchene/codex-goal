import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { handle } from '../dist/hooks.js'
import { get } from '../dist/store.js'

export function isolate(t) {
  const before = process.env.CODEX_HOME
  const home = mkdtempSync(join(tmpdir(), 'codex-goal-'))
  process.env.CODEX_HOME = home
  t.after(() => {
    if (before === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = before
    rmSync(home, { recursive: true, force: true, maxRetries: 3 })
  })
  return home
}

export function cli(args, extra = {}, input) {
  const env = { ...process.env }
  for (const k of ['CODEX_THREAD_ID','CODEX_SESSION_ID','CODEX_TOOL_CALL_ID']) delete env[k]
  return spawnSync(process.execPath, ['dist/cli.js', ...args.split(' ')], {
    env: { ...env, ...extra }, input: JSON.stringify(input), encoding: 'utf8', windowsHide: true
  })
}

export function session(id = randomUUID()) {
  let turn = randomUUID()
  const event = (name, data = {}, now) => handle(name, {
    hook_event_name: name, session_id: id, turn_id: turn, cwd: '/same', ...data
  }, now)
  const prompt = (prompt, now) => {
    turn = randomUUID()
    return event('UserPromptSubmit', { prompt }, now)
  }
  const request = (request_id = randomUUID(), extra = {}, now) => event('PostModelRequest', {
    kind: 'sampling', status: 'completed', request_id, attempt_number: 1,
    token_usage: { input_tokens: 10, cached_input_tokens: 4, output_tokens: 2, total_tokens: 12 }, ...extra
  }, now)
  const tool = (cmd, tool_use_id = randomUUID()) => {
    const payload = { tool_name: 'Bash', tool_input: { command: cmd }, tool_use_id }
    const pre = event('PreToolUse', payload)
    return { id: tool_use_id, pre, post: tool_response => event('PostToolUse', { ...payload, tool_response }) }
  }
  return { id, event, prompt, request, tool, read: () => get(id), turn: () => turn }
}
