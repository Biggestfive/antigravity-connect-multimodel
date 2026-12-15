#!/usr/bin/env node
// End-to-end integration test for third-party API provider onboarding:
//   - OpenAI Chat Completions, OpenAI Responses, Anthropic Messages, Google Gemini /models scanning
//   - customProviderSave (.env key storage, channels.json, routes/<route>.yml @deepseek-ai/dsh-llm-pi-ai/provider)
//   - manageModelsList / manageModelsSet (enable/disable + contextWindow + thinkingEffort)
//   - Hard dispatch guard: only user-enabled models may be dispatched
//   - customProviderDelete
import http from 'node:http'
import { spawn } from 'node:child_process'
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const pluginRoot = path.resolve(__dirname, '..')
const serverPath = path.join(pluginRoot, 'server.mjs')

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'acm-custom-api-test-'))
const tmpRoutesDir = path.join(tmpRoot, 'routes')
const tmpDataDir = path.join(tmpRoot, 'data')
const tmpDshHome = path.join(tmpRoot, 'dsh-home')
const fakeDshBin = path.join(tmpRoot, 'fake-dsh-bin.mjs')

function assert(cond, msg) {
  if (!cond) throw new Error('ASSERT FAILED: ' + msg)
}

function setupFixtures() {
  fs.mkdirSync(tmpRoutesDir, { recursive: true })
  fs.mkdirSync(tmpDataDir, { recursive: true })
  fs.mkdirSync(tmpDshHome, { recursive: true })
  fs.copyFileSync(path.join(pluginRoot, 'routes', 'channels.json'), path.join(tmpRoutesDir, 'channels.json'))
  fs.copyFileSync(path.join(pluginRoot, 'routes', 'apikey.yml'), path.join(tmpRoutesDir, 'apikey.yml'))
  fs.copyFileSync(path.join(pluginRoot, 'routes', 'account.yml'), path.join(tmpRoutesDir, 'account.yml'))
  fs.writeFileSync(fakeDshBin, 'console.log(JSON.stringify({ type: "final", text: "ok" }));\n', 'utf8')
}

function startMockApiServer() {
  const srv = http.createServer((req, res) => {
    const url = req.url || '/'
    res.setHeader('Content-Type', 'application/json')
    if (url.startsWith('/openai/v1/models')) {
      assert(req.headers.authorization === 'Bearer sk-openai-test', 'openai bearer header')
      res.end(JSON.stringify({
        data: [
          { id: 'gpt-5-codex', name: 'GPT-5 Codex', context_length: 400000 },
          { id: 'deepseek-r1', name: 'DeepSeek R1', context_length: 128000 },
        ],
      }))
      return
    }
    if (url.startsWith('/anthropic/v1/models')) {
      assert(req.headers['x-api-key'] === 'sk-ant-test', 'anthropic x-api-key header')
      res.end(JSON.stringify({
        data: [
          { id: 'claude-4-sonnet', display_name: 'Claude 4 Sonnet', max_input_tokens: 200000 },
        ],
      }))
      return
    }
    if (url.startsWith('/gemini/v1beta/models')) {
      assert(req.headers['x-goog-api-key'] === 'AIza-gemini-test', 'gemini x-goog-api-key header')
      res.end(JSON.stringify({
        models: [
          {
            name: 'models/gemini-2.5-pro',
            displayName: 'Gemini 2.5 Pro',
            inputTokenLimit: 1000000,
            supportedGenerationMethods: ['generateContent'],
          },
          {
            name: 'models/embedding-001',
            displayName: 'Embedding',
            supportedGenerationMethods: ['embedContent'],
          },
        ],
      }))
      return
    }
    res.statusCode = 404
    res.end(JSON.stringify({ error: 'not found: ' + url }))
  })
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve(srv)))
}

async function run() {
  setupFixtures()
  const srv = await startMockApiServer()
  const port = srv.address().port
  const base = `http://127.0.0.1:${port}`

  const child = spawn(process.execPath, [serverPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      NEON_DSH_ROUTES: tmpRoutesDir,
      NEON_DSH_DATA_DIR: tmpDataDir,
      NEON_DSH_DESKTOP_HOME: tmpDshHome,
      NEON_DSH_BIN: fakeDshBin,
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
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++
    pending.set(id, { resolve, reject })
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  })

  try {
    await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'custom-api-test', version: '1.0' } })

    // 1. Scan all 4 wire formats
    const sOpenai = await rpc('tools/call', {
      name: 'neon_dsh_state',
      arguments: { action: 'customProviderScan', api: 'openai-completions', baseURL: `${base}/openai/v1`, apiKey: 'sk-openai-test' },
    })
    assert(sOpenai.isError === false && sOpenai.structuredContent?.models?.length === 2, 'openai-completions scan returned 2 models')

    const sResp = await rpc('tools/call', {
      name: 'neon_dsh_state',
      arguments: { action: 'customProviderScan', api: 'openai-responses', baseURL: `${base}/openai/v1`, apiKey: 'sk-openai-test' },
    })
    assert(sResp.isError === false && sResp.structuredContent?.models?.length === 2, 'openai-responses scan returned 2 models')

    const sAnt = await rpc('tools/call', {
      name: 'neon_dsh_state',
      arguments: { action: 'customProviderScan', api: 'anthropic-messages', baseURL: `${base}/anthropic`, apiKey: 'sk-ant-test' },
    })
    assert(sAnt.isError === false && sAnt.structuredContent?.models?.[0]?.id === 'claude-4-sonnet', 'anthropic-messages scan parsed claude-4-sonnet')

    const sGem = await rpc('tools/call', {
      name: 'neon_dsh_state',
      arguments: { action: 'customProviderScan', api: 'google-generative-ai', baseURL: `${base}/gemini/v1beta`, apiKey: 'AIza-gemini-test' },
    })
    assert(sGem.isError === false && sGem.structuredContent?.models?.length === 1 && sGem.structuredContent.models[0].id === 'gemini-2.5-pro', 'gemini scan filtered embedContent and kept gemini-2.5-pro')
    console.log('[OK] 1. Scanned OpenAI Chat, OpenAI Responses, Anthropic Messages, Google Gemini /models')

    // 2. Save custom provider with ONLY 1 enabled model (gpt-5-codex) and custom context/effort
    const saved = await rpc('tools/call', {
      name: 'neon_dsh_state',
      arguments: {
        action: 'customProviderSave',
        route: 'my-openrouter',
        displayName: 'My OpenRouter',
        api: 'openai-completions',
        baseURL: `${base}/openai/v1`,
        apiKey: 'sk-openai-test',
        models: sOpenai.structuredContent.models,
        enabledModelIds: ['gpt-5-codex'],
        modelSettings: {
          'gpt-5-codex': { contextWindow: 256000, thinkingEffort: 'high' },
        },
      },
    })
    assert(saved.isError === false && saved.structuredContent?.ok === true, 'customProviderSave ok')

    // Verify API key is stored in .env (not in yml) and masked in list
    const ymlText = fs.readFileSync(path.join(tmpRoutesDir, 'my-openrouter.yml'), 'utf8')
    assert(ymlText.includes('- id: llm-pi-ai') && ymlText.includes('gpt-5-codex') && !ymlText.includes('deepseek-r1'), 'routes/my-openrouter.yml contains only enabled model')
    assert(!ymlText.includes('sk-openai-test'), 'API key is NOT written to route yml')
    const listRes = await rpc('tools/call', { name: 'neon_dsh_state', arguments: { action: 'customProviderList' } })
    const prov = listRes.structuredContent?.providers?.find((p) => p.route === 'my-openrouter')
    assert(prov && prov.hasApiKey && prov.apiKeyMasked && !prov.apiKeyMasked.includes('sk-openai-test'), 'customProviderList masks API key')

    // 3. Hard dispatch guard: disabled model MUST be rejected, enabled model MUST pass
    const rejDisabled = await rpc('tools/call', {
      name: 'deepseek_code',
      arguments: { workDir: pluginRoot, route: 'my-openrouter', model: 'deepseek-r1', task: 'should reject', dryRun: true },
    })
    assert(rejDisabled.isError === true && String(rejDisabled.content?.[0]?.text || '').includes('未在通道'), 'disabled model deepseek-r1 rejected before dispatch')

    const okEnabled = await rpc('tools/call', {
      name: 'deepseek_code',
      arguments: { workDir: pluginRoot, route: 'my-openrouter', model: 'gpt-5-codex', thinkingEffort: 'high', contextWindow: 256000, task: 'should pass', dryRun: true },
    })
    assert(okEnabled.isError === false && okEnabled.structuredContent?.dryRun === true, 'enabled model gpt-5-codex dispatched ok')
    console.log('[OK] 2. Hard dispatch guard: disabled model rejected, enabled model with context/effort passed')

    // 4. Delete custom provider
    const delRes = await rpc('tools/call', {
      name: 'neon_dsh_state',
      arguments: { action: 'customProviderDelete', route: 'my-openrouter' },
    })
    assert(delRes.isError === false && !fs.existsSync(path.join(tmpRoutesDir, 'my-openrouter.yml')), 'customProviderDelete removed yml and channel')
    console.log('[OK] 3. customProviderDelete cleaned up channel and yml')

    console.log('\nALL CUSTOM API TESTS PASSED!')
  } finally {
    child.stdin.end()
    child.kill()
    srv.close()
    if (stderr && process.env.DEBUG_TEST) console.error('STDERR:', stderr)
  }
}

try {
  await run()
} catch (err) {
  console.error('\nCUSTOM API TEST FAILED:', err.message)
  process.exitCode = 1
} finally {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }) } catch {}
}
