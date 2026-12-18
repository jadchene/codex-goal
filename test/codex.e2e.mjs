import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { execFileSync, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve, delimiter } from 'node:path'

const cli = resolve('dist/cli.js')
const exe = process.env.CODEX_GOAL_TEST_EXE
assert.ok(exe, 'Set CODEX_GOAL_TEST_EXE to a local Codex binary.')

// 本地 Responses 服务只返回预先指定的操作，不发送凭据或访问外部模型。
function reply(res, n, cmd, inputTokens = 10) {
  const item = cmd ? {
    type:'function_call', id:'fc_' + n, call_id:'call_' + n, name:'exec_command',
    arguments:JSON.stringify({ cmd }), status:'completed'
  } : {
    type:'message', id:'msg_' + n, role:'assistant', status:'completed',
    content:[{ type:'output_text', text:'Checkpoint ' + n, annotations:[] }]
  }
  const response = {
    id:'resp_' + n, object:'response', status:'completed', output:[item],
    usage:{ input_tokens:inputTokens, output_tokens:2, total_tokens:inputTokens + 2, input_tokens_details:{ cached_tokens:4 } }
  }
  res.writeHead(200, { 'Content-Type':'text/event-stream' })
  for (const event of [
    { type:'response.created', response:{ id:response.id, status:'in_progress' } },
    { type:'response.output_item.done', output_index:0, item },
    { type:'response.completed', response }
  ]) res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n')
  res.end()
}

for (const [status, objective] of [
  ['complete', '导出并检查筛选后的两行数据'],
  ['complete', '检查导出结果\n' + '测试案例'.repeat(1200)],
  ['complete', 'Verify export\n' + 'ABCDEFGH '.repeat(2500) + 'END'],
  ['blocked', '读取缺失的输入']
]) {
  test('Codex CLI 同轮续跑两次并确认 ' + status + '，目标长度 ' + objective.length, async t => {
    const dir = mkdtempSync(join(process.env.CODEX_GOAL_TEST_DIR || process.cwd(),'goal-e2e-'))
    const cwd = join(dir,'project')
    const home = join(dir,'home')
    for (const folder of [cwd,home]) mkdirSync(folder)
    t.after(() => rmSync(dir,{ recursive:true,force:true,maxRetries:5 }))
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CODEX|OPENAI|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY)/i.test(k)))
    const pathKey = Object.keys(env).find(k => k.toLowerCase() === 'path')
    env[pathKey] = dir + delimiter + env[pathKey]
    env.CODEX_HOME = home
    env.NO_PROXY = '127.0.0.1'
    if (process.platform === 'win32')
      writeFileSync(join(dir,'codex-goal.cmd'), '@"' + process.execPath + '" "' + cli + '" %*\r\n')
    else writeFileSync(join(dir,'codex-goal'), '#!/bin/sh\nexec node "$GOAL_TEST_ENTRY" "$@"\n', { mode:0o700 })
    env.GOAL_TEST_ENTRY = cli
    const run = (...args) => JSON.parse(execFileSync(process.execPath,[cli,...args],{ cwd,env,encoding:'utf8' }))
    assert.equal(run('hooks','create').changes.length,8)
    const blocked = status === 'blocked'
    const probe = 'node check.cjs'
    writeFileSync(join(cwd,'check.cjs'),blocked
      ? "console.log(require('node:fs').existsSync('missing.csv') ? 'ready' : 'input missing')"
      : "const fs=require('node:fs'); fs.writeFileSync('result.json',JSON.stringify([1,2,3].filter(x=>x>1)))")
    writeFileSync(join(cwd,'verify.cjs'),"console.log(require('./result.json').length)")
    const update = 'codex-goal update --status ' + status
    const get = 'codex-goal get'
    // 完成前连续触发两次自动压缩，摘要不含目标，每次压缩后重新读取。
    const compactAfter = blocked ? [] : [4, 5]
    // 缺文件时第一次阻塞申请应被拒绝，随后仍能完成两次检查。
    const commands = blocked
      ? [probe, update, null, probe, null, probe, update, get, null]
      : [probe, null, 'node verify.cjs', null, get, get, get, update, get, null]
    const inputs = []
    let summaries = 0
    const server = createServer(async (req,res) => {
      if (!req.url.endsWith('/responses') || inputs.length >= commands.length) {
        res.writeHead(404).end()
        return
      }
      let raw = ''
      for await (const chunk of req) raw += chunk
      const input = JSON.parse(raw).input
      if (compactAfter[summaries] === inputs.length - 1) {
        summaries++
        return reply(res, inputs.length + summaries, null)
      }
      const index = inputs.length
      inputs.push(input)
      reply(res, inputs.length + summaries, commands[index], compactAfter.includes(index) ? 30000 : 10)
    })
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
    t.after(() => server.close())
    writeFileSync(join(home,'config.toml'),[
      'model_auto_compact_token_limit = 20000',
      'model_provider = "lab"','model = "gpt-5.4"','[model_providers.lab]','name = "lab"',
      'base_url = "http://127.0.0.1:' + server.address().port + '/v1"',
      'wire_api = "responses"','request_max_retries = 0','stream_max_retries = 0','[windows]','sandbox = "mxc"'
    ].join('\n'))
    // 本次测试只加载新建临时目录内由当前构建产物生成的钩子。
    const child = promisify(execFile)(exe, [
      '--disable','goals','exec','--json','--skip-git-repo-check','--ephemeral','--sandbox','workspace-write',
      '--dangerously-bypass-hook-trust', 'goal ' + objective
    ],{ cwd,env,timeout:60000,windowsHide:true })
    child.child.stdin.end()
    const { stdout } = await child
    const events = stdout.trim().split(/\r?\n/).map(line => JSON.parse(line))
    const items = events.filter(e => e.type === 'item.completed').map(e => e.item)
    assert.equal(events.filter(e => e.type === 'turn.started').length,1)
    assert.equal(items.filter(i => i.type === 'hook_prompt').length,2)
    assert.equal(inputs.length,commands.length)
    assert.equal(summaries,compactAfter.length)
    for (const index of compactAfter) {
      const restored = inputs[index + 1].at(-1)
      assert.equal(restored.role,'developer')
      assert.match(restored.content[0].text,/^Context was compacted\. Run codex-goal get before/)
      assert.match(restored.content[0].text,/never pause on your own initiative/)
    }
    assert.match(JSON.stringify(inputs[0]),/never pause on your own initiative/)
    if (blocked) assert.match(inputs[2].at(-1).output, /three consecutive checkpoints/)
    for (const i of blocked ? [3,5] : [2,4]) {
      const previous = inputs[i-1]
      assert.deepEqual(inputs[i].slice(0,previous.length),previous)
      assert.match(JSON.stringify(inputs[i].at(-1)),/Continue the current goal\./)
      assert.equal(inputs[i].filter(item => JSON.stringify(item).includes('Completion audit:')).length,1)
    }
    const shell = items.filter(i => i.type === 'command_execution')
    assert.equal(shell.length,5 + summaries)
    for (const i of shell) assert.equal(i.exit_code,0,i.aggregated_output)
    for (const item of shell.slice(3, 3 + summaries)) {
      const { goal } = JSON.parse(item.aggregated_output)
      assert.equal(goal.objective, objective)
      assert.equal(goal.status, 'active')
    }
    assert.equal(JSON.parse(shell.at(-1).aggregated_output).goal.status,status)
    if (blocked) assert.equal(shell.filter(i => i.aggregated_output.includes('input missing')).length,3)
    else assert.deepEqual(JSON.parse(readFileSync(join(cwd,'result.json'),'utf8')),[2,3])
    const thread = events.find(e => e.type === 'thread.started').thread_id
    const result = run('get','--thread',thread)
    assert.equal(result.goal.status,status)
    assert.equal(result.run.continues,2)
    // 压缩请求本身不计入目标用量。
    assert.equal(result.goal.tokensUsed,blocked ? 56 : 48 + summaries * (30000 - 4 + 2))
    assert.equal(run('hooks','delete').changes.length,8)
  })
}
