#!/usr/bin/env node
// ---------------------------------------------------------------------------
// dsh-worker.mjs — Neon -> DeepSeek Harness worker bridge (cross-platform).
//
// Drop-in Node replacement for scripts/dsh-worker.ps1:
//   * same CLI switches (kebab-case; PascalCase / PowerShell-style aliases are
//     accepted too), same single-line JSON report on stdout, same exit codes;
//   * same `dsh headless --json` event handling, live status file, log pruning,
//     git before/after diffing and the ".ps1 without UTF-8 BOM" warning;
//   * additionally resolves the `dsh` CLI and the connector packages on a machine
//     that has neither the DSH source tree nor the DSH desktop profile
//     (zero-DSH standalone mode): the plugin's own node_modules is used, and a
//     temporary patch overlay re-points a route's connector `name:` at the copy
//     that actually exists.
//
// Node built-ins only — no PowerShell, works on Windows / macOS / Linux.
// ---------------------------------------------------------------------------

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createWorkerWatchdog, classifyWatchdogKill, WATCHDOG_DEFAULTS } from '../src/worker/watchdog.mjs'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const BASE_DIR = path.resolve(__dirname, '..')

// ---------------------------------------------------------------------------
// CLI parsing
// ---------------------------------------------------------------------------

const VALUE_KEYS = new Set([
  'workdir', 'task', 'taskfile', 'sessionid', 'route', 'desktophome', 'model',
  'thinkingeffort', 'overlayfile', 'statusfile', 'dshroot', 'routesdir', 'logdir', 'dshbin',
  'timeoutms', 'softdeadlinems', 'graceextensionms', 'stalltimeoutms', 'maxtoolcalls',
  'allowpaths',
])
const BOOL_KEYS = new Set(['nocontract', 'dryrun', 'help', 'h'])

// Structured options accepted by `runDshWorker(options, hooks)`. The CLI builds
// exactly this object from argv, so both entry points share one execution path.
const RUN_DSH_WORKER_OPTION_KEYS = [
  'workDir', 'task', 'taskFile', 'sessionId', 'route', 'model', 'thinkingEffort',
  'statusFile', 'overlayFile', 'desktopHome', 'dshHome', 'dshRoot', 'routesDir', 'dataDir',
  'logDir', 'dshBin', 'timeoutMs', 'softDeadlineMs', 'graceExtensionMs', 'stallTimeoutMs',
  'maxToolCalls', 'noContract', 'dryRun',
  'allowPaths',
]

// Structured options -> CLI-style lowercase keys, so the shared runner can read
// one shape regardless of whether it came from argv or an in-process caller.
function normalizeRunOptions(options = {}) {
  const src = (options && typeof options === 'object') ? options : {}
  const out = {}
  for (const key of RUN_DSH_WORKER_OPTION_KEYS) {
    if (src[key] !== undefined && src[key] !== null) out[key.toLowerCase()] = src[key]
  }
  // `--allow-paths a,b` / `-AllowPaths a,b` normalizes to a real string array
  // (also accept a JSON array string from callers that already have one).
  const rawAllow = out.allowpaths
  if (Array.isArray(rawAllow)) {
    out.allowpaths = rawAllow.map((v) => String(v || '').trim()).filter(Boolean)
  } else if (rawAllow !== undefined && rawAllow !== null && String(rawAllow).trim() !== '') {
    const text = String(rawAllow).trim()
    let parsed = null
    if (text.startsWith('[')) {
      try { parsed = JSON.parse(text) } catch { /* not JSON: treat as a list */ }
    }
    out.allowpaths = (Array.isArray(parsed) ? parsed : text.split(/[,;]/))
      .map((v) => String(v || '').trim()).filter(Boolean)
  }
  return out
}

// `--work-dir x`, `--work-dir=x`, `-WorkDir x` and `-WorkDir:x` all normalize to
// the same key, so PowerShell-style callers keep working unchanged.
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
    'Usage: node scripts/dsh-worker.mjs --work-dir <dir> [options]',
    '',
    '  --work-dir <dir>          workspace the worker may modify (required)',
    '  --task <text>             task text (or use --task-file)',
    '  --task-file <file>        read the task text from a UTF-8 file',
    '  --session-id <id>         resume an existing dsh session',
    '  --route <name>            route/channel name, default "auto"',
    '  --desktop-home <dir>      DSH home (default $NEON_DSH_DESKTOP_HOME or ~/.dsh)',
    '  --model <id>              override agent-default-model',
    '  --thinking-effort <level> reasoning effort (requires --model)',
    '  --overlay-file <file>     explicit patch overlay instead of routes/<route>.yml',
    '  --status-file <file>      live progress JSON (rewritten per event)',
    '  --dsh-root <dir>          DSH source tree (default $NEON_DSH_ROOT or ~/deepseek-harness)',
    '  --dsh-bin <file>          explicit dsh CLI entry (default $NEON_DSH_BIN)',
    '  --routes-dir <dir>        route overlays (default $NEON_DSH_ROUTES or <plugin>/routes)',
    '  --log-dir <dir>           event logs (default $NEON_DSH_DATA_DIR/logs or <plugin>/logs)',
    '  --timeout-ms <ms>         hard deadline, default 600000 ($NEON_DSH_WORKER_TIMEOUT_MS)',
    '  --soft-deadline-ms <ms>   soft-deadline warning lead, default 30000 (clamped to timeout/3)',
    '  --grace-extension-ms <ms> total grace for an active run, default 60000 (15s steps)',
    '  --stall-timeout-ms <ms>   kill a run with 0 tool calls after this, default 60000, 0=off',
    '  --max-tool-calls <n>      tool-call budget, default 0 (unlimited)',
    '  --no-contract             do not prepend the worker contract',
    '  --dry-run                 print the resolved plan and exit 0',
    '',
  ].join('\n'))
}

// ---------------------------------------------------------------------------
// small helpers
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

// Numeric CLI value: anything unusable falls back to the default instead of
// turning the run into NaN comparisons.
function numArg(value, fallback) {
  if (value === undefined || value === null || String(value).trim() === '') return fallback
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) return fallback
  return Math.floor(n)
}

// Numeric env override, same fallback contract as `numArg`. Reads from the
// supplied env object so an in-process run never depends on mutated globals.
function envNumber(name, fallback, envObj = process.env) {
  const raw = envObj[name]
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback
  return numArg(raw, fallback)
}

function printJson(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n')
}

// Input / resolution errors. The CLI turns this into the historical exit code 2
// plus a one-line JSON report; in-process callers get a normal report object.
class WorkerAbortError extends Error {
  constructor(message, exitCode = 2) {
    super(String(message))
    this.name = 'WorkerAbortError'
    this.exitCode = exitCode
  }
}

function fail(message) {
  throw new WorkerAbortError(message)
}

function cleanupTemp(files) {
  for (const file of files) {
    try { fs.unlinkSync(file) } catch { /* best effort */ }
  }
  files.length = 0
}

// file:/// URL for a local absolute path (Windows `E:\a\b` -> `file:///E:/a/b`,
// POSIX `/home/u/b` -> `file:///home/u/b`).
function toFileUrl(absPath) {
  const normalized = String(absPath).replace(/\\/g, '/')
  return 'file://' + (normalized.startsWith('/') ? normalized : '/' + normalized)
}

// Quote a scalar for YAML so numeric-looking model ids (`5`) stay strings.
function yamlSingleQuote(value) {
  return "'" + String(value).replace(/'/g, "''") + "'"
}

// Absolute path for a `file:///...` value, or null when it is not a file URL.
function fileUrlToPath(value) {
  const text = String(value || '').trim()
  if (!/^file:\/\//i.test(text)) return null
  let rest = text.replace(/^file:\/\//i, '')
  try { rest = decodeURIComponent(rest) } catch { /* keep raw */ }
  if (/^\/[A-Za-z]:/.test(rest)) rest = rest.slice(1) // file:///E:/x -> E:/x
  return rest
}

function globalNodeRoots(envObj = process.env) {
  const roots = []
  for (const part of String(envObj.NODE_PATH || '').split(path.delimiter)) {
    if (part) roots.push(part)
  }
  if (envObj.APPDATA) roots.push(path.join(envObj.APPDATA, 'npm', 'node_modules'))
  roots.push(path.join(os.homedir(), '.npm-global', 'lib', 'node_modules'))
  roots.push(path.join(os.homedir(), '.local', 'lib', 'node_modules'))
  roots.push('/usr/local/lib/node_modules')
  roots.push('/usr/lib/node_modules')
  roots.push('/opt/homebrew/lib/node_modules')
  return roots
}

// Entry file of an installed package (package.json `main`, else lib/index.js).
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
  } catch { /* fall back to the default entry */ }
  const entry = path.join(pkgDir, entryRel)
  return isFile(entry) ? entry : null
}

// ---------------------------------------------------------------------------
// patch document helpers (cordis patch format)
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

// One `- id: <id>` entry, whether top level or nested under `- insert:`.
// Lines are normalized to start at column 0.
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
    lines: stripBlockIndent(lines.slice(start, last + 1), indent),
  }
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

// Replace (or add) the `name:` value of a patch entry block.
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

// ---------------------------------------------------------------------------
// worker contract
// ---------------------------------------------------------------------------

const WORKER_CONTRACT = [
  '[执行者契约 / Worker contract]',
  '你是执行者，只负责按下面的任务单编码和修改文件。规则：',
  '1. 只修改任务单"可修改"列出的文件或目录；其他文件只读。',
  '2. 不要 git commit / push / reset / checkout，不要删除任务范围外的文件，不要安装全局软件。',
  '3. 可以运行任务单允许的测试或构建命令来自检。',
  '4. 完成后用中文简要汇报：改了哪些文件、各做了什么、自检结果、仍存在的问题。',
  '5. 若修改或新建 Windows PowerShell 脚本（.ps1，尤其包含中文等非 ASCII 字符），必须使用 UTF-8 with BOM 编码保存，避免 Windows PowerShell 5.1 按 GBK 误解析报语法错。',
  '6. 优先使用并行工具调用批量读取文件与独立检索，减少串行往返轮次。',
  '7. 若沙箱内执行测试/构建命令遇到 `spawn EPERM`（管道被沙箱拦截），不要反复重试管道命令；改用 `node --check <file>` 做语法检查，并在汇报中说明该限制，完整测试由宿主侧的校验钩子执行。',
  '----------------------------------------',
  '',
].join('\n')

// ---------------------------------------------------------------------------
// git helpers
// ---------------------------------------------------------------------------

function runGit(gitArgs, cwd) {
  try {
    return execFileSync('git', gitArgs, {
      cwd,
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 32 * 1024 * 1024,
    })
  } catch {
    return null
  }
}

// A pathspec must be a relative path without `..` escapes and without git
// magic prefix characters before we hand it to `git status -- ...`.
function normalizeAllowPathSpecs(value) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const raw of value) {
    const entry = String(raw || '').trim().replace(/\\/g, '/').replace(/^\.\//, '')
    if (!entry) continue
    if (/^:/.test(entry)) continue
    const segments = entry.split('/')
    if (segments.some((seg) => seg === '..')) continue
    if (path.isAbsolute(entry) || /^[A-Za-z]:/.test(entry)) continue
    if (!out.includes(entry)) out.push(entry)
  }
  return out
}

function relativeFromStatusLine(line) {
  if (!line || line.length < 4) return ''
  let rel = line.slice(3).trim()
  const m = / -> (.+)$/.exec(rel)
  if (m) rel = m[1].trim()
  return rel.replace(/^"|"$/g, '')
}

// When `allowPaths` is a valid non-empty string array, restrict the scan to
// those pathspecs. An empty/absent scope keeps the original full-repo behavior.
function gitStatusMap(root, allowPaths) {
  const map = new Map()
  const specs = normalizeAllowPathSpecs(allowPaths)
  const args = ['status', '--porcelain']
  if (specs.length > 0) args.push('--', ...specs)
  const out = runGit(args, root)
  if (!out) return map
  for (const line of out.split(/\r?\n/)) {
    if (!line || line.length < 4) continue
    const rel = relativeFromStatusLine(line)
    let signature = line
    if (rel) {
      const full = path.isAbsolute(rel) ? rel : path.join(root, rel)
      try {
        const st = fs.statSync(full)
        if (st.isFile()) signature = line + '|' + st.size + '|' + st.mtimeMs
      } catch { /* deleted file: keep the bare status line */ }
    }
    map.set(line, signature)
  }
  return map
}

// PowerShell 5.1 reads a BOM-less .ps1 as GBK: flag changed scripts that carry
// non-ASCII bytes but no UTF-8 BOM (they would fail to parse).
function ps1BomWarnings(changedLines, root) {
  const warnings = []
  for (const entry of changedLines) {
    const rel = relativeFromStatusLine(entry)
    if (!rel || !/\.ps1$/i.test(rel)) continue
    const target = path.isAbsolute(rel) ? rel : path.join(root, rel)
    let bytes = null
    try {
      if (!isFile(target)) continue
      bytes = fs.readFileSync(target)
    } catch {
      continue
    }
    const hasBom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
    if (hasBom) continue
    let hasNonAscii = false
    for (const byte of bytes) {
      if (byte >= 0x80) {
        hasNonAscii = true
        break
      }
    }
    if (hasNonAscii) {
      warnings.push('检测到 .ps1 文件含非 ASCII 字符但缺少 UTF-8 BOM（PowerShell 5.1 可能解析报错）: ' + rel)
    }
  }
  return warnings
}

// ---------------------------------------------------------------------------
// logs & live status
// ---------------------------------------------------------------------------

function pruneOldLogs(dir, keep = 100) {
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isFile() && (/\.jsonl$/.test(d.name) || /\.stderr\.txt$/.test(d.name)))
      .map((d) => {
        let mtime = 0
        try { mtime = fs.statSync(path.join(dir, d.name)).mtimeMs } catch { mtime = 0 }
        return { name: d.name, mtime }
      })
      .sort((a, b) => b.mtime - a.mtime)
    if (entries.length > keep * 2) {
      for (const entry of entries.slice(keep * 2)) {
        try { fs.unlinkSync(path.join(dir, entry.name)) } catch { /* ignore */ }
      }
    }
  } catch { /* ignore */ }
}

function writeWorkerStatus(statusPath, progress) {
  if (!statusPath) return
  try {
    const nowMs = Date.now()
    progress.updatedAtMs = nowMs
    const lastActivityMs = toNumberOr(progress.lastActivityMs, 0) || nowMs
    const payload = {
      sessionId: progress.sessionId === undefined ? null : progress.sessionId,
      toolCalls: toNumberOr(progress.toolCalls, 0),
      lastEvent: String(progress.lastEvent || ''),
      // ISO form kept for the existing panel/job-store readers; the `*Ms` fields
      // are the watchdog heartbeat (epoch ms, cheap to compare in another process).
      updatedAt: new Date(nowMs).toISOString(),
      updatedAtMs: nowMs,
      lastActivityMs,
      lastEventAtMs: toNumberOr(progress.lastEventAtMs, 0),
      lastEventAgeMs: Math.max(0, nowMs - lastActivityMs),
      bytes: toNumberOr(progress.bytes, 0),
    }
    // Keep the BOM: the server (Node) and the DSH panels both read this as UTF-8-with-BOM.
    const json = '\uFEFF' + JSON.stringify(payload)
    fs.mkdirSync(path.dirname(statusPath), { recursive: true })
    const tmp = statusPath + '.tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex')
    fs.writeFileSync(tmp, json, 'utf8')
    try {
      fs.renameSync(tmp, statusPath)
    } catch {
      fs.writeFileSync(statusPath, json, 'utf8')
      try { fs.unlinkSync(tmp) } catch { /* ignore */ }
    }
  } catch { /* status is best effort */ }
}

// Refresh the heartbeat for one chunk / event. `lastActivityMs` moves on any
// output at all, `lastEventAtMs` only on a parsed event, and received bytes are
// accumulated so the status file proves the run is alive even when it is chatty.
function touchActivity(progress, kind, bytes) {
  const nowMs = Date.now()
  progress.lastActivityMs = nowMs
  progress.updatedAtMs = nowMs
  if (kind === 'event') progress.lastEventAtMs = nowMs
  if (typeof bytes === 'number' && Number.isFinite(bytes) && bytes > 0) {
    progress.bytes = toNumberOr(progress.bytes, 0) + bytes
  }
  return nowMs
}

function updateWorkerProgress(progress, event) {
  if (!event || typeof event !== 'object') return
  switch (String(event.type || '')) {
    case 'session':
      if (event.sessionId) progress.sessionId = String(event.sessionId)
      progress.lastEvent = '会话已建立'
      break
    case 'tool_call': {
      progress.toolCalls = toNumberOr(progress.toolCalls, 0) + 1
      let toolName = ''
      if (event.name) toolName = String(event.name)
      else if (event.tool) toolName = String(event.tool)
      progress.lastEvent = toolName ? '调用工具：' + toolName : '调用工具 #' + progress.toolCalls
      break
    }
    case 'status':
      if (event.phase) progress.lastEvent = '状态：' + String(event.phase)
      break
    case 'error':
      progress.lastEvent = '错误：' + (event.message ? String(event.message) : '未知错误')
      break
    case 'final':
      progress.lastEvent = '已产出最终结果'
      break
    default:
      break
  }
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

/**
 * Run one worker task in the current process.
 *
 * This is the in-process counterpart of the historical CLI: it prepares the
 * same overlays, resolves the same route/model and spawns the same `dsh` child,
 * but it never parses argv, never touches global `process.env`, never writes to
 * stdout and never exits the process. The optional hooks let `server.mjs` stream
 * progress and cancel an in-flight run through an AbortSignal.
 *
 * @param {object} options structured options (CLI arguments, camel-cased)
 * @param {{ onProgress?: (progress: object) => void, signal?: AbortSignal }} [hooks]
 * @returns {Promise<object>} the same report object the CLI printed as JSON
 */
export async function runDshWorker(options = {}, hooks = {}) {
  const src = (options && typeof options === 'object') ? options : {}
  const args = normalizeRunOptions(src)
  const hookBag = (hooks && typeof hooks === 'object') ? hooks : {}
  // Work on a private copy: an in-process caller must not observe any mutation
  // of its own environment (DSH_HOME / empty keys / route overrides).
  const envObj = { ...process.env }
  const cleanupFiles = []

  // Structured options are the in-process equivalent of the CLI's env wiring.
  // Explicit values always win over whatever the host process happens to carry.
  if (src.dataDir) envObj.NEON_DSH_DATA_DIR = path.resolve(String(src.dataDir))
  if (src.routesDir) envObj.NEON_DSH_ROUTES = path.resolve(String(src.routesDir))
  if (src.desktopHome) envObj.NEON_DSH_DESKTOP_HOME = path.resolve(String(src.desktopHome))
  if (src.dshRoot) envObj.NEON_DSH_ROOT = path.resolve(String(src.dshRoot))
  if (src.dshBin) envObj.NEON_DSH_BIN = String(src.dshBin)
  if (src.dshHome) envObj.DSH_HOME = path.resolve(String(src.dshHome))

  const signal = hookBag.signal && typeof hookBag.signal.addEventListener === 'function'
    ? hookBag.signal
    : null
  let signalListener = null
  let onTerminationSignal = null

  try {
  // ---------- inputs ----------
  const workDirInput = String(args.workdir || '')
  if (!workDirInput || !isDir(workDirInput)) fail('WorkDir not found: ' + workDirInput)
  const workDir = path.resolve(workDirInput)

  let task = typeof args.task === 'string' ? args.task : ''
  const taskFileInput = String(args.taskfile || '')
  if (taskFileInput) {
    if (!isFile(taskFileInput)) fail('TaskFile not found: ' + taskFileInput)
    task = readTextFile(path.resolve(taskFileInput))
  }
  if (!task || !task.trim()) fail('Provide -Task or -TaskFile.')

  const sessionId = String(args.sessionid || '')
  const model = String(args.model || '')
  const thinkingEffort = String(args.thinkingeffort || '')
  const overlayFileInput = String(args.overlayfile || '')
  const statusFile = args.statusfile ? path.resolve(String(args.statusfile)) : ''
  const noContract = Boolean(args.nocontract)
  const dryRun = Boolean(args.dryrun)
  // Optional scope hint for the git baseline/after diff. Only meaningful in a
  // real run (dryRun skips git entirely); an empty scope keeps full-repo behavior.
  const allowPaths = normalizeAllowPathSpecs(args.allowpaths)

  const desktopHome = path.resolve(String(
    args.desktophome || envObj.NEON_DSH_DESKTOP_HOME || path.join(os.homedir(), '.dsh'),
  ))
  const dshRoot = path.resolve(String(
    args.dshroot || envObj.NEON_DSH_ROOT || path.join(os.homedir(), 'deepseek-harness'),
  ))
  const routesDir = path.resolve(String(
    args.routesdir || envObj.NEON_DSH_ROUTES || path.join(BASE_DIR, 'routes'),
  ))
  const logDir = path.resolve(String(
    args.logdir
      || (envObj.NEON_DSH_DATA_DIR
        ? path.join(envObj.NEON_DSH_DATA_DIR, 'logs')
        : path.join(BASE_DIR, 'logs')),
  ))
  try { fs.mkdirSync(logDir, { recursive: true }) } catch { /* best effort */ }

  // ---------- locate the dsh CLI ----------
  const localModuleRoots = [
    path.join(BASE_DIR, 'node_modules'),
    path.join(workDir, 'node_modules'),
    path.join(process.cwd(), 'node_modules'),
    path.join(desktopHome, 'node_modules'),
    path.join(desktopHome, 'profiles', 'desktop', 'node_modules'),
  ]
  const dshCandidates = []
  const addCandidate = (label, file) => {
    if (!file) return
    const resolved = path.resolve(file)
    if (dshCandidates.some((c) => c.file === resolved)) return
    dshCandidates.push({ label, file: resolved })
  }
  const binFromEnv = String(args.dshbin || envObj.NEON_DSH_BIN || '').trim()
  if (binFromEnv) addCandidate('env', binFromEnv)
  const devBin = path.join(dshRoot, 'apps', 'cli', 'lib', 'bin.js')
  addCandidate('dsh-source-tree', devBin)
  addCandidate('plugin-bundled', path.join(BASE_DIR, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'))
  for (const root of [...localModuleRoots, ...globalNodeRoots(envObj), path.join(dshRoot, 'node_modules')]) {
    addCandidate('node_modules', path.join(root, '@deepseek-ai', 'dsh', 'lib', 'bin.js'))
  }
  let dshBin = ''
  for (const candidate of dshCandidates) {
    if (isFile(candidate.file)) {
      dshBin = candidate.file
      break
    }
  }
  if (!dshBin) {
    fail('dsh CLI not found: ' + devBin
      + ' (run pnpm install && pnpm run build in ' + dshRoot + '). Searched: '
      + dshCandidates.map((c) => c.file).join('; '))
  }
  // `<root>/node_modules/@deepseek-ai/dsh/lib/bin.js` -> `<root>/node_modules`
  const dshNodeModules = path.resolve(dshBin, '..', '..', '..')

  // ---------- config-driven route selection ----------
  let channels = []
  const regPath = path.join(routesDir, 'channels.json')
  try {
    if (isFile(regPath)) {
      const doc = JSON.parse(readTextFile(regPath))
      if (doc && Array.isArray(doc.channels) && doc.channels.length > 0) channels = doc.channels.slice()
    }
  } catch { /* fall back below */ }
  if (channels.length === 0) {
    channels = [
      { route: 'workbuddy', provider: 'workbuddy', kind: 'connector', credentialFile: '.workbuddy-pool.cn.json', priority: 10, autoEligible: true },
      { route: 'trae', provider: 'trae', kind: 'connector', credentialFile: '.trae-auth.cn.json', priority: 20, autoEligible: true },
      { route: 'apikey', provider: 'deepseek-official', kind: 'official', priority: 90, autoEligible: false },
      { route: 'account', provider: 'deepseek-account', kind: 'official', priority: 95, autoEligible: false },
    ]
  }
  channels = channels
    .filter((c) => c && typeof c === 'object')
    .map((c, index) => ({ channel: c, index, priority: toNumberOr(c.priority, 50) }))
    .sort((a, b) => (a.priority - b.priority) || (a.index - b.index))
    .map((entry) => entry.channel)

  // A machine without the DSH desktop profile can still run connectors out of
  // `<NEON_DSH_DATA_DIR>/dsh-home`; both are accepted as DSH_HOME here.
  const standaloneHome = envObj.NEON_DSH_DATA_DIR
    ? path.join(path.resolve(envObj.NEON_DSH_DATA_DIR), 'dsh-home')
    : ''
  const credentialFileNames = ['.workbuddy-pool.cn.json', '.trae-auth.cn.json', '.credentials.yaml']
  const homeHasConnectorMarker = (home) => {
    if (!home) return false
    if (isDir(path.join(home, 'profiles', 'desktop'))) return true
    return credentialFileNames.some((name) => isFile(path.join(home, name)))
  }
  // Strict home: only a real desktop profile / credential store makes a connector
  // channel "ready" (mirrors dsh-worker.ps1).
  let connectorHome = null
  if (homeHasConnectorMarker(desktopHome)) connectorHome = desktopHome
  else if (standaloneHome && isDir(standaloneHome)) connectorHome = standaloneHome
  // Permissive home: used only to point DSH_HOME at an existing tree when a
  // connector route was requested explicitly.
  let connectorHomeForRun = connectorHome
  if (!connectorHomeForRun && isDir(desktopHome)) connectorHomeForRun = desktopHome
  if (!connectorHomeForRun && standaloneHome && isDir(standaloneHome)) connectorHomeForRun = standaloneHome

  const homeDsh = path.join(os.homedir(), '.dsh')
  const dshHomeForKeys = envObj.DSH_HOME ? path.resolve(envObj.DSH_HOME) : homeDsh
  // custom-api channels keep their key in the same DSH home the MCP server writes
  // (<DSH_HOME>/.env): desktop ~/.dsh when it exists, else the plugin's standalone home.
  const customApiHome = (() => {
    const envHome = String(envObj.DSH_HOME || '').trim()
    if (envHome) return path.resolve(envHome)
    const explicit = String(args.desktophome || envObj.NEON_DSH_DESKTOP_HOME || '').trim()
    if (explicit && isDir(path.resolve(explicit))) return path.resolve(explicit)
    if (isDir(homeDsh)) return homeDsh
    if (standaloneHome && isDir(standaloneHome)) return standaloneHome
    return homeDsh
  })()

  const envKey = typeof envObj.DEEPSEEK_API_KEY === 'string' ? envObj.DEEPSEEK_API_KEY.trim() : ''
  if (envObj.DEEPSEEK_API_KEY !== undefined && envKey === '') delete envObj.DEEPSEEK_API_KEY
  const keyFileHasKey = (file) => {
    try {
      if (!isFile(file)) return false
      return /^\s*DEEPSEEK_API_KEY\s*=\s*\S+/m.test(readTextFile(file))
    } catch {
      return false
    }
  }
  // `NAME=value` in a dotenv file, for arbitrary credential variable names
  // (custom-api channels name their key ACM_CUSTOM_<ROUTE>_API_KEY).
  const envFileHasVar = (file, name) => {
    try {
      if (!isFile(file) || !name) return false
      const escaped = String(name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      return new RegExp('^\\s*' + escaped + '\\s*=\\s*\\S+', 'm').test(readTextFile(file))
    } catch {
      return false
    }
  }
  const hasKey = Boolean(envKey)
    || keyFileHasKey(path.join(dshHomeForKeys, '.env'))
    || keyFileHasKey(path.join(workDir, '.env'))

  const channelReady = (ch) => {
    const routeFile = path.join(routesDir, String(ch.route || '') + '.yml')
    if (!isFile(routeFile)) return false
    // Third-party (custom-api) channels: ready when the apiKeyEnv variable carries a value
    // in the process env, <DSH_HOME>/.env or <workDir>/.env (same order DSH resolves it in).
    if (String(ch.kind || '') === 'custom-api') {
      const envName = String(ch.apiKeyEnv || '').trim()
      if (!envName) return false
      const fromProcess = typeof envObj[envName] === 'string' ? envObj[envName].trim() : ''
      if (fromProcess) return true
      return envFileHasVar(path.join(customApiHome, '.env'), envName)
        || envFileHasVar(path.join(workDir, '.env'), envName)
    }
    if (String(ch.kind || '') === 'connector') {
      if (!connectorHome) return false
      const credentialFile = ch.credentialFile ? String(ch.credentialFile) : ''
      if (!credentialFile) return true
      const credentialPath = path.join(connectorHome, credentialFile)
      if (!isFile(credentialPath)) return false
      // qwenwork keeps its connector record inside the shared DSH credential store.
      if (/\.credentials\.yaml$/i.test(credentialFile) && String(ch.route || '').toLowerCase() === 'qwenwork') {
        try { return /llm-qwenwork\//.test(readTextFile(credentialPath)) } catch { return false }
      }
      return true
    }
    if (String(ch.route || '').toLowerCase() === 'apikey') return hasKey
    return true
  }

  let route = String(args.route || 'auto').trim().toLowerCase()
  if (!route) route = 'auto'
  let selectedChannel = null
  if (route === 'auto') {
    for (const ch of channels) {
      if (ch.autoEligible && channelReady(ch)) {
        selectedChannel = ch
        route = String(ch.route)
        break
      }
    }
    if (!selectedChannel) {
      for (const ch of channels) {
        if (channelReady(ch)) {
          selectedChannel = ch
          route = String(ch.route)
          break
        }
      }
    }
    if (!selectedChannel) fail('No ready route found in ' + routesDir)
  } else {
    selectedChannel = channels.find((ch) => String(ch.route || '').toLowerCase() === route) || null
    if (!selectedChannel) {
      const fallbackYml = path.join(routesDir, route + '.yml')
      if (!isFile(fallbackYml)) {
        fail("Unknown route '" + route + "' (registered: " + channels.map((ch) => ch.route).join(', ') + ')')
      }
      selectedChannel = { route, provider: route, kind: 'custom' }
    }
  }
  route = String(selectedChannel.route || route).trim().toLowerCase()
  const kind = String(selectedChannel.kind || 'custom')
  const provider = selectedChannel.provider ? String(selectedChannel.provider) : route

  // 强校验（custom-api）：模型必须是用户在「账号与模型」里启用过的，disabledModels 里的一律拒绝派单。
  if (kind === 'custom-api' && model) {
    const disabled = Array.isArray(selectedChannel.disabledModels)
      ? selectedChannel.disabledModels.map((x) => String(x || '').trim()).filter(Boolean)
      : []
    if (disabled.includes(model)) {
      fail("Model '" + model + "' is disabled for route '" + route
        + "' (enable it in 账号与模型 / customProviderSave before dispatching).")
    }
  }

  if (kind === 'connector') {
    if (!connectorHomeForRun) {
      fail('Desktop home not found: ' + desktopHome
        + ' (expected profiles/desktop, a credential file, or ' + (standaloneHome || '<NEON_DSH_DATA_DIR>/dsh-home') + ')')
    }
    envObj.DSH_HOME = connectorHomeForRun
  }
  // custom-api: DSH resolves `apiKeyEnv` itself, so point it at the home that holds the key.
  if (kind === 'custom-api' && !envObj.DSH_HOME && customApiHome) {
    envObj.DSH_HOME = customApiHome
  }

  let overlay = path.join(routesDir, route + '.yml')
  if (overlayFileInput) {
    if (!isFile(overlayFileInput)) fail('OverlayFile not found: ' + overlayFileInput)
    overlay = path.resolve(overlayFileInput)
  } else if (!isFile(overlay)) {
    fail('Route overlay not found: ' + overlay)
  }
  const patches = [overlay]

  // ---------- dynamic connector path resolution (no-desktop mode) ----------
  // When the route's `name:` points at a path that does not exist on this
  // machine, but the plugin package *is* installed (plugin node_modules or the
  // desktop profile), emit a temporary patch overlay pointing at the real entry.
  const pluginSearchRoots = [
    path.join(BASE_DIR, 'node_modules'),
    path.join(desktopHome, 'profiles', 'desktop', 'node_modules'),
    path.join(desktopHome, 'node_modules'),
    standaloneHome ? path.join(standaloneHome, 'node_modules') : '',
    path.join(workDir, 'node_modules'),
  ].filter(Boolean)

  const findInstalledPluginEntry = (packageName) => {
    for (const root of pluginSearchRoots) {
      const entry = resolvePackageEntry(root, packageName)
      if (entry) return entry
    }
    return null
  }
  const resolvableFromDsh = (packageName) => Boolean(resolvePackageEntry(dshNodeModules, packageName))

  if (kind === 'connector' && (selectedChannel.pluginId || selectedChannel.pluginPackage)) {
    try {
      const overlayLines = readTextFile(overlay).split(/\r?\n/)
      const block = selectedChannel.pluginId ? findEntryBlock(overlayLines, String(selectedChannel.pluginId)) : null
      if (block && block.lines.length > 0) {
        const nameValue = blockNameValue(block.lines)
        let needsRepair = false
        if (nameValue === null) {
          needsRepair = true
        } else if (nameValue === '') {
          needsRepair = true
        } else if (/^file:\/\//i.test(nameValue)) {
          const target = fileUrlToPath(nameValue)
          needsRepair = !(target && isFile(target))
        } else if (nameValue.startsWith('.') || nameValue.includes('/') || nameValue.includes('\\')) {
          const target = path.isAbsolute(nameValue) ? nameValue : path.resolve(path.dirname(overlay), nameValue)
          needsRepair = !isFile(target)
        } else if (!findInstalledPluginEntry(nameValue) && !resolvableFromDsh(nameValue)) {
          // Bare package specifier that nothing on this machine can resolve.
          needsRepair = true
        }
        if (needsRepair) {
          const packageName = String(selectedChannel.pluginPackage || nameValue || selectedChannel.pluginId || '')
          const entry = findInstalledPluginEntry(packageName) || findInstalledPluginEntry(String(selectedChannel.pluginId || ''))
          if (entry) {
            const overrideFile = path.join(
              os.tmpdir(),
              'dsh-worker-connector-' + process.pid + '-' + crypto.randomBytes(4).toString('hex') + '.yml',
            )
            const body = blockWithName(block.lines, toFileUrl(entry)).join('\n')
            fs.writeFileSync(overrideFile, body + '\n', 'utf8')
            cleanupFiles.push(overrideFile)
            patches.push(overrideFile)
          }
        }
      }
    } catch { /* an unreadable overlay is reported later by dsh itself */ }
  }

  // ---------- model override ----------
  if (model) {
    const modelOverlay = path.join(
      os.tmpdir(),
      'dsh-worker-model-' + process.pid + '-' + crypto.randomBytes(4).toString('hex') + '.yml',
    )
    let modelYaml = '- id: agent-default-model\n  config:\n    provider: ' + yamlSingleQuote(provider)
      + '\n    model: ' + yamlSingleQuote(model) + '\n'
    if (thinkingEffort) modelYaml += '    reasoningEffort: ' + yamlSingleQuote(thinkingEffort) + '\n'
    fs.writeFileSync(modelOverlay, modelYaml, 'utf8')
    cleanupFiles.push(modelOverlay)
    patches.push(modelOverlay)
  } else if (thinkingEffort) {
    fail('ThinkingEffort requires -Model (the model overlay rebuilds the whole agent-default-model config).')
  }

  // ---------- worker contract ----------
  const fullTask = (noContract || sessionId) ? task : WORKER_CONTRACT + '\n' + task

  const dshArgs = [dshBin, '--profile', 'headless']
  for (const patch of patches) dshArgs.push('--patch', patch)
  dshArgs.push('--json')
  if (sessionId) dshArgs.push('--session-id', sessionId)
  dshArgs.push('-')

  if (dryRun) {
    // A dry run never touches the worktree, so skip the full-repo `git status`
    // entirely (it is the most expensive step on large repos).
    return {
      ok: true,
      dryRun: true,
      route,
      provider,
      kind,
      model,
      thinkingEffort,
      hasApiKey: hasKey,
      dshHome: envObj.DSH_HOME || dshHomeForKeys,
      dshBin,
      routesDir,
      logDir,
      workDir,
      command: 'node ' + dshArgs.join(' '),
      taskPreview: fullTask.slice(0, Math.min(300, fullTask.length)),
    }
  }

  // ---------- git baseline ----------
  const startedMs = Date.now()
  const isGit = Boolean(runGit(['rev-parse', '--is-inside-work-tree'], workDir))
  const beforeMap = isGit ? gitStatusMap(workDir, allowPaths) : new Map()

  const stamp = formatStamp(new Date()) + '-' + process.pid
  const eventsFile = path.join(logDir, stamp + '.jsonl')
  const errFile = path.join(logDir, stamp + '.stderr.txt')

  const lines = []
  const progress = {
    sessionId: null,
    toolCalls: 0,
    lastEvent: '启动 dsh worker...',
    lastActivityMs: startedMs,
    lastEventAtMs: 0,
    updatedAtMs: startedMs,
    bytes: 0,
  }
  // Publish every progress tick to both the legacy status file and the optional
  // in-process hook. The hook is best-effort: a misbehaving observer must never
  // break a run.
  const emitProgress = (p) => {
    writeWorkerStatus(statusFile, p)
    if (typeof hookBag.onProgress === 'function') {
      try { hookBag.onProgress({ ...p }) } catch { /* ignore hook errors */ }
    }
  }
  let stderrTailBuffer = ''
  let stderrFd = null
  let watchdog = null
  let forceKillTimer = null

  // ---------- graceful interruption ----------
  // A hard kill throws away files the worker already wrote, so SIGINT/SIGTERM (and
  // a watchdog kill) only stops the `dsh` child: the run still does its git diff
  // and prints the JSON report with `interrupted: true` + `partialWorkRecovered`.
  const control = {
    child: null,
    interrupted: false,
    interruptSignal: null,
    killReason: null,
    killMessage: null,
    killSource: null,
    kill(reason, message) {
      if (control.killReason) return
      control.killReason = String(reason || 'killed')
      control.killMessage = message === undefined || message === null ? null : String(message)
      control.killSource = 'watchdog'
      // Keep the panel-friendly `lastEvent` short; the full message is in the
      // report (`killReason` + watchdog state).
      const detail = control.killMessage ? control.killMessage.slice(0, 120) : ''
      progress.lastEvent = '终止：' + control.killReason + (detail ? '（' + detail + '）' : '')
      touchActivity(progress, 'event')
      emitProgress(progress)
      terminateChild(false)
    },
  }

  function terminateChild(force) {
    const child = control.child
    if (!child) return
    const signal = force ? 'SIGKILL' : 'SIGTERM'
    try {
      child.kill(signal)
    } catch {
      try { child.kill() } catch { /* already gone */ }
    }
    if (!force && forceKillTimer === null) {
      // A child that ignores SIGTERM must not hang the report forever.
      forceKillTimer = setTimeout(() => {
        try { child.kill('SIGKILL') } catch { /* ignore */ }
      }, 5000)
      if (typeof forceKillTimer.unref === 'function') forceKillTimer.unref()
    }
  }

  function onTerminationSignal(signal) {
    const name = String(signal || 'SIGTERM')
    const first = !control.interrupted
    control.interrupted = true
    control.interruptSignal = name
    if (!control.killReason) {
      control.killReason = 'signal:' + name
      control.killSource = 'signal'
    }
    if (first) {
      progress.lastEvent = '收到 ' + name + '，终止 dsh 并保留已完成改动...'
      touchActivity(progress, 'event')
      emitProgress(progress)
    }
    // Second signal: stop being polite.
    terminateChild(!first)
  }

  // In-process cancellation: an AbortSignal replaces the CLI's process-level
  // SIGINT/SIGTERM listeners. It is registered for the duration of this run and
  // removed in `finally` so a long-lived host process leaks no listeners.
  const abortRun = () => onTerminationSignal('SIGINT')
  if (signal) {
    signalListener = abortRun
    if (signal.aborted) abortRun()
    else signal.addEventListener('abort', signalListener)
  }

  try {
    try { stderrFd = fs.openSync(errFile, 'w') } catch { stderrFd = null }
    emitProgress(progress)

    watchdog = createWorkerWatchdog({
      timeoutMs: numArg(args.timeoutms, envNumber('NEON_DSH_WORKER_TIMEOUT_MS', WATCHDOG_DEFAULTS.timeoutMs, envObj)),
      softDeadlineMs: numArg(args.softdeadlinems, envNumber('NEON_DSH_WORKER_SOFT_DEADLINE_MS', WATCHDOG_DEFAULTS.softDeadlineMs, envObj)),
      graceExtensionMs: numArg(args.graceextensionms, envNumber('NEON_DSH_WORKER_GRACE_MS', WATCHDOG_DEFAULTS.graceExtensionMs, envObj)),
      stallTimeoutMs: numArg(args.stalltimeoutms, envNumber('NEON_DSH_WORKER_STALL_TIMEOUT_MS', WATCHDOG_DEFAULTS.stallTimeoutMs, envObj)),
      maxToolCalls: numArg(args.maxtoolcalls, envNumber('NEON_DSH_WORKER_MAX_TOOL_CALLS', WATCHDOG_DEFAULTS.maxToolCalls, envObj)),
      onSoftDeadline: ({ remainingMs, active }) => {
        const seconds = Math.max(0, Math.round(toNumberOr(remainingMs, 0) / 1000))
        progress.lastEvent = '软截止：剩余约 ' + seconds + ' 秒'
          + (active ? '，检测到活跃输出，允许宽限' : '，无活跃输出')
        touchActivity(progress, 'event')
        emitProgress(progress)
      },
      onKill: (info) => {
        control.kill(info && info.reason, info && info.message)
      },
    })
    watchdog.start()

    const exitCode = await runDshProcess({
      dshArgs,
      fullTask,
      workDir,
      lines,
      progress,
      emitProgress,
      control,
      watchdog,
      env: envObj,
      writeStderr: (chunk) => {
        stderrTailBuffer += chunk
        if (stderrTailBuffer.length > 512 * 1024) stderrTailBuffer = stderrTailBuffer.slice(-256 * 1024)
        if (stderrFd !== null) {
          try { fs.writeSync(stderrFd, chunk) } catch { /* ignore */ }
        }
      },
    })

    if (!progress.lastEvent) progress.lastEvent = 'worker 已退出'
    emitProgress(progress)

    // Kept for the report; `stop()` (in `finally`) also returns the pre-stop state.
    const watchdogState = watchdog ? watchdog.getState() : null

    if (stderrFd !== null) {
      try { fs.closeSync(stderrFd) } catch { /* ignore */ }
      stderrFd = null
    }
    try {
      fs.writeFileSync(eventsFile, lines.length > 0 ? lines.join('\n') + '\n' : '', 'utf8')
    } catch { /* log write is best effort */ }
    pruneOldLogs(logDir, 100)

    // ---------- parse the event stream ----------
    let sid = null
    let finalText = null
    let turnEnd = null
    let toolCalls = 0
    const errors = []
    for (const line of lines) {
      if (!line || line[0] !== '{') continue
      let event = null
      try { event = JSON.parse(line) } catch { continue }
      if (!event || typeof event !== 'object') continue
      switch (String(event.type || '')) {
        case 'session':
          if (event.sessionId !== undefined) sid = event.sessionId === null ? null : String(event.sessionId)
          break
        case 'final':
          finalText = event.text === undefined ? null : event.text
          break
        case 'tool_call':
          toolCalls += 1
          break
        case 'error':
          errors.push(event.message === undefined ? null : event.message)
          break
        case 'status':
          if (event.phase === 'turn_end') turnEnd = event.reason === undefined ? null : event.reason
          break
        default:
          break
      }
    }

    // ---------- git after ----------
    const changed = []
    let diffStat = null
    if (isGit) {
      const afterMap = gitStatusMap(workDir, allowPaths)
      for (const key of afterMap.keys()) {
        if (!beforeMap.has(key) || beforeMap.get(key) !== afterMap.get(key)) changed.push(key)
      }
      const diff = runGit(['diff', '--stat'], workDir)
      diffStat = diff === null
        ? null
        : diff.replace(/\r\n/g, '\n').replace(/\n+$/, '')
    }

    const warnings = ps1BomWarnings(changed, workDir)

    let stderrTail = null
    if (exitCode !== 0) {
      const tailLines = stderrTailBuffer.split(/\r?\n/).filter((l) => l !== '')
      stderrTail = tailLines.slice(-15).join('\n')
    }

    const partialWorkRecovered = changed.length > 0
    // Align with the server.mjs legacy spawn watchdog outcome so the dispatcher,
    // job-store badges and timeout/resume logic can consume either path unchanged:
    //   killed / killReason / killClass / stallDetected / budgetExceeded.
    // A kill can originate from the worker's own watchdog, an external signal or
    // the host AbortSignal; every one of them counts as a kill for the report.
    const watchdogKilled = Boolean(
      (watchdogState && watchdogState.killed)
      || control.killReason
      || control.interrupted,
    )
    const killReason = control.killReason || (watchdogState && watchdogState.killReason) || null
    // Unknown / signal reasons stay unclassified (null) exactly like the legacy
    // spawn path, where classifyWatchdogKill() returns '' for anything else.
    const killClass = classifyWatchdogKill(killReason) || ''

    return {
      ok: exitCode === 0 && !control.interrupted,
      exitCode,
      durationMs: Math.round(Date.now() - startedMs),
      route,
      provider,
      model,
      thinkingEffort,
      sessionId: sid,
      turnEnd,
      toolCalls,
      final: finalText,
      errors,
      changed,
      diffStat,
      warnings,
      eventsLog: eventsFile,
      stderrTail,
      // ---------- watchdog / interruption diagnostics ----------
      interrupted: control.interrupted,
      interruptSignal: control.interruptSignal,
      killed: watchdogKilled,
      killReason,
      killClass: killClass || null,
      stallDetected: killClass === 'stall_timeout',
      budgetExceeded: killClass === 'budget_exceeded',
      // Work already on disk survived the interruption; the caller can keep it
      // instead of treating the run as "nothing happened".
      partialWorkRecovered,
      watchdog: watchdogState,
    }
  } finally {
    if (watchdog) {
      try { watchdog.stop() } catch { /* ignore */ }
      watchdog = null
    }
    if (signal && signalListener) {
      try { signal.removeEventListener('abort', signalListener) } catch { /* ignore */ }
      signalListener = null
    }
    if (forceKillTimer !== null) {
      try { clearTimeout(forceKillTimer) } catch { /* ignore */ }
      forceKillTimer = null
    }
    if (stderrFd !== null) {
      try { fs.closeSync(stderrFd) } catch { /* ignore */ }
    }
    cleanupTemp(cleanupFiles)
  }
} finally {
  // Early validation failures (before the run try) must not leak temp overlays.
  cleanupTemp(cleanupFiles)
}
}

function formatStamp(date) {
  const pad = (n, width = 2) => String(n).padStart(width, '0')
  return pad(date.getFullYear(), 4) + pad(date.getMonth() + 1) + pad(date.getDate())
    + '-' + pad(date.getHours()) + pad(date.getMinutes()) + pad(date.getSeconds())
    + '-' + pad(date.getMilliseconds(), 3)
}

// ---------------------------------------------------------------------------
// dsh child process
// ---------------------------------------------------------------------------

function runDshProcess({
  dshArgs, fullTask, workDir, lines, progress, emitProgress, writeStderr, control, watchdog, env: childEnv,
}) {
  return new Promise((resolve) => {
    let child = null
    try {
      child = spawn(process.execPath, dshArgs, {
        cwd: workDir,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: childEnv || process.env,
        windowsHide: true,
      })
    } catch (err) {
      lines.push(JSON.stringify({ type: 'error', message: String((err && err.message) || err) }))
      resolve(1)
      return
    }
    // Exposed so a SIGINT/SIGTERM handler or a watchdog kill can stop the child
    // without giving up on the after-run diff/report.
    if (control) control.child = child

    let pending = ''
    let spawnError = null
    let settled = false

    const handleLine = (rawLine) => {
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
      lines.push(line)
      if (line.length === 0 || line[0] !== '{') return
      let event = null
      try { event = JSON.parse(line) } catch { event = null }
      if (!event || typeof event !== 'object') return
      updateWorkerProgress(progress, event)
      touchActivity(progress, 'event')
      if (watchdog) {
        watchdog.recordActivity({
          toolCalls: toNumberOr(progress.toolCalls, 0),
          lastEvent: String(event.type || ''),
        })
        // Enforce the budget immediately instead of waiting for the next poll.
        watchdog.check()
      }
      // Publishes to both the status file and the in-process progress hook.
      if (typeof emitProgress === 'function') emitProgress(progress)
    }

    const settle = (code) => {
      if (settled) return
      settled = true
      if (pending.length > 0) {
        handleLine(pending)
        pending = ''
      }
      if (spawnError) {
        lines.push(JSON.stringify({ type: 'error', message: String((spawnError && spawnError.message) || spawnError) }))
        resolve(1)
        return
      }
      resolve(typeof code === 'number' ? code : 1)
    }

    if (child.stdout) {
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (chunk) => {
        touchActivity(progress, 'stdout', chunk.length)
        if (watchdog) watchdog.recordActivity({ bytes: chunk.length })
        pending += chunk
        let index = pending.indexOf('\n')
        while (index >= 0) {
          handleLine(pending.slice(0, index))
          pending = pending.slice(index + 1)
          index = pending.indexOf('\n')
        }
      })
    }
    if (child.stderr) {
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', (chunk) => {
        touchActivity(progress, 'stderr', chunk.length)
        if (watchdog) watchdog.recordActivity({ bytes: chunk.length })
        try { writeStderr(chunk) } catch { /* ignore */ }
      })
    }
    child.on('error', (err) => { spawnError = err })
    child.on('close', (code) => {
      if (control && control.child === child) control.child = null
      settle(code)
    })

    try {
      if (child.stdin) {
        child.stdin.on('error', () => { /* dsh may close stdin early */ })
        child.stdin.write(fullTask.endsWith('\n') ? fullTask : fullTask + '\n')
        child.stdin.end()
      }
    } catch { /* reported through the close handler */ }
  })
}

// ---------------------------------------------------------------------------
// CLI entry — ONLY when executed as the main module. `server.mjs` imports
// `runDshWorker` and must never inherit argv parsing, signal listeners or an
// exit: that is what turns the old three-hop spawn chain into a two-hop one.
// ---------------------------------------------------------------------------

function isMainModule() {
  return path.resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)
}

function cliOptions(args) {
  const out = {}
  for (const key of RUN_DSH_WORKER_OPTION_KEYS) {
    const value = args[key.toLowerCase()]
    if (value !== undefined) out[key] = value
  }
  return out
}

// A repeatable abort source for the CLI: a first SIGINT asks the worker to stop
// gracefully, a second one escalates to a hard kill. A real AbortController only
// dispatches `abort` once, so the CLI wires a tiny EventTarget-compatible adapter.
function createCliAbortSource() {
  const listeners = new Set()
  return {
    aborted: false,
    addEventListener(type, fn) { if (type === 'abort') listeners.add(fn) },
    removeEventListener(type, fn) { listeners.delete(fn) },
    abort() {
      this.aborted = true
      for (const fn of [...listeners]) {
        try { fn() } catch { /* ignore */ }
      }
    },
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help || args.h) {
    printUsage()
    return 0
  }
  const controller = createCliAbortSource()
  const onSigint = () => controller.abort()
  process.on('SIGINT', onSigint)
  process.on('SIGTERM', onSigint)
  try {
    const report = await runDshWorker(cliOptions(args), { signal: controller })
    printJson(report)
    return 0
  } finally {
    try { process.removeListener('SIGINT', onSigint) } catch { /* ignore */ }
    try { process.removeListener('SIGTERM', onSigint) } catch { /* ignore */ }
  }
}

if (isMainModule()) {
  main()
    .then((code) => {
      process.exitCode = typeof code === 'number' ? code : 0
    })
    .catch((err) => {
      if (err instanceof WorkerAbortError) {
        printJson({ ok: false, error: String(err.message) })
        process.exitCode = err.exitCode
      } else {
        printJson({ ok: false, error: String((err && err.stack) || err) })
        process.exitCode = 1
      }
    })
}
