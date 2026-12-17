#!/usr/bin/env node
// ---------------------------------------------------------------------------
// sync-routes.mjs — keep routes/<route>.yml in sync with the connector plugins.
//
// Drop-in Node replacement for scripts/sync-routes.ps1 (Windows / macOS / Linux,
// Node built-ins + the optional `yaml` package for validation):
//
//   1. desktop patch present (`<desktopHome>/profiles/desktop/cordis.patch.yml`):
//      same logic as the PowerShell script — the plugin block of every connector
//      declared in routes/channels.json is copied into routes/<route>.yml, its
//      `name:` rewritten to an absolute `file:///` entry, the `- insert:` wrapper
//      and the head/tail of the existing file preserved, and `--discover` registers
//      newly installed `dsh-connect-*` plugins in channels.json.
//
//   2. no desktop patch (fresh machine, no DSH desktop app): never fails. The
//      installed connector packages are located in the plugin's own node_modules
//      (and the desktop profile when it exists); missing route files are created
//      with a `- insert:` block, an absolute `file:///` entry and an
//      `agent-default-model` tail, and stale `file:///` paths in existing route
//      files are re-pointed at the copy that really exists.
//
// Result: `{ ok, mode, desktopPatchFound, routesDir, syncedAt, discovered, routes, skipped }`.
// ---------------------------------------------------------------------------

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  withRoutesLock,
  writeTextAtomic,
} from '../src/routes/route-store.mjs'
import { writeJsonAtomic } from '../src/state/json-store.mjs'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const BASE_DIR = path.resolve(__dirname, '..')

// `yaml` is optional: route files are edited line-by-line (to preserve comments,
// indent and ordering), the parser is only used to refuse writing broken YAML.
let yamlApi = null
try {
  const mod = await import('yaml')
  yamlApi = mod && mod.default ? mod.default : mod
} catch {
  yamlApi = null
}

// ---------------------------------------------------------------------------
// CLI parsing
// ---------------------------------------------------------------------------

const VALUE_KEYS = new Set(['desktophome', 'routesdir', 'desktoppatch', 'headlesspatch'])
const BOOL_KEYS = new Set(['discover', 'dryrun', 'help', 'h'])

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (typeof token !== 'string' || !token.startsWith('-')) continue
    let body = token.replace(/^-+/, '')
    let value = null
    const eq = body.indexOf('=')
    if (eq >= 0) {
      value = body.slice(eq + 1)
      body = body.slice(0, eq)
    } else {
      const colon = body.indexOf(':')
      if (colon > 0) {
        value = body.slice(colon + 1)
        body = body.slice(0, colon)
      }
    }
    const key = body.replace(/[-_]/g, '').toLowerCase()
    if (!key) continue
    if (BOOL_KEYS.has(key)) {
      out[key] = true
      continue
    }
    if (value === null && VALUE_KEYS.has(key)) {
      const next = argv[i + 1]
      if (typeof next === 'string' && !next.startsWith('--')) {
        value = next
        i += 1
      }
    }
    out[key] = value
  }
  return out
}

function printUsage() {
  process.stdout.write([
    'Usage: node scripts/sync-routes.mjs [options]',
    '',
    '  --desktop-home <dir>    DSH home (default $NEON_DSH_DESKTOP_HOME or ~/.dsh)',
    '  --routes-dir <dir>      route overlays (default $NEON_DSH_ROUTES or <plugin>/routes)',
    '  --desktop-patch <file>  explicit desktop cordis.patch.yml',
    '  --headless-patch <file> explicit headless cordis.patch.yml',
    '  --discover              register newly installed dsh-connect-* plugins',
    '  --dry-run               report what would change without writing',
    '',
  ].join('\n'))
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function isFile(p) {
  try { return fs.statSync(p).isFile() } catch { return false }
}

function isDir(p) {
  try { return fs.statSync(p).isDirectory() } catch { return false }
}

function readTextFile(p) {
  return fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '')
}

function toNumberOr(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

function printJson(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n')
}

// `E:\a\b` -> `file:///E:/a/b`, `/home/u/b` -> `file:///home/u/b`
function toFileUrl(absPath) {
  const normalized = String(absPath).replace(/\\/g, '/')
  return 'file://' + (normalized.startsWith('/') ? normalized : '/' + normalized)
}

// Quote a scalar for YAML so numeric-looking model ids (`5`) stay strings.
function yamlSingleQuote(value) {
  return "'" + String(value).replace(/'/g, "''") + "'"
}

function fileUrlToPath(value) {
  const text = String(value || '').trim()
  if (!/^file:\/\//i.test(text)) return null
  let rest = text.replace(/^file:\/\//i, '')
  try { rest = decodeURIComponent(rest) } catch { /* keep raw */ }
  if (/^\/[A-Za-z]:/.test(rest)) rest = rest.slice(1)
  return rest
}

function pad(n, width = 2) {
  return String(n).padStart(width, '0')
}

function stampDashed(date) {
  return pad(date.getFullYear(), 4) + pad(date.getMonth() + 1) + pad(date.getDate())
    + '-' + pad(date.getHours()) + pad(date.getMinutes()) + pad(date.getSeconds())
}

function stampReadable(date) {
  return pad(date.getFullYear(), 4) + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate())
    + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes()) + ':' + pad(date.getSeconds())
}

// package.json `main` (or the conventional lib/index.js) of an installed package.
function resolvePackageEntry(nodeModulesDir, packageName) {
  if (!nodeModulesDir || !packageName) return null
  const pkgDir = path.join(nodeModulesDir, packageName)
  const pkgJson = path.join(pkgDir, 'package.json')
  if (!isFile(pkgJson)) return null
  let entryRel = 'lib/index.js'
  try {
    const pkg = JSON.parse(readTextFile(pkgJson))
    if (pkg && typeof pkg.main === 'string' && pkg.main.trim()) {
      entryRel = pkg.main.trim().replace(/^\.\//, '').replace(/^\.\\/, '')
    }
  } catch { /* keep the default entry */ }
  const entry = path.join(pkgDir, entryRel)
  return isFile(entry) ? entry : null
}

// package.json `main` as declared, whether or not the file itself exists
// (the desktop-mode URL is built from it exactly like sync-routes.ps1 does).
function packageMainRel(pkgDir) {
  const pkgJson = path.join(pkgDir, 'package.json')
  if (!isFile(pkgJson)) return null
  try {
    const pkg = JSON.parse(readTextFile(pkgJson))
    if (pkg && typeof pkg.main === 'string' && pkg.main.trim()) {
      return pkg.main.trim().replace(/^\.\//, '').replace(/^\.\\/, '')
    }
  } catch { /* fall through */ }
  return null
}

function validateYaml(text) {
  if (!yamlApi || typeof yamlApi.parseDocument !== 'function') return { ok: true, error: null }
  try {
    const doc = yamlApi.parseDocument(text)
    const errors = (doc && doc.errors) ? doc.errors : []
    if (errors.length === 0) return { ok: true, error: null }
    return { ok: false, error: String(errors[0].message || errors[0]) }
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) }
  }
}

// ---------------------------------------------------------------------------
// cordis patch document helpers (line oriented, formatting preserved)
// ---------------------------------------------------------------------------

function lineIndent(line) {
  return line.length - line.trimStart().length
}

function stripBlockIndent(lines, baseIndent) {
  const out = []
  for (const raw of lines) {
    const line = String(raw)
    if (line.trim() === '') {
      out.push('')
      continue
    }
    let cut = 0
    while (cut < baseIndent && cut < line.length && (line[cut] === ' ' || line[cut] === '\t')) cut += 1
    out.push(line.slice(cut))
  }
  return out
}

// `- insert:` block ranges (cordis patch format).
function getInsertRanges(lines) {
  const ranges = []
  for (let i = 0; i < lines.length; i += 1) {
    const m = /^(\s*)- insert:\s*(#.*)?$/.exec(lines[i])
    if (!m) continue
    const indent = m[1].length
    let end = lines.length
    for (let j = i + 1; j < lines.length; j += 1) {
      if (lines[j].trim() === '') continue
      if (lineIndent(lines[j]) <= indent) {
        end = j
        break
      }
    }
    ranges.push({ start: i, end, indent })
  }
  return ranges
}

// One `- id:` entry, accepted both top level and nested under `- insert:`.
function findEntryBlock(lines, id) {
  const esc = String(id).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp('^(\\s*)- id:\\s*' + esc + '\\s*$')
  let start = -1
  let indent = 0
  for (let i = 0; i < lines.length; i += 1) {
    const m = re.exec(lines[i])
    if (m) {
      start = i
      indent = m[1].length
      break
    }
  }
  if (start < 0) return null
  let end = lines.length
  for (let i = start + 1; i < lines.length; i += 1) {
    const m = /^(\s*)- /.exec(lines[i])
    if (m && m[1].length <= indent) {
      end = i
      break
    }
  }
  let last = end - 1
  while (last > start && (lines[last].trim() === '' || lines[last].trimStart().startsWith('#'))) last -= 1
  return {
    start,
    end,
    indent,
    wrappedInInsert: indent > 0,
    lines: stripBlockIndent(lines.slice(start, last + 1), indent),
  }
}

// ---------------------------------------------------------------------------
// YAML AST fallback for entry extraction.
//
// The line-oriented findEntryBlock() above is intentionally strict (it only accepts a
// `- id: <id>` line) because that keeps comments, indentation and key order byte-for-byte.
// A desktop `cordis.patch.yml`, however, may express its connector as a flow-style mapping
// (`- { id: dsh-connect-x, name: file:///... }`) or with an unusual indentation/quoting that
// the regex misses. In that case `yaml.parseDocument` still understands the structure. These
// helpers locate the entry in the AST, render a faithful block-style `- id:` line list from
// the original source slice, and let the rest of the pipeline work unchanged.
// ---------------------------------------------------------------------------

// Locate an entry (top-level or nested under any `- insert:` / key) by id in a parsed YAML
// Document. The root is usually a YAMLMap whose `.items` are Pair objects, so walk values
// as well as sequence items rather than assuming a top-level sequence.
function findEntryNodeAst(doc, id) {
  if (!doc || !yamlApi || typeof yamlApi.isMap !== 'function') return null
  const wanted = String(id).trim()
  const matches = (node) => yamlApi.isMap(node) && String(node.get('id') ?? '').trim() === wanted
  const seen = new Set()
  const walk = (node) => {
    if (!node || typeof node !== 'object' || seen.has(node)) return null
    seen.add(node)
    if (matches(node)) return node
    if (yamlApi.isMap(node)) {
      // YAMLMap items are { key, value } pairs; descend into each value.
      for (const pair of node.items || []) {
        const found = walk(pair && pair.value !== undefined ? pair.value : pair)
        if (found) return found
      }
    } else if (Array.isArray(node.items)) {
      // YAMLSeq items are the sequence elements themselves.
      for (const item of node.items) {
        const found = walk(item)
        if (found) return found
      }
    }
    return null
  }
  return walk(doc.contents)
}

// From an AST map node, render a block-style `- id:` entry by reusing the original source
// slice (so nested `name:` / `config:` formatting and comments survive). When the node came
// from a flow mapping, `range` covers only the inline text, so we fall back to a compact
// block rendering built from the node's own keys.
function astEntryToBlockLines(node, sourceText) {
  if (!node) return null
  const range = node.range
  const src = Array.isArray(range) && typeof sourceText === 'string'
    ? sourceText.slice(range[0], range[2])
    : ''
  const hasIdLine = /(^|\n)[ \t]*-\s*id:/.test(src)
  if (hasIdLine) {
    // The first line inside the slice starts right after the `- ` marker; reconstruct it.
    const lines = src.split(/\r?\n/)
    const first = String(lines[0] || '').trimStart()
    lines[0] = '- id:' + (first.startsWith('id:') ? first.slice(3) : (first ? ' ' + first : ''))
    while (lines.length > 1 && lines[lines.length - 1].trim() === '') lines.pop()
    return lines
  }
  // Flow mapping (e.g. `{ id: x, name: 'file:///...' }`): emit a minimal block entry with
  // every scalar key; nested maps/sequences are rendered via the node's own toString().
  const out = ['- id: ' + String(node.get('id') ?? '')]
  for (const key of node.items || []) {
    const k = String(key.key && key.key.value !== undefined ? key.key.value : key.key)
    if (k === 'id') continue
    const val = key.value
    if (val && typeof val.toJSON === 'function') {
      const plain = val.toJSON()
      if (plain !== null && typeof plain === 'object') {
        out.push('  ' + k + ': ' + yamlStringifyInline(plain))
        continue
      }
    }
    const rendered = val && typeof val.value !== 'undefined' ? String(val.value) : ''
    out.push('  ' + k + ': ' + yamlSingleQuote(String(rendered)))
  }
  return out
}

// Deterministic inline (flow) rendering of a plain value for the AST fallback.
function yamlStringifyInline(value) {
  return JSON.stringify(value).replace(/,/g, ', ').replace(/"/g, "'")
}

// Try the AST fallback for `findEntryBlock`: returns the same shape as findEntryBlock when
// the strict line matcher failed, otherwise null so the caller keeps the byte-exact path.
function findEntryBlockAstFallback(text, id, pluginId) {
  if (!yamlApi || typeof yamlApi.parseDocument !== 'function') return null
  let doc
  try {
    doc = yamlApi.parseDocument(text)
  } catch {
    return null
  }
  if (doc && Array.isArray(doc.errors) && doc.errors.length > 0) return null
  const node = findEntryNodeAst(doc, pluginId) || findEntryNodeAst(doc, id)
  if (!node) return null
  const lines = astEntryToBlockLines(node, text)
  if (!lines || !lines.length) return null
  return {
    start: -1,
    end: -1,
    indent: 0,
    wrappedInInsert: false,
    lines,
  }
}

function getTailLines(lines, from) {
  if (from >= lines.length) return []
  let start = from
  while (start < lines.length && lines[start].trim() === '') start += 1
  if (start >= lines.length) return []
  while (start > 0 && /^#/.test(lines[start - 1])) start -= 1
  return lines.slice(start)
}

// Split an existing route file around the plugin entry: head (before it),
// siblings (other entries of the same `- insert:` block) and tail.
function getRouteLayout(lines, id) {
  const layout = {
    found: false,
    wrappedInInsert: false,
    head: [],
    siblings: [],
    tail: [],
    insertLine: '- insert:',
  }
  if (!lines || lines.length === 0) return layout
  const block = findEntryBlock(lines, id)
  if (!block) return layout
  layout.found = true

  let insertRange = null
  for (const range of getInsertRanges(lines)) {
    if (range.start < block.start && block.start < range.end) {
      if (!insertRange || range.start > insertRange.start) insertRange = range
    }
  }

  if (insertRange) {
    layout.wrappedInInsert = true
    if (insertRange.start > 0) layout.head = lines.slice(0, insertRange.start)
    const rawInsertLine = String(lines[insertRange.start])
    const hashIndex = rawInsertLine.indexOf('#')
    if (hashIndex >= 0) layout.insertLine = '- insert: ' + rawInsertLine.slice(hashIndex)

    const siblings = []
    const siblingStart = insertRange.start + 1
    const siblingEnd = block.start - 1
    if (siblingEnd >= siblingStart) {
      for (let i = siblingStart; i <= siblingEnd; i += 1) siblings.push(String(lines[i]))
    }
    for (let i = block.end; i < insertRange.end; i += 1) siblings.push(String(lines[i]))
    while (siblings.length > 0 && siblings[siblings.length - 1].trim() === '') siblings.pop()
    while (siblings.length > 0 && siblings[0].trim() === '') siblings.shift()
    if (siblings.length > 0) layout.siblings = stripBlockIndent(siblings, block.indent)
    layout.tail = getTailLines(lines, insertRange.end)
  } else {
    if (block.start > 0) layout.head = lines.slice(0, block.start)
    layout.tail = getTailLines(lines, block.end)
  }
  return layout
}

// Indent shared by the entry's own properties (the line after `- id:`) — used to
// tell the plugin's `name:` apart from nested `name:` keys inside `config:`.
function propertyIndent(blockLines) {
  for (let i = 1; i < blockLines.length; i += 1) {
    if (String(blockLines[i]).trim() === '') continue
    return lineIndent(String(blockLines[i]))
  }
  return 2
}

function blockNameValue(blockLines) {
  const indent = propertyIndent(blockLines)
  for (const line of blockLines) {
    if (lineIndent(String(line)) !== indent) continue
    const m = /^(\s*name:\s*)(.*)$/.exec(line)
    if (m) return m[2].trim().replace(/^['"]|['"]$/g, '')
  }
  return null
}

function blockWithName(blockLines, nameValue) {
  const indent = propertyIndent(blockLines)
  const out = []
  let replaced = false
  for (const line of blockLines) {
    const m = /^(\s*name:\s*)(.*)$/.exec(line)
    if (!replaced && m && lineIndent(String(line)) === indent) {
      out.push(m[1] + nameValue)
      replaced = true
    } else {
      out.push(line)
    }
  }
  if (!replaced) {
    const first = out.length > 0 ? out[0] : '- id: unknown'
    return [first, ' '.repeat(indent) + 'name: ' + nameValue, ...out.slice(1)]
  }
  return out
}

// Tail entry a freshly created route file needs: an agent-default-model patch
// pointing at this connector's provider (plus its first default model when
// channels.json declares one).
function newDefaultTailBlock(channel) {
  const lines = ['- id: agent-default-model', '  config:', '    provider: ' + yamlSingleQuote(channel.provider || '')]
  const models = Array.isArray(channel.defaultModels) ? channel.defaultModels : []
  let modelId = ''
  if (models.length > 0) {
    const first = models[0]
    if (typeof first === 'string') modelId = first
    else if (first && first.id) modelId = String(first.id)
  }
  if (modelId) lines.push('    model: ' + yamlSingleQuote(modelId))
  return lines
}

function renderRoute({ head, insertLine, siblings, blockLines, useInsert, tail }) {
  const out = []
  for (const line of head) out.push(String(line))
  if (useInsert) {
    out.push(String(insertLine || '- insert:'))
    for (const line of siblings) out.push(line.trim() === '' ? '' : '    ' + String(line))
    for (const line of blockLines) out.push(line.trim() === '' ? '' : '    ' + String(line))
  } else {
    for (const line of blockLines) out.push(String(line))
  }
  if (tail.length > 0) {
    out.push('')
    for (const line of tail) out.push(String(line))
  }
  return { text: out.join('\n').replace(/\s+$/, '') + '\n', lines: out.length }
}

// ---------------------------------------------------------------------------
// registry
// ---------------------------------------------------------------------------

const FALLBACK_CHANNELS = [
  { route: 'workbuddy', displayName: 'WorkBuddy', provider: 'workbuddy', kind: 'connector', pluginId: 'dsh-connect-workbuddy', pluginPackage: 'dsh-connect-workbuddy', credentialFile: '.workbuddy-pool.cn.json', priority: 10, autoEligible: true },
  { route: 'trae', displayName: 'Trae', provider: 'trae', kind: 'connector', pluginId: 'dsh-connect-trae', pluginPackage: 'dsh-connect-trae', credentialFile: '.trae-auth.cn.json', priority: 20, autoEligible: true },
  { route: 'apikey', displayName: 'DeepSeek API Key', provider: 'deepseek-official', kind: 'official', priority: 90, autoEligible: false },
  { route: 'account', displayName: 'DeepSeek 账号', provider: 'deepseek-account', kind: 'official', priority: 95, autoEligible: false },
]

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help || args.h) {
    printUsage()
    return 0
  }
  // All route/channel writes happen while holding the cross-process routes lock, so a
  // concurrent panel tool or another sync process cannot interleave a partial update.
  const routesDirForLock = path.resolve(String(
    args.routesdir || process.env.NEON_DSH_ROUTES || path.join(BASE_DIR, 'routes'),
  ))
  return withRoutesLock(routesDirForLock, () => runSync(args))
}

function runSync(args) {

  const dryRun = Boolean(args.dryrun)
  const discover = Boolean(args.discover)

  const desktopHome = path.resolve(String(
    args.desktophome || process.env.NEON_DSH_DESKTOP_HOME || path.join(os.homedir(), '.dsh'),
  ))
  const routesDir = path.resolve(String(
    args.routesdir || process.env.NEON_DSH_ROUTES || path.join(BASE_DIR, 'routes'),
  ))
  const desktopPatch = path.resolve(String(
    args.desktoppatch || path.join(desktopHome, 'profiles', 'desktop', 'cordis.patch.yml'),
  ))
  const headlessPatch = path.resolve(String(
    args.headlesspatch || path.join(desktopHome, 'profiles', 'headless', 'cordis.patch.yml'),
  ))

  if (!dryRun) {
    try { fs.mkdirSync(routesDir, { recursive: true }) } catch { /* reported below */ }
  }
  if (!isDir(routesDir)) {
    return fail('Routes dir not found: ' + routesDir)
  }

  // ---------- channel registry ----------
  const regPath = path.join(routesDir, 'channels.json')
  let regDoc = { version: 1, channels: [] }
  if (isFile(regPath)) {
    try {
      const parsed = JSON.parse(readTextFile(regPath))
      if (parsed && typeof parsed === 'object') regDoc = parsed
    } catch (err) {
      return fail('Cannot parse ' + regPath + ': ' + String((err && err.message) || err))
    }
  }
  const channelList = Array.isArray(regDoc.channels) && regDoc.channels.length > 0
    ? regDoc.channels.slice()
    : FALLBACK_CHANNELS.map((c) => ({ ...c }))

  const desktopPatchFound = isFile(desktopPatch)
  const mode = desktopPatchFound ? 'desktop' : 'standalone'
  const now = new Date()

  // ---------- headless profile ids (entries that need no `- insert:` wrapper) ----------
  const headlessIds = new Set()
  if (isFile(headlessPatch)) {
    try {
      for (const line of readTextFile(headlessPatch).split(/\r?\n/)) {
        const m = /^\s*- id:\s*([A-Za-z0-9_.-]+)\s*$/.exec(line)
        if (m) headlessIds.add(m[1])
      }
    } catch { /* headless patch is optional */ }
  }

  const report = []
  const skipped = []
  const discovered = []

  // =========================================================================
  // mode 1 — desktop patch present: mirror sync-routes.ps1
  // =========================================================================
  if (desktopPatchFound) {
    const srcLines = readTextFile(desktopPatch).split(/\r?\n/)

    if (discover) {
      const existingIds = new Set()
      for (const c of channelList) if (c && c.pluginId) existingIds.add(String(c.pluginId))
      const desktopNodeModules = path.join(desktopHome, 'profiles', 'desktop', 'node_modules')
      for (const line of srcLines) {
        // Entries may be top level or nested under `- insert:` in the desktop patch.
        const m = /^\s*- id:\s*(dsh-connect-[a-zA-Z0-9_-]+)\s*$/.exec(line)
        if (!m) continue
        const pluginName = m[1]
        if (existingIds.has(pluginName)) continue
        const routeSlug = pluginName.replace(/^dsh-connect-/, '').toLowerCase()
        const entry = resolvePackageEntry(desktopNodeModules, pluginName)
        if (!entry) continue
        channelList.push({
          route: routeSlug,
          displayName: routeSlug,
          provider: routeSlug,
          kind: 'connector',
          pluginId: pluginName,
          pluginPackage: pluginName,
          priority: 30 + discovered.length,
          autoEligible: true,
          supportsContextOverride: true,
          supportsModelManager: true,
          note: routeSlug + ' 连接器通道（由桌面配置自动发现）。',
        })
        existingIds.add(pluginName)
        discovered.push(routeSlug)
      }
      if (discovered.length > 0 && !dryRun) {
        const out = {
          version: regDoc && regDoc.version ? regDoc.version : 1,
          channels: channelList,
        }
        writeJsonAtomic(regPath, out)
      }
    }

    const desktopNodeModules = path.join(desktopHome, 'profiles', 'desktop', 'node_modules')
    for (const channel of channelList) {
      // `custom-api` channels (third-party OpenAI/Anthropic/Gemini endpoints) own their route
      // file: the MCP server writes routes/<route>.yml from channels.json (llm-pi-ai provider).
      // They are neither connectors to mirror nor errors to report — leave them untouched.
      if (channel && String(channel.kind || '') === 'custom-api') continue
      if (!channel || channel.kind !== 'connector' || !channel.pluginId) continue
      const pluginId = String(channel.pluginId)
      const pluginPackage = channel.pluginPackage ? String(channel.pluginPackage) : pluginId
      const routeName = String(channel.route || '')

      let block = findEntryBlock(srcLines, pluginId)
      if (!block) {
        // Flow-style / specially formatted entries are invisible to the line matcher but
        // still parse cleanly as YAML; recover them through the AST before giving up.
        block = findEntryBlockAstFallback(readTextFile(desktopPatch), pluginId, pluginId)
      }
      if (!block) {
        skipped.push({ route: routeName, reason: 'Entry not found in desktop patch: ' + pluginId })
        continue
      }
      const pkgDir = path.join(desktopNodeModules, pluginPackage)
      const entryRel = packageMainRel(pkgDir) || 'lib/index.js'
      const pluginIndex = path.join(pkgDir, entryRel)
      const fileUrl = toFileUrl(pluginIndex)
      const blockLines = blockWithName(block.lines, fileUrl)
      if (blockNameValue(block.lines) === null) {
        skipped.push({ route: routeName, reason: 'No name: line found in block ' + pluginId })
        continue
      }

      const routeFile = path.join(routesDir, routeName + '.yml')
      const fileExisted = isFile(routeFile)
      let oldText = ''
      let oldLines = []
      if (fileExisted) {
        oldText = readTextFile(routeFile)
        oldLines = oldText.split(/\r?\n/)
      }
      const layout = getRouteLayout(oldLines, pluginId)

      // Keep an existing `- insert:` wrapper. A bare top-level entry is only
      // written when the headless patch already carries this plugin.
      let useInsert = true
      if (layout.found && layout.wrappedInInsert) useInsert = true
      else if (headlessIds.has(pluginId)) useInsert = false

      let tail = layout.tail.slice()
      if (!fileExisted && tail.length === 0 && channel.provider) tail = newDefaultTailBlock(channel)

      const rendered = renderRoute({
        head: layout.head,
        insertLine: layout.insertLine,
        siblings: layout.siblings,
        blockLines,
        useInsert,
        tail,
      })

      const yamlCheck = validateYaml(rendered.text)
      if (!yamlCheck.ok) {
        skipped.push({ route: routeName, reason: 'Generated YAML is invalid, file left untouched: ' + yamlCheck.error })
        continue
      }
      const changed = !fileExisted || rendered.text !== oldText
      if (changed && !dryRun) {
        writeRouteFile(routeFile, routeName, rendered.text, now)
      }
      report.push({
        route: routeName,
        file: routeFile,
        wrappedInInsert: Boolean(useInsert),
        bytes: Buffer.byteLength(rendered.text, 'utf8'),
        lines: rendered.lines,
        tailKept: tail.length,
        changed,
        dryRun,
      })
    }

    printJson({
      ok: true,
      mode,
      desktopPatchFound: true,
      desktopPatch,
      routesDir,
      syncedAt: stampReadable(now),
      discovered,
      routes: report,
      skipped,
    })
    return 0
  }

  // =========================================================================
  // mode 2 — no desktop profile: standalone, self-initialising
  // =========================================================================
  const standaloneHome = process.env.NEON_DSH_DATA_DIR
    ? path.join(path.resolve(process.env.NEON_DSH_DATA_DIR), 'dsh-home')
    : ''
  const scanRoots = [
    path.join(BASE_DIR, 'node_modules'),
    path.join(desktopHome, 'profiles', 'desktop', 'node_modules'),
    path.join(desktopHome, 'node_modules'),
    standaloneHome ? path.join(standaloneHome, 'node_modules') : '',
  ].filter(Boolean)

  const findInstalledEntry = (packageNames) => {
    for (const name of packageNames) {
      if (!name) continue
      for (const root of scanRoots) {
        const entry = resolvePackageEntry(root, name)
        if (entry) return entry
      }
    }
    return null
  }

  // With --discover, `dsh-connect-*` packages installed into one of the scanned
  // node_modules that are not registered yet become regular channels (fresh
  // machine with a stale or missing channels.json).
  if (discover) {
    const existingIds = new Set(channelList.filter((c) => c && c.pluginId).map((c) => String(c.pluginId)))
    const existingRoutes = new Set(channelList.filter((c) => c && c.route).map((c) => String(c.route).toLowerCase()))
    for (const root of scanRoots) {
      let dirents = []
      try { dirents = fs.readdirSync(root, { withFileTypes: true }) } catch { continue }
      for (const dirent of dirents) {
        if (!dirent.isDirectory() || !dirent.name.startsWith('dsh-connect-')) continue
        const packageName = dirent.name
        let pluginId = packageName
        try {
          const pkg = JSON.parse(readTextFile(path.join(root, packageName, 'package.json')))
          if (pkg && typeof pkg.name === 'string' && pkg.name.trim()) pluginId = pkg.name.trim()
        } catch { /* keep the directory name */ }
        if (existingIds.has(pluginId)) continue
        if (!resolvePackageEntry(root, packageName)) continue
        const routeSlug = packageName.replace(/^dsh-connect-/, '').toLowerCase()
        if (!routeSlug || existingRoutes.has(routeSlug)) continue
        channelList.push({
          route: routeSlug,
          displayName: routeSlug,
          provider: routeSlug,
          kind: 'connector',
          pluginId,
          pluginPackage: packageName,
          priority: 30 + discovered.length,
          autoEligible: true,
          supportsContextOverride: true,
          supportsModelManager: true,
          note: routeSlug + ' 连接器通道（由已安装的 node_modules 自动发现）。',
        })
        existingIds.add(pluginId)
        existingRoutes.add(routeSlug)
        discovered.push(routeSlug)
      }
    }
    if (discovered.length > 0 && !dryRun) {
      writeJsonAtomic(regPath, {
        version: regDoc && regDoc.version ? regDoc.version : 1,
        channels: channelList,
      })
    }
  }

  for (const channel of channelList) {
    // Same rule in standalone mode: never overwrite or complain about a custom-api route.
    if (channel && String(channel.kind || '') === 'custom-api') continue
    if (!channel || channel.kind !== 'connector') continue
    const pluginId = channel.pluginId ? String(channel.pluginId) : ''
    const pluginPackage = channel.pluginPackage ? String(channel.pluginPackage) : pluginId
    const routeName = String(channel.route || '')
    if (!routeName) continue

    const packageNames = [pluginPackage, pluginId].filter((n, i, all) => n && all.indexOf(n) === i)
    const entry = findInstalledEntry(packageNames)
    if (!entry) {
      skipped.push({
        route: routeName,
        reason: 'Plugin package not installed locally: ' + (packageNames.join(' / ') || '(unknown)'),
      })
      continue
    }
    const fileUrl = toFileUrl(entry)
    const freshBlock = ['- id: ' + (pluginId || pluginPackage), '  name: ' + fileUrl]

    const routeFile = path.join(routesDir, routeName + '.yml')
    const fileExisted = isFile(routeFile)
    let oldText = ''
    let oldLines = []
    if (fileExisted) {
      oldText = readTextFile(routeFile)
      oldLines = oldText.split(/\r?\n/)
    }
    const entryId = pluginId || pluginPackage
    const layout = getRouteLayout(oldLines, entryId)
    let existingBlock = entryId ? findEntryBlock(oldLines, entryId) : null
    if (!existingBlock && entryId) {
      existingBlock = findEntryBlockAstFallback(oldText, entryId, entryId)
    }

    let blockLines = freshBlock
    let stalePath = null
    if (existingBlock) {
      const nameValue = blockNameValue(existingBlock.lines)
      const currentTarget = nameValue === null
        ? null
        : (/^file:\/\//i.test(nameValue) ? fileUrlToPath(nameValue) : null)
      const pathLike = nameValue !== null
        && (/^file:\/\//i.test(nameValue) || nameValue.startsWith('.') || /[\\/]/.test(nameValue))
      if (nameValue === null || nameValue === '' || (pathLike && !(currentTarget && isFile(currentTarget)))) {
        stalePath = nameValue
        blockLines = blockWithName(existingBlock.lines, fileUrl)
      } else {
        blockLines = existingBlock.lines
      }
    }

    // Head/tail handling: keep whatever an existing file already had. When the
    // file exists but carries no entry for this connector, its whole content is
    // kept in front of the new `- insert:` block instead of being dropped.
    let head = []
    let tail = []
    const defaultTail = () => (channel.provider ? newDefaultTailBlock(channel) : [])
    if (layout.found) {
      head = layout.head
      tail = layout.tail.slice()
      if (tail.length === 0 && !oldLines.some((line) => /^\s*- id:\s*agent-default-model\s*$/.test(line))) {
        tail = defaultTail()
      }
    } else if (fileExisted) {
      let end = oldLines.length
      while (end > 0 && oldLines[end - 1].trim() === '') end -= 1
      head = oldLines.slice(0, end)
      if (!head.some((line) => /^\s*- id:\s*agent-default-model\s*$/.test(line))) tail = defaultTail()
    } else {
      head = ['# Route: ' + (channel.displayName ? String(channel.displayName) : routeName)
        + ' (' + entryId + ') — standalone 连接器路由（sync-routes.mjs 自动生成）']
      tail = defaultTail()
    }

    const useInsert = true
    const rendered = renderRoute({
      head,
      insertLine: layout.insertLine,
      siblings: layout.siblings,
      blockLines,
      useInsert,
      tail,
    })

    const yamlCheck = validateYaml(rendered.text)
    if (!yamlCheck.ok) {
      skipped.push({ route: routeName, reason: 'Generated YAML is invalid, file left untouched: ' + yamlCheck.error })
      continue
    }
    const changed = !fileExisted || rendered.text !== oldText
    if (changed && !dryRun) {
      writeRouteFile(routeFile, routeName, rendered.text, now)
    }
    report.push({
      route: routeName,
      file: routeFile,
      wrappedInInsert: Boolean(useInsert),
      bytes: Buffer.byteLength(rendered.text, 'utf8'),
      lines: rendered.lines,
      tailKept: tail.length,
      changed,
      dryRun,
      action: !fileExisted ? 'created' : (changed ? 'updated' : 'unchanged'),
      repairedPathFrom: stalePath,
    })
  }

  printJson({
    ok: true,
    mode,
    desktopPatchFound: false,
    routesDir,
    syncedAt: stampReadable(now),
    discovered,
    routes: report,
    skipped,
  })
  return 0
}

function writeRouteFile(routeFile, routeName, text, now) {
  if (isFile(routeFile)) {
    try {
      const backupDir = path.join(path.dirname(routeFile), '.backups')
      fs.mkdirSync(backupDir, { recursive: true })
      fs.copyFileSync(routeFile, path.join(backupDir, routeName + '.yml.' + stampDashed(now) + '.bak'))
      const baks = fs.readdirSync(backupDir)
        .filter((f) => f.startsWith(routeName + '.yml.') && f.endsWith('.bak'))
        .map((f) => {
          let mtime = 0
          try { mtime = fs.statSync(path.join(backupDir, f)).mtimeMs } catch { mtime = 0 }
          return { f, mtime }
        })
        .sort((a, b) => b.mtime - a.mtime)
      for (const old of baks.slice(10)) {
        try { fs.unlinkSync(path.join(backupDir, old.f)) } catch { /* ignore */ }
      }
    } catch { /* backups are best effort */ }
  }
  writeTextAtomic(routeFile, text)
}

function fail(message) {
  printJson({ ok: false, error: String(message) })
  return 2
}

try {
  process.exitCode = await main()
} catch (err) {
  printJson({ ok: false, error: String((err && err.stack) || err) })
  process.exitCode = 1
}
