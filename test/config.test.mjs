import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { manage } from '../dist/config.js'
import { paths, write } from '../dist/store.js'
import { events } from '../dist/hooks.js'
import { isolate, session, cli } from './helpers.mjs'

const other = { hooks: [{ type: 'command', command:'node other.js', extension:true }] }
const load = () => JSON.parse(readFileSync(paths().hooks, 'utf8'))
const save = value => writeFileSync(paths().hooks, JSON.stringify(value))

test('预览无写入，第三方定义顺序和扩展字段保留，重复创建和删除幂等', t => {
  const home = isolate(t)
  const p = paths()
  assert.equal(manage('create',true).changes.length,8)
  assert.deepEqual(readdirSync(home),[])
  save({ hooks:{ Stop:[other], OtherEvent:[other] }, data:42 })
  const initial = readFileSync(p.hooks,'utf8')
  assert.equal(manage('create',false).changes.length,8)
  const cfg = load()
  for (const name of events) assert.match(cfg.hooks[name].at(-1).hooks[0].command, new RegExp('hook ' + name + '$'))
  assert.deepEqual(manage('create',false).changes,[])
  assert.equal(manage('status',false).installedBefore.length,8)
  const dir = join(p.dir,'backups')
  assert.equal(readFileSync(join(dir,readdirSync(dir)[0]),'utf8'),initial)
  const later = { ...other, matcher:'new' }
  cfg.hooks.Stop.push(later)
  save(cfg)
  const s = session()
  s.prompt('goal work')
  s.tool('codex-goal update --status complete','pending')
  assert.equal(manage('delete',true).changes.length,8)
  assert.equal(s.read().run.reason,null)
  manage('delete',false)
  assert.equal(s.read().run.reason,'hooksDeleted')
  assert.throws(() => write(s.id, 'pending', 'complete'))
  assert.deepEqual(s.prompt('goal resume'), {})
  assert.deepEqual(load(),{ hooks:{Stop:[other,later],OtherEvent:[other]},data:42 })
  assert.deepEqual(manage('delete',false).changes,[])
  manage('create',false)
  assert.match(s.prompt('goal resume').hookSpecificOutput.additionalContext, /Completion audit/)
})

test('删除时备份失败不会撤销仍在使用的钩子和写入资格', t => {
  isolate(t)
  manage('create',false)
  const s = session()
  s.prompt('goal work')
  s.tool('codex-goal update --status complete','pending')
  writeFileSync(join(paths().dir,'backups'),'occupied')
  assert.throws(() => manage('delete',false), { code:'EEXIST' })
  assert.equal(manage('status',false).installedBefore.length,8)
  assert.equal(s.read().run.reason,null)
  assert.equal(write(s.id,'pending','complete').goal.status,'complete')
})

test('手改定义受保护，删除仅撤回未改的部分', t => {
  isolate(t)
  manage('create',false)
  const cfg = load()
  cfg.hooks.Stop[0].hooks[0].timeout = 30
  save(cfg)
  assert.throws(() => manage('create',false),/Stop/)
  const result = manage('delete',false)
  assert.deepEqual(result.conflicts,['Stop'])
  assert.equal(result.changes.length,7)
  assert.deepEqual(load().hooks, { Stop:cfg.hooks.Stop })
})

test('损坏配置、内联重复定义和无来源命令均拒绝覆盖', t => {
  isolate(t)
  const p = paths()
  for (const text of ['{','null','{"hooks":[]}','{"hooks":{"Stop":{}}}','{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"codex-goal hook Stop"}]}]}}']) {
    writeFileSync(p.hooks,text)
    assert.throws(() => manage('create',false))
    assert.equal(readFileSync(p.hooks,'utf8'),text)
  }
  save({})
  writeFileSync(p.config,'[[hooks.Stop]]\n[[hooks.Stop.hooks]]\ntype = "command"\ncommand = "codex-goal hook Stop"')
  assert.throws(() => manage('create',false),/config.toml/)
  assert.equal(existsSync(p.dir),false)
})

test('命令行安装、状态和卸载，备份最多十份', t => {
  isolate(t)
  assert.equal(cli('hooks create --dry-run').status,0)
  assert.equal(cli('hooks create').status,0)
  assert.equal(JSON.parse(cli('hooks status').stdout).installedBefore.length,8)
  assert.equal(cli('hooks delete').status,0)
  for (let i=0;i<6;i++) {
    manage('create',false)
    manage('delete',false)
  }
  assert.equal(readdirSync(join(paths().dir,'backups')).length,10)
})
