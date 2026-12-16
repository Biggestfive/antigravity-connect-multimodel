// Zero-dependency runtime assembler for the modular MCP Apps panel.
//
// `resources/panel.html` used to be a single 5,200+ line file. It is now split into
// `resources/panel/` (shell.html + styles.css + js/*.js) and re-assembled here into the
// exact same self-contained HTML document the MCP Apps sidebar used to receive.
//
// Only `node:fs` and `node:path` are used, so the loader works in any plain Node ESM
// runtime (server, CLI, tests) without a build step.
//
// Assembly contract (byte-exact with the original file):
//   shell.html  `<!-- INLINE:styles.css -->`  ->  `<style>\n` + styles.css + `</style>`
//   shell.html  `<!-- INLINE:scripts -->`     ->  `<script id="app-script">\n` + js/*.js + `</script>`
// The `js/*.js` modules are concatenated in lexicographic filename order inside ONE
// `<script id="app-script">` block, so they share the original lexical scope (the whole
// app script is a single IIFE) and behave identically to the monolithic file.

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const STYLE_MARKER = '<!-- INLINE:styles.css -->'
export const SCRIPT_MARKER = '<!-- INLINE:scripts -->'
export const SHELL_FILE = 'shell.html'
export const STYLES_FILE = 'styles.css'
export const JS_DIR = 'js'
export const SCRIPT_ID = 'app-script'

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

function statSafe(file) {
  try {
    const st = fs.statSync(file)
    return st.isFile() ? st : null
  } catch {
    return null
  }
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
  } catch {
    return []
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
 *
 * @param {{ panelDir?: string, baseDir?: string }} [options]
 * @returns {{
 *   panelDir: string,
 *   shell: { name: string, exists: boolean, lines: number, bytes: number },
 *   styles: { name: string, exists: boolean, lines: number, bytes: number },
 *   modules: Array<{ name: string, exists: boolean, lines: number, bytes: number }>,
 *   files: string[],
 *   totalLines: number
 * }}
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
 *
 * Reports the modules that actually define something, dependencies that point at names
 * which are never defined, and dependency cycles. Pure/static: no module code is
 * evaluated, no `new Function`, no side effects.
 *
 * @param {{ panelDir?: string, baseDir?: string }} [options]
 * @returns {{
 *   modules: Array<{ file: string, name: string, deps: string[], lines: number }>,
 *   missingDeps: string[],
 *   cycles: string[][],
 *   ok: boolean
 * }}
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

  // Cycle detection over the subgraph of defined names (missing deps are reported
  // separately). Back-edges to a node currently on the DFS stack form a cycle.
  const graph = new Map(
    modules.map((m) => [m.name, m.deps.filter((dep) => defined.has(dep))])
  )
  const visited = new Set()
  const onStack = new Set()
  const stack = []
  const cycles = []
  const seenCycles = new Set()

  const normaliseCycle = (cycle) => {
    // Drop the repeated closing node, then rotate so the lexicographically smallest
    // name comes first. This makes rotations of the same cycle compare equal.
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
 * Load the panel HTML.
 *
 * Prefers the modular `resources/panel/` directory (shell.html + styles.css + js/*.js).
 * When `shell.html` does not exist, falls back to the monolithic `resources/panel.html`.
 *
 * @param {{ baseDir?: string, panelDir?: string, fallbackHtmlPath?: string }} [options]
 * @returns {string} fully self-contained HTML document
 */
export function loadPanelHtml({ baseDir, panelDir, fallbackHtmlPath } = {}) {
  const opts = resolveOptions({ baseDir, panelDir, fallbackHtmlPath })
  const shellPath = path.join(opts.panelDir, SHELL_FILE)
  if (statSafe(shellPath)) return assembleFromModules(opts)
  if (!statSafe(opts.fallbackHtmlPath)) {
    throw new Error(
      '[panel-loader] no panel source found: neither ' + shellPath + ' nor ' + opts.fallbackHtmlPath + ' exists'
    )
  }
  return readText(opts.fallbackHtmlPath)
}

export default loadPanelHtml
