// Offline unit tests for src/routes/connector-catalog-refresh.mjs.
// Uses temp directories and injected mock connectors so no network or credentials are needed.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import yaml from 'yaml'
import {
  refreshWorkbuddyCatalog,
  refreshTraeCatalog,
  refreshQwenworkCatalog,
  refreshConnectorCatalog,
} from '../src/routes/connector-catalog-refresh.mjs'

let passed = 0
let failed = 0

function assert(cond, msg) {
  if (!cond) {
    failed += 1
    console.error(`  FAIL  ${msg}`)
    throw new Error(msg)
  }
  passed += 1
  console.log(`  ok    ${msg}`)
}

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'conn-refresh-'))
}

function findRouteEntryAst(doc, pluginId) {
  const root = doc && doc.contents
  if (!root || !Array.isArray(root.items)) return null
  for (const item of root.items) {
    const id = item && typeof item.get === 'function' ? item.get('id') : null
    if (id === pluginId) return item
    const ins = item && typeof item.get === 'function' ? item.get('insert') : null
    if (ins && Array.isArray(ins.items)) {
      for (const sub of ins.items) {
        if (sub && typeof sub.get === 'function' && sub.get('id') === pluginId) return sub
      }
    }
  }
  return null
}

async function run() {
  console.log('connector-catalog-refresh tests')

  // 1. WorkBuddy live refresh updates lastCatalog, computes addedModels, keeps enabledModelIds
  {
    const dir = makeTempDir()
    const dshHome = path.join(dir, 'dsh')
    const routesDir = path.join(dir, 'routes')
    fs.mkdirSync(dshHome, { recursive: true })
    fs.mkdirSync(routesDir, { recursive: true })
    fs.writeFileSync(path.join(dshHome, '.workbuddy-pool.cn.json'), JSON.stringify({
      accounts: [{ id: 'a1', region: 'cn', accessToken: 'tok-wb', expiresAtMs: Date.now() + 60_000 }],
    }))
    const wbYml = path.join(routesDir, 'workbuddy.yml')
    fs.writeFileSync(wbYml, [
      '- id: dsh-connect-workbuddy',
      '  config:',
      '    regions:',
      '      cn:',
      '        enabled: true',
      '        enabledModelIds:',
      '          - old-model',
      '        lastCatalog:',
      '          - id: old-model',
      '            name: Old',
      '',
    ].join('\n'))

    const res = await refreshWorkbuddyCatalog({
      dshHome,
      routesDir,
      yaml,
      routeFile: wbYml,
      findRouteEntryAst,
      loadConnector: async () => ({
        WorkBuddyUpstreamClient: class {
          async fetchModels() {
            return {
              models: [
                { id: 'old-model', name: 'Old Updated', contextWindow: 200000 },
                { id: 'new-model', name: 'New Model', contextWindow: 1000000 },
              ],
            }
          }
        },
        toPersistedWorkBuddyModel: (m) => ({ id: m.id, name: m.name, contextWindow: m.contextWindow }),
      }),
    })
    assert(res.ok === true && res.source === 'connector_live', 'WorkBuddy refresh succeeds with connector_live')
    assert(res.addedCount === 1 && res.addedModels[0] === 'new-model', 'WorkBuddy detects 1 added model')
    const parsed = yaml.parse(fs.readFileSync(wbYml, 'utf8'))
    const cn = parsed[0].config.regions.cn
    assert(cn.enabledModelIds.length === 1 && cn.enabledModelIds[0] === 'old-model', 'WorkBuddy preserves enabledModelIds')
    assert(cn.lastCatalog.length === 2 && cn.lastCatalog[1].id === 'new-model', 'WorkBuddy persists updated lastCatalog')
    fs.rmSync(dir, { recursive: true, force: true })
  }

  // 2. WorkBuddy without credential falls back cleanly
  {
    const dir = makeTempDir()
    const res = await refreshWorkbuddyCatalog({ dshHome: dir, yaml })
    assert(res.ok === false && res.fallback === true, 'WorkBuddy without credential returns fallback: true')
    fs.rmSync(dir, { recursive: true, force: true })
  }

  // 3. Trae live refresh updates trae.yml lastCatalog
  {
    const dir = makeTempDir()
    const dshHome = path.join(dir, 'dsh')
    const routesDir = path.join(dir, 'routes')
    fs.mkdirSync(dshHome, { recursive: true })
    fs.mkdirSync(routesDir, { recursive: true })
    fs.writeFileSync(path.join(dshHome, '.trae-auth.cn.json'), JSON.stringify([
      { userId: 'u1', accessToken: 'tok-tr', expiresAtMs: Date.now() + 60_000 },
    ]))
    const trYml = path.join(routesDir, 'trae.yml')
    fs.writeFileSync(trYml, [
      '- id: dsh-connect-trae',
      '  config:',
      '    regions:',
      '      cn:',
      '        enabled: true',
      '        enabledModelIds:',
      '          - deepseek-v4.1-flash',
      '        lastCatalog:',
      '          - id: deepseek-v4.1-flash',
      '            name: DS Flash',
      '',
    ].join('\n'))

    const res = await refreshTraeCatalog({
      dshHome,
      routesDir,
      yaml,
      routeFile: trYml,
      findRouteEntryAst,
      loadConnector: async () => ({
        TraeSoloRemoteCatalogClient: class {
          async fetchModels() {
            return [
              { id: 'deepseek-v4.1-flash', name: 'DS Flash', multimodal: false, reasoningSupported: true },
              { id: 'kimi-k3.1-pro', name: 'Kimi K3.1 Pro', multimodal: false, reasoningSupported: true },
            ]
          }
        },
      }),
    })
    assert(res.ok === true && res.source === 'connector_live', 'Trae refresh succeeds with connector_live')
    assert(res.addedCount === 1 && res.addedModels[0] === 'kimi-k3.1-pro', 'Trae detects 1 added model')
    const parsed = yaml.parse(fs.readFileSync(trYml, 'utf8'))
    assert(parsed[0].config.regions.cn.lastCatalog.length === 2, 'Trae persists updated lastCatalog')
    fs.rmSync(dir, { recursive: true, force: true })
  }

  // 4. QwenWork live refresh merges channels.json and keeps new models disabled
  {
    const dir = makeTempDir()
    const dshHome = path.join(dir, 'dsh')
    fs.mkdirSync(dshHome, { recursive: true })
    fs.writeFileSync(path.join(dshHome, '.credentials.yaml'), yaml.stringify({
      version: 1,
      records: {
        'llm-qwenwork/cn': {
          kind: 'grant',
          payload: { accessToken: 'tok-qw', endpoint: 'https://www.qwenwork.cn', siteId: 'cn' },
        },
      },
    }))
    const chFile = path.join(dir, 'channels.json')
    fs.writeFileSync(chFile, JSON.stringify({
      version: 1,
      channels: [
        {
          route: 'qwenwork',
          defaultModels: [{ id: 'flash', name: 'Flash' }],
          disabledModels: [],
        },
      ],
    }, null, 2))

    const res = await refreshQwenworkCatalog({
      dshHome,
      channelsFile: chFile,
      yaml,
      loadConnector: async () => ({
        async fetchChatModesV2() {
          return {
            models: [
              { id: 'flash', name: 'Flash' },
              { id: 'qwen5-preview', name: 'Qwen5 Preview', multiplier: 1.5 },
            ],
          }
        },
      }),
    })
    assert(res.ok === true && res.source === 'connector_live', 'QwenWork refresh succeeds with connector_live')
    assert(res.addedCount === 1 && res.addedModels[0] === 'qwen5-preview', 'QwenWork detects 1 added model')
    const saved = JSON.parse(fs.readFileSync(chFile, 'utf8'))
    const qw = saved.channels[0]
    assert(qw.defaultModels.length === 2, 'QwenWork merges new model into defaultModels')
    assert(qw.disabledModels.includes('qwen5-preview'), 'QwenWork keeps new model disabled by default')
    fs.rmSync(dir, { recursive: true, force: true })
  }

  // 5. Unsupported route (doubao) returns fallback: true
  {
    const res = await refreshConnectorCatalog('doubao', {})
    assert(res.ok === false && res.fallback === true, 'Unsupported route doubao returns fallback: true')
  }

  console.log(`\nPASSED (${passed}/${passed + failed})`)
}

run().catch((err) => {
  console.error(err)
  process.exit(1)
})
