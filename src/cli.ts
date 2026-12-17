#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import { operation, parseInput, resolveThread } from './input.js'
import { handle } from './hooks.js'
import { get, write } from './store.js'

const help = [
  'codex-goal hooks create|delete [--dry-run]',
  'codex-goal hooks status',
  'codex-goal get [--thread <UUID>]',
  'codex-goal update --status complete|blocked|paused',
  'codex-goal wait --reason input',
  'codex-goal hook <event>'
].join('\n')

const [command, ...args] = process.argv.slice(2)
let goalInput = false
async function main() {
  switch (command) {
    case 'hook': {
      if (args.length !== 1) break
      const event = JSON.parse(readFileSync(0, 'utf8'))
      goalInput = args[0] === 'UserPromptSubmit' && typeof event?.prompt === 'string' && parseInput(event.prompt).kind !== 'chat'
      return handle(args[0], event)
    }
    case 'hooks': {
      if (process.env.CODEX_TOOL_CALL_ID) throw Error('Manage hooks from an ordinary terminal.')
      if (args.length !== 1 && !(args.length === 2 && args[1] === '--dry-run' && args[0] !== 'status')) break
      const { manage } = await import('./config.js')
      return manage(args[0], args.length === 2)
    }
    case 'get': return get(resolveThread(args))
    case 'update':
    case 'wait': {
      const action = operation(['codex-goal', command, ...args].join(' '))
      if (args.length === 2 && action) return write(resolveThread([]), process.env.CODEX_TOOL_CALL_ID, action)
      break
    }
    case '--version': return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version
    case '--help': case '-h': case undefined: return help
  }
  throw Error(help)
}

try {
  const value = await main()
  console.log(typeof value === 'string' ? value : JSON.stringify(value))
} catch (error) {
  if (command === 'hook') {
    console.error('codex-goal could not process the hook. Check the local database and event format.')
    const message = 'Goal hook unavailable. Check codex-goal hooks status.'
    console.log(JSON.stringify(goalInput
      ? { decision: 'block', reason: message } : { systemMessage: message }))
  } else {
    console.error(error instanceof Error ? error.message : 'Command failed.')
    process.exitCode = 1
  }
}
