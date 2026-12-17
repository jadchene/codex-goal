import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'smol-toml'
import { events } from './hooks.js'
import { enable, paths, transaction } from './store.js'

type Group = { hooks: {type: string, command?: string}[], matcher?: string }
type Entry = { event: string, command: string, hash: string }
const read = (path: string) => existsSync(path) ? readFileSync(path, 'utf8') : undefined
const json = (data: unknown) => JSON.stringify(data, null, 2) + '\n'
function check(value: unknown, message: string): asserts value {
  if (!value) throw Error(message)
}
const object = (x: unknown) => x && typeof x === 'object' && !Array.isArray(x)
const ownedCommand = /(?:\bcodex-goal(?:\.cmd)?|[\\/]codex-goal[\\/]dist[\\/]cli\.js)["']?\s+hook\s+/i
const digest = (event: string, group: Group) => createHash('sha256').update(JSON.stringify([event, group])).digest('hex')

function quote(path: string) {
  if (process.platform !== 'win32') return "'" + path.replaceAll("'", "'\\''") + "'"
  check(!/[\r\n]/.test(path), 'Unsupported Windows path for hook registration.')
  return "'" + path.replaceAll('\\', '/').replaceAll("'", "''") + "'"
}

function definition(event: string) {
  const cli = fileURLToPath(new URL('./cli.js', import.meta.url))
  const prefix = process.platform === 'win32' ? '& ' : ''
  const command = prefix + [quote(process.execPath), quote(cli), 'hook', event].join(' ')
  const limit = ['UserPromptSubmit', 'SessionStart'].includes(event) ? { additionalContextLimit: 12000 } : {}
  const group: Group = { hooks: [{ type: 'command', command, ...limit }] }
  if (['PreToolUse', 'PostToolUse'].includes(event)) group.matcher = '^Bash$'
  return { group, entry: { event, command, hash: digest(event, group) } }
}

function replace(file: string, prior: string | undefined, data: string) {
  const tmp = file + '.' + randomUUID() + '.tmp'
  writeFileSync(tmp, data, { mode: 0o600, flag: 'wx' })
  try {
    check(read(file) === prior, 'Concurrent modification of ' + file)
    renameSync(tmp, file)
  } finally {
    if (existsSync(tmp)) unlinkSync(tmp)
  }
}

function backup(dir: string, text: string) {
  const folder = join(dir, 'backups')
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  writeFileSync(join(folder, 'hooks-' + Date.now() + '-' + randomUUID() + '.json'), text, { mode: 0o600, flag: 'wx' })
  const files = readdirSync(folder).filter(f => /^hooks-\d+-[a-f0-9-]+\.json$/.test(f)).sort()
  for (const name of files.slice(0, -10)) unlinkSync(join(folder, name))
}

export function manage(action: string, dryRun: boolean) {
  check(['create', 'delete', 'status'].includes(action), 'Use hooks create, delete or status.')
  const p = paths()
  const original = read(p.hooks)
  const oldManifest = read(p.manifest)
  const toml = read(p.config)
  const config = original === undefined ? {} : JSON.parse(original.replace(/^\uFEFF/, ''))
  check(object(config) && (config.hooks === undefined || object(config.hooks)), 'Invalid hooks.json')
  const hooks: Record<string, Group[]> = config.hooks ??= {}
  const entries: Entry[] = oldManifest === undefined ? [] : JSON.parse(oldManifest)
  check(Array.isArray(entries) && entries.every(e => e && events.includes(e.event) &&
    typeof e.command === 'string' && /^[a-f0-9]{64}$/.test(e.hash)) &&
    new Set(entries.map(e => e.event)).size === entries.length, 'Invalid hook manifest.')
  const settings = toml === undefined ? {} : parse(toml.replace(/^\uFEFF/, ''))
  const inline = settings.hooks
  const conflicts: string[] = []
  if (inline && ownedCommand.test(JSON.stringify(inline).replaceAll('\\"', '"'))) conflicts.push('config.toml')
  const changes: string[] = []
  const next: Entry[] = []
  const installed: string[] = []
  for (const event of events) {
    const groups = hooks[event] === undefined ? [] : hooks[event]
    check(Array.isArray(groups) && groups.every(group => object(group) && Array.isArray(group.hooks) &&
      group.hooks.every(h => object(h) && typeof h.type === 'string' && (h.type !== 'command' || typeof h.command === 'string'))),
      'Invalid hook definition for ' + event)
    const old = entries.find(e => e.event === event)
    const { group, entry } = definition(event)
    const matching = groups.filter(group => group.hooks.some(h => h.command &&
      (h.command === entry.command || h.command === old?.command || ownedCommand.test(h.command))))
    const index = groups.findIndex(group => old && digest(event, group) === old.hash && group.hooks[0]?.command === old.command)
    if (index !== -1) installed.push(event)
    if (matching.length > Number(index !== -1) || (old && index === -1 && groups.length)) {
      conflicts.push(event)
      if (old) next.push(old)
      continue
    }
    if (action === 'delete') {
      if (index !== -1) {
        groups.splice(index, 1)
        if (!groups.length) delete hooks[event]
        changes.push('remove ' + event)
      }
    } else {
      next.push(entry)
      if (index === -1) {
        hooks[event] = [...groups, group]
        changes.push('add ' + event)
      } else if (old?.hash !== entry.hash) {
        groups[index] = group
        changes.push('update ' + event)
      }
    }
  }
  if (action === 'create' && conflicts.length) throw Error('Resolve hook conflicts first: ' + conflicts.join(', '))
  const report = { file: p.hooks, action, dryRun, installedBefore: installed, changes, conflicts,
    definitions: dryRun ? (action === 'delete' ? entries : next) : undefined,
    hooksDisabled: (settings.features as { hooks?: boolean } | undefined)?.hooks === false,
    trust: 'Review definitions in Codex /hooks. Trust is not managed by codex-goal.' }
  if (dryRun || action === 'status') return report
  if (!changes.length && !oldManifest && action === 'delete' && !existsSync(p.db)) return report
  // 串行执行本工具的变更。删除前先提交禁用标记，阻止旧宿主继续派发。
  if (action === 'delete') transaction(db => enable(db, false))
  transaction(db => {
    check(read(p.config) === toml && read(p.manifest) === oldManifest && read(p.hooks) === original,
      'Configuration changed. Run hooks status again.')
    if (changes.length) {
      if (original !== undefined) backup(p.dir, original)
      replace(p.hooks, original, json(config))
    }
    try {
      if (oldManifest !== json(next) && (oldManifest || next.length)) replace(p.manifest, oldManifest, json(next))
    } catch (error) {
      // 清单落盘失败时，仅回滚本次写入且尚未被外部改动的配置。
      if (changes.length && read(p.hooks) === json(config)) {
        if (original === undefined) unlinkSync(p.hooks)
        else replace(p.hooks, json(config), original)
      }
      throw error
    }
    if (action === 'create') enable(db, true)
  })
  return report
}
