#!/usr/bin/env node
// End-to-end smoke test for neon-dsh MCP server (no external LLM calls; uses dryRun).
import { spawn } from 'node:child_process'
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const pluginRoot = path.resolve(__dirname, '..')
const serverPath = path.join(pluginRoot, 'server.mjs')
const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'neon-dsh-smoke-'))

const child = spawn(process.execPath, [serverPath], {
  stdio: ['pipe', 'pipe', 'pipe'],
  env: {
    ...process.env,
    NEON_DSH_DATA_DIR: tmpDataDir,
  },
})

let stderr = ''
child.stderr.on('data', (d) => { stderr += d.toString('utf8') })

const rl = readline.createInterface({ input: child.stdout })
const pending = new Map()
let nextId = 1

rl.on('line', (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id)
    pending.delete(msg.id)
    if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)))
    else resolve(msg.result)
  }
})

function rpc(method, params) {
  return new Promise((resolve, reject) => {
    const id = nextId++
    pending.set(id, { resolve, reject })
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  })
}

function assert(cond, msg) {
  if (!cond) throw new Error('ASSERT FAILED: ' + msg)
}

try {
  const init = await rpc('initialize', { protocolVersion: '2027-01-01', capabilities: {}, clientInfo: { name: 'smoke', version: '1.0' } })
  assert(init.serverInfo?.name === 'antigravity-connect-multimodel', 'serverInfo.name')
  assert(init.protocolVersion === '2027-01-01', 'future protocolVersion echoed')
  assert(init.capabilities?.extensions?.['io.modelcontextprotocol/ui'], 'ui extension capability')
  const promptsRes = await rpc('prompts/list', {})
  assert(Array.isArray(promptsRes.prompts), 'prompts/list returns array')
  console.log('[OK] initialize (future protocol 2027-01-01):', init.serverInfo.version)

  const toolsRes = await rpc('tools/list', {})
  const toolNames = toolsRes.tools.map((t) => t.name)
  for (const expected of ['multimodel_panel', 'deepseek_models', 'deepseek_quota', 'deepseek_sync_routes', 'deepseek_code', 'deepseek_parallel', 'deepseek_manage_models', 'deepseek_connectors', 'neon_dsh_state']) {
    assert(toolNames.includes(expected), `missing tool ${expected}`)
  }
  const panelTool = toolsRes.tools.find((t) => t.name === 'multimodel_panel')
  assert(panelTool._meta?.['com.google.antigravity/ui']?.entrypoints?.[0]?.hideFloatingComposer === true, 'hideFloatingComposer')
  console.log('[OK] tools/list:', toolNames.join(', '))

  const resList = await rpc('resources/list', {})
  assert(resList.resources?.some((r) => r.uri === 'ui://antigravity-connect-multimodel/panel.html'), 'ui resource listed')
  const panelRes = await rpc('resources/read', { uri: 'ui://antigravity-connect-multimodel/panel.html' })
  assert(panelRes.contents?.[0]?.text?.includes('deepseek_sync_routes'), 'panel.html updated')
  console.log('[OK] resources/read: panel.html bytes =', panelRes.contents[0].text.length)

  const modelsRes = await rpc('tools/call', { name: 'deepseek_models', arguments: {} })
  const routes = modelsRes.structuredContent?.routes || []
  assert(routes.length >= 2, 'at least 2 routes loaded')
  console.log('[OK] deepseek_models:', routes.map((r) => `${r.route}(${r.models.length})`).join(', '))

  const syncRes = await rpc('tools/call', { name: 'deepseek_sync_routes', arguments: { dryRun: true } })
  assert(syncRes.structuredContent?.ok === true, 'sync routes dryRun ok')
  console.log('[OK] deepseek_sync_routes (dryRun):', syncRes.structuredContent.routes.map((r) => r.route).join(', '))

  const stateSave = await rpc('tools/call', { name: 'neon_dsh_state', arguments: { action: 'savePrefs', prefs: { workDir: pluginRoot, route: 'workbuddy' } } })
  assert(stateSave.structuredContent?.prefs?.route === 'workbuddy', 'state savePrefs')
  const stateGet = await rpc('tools/call', { name: 'neon_dsh_state', arguments: { action: 'get' } })
  assert(stateGet.structuredContent?.prefs?.workDir === pluginRoot, 'state get')
  console.log('[OK] neon_dsh_state: savePrefs & get')

  const codeRes = await rpc('tools/call', {
    name: 'deepseek_code',
    arguments: { workDir: pluginRoot, task: '冒烟测试中文任务', route: 'workbuddy', model: 'hy4flash-free', dryRun: true },
  })
  assert(codeRes.isError === false && codeRes.structuredContent?.dryRun === true, 'deepseek_code dryRun ok')
  assert(codeRes.structuredContent?.taskPreview?.includes('执行者契约'), 'Chinese worker contract not garbled')
  console.log('[OK] deepseek_code (dryRun): route =', codeRes.structuredContent.route, '| model =', codeRes.structuredContent.model)

  const mgrRes = await rpc('tools/call', { name: 'deepseek_manage_models', arguments: { action: 'list', route: 'workbuddy' } })
  assert(mgrRes.isError === false && mgrRes.structuredContent?.totalCatalog >= 6, 'deepseek_manage_models list ok')
  console.log('[OK] deepseek_manage_models (list): workbuddy catalog =', mgrRes.structuredContent.totalCatalog)

  const parRes = await rpc('tools/call', {
    name: 'deepseek_parallel',
    arguments: {
      defaultWorkDir: pluginRoot,
      maxConcurrency: 2,
      tasks: [
        { id: 'be', role: '后端专家', route: 'workbuddy', model: 'hy4flash-free', allowPaths: ['server.mjs'], task: '并发子代理测试 A', dryRun: true },
        { id: 'fe', role: '前端专家', route: 'trae', model: 'minimax-m4', allowPaths: ['resources/panel.html'], task: '并发子代理测试 B', dryRun: true },
      ],
    },
  })
  assert(parRes.isError === false && parRes.structuredContent?.ok === true && parRes.structuredContent?.succeeded === 2, 'deepseek_parallel dryRun ok')
  console.log('[OK] deepseek_parallel (dryRun): 2 cross-route subagents succeeded in', parRes.structuredContent.totalDurationMs, 'ms')

  const connRes = await rpc('tools/call', { name: 'deepseek_connectors', arguments: { action: 'check' } })
  assert(connRes.isError === false && connRes.structuredContent?.ok === true && connRes.structuredContent?.connectors?.length >= 4, 'deepseek_connectors check ok')
  console.log('[OK] deepseek_connectors (check):', connRes.structuredContent.connectors.map((c) => `${c.route}@${c.currentVersion}->${c.latestVersion || '?'}`).join(', '))

  console.log('\nALL SMOKE TESTS PASSED')
} catch (err) {
  console.error('\nSMOKE TEST FAILED:', err.message)
  if (stderr) console.error('STDERR:\n', stderr)
  process.exitCode = 1
} finally {
  child.stdin.end()
  child.kill()
  try { fs.rmSync(tmpDataDir, { recursive: true, force: true }) } catch {}
}
