// Zero-dependency runtime assembler + prebuilt loader for the modular MCP Apps panel.
//
// `resources/panel.html` used to be a single 5,200+ line file. It is now split into
// `resources/panel/` (shell.html + styles.css + js/*.js). This module assembles those into
// the exact same self-contained HTML document, or — when a matching prebuilt artifact exists
// — reads one file in O(1) instead of re-reading and concatenating 15+ files on every call.
//
// Only `node:fs`, `node:path`, `node:crypto` and `node:url` are used, so the loader works in
// any plain Node ESM runtime (server, CLI, tests) without third-party packages.
//
// Assembly contract (byte-exact with the original file):
//   shell.html  `<!-- INLINE:styles.css -->`  ->  `<style>\n` + styles.css + `</style>`
//   shell.html  `<!-- INLINE:scripts -->`     ->  `<script id="app-script">\n` + js/*.js + `</script>`
// The `js/*.js` modules are concatenated in lexicographic filename order inside ONE
// `<script id="app-script">` block, so they share the original lexical scope (the whole
// app script is a single IIFE) and behave identically to the monolithic file.
//
// Prebuild contract (see scripts/build-panel.mjs):
//   - `resources/panel/dist/panel.built.html`  = the assembled document
//   - `resources/panel/dist/panel.manifest.json` = { fingerprint, builtAt, bytes, files }
//   - `fingerprint` = SHA-256 over the sorted list of (relative path, SHA-256 of each source)
//     for shell.html, styles.css and every js/*.js. If any source byte changes, the fingerprint
//     changes and this loader silently falls back to dynamic assembly.

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

export const STYLE_MARKER = '<!-- INLINE:styles.css -->'
export const SCRIPT_MARKER = '<!-- INLINE:scripts -->'
export const SHELL_FILE = 'shell.html'
export const STYLES_FILE = 'styles.css'
export const JS_DIR = 'js'
export const SCRIPT_ID = 'app-script'
export const DIST_DIR = 'dist'
export const BUILT_HTML_FILE = 'panel.built.html'
export const MANIFEST_FILE = 'panel.manifest.json'

// Guard rail shared with scripts/test-panel-loader.mjs: a module that grows past this
// is a sign the split should be re-balanced instead of silently drifting back to a monolith.
export const MAX_MODULE_LINES = 900

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_BASE_DIR = path.resolve(MODULE_DIR, '..', '..')

function countLines(text) {
  if (!text) return 0
  const breaks = text.split('\n').length - 1
  return text.endsWith('\n') ? breaks : breaks + 1
}

function ensureTrailingNewline(text) {
  return text.endsWith('\n') ? text : text + '\n'
}

function readText(file) {
  return fs.readFileSync(file, 'utf8')
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

// Missing paths / non-directory parents are expected during panel discovery.
const EXPECTED_FS_ERROR_CODES = new Set(['ENOENT', 'ENOTDIR'])

function isExpectedFsError(err) {
  return Boolean(err && EXPECTED_FS_ERROR_CODES.has(err.code))
}

function statSafe(file) {
  try {
    const st = fs.statSync(file)
    return st.isFile() ? st : null
  } catch (err) {
    if (isExpectedFsError(err)) return null
    throw err
  }
}

function readJsonSafe(file) {
  try {
    const text = fs.readFileSync(file, 'utf8')
    const value = JSON.parse(text)
    return value && typeof value === 'object' ? value : null
  } catch (err) {
    if (isExpectedFsError(err)) return null
    if (err instanceof SyntaxError) return null
    throw err
  }
}

// Cache of loaded panel HTML keyed by resolved panelDir + fallbackHtmlPath.
// Each entry stores the source fingerprint so a stat-only check can short-circuit the
// ~300KB read + concat on every resources/read. Prebuilt hits are also cached here.
const panelCache = new Map()

/**
 * Drop every cached panel HTML entry. Test helpers and callers that want to force a
 * fresh assembly can call this.
 */
export function clearPanelCache() {
  panelCache.clear()
}

function fingerprintEntry(st) {
  return st ? st.mtimeMs + ':' + st.size : 'missing'
}

// Legacy (stat-based) fingerprint, kept for cheap cache invalidation even when the
// SHA-256 prebuild path is unavailable.
function buildStatFingerprint(opts) {
  const shellPath = path.join(opts.panelDir, SHELL_FILE)
  const shellStat = statSafe(shellPath)
  if (shellStat) {
    const stylesStat = statSafe(path.join(opts.panelDir, STYLES_FILE))
    const jsDir = path.join(opts.panelDir, JS_DIR)
    const jsParts = listJsFiles(opts.panelDir).map((name) => {
      return name + '@' + fingerprintEntry(statSafe(path.join(jsDir, name)))
    })
    return {
      mode: 'modules',
      key: [
        'modules',
        'shell=' + fingerprintEntry(shellStat),
        'styles=' + fingerprintEntry(stylesStat),
        'js=' + jsParts.join('|'),
      ].join('\u0000'),
    }
  }
  const fallbackStat = statSafe(opts.fallbackHtmlPath)
  if (fallbackStat) {
    return {
      mode: 'fallback',
      key: 'fallback\u0000' + fingerprintEntry(fallbackStat),
    }
  }
  return null
}

/**
 * Compute the SHA-256 fingerprint over all panel source files. The digest is stable across
 * machines (content only, no paths/mtimes) and is shared by build-panel.mjs and this loader.
 * Returns null when the modular panel sources are absent.
 */
export function computePanelFingerprint({ panelDir, baseDir } = {}) {
  const { panelDir: dir } = resolveOptions({ panelDir, baseDir })
  const shellPath = path.join(dir, SHELL_FILE)
  const stylesPath = path.join(dir, STYLES_FILE)
  if (!statSafe(shellPath) || !statSafe(stylesPath)) return null
  const jsFiles = listJsFiles(dir)
  if (!jsFiles.length) return null

  const files = [SHELL_FILE, STYLES_FILE, ...jsFiles.map((name) => JS_DIR + '/' + name)]
  const hash = crypto.createHash('sha256')
  for (const rel of files) {
    const abs = path.join(dir, rel)
    const buf = fs.readFileSync(abs)
    hash.update(rel + '\u0000' + buf.length + '\u0000')
    hash.update(sha256(buf))
    hash.update('\u0000')
  }
  return hash.digest('hex')
}

function resolveOptions({ baseDir, panelDir, fallbackHtmlPath } = {}) {
  const base = baseDir ? path.resolve(baseDir) : DEFAULT_BASE_DIR
  return {
    baseDir: base,
    panelDir: panelDir ? path.resolve(panelDir) : path.join(base, 'resources', 'panel'),
    fallbackHtmlPath: fallbackHtmlPath
      ? path.resolve(fallbackHtmlPath)
      : path.join(base, 'resources', 'panel.html'),
  }
}

function listJsFiles(panelDir) {
  const jsDir = path.join(panelDir, JS_DIR)
  let entries
  try {
    entries = fs.readdirSync(jsDir, { withFileTypes: true })
  } catch (err) {
    if (isExpectedFsError(err)) return []
    throw err
  }
  return entries
    .filter((e) => e.isFile() && e.name.endsWith('.js'))
    .map((e) => e.name)
    // Plain code-unit sort: deterministic across locales, unlike localeCompare.
    .sort()
}

function describeFile(dir, name) {
  const file = path.join(dir, name)
  const st = statSafe(file)
  if (!st) return { name, exists: false, lines: 0, bytes: 0 }
  const text = readText(file)
  return { name, exists: true, lines: countLines(text), bytes: st.size }
}

/**
 * List the modules that take part in the assembly, with line/byte statistics.
 */
export function listPanelModules({ panelDir, baseDir } = {}) {
  const { panelDir: dir } = resolveOptions({ panelDir, baseDir })
  const shell = describeFile(dir, SHELL_FILE)
  const styles = describeFile(dir, STYLES_FILE)
  const modules = listJsFiles(dir).map((name) => describeFile(path.join(dir, JS_DIR), name))
  const all = [shell, styles, ...modules]
  return {
    panelDir: dir,
    shell,
    styles,
    modules,
    files: all.filter((f) => f.exists).map((f) => f.name),
    totalLines: all.reduce((sum, f) => sum + f.lines, 0),
  }
}

// Panels define modules with:
//   PanelModules.define('name', ['dep-a', 'dep-b'], function (ctx) { ... })
// The registry file itself only documents this shape in a comment, so it is skipped.
const PANEL_DEFINE_RE = /PanelModules\.define\s*\(\s*(['"])(.*?)\1\s*,\s*\[([^\]]*)\]/
const PANEL_REGISTRY_FILE = '00-module-registry.js'

function stripLineComments(text) {
  // Drop whole-line `//` comments (the registry's example define lives in one) while
  // leaving `http://` style substrings inside code untouched.
  return text.replace(/^\s*\/\/.*$/gm, '')
}

/**
 * Statically inspect the `PanelModules.define(...)` calls across the panel JS modules.
 * Reports defined modules, missing dependency names and dependency cycles. Pure/static.
 */
export function inspectPanelModules({ panelDir, baseDir } = {}) {
  const { panelDir: dir } = resolveOptions({ panelDir, baseDir })
  const jsDir = path.join(dir, JS_DIR)

  const modules = []
  for (const file of listJsFiles(dir)) {
    if (file === PANEL_REGISTRY_FILE) continue
    const text = readText(path.join(jsDir, file))
    const match = PANEL_DEFINE_RE.exec(stripLineComments(text))
    if (!match) continue
    const deps = match[3]
      .split(',')
      .map((dep) => dep.trim().replace(/^['"]|['"]$/g, '').trim())
      .filter(Boolean)
    modules.push({ file, name: match[2], deps, lines: countLines(text) })
  }

  const defined = new Set(modules.map((m) => m.name))

  const missingDeps = []
  const seenMissing = new Set()
  for (const m of modules) {
    for (const dep of m.deps) {
      if (defined.has(dep)) continue
      const key = m.name + ' -> ' + dep
      if (!seenMissing.has(key)) {
        seenMissing.add(key)
        missingDeps.push(key)
      }
    }
  }

  const graph = new Map(
    modules.map((m) => [m.name, m.deps.filter((dep) => defined.has(dep))])
  )
  const visited = new Set()
  const onStack = new Set()
  const stack = []
  const cycles = []
  const seenCycles = new Set()

  const normaliseCycle = (cycle) => {
    const nodes = cycle.slice(0, -1)
    if (!nodes.length) return ''
    let min = 0
    for (let i = 1; i < nodes.length; i++) {
      if (nodes[i] < nodes[min]) min = i
    }
    return nodes.slice(min).concat(nodes.slice(0, min)).join('\u0000')
  }

  const visit = (name) => {
    visited.add(name)
    onStack.add(name)
    stack.push(name)
    for (const dep of graph.get(name) || []) {
      if (onStack.has(dep)) {
        const cycle = stack.slice(stack.indexOf(dep)).concat(dep)
        const key = normaliseCycle(cycle)
        if (key && !seenCycles.has(key)) {
          seenCycles.add(key)
          cycles.push(cycle)
        }
      } else if (!visited.has(dep)) {
        visit(dep)
      }
    }
    stack.pop()
    onStack.delete(name)
  }

  for (const m of modules) {
    if (!visited.has(m.name)) visit(m.name)
  }

  return {
    modules,
    missingDeps,
    cycles,
    ok: missingDeps.length === 0 && cycles.length === 0 && modules.length > 0,
  }
}

function assembleFromModules({ panelDir }) {
  const shellPath = path.join(panelDir, SHELL_FILE)
  const stylesPath = path.join(panelDir, STYLES_FILE)
  const missing = []
  if (!statSafe(shellPath)) missing.push(SHELL_FILE)
  if (!statSafe(stylesPath)) missing.push(STYLES_FILE)
  const jsFiles = listJsFiles(panelDir)
  if (!jsFiles.length) missing.push(JS_DIR + '/*.js')
  if (missing.length) {
    throw new Error(
      '[panel-loader] incomplete panel module directory: ' + panelDir + ' (missing: ' + missing.join(', ') + ')'
    )
  }

  const shell = readText(shellPath)
  for (const marker of [STYLE_MARKER, SCRIPT_MARKER]) {
    if (!shell.includes(marker)) {
      throw new Error('[panel-loader] ' + SHELL_FILE + ' is missing the ' + marker + ' placeholder')
    }
  }

  const styles = ensureTrailingNewline(readText(stylesPath))
  const jsParts = []
  for (const name of jsFiles) {
    const file = path.join(panelDir, JS_DIR, name)
    const code = readText(file)
    if (/<\/script/i.test(code)) {
      throw new Error('[panel-loader] module ' + name + ' contains a closing </script> tag and cannot be inlined')
    }
    jsParts.push(ensureTrailingNewline(code))
  }
  const scripts = jsParts.join('')

  const styleBlock = '<style>\n' + styles + '</style>'
  const scriptBlock = '<script id="' + SCRIPT_ID + '">\n' + scripts + '</script>'

  // Function replacements: the CSS/JS payloads contain `$&`-style sequences that a
  // string replacement would expand.
  return shell.split(STYLE_MARKER).join(styleBlock).split(SCRIPT_MARKER).join(scriptBlock)
}

/**
 * Try to load the prebuilt panel artifact. Returns { html, fingerprint, manifestPath } on
 * a hit, or null when the artifact is missing, stale or malformed (callers then fall back).
 */
function tryLoadPrebuilt(opts, fingerprint) {
  if (!fingerprint) return null
  const distDir = path.join(opts.panelDir, DIST_DIR)
  const builtPath = path.join(distDir, BUILT_HTML_FILE)
  const manifestPath = path.join(distDir, MANIFEST_FILE)
  const builtStat = statSafe(builtPath)
  if (!builtStat) return null
  const manifest = readJsonSafe(manifestPath)
  if (!manifest || manifest.fingerprint !== fingerprint) return null
  if (manifest.bytes !== undefined && manifest.bytes !== builtStat.size) return null
  const html = readText(builtPath)
  // Defensive: the artifact must still be a complete document with the app script.
  if (!html.includes('<' + 'script id="' + SCRIPT_ID + '"')) return null
  return { html, fingerprint, manifest }
}

/**
 * Load the panel HTML.
 *
 * Order of preference:
 *   1. a matching prebuilt artifact in `dist/` (one read, no concatenation)
 *  2. modular `resources/panel/` assembled on the fly (shell.html + styles.css + js/*.js)
 *   3. the monolithic `resources/panel.html` fallback when `shell.html` does not exist
 *
 * Results are memoized per resolved (panelDir, fallbackHtmlPath) until any source file's
 * fingerprint changes. Pass `noCache: true` to bypass the cache for a single call.
 *
 * @param {{ baseDir?: string, panelDir?: string, fallbackHtmlPath?: string, noCache?: boolean }} [options]
 * @returns {string} fully self-contained HTML document
 */
export function loadPanelHtml({ baseDir, panelDir, fallbackHtmlPath, noCache = false } = {}) {
  const opts = resolveOptions({ baseDir, panelDir, fallbackHtmlPath })
  const statFingerprint = buildStatFingerprint(opts)
  if (!statFingerprint) {
    const shellPath = path.join(opts.panelDir, SHELL_FILE)
    throw new Error(
      '[panel-loader] no panel source found: neither ' + shellPath + ' nor ' + opts.fallbackHtmlPath + ' exists'
    )
  }

  const cacheKey = opts.panelDir + '\u0000' + opts.fallbackHtmlPath
  if (!noCache) {
    // Cheap stat-only check first: a warm cache never hashes or reads any source file.
    const cached = panelCache.get(cacheKey)
    if (cached && cached.statFingerprint === statFingerprint.key) return cached.html
  }

  let html
  let contentDigest = null
  if (statFingerprint.mode === 'modules') {
    // Only hash sources when the cache is cold, to check the prebuilt artifact.
    contentDigest = computePanelFingerprint(opts)
    const prebuilt = contentDigest ? tryLoadPrebuilt(opts, contentDigest) : null
    if (prebuilt) {
      html = prebuilt.html
    } else {
      html = assembleFromModules(opts)
    }
  } else {
    html = readText(opts.fallbackHtmlPath)
  }
  if (!noCache) {
    panelCache.set(cacheKey, {
      statFingerprint: statFingerprint.key,
      fingerprint: contentDigest || statFingerprint.key,
      html,
    })
  }
  return html
}

export default loadPanelHtml
