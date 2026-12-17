import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { isolate } from './helpers.mjs'

test('npm 离线预演使用指定的发布源，保留现有作用域配置', t => {
  const dir = isolate(t)
  const userConfig = join(dir, 'user.npmrc')
  const prior = '@jadchene:registry=https://other.invalid/\n'
  writeFileSync(userConfig, prior)
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name:'@jadchene/codex-goal', version:'0.0.0' }))

  // 使用独立的空项目和保留域名，禁止访问真实仓库及使用本机登录信息。
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(npm_|node_auth_token)/i.test(name)))
  Object.assign(env, {
    npm_config_userconfig:userConfig, npm_config_cache:join(dir,'cache'),
    npm_config_offline:'true', npm_config_dry_run:'true', npm_config_color:'false'
  })
  const ps = spawnSync('pwsh', ['-NoProfile','-NonInteractive','-File',resolve('scripts/publish-npm.ps1'),
    '-ProjectRoot',dir,'-PublishRegistry','https://target.invalid/','-DryRun'
  ], { cwd:dir, env, encoding:'utf8', windowsHide:true, timeout:30000 })
  if (ps.error?.code === 'ENOENT') return t.skip('需要 PowerShell 7')
  assert.ifError(ps.error)
  const output = ps.stdout + ps.stderr
  assert.equal(ps.status,0,output)
  assert.match(output,/Publishing to https:\/\/target\.invalid\/.*dry-run/)
  assert.equal(readFileSync(userConfig,'utf8'),prior)
})
