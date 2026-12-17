// Zero-dependency prebuild for the modular MCP Apps panel. Run with: node scripts/build-panel.mjs
//
// Produces:
//   resources/panel/dist/panel.built.html     — one self-contained document (O(1) runtime read)
//   resources/panel/dist/panel.manifest.json  — { fingerprint, builtAt, bytes, files }
//
// The fingerprint is computed by loadPanelHtml's sibling `computePanelFingerprint` over
// shell.html, styles.css and every js/*.js. At runtime `loadPanelHtml()` compares that digest
// with the manifest and only reads the built file on a hit; on a miss it falls back to the
// original dynamic assembly. This removes the per-request 15-file concat from the hot path.
//
// Validation before writing:
//   - loadPanelHtml({ noCache: true }) still assembles a complete document
//   - inspectPanelModules() reports no missing deps and no cycles
//   - the assembled app script parses with new Function()

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  loadPanelHtml,
  computePanelFingerprint,
  inspectPanelModules,
  listPanelModules,
  DIST_DIR,
  BUILT_HTML_FILE,
  MANIFEST_FILE,
} from '../src/ui/panel-loader.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PANEL_DIR = path.join(ROOT, 'resources', 'panel')
const DIST = path.join(PANEL_DIR, DIST_DIR)
const BUILT = path.join(DIST, BUILT_HTML_FILE)
const MANIFEST = path.join(DIST, MANIFEST_FILE)

function assert(cond, msg) {
  if (!cond) throw new Error(msg)
}

// 1) Dependency graph must be clean (no implicit globals / missing deps / cycles).
const graph = inspectPanelModules({ panelDir: PANEL_DIR })
assert(graph.ok === true, 'panel module graph invalid: ' + JSON.stringify({
  missingDeps: graph.missingDeps,
  cycles: graph.cycles,
}))
console.log('  graph ok: ' + graph.modules.length + ' modules, 0 missing deps, 0 cycles')

// 2) Fresh assembly + `new Function` syntax check of the inlined app script.
const html = loadPanelHtml({ panelDir: PANEL_DIR, noCache: true })
const open = '<script id="app-script">'
const start = html.indexOf(open)
assert(start >= 0, 'assembled HTML has no app-script block')
const bodyStart = start + open.length
const end = html.indexOf('</script>', bodyStart)
assert(end > bodyStart, 'assembled HTML has no closing </script>')
new Function(html.slice(bodyStart, end))
console.log('  syntax ok: app-script parses with new Function()')

// 3) Fingerprint over every source file.
const fingerprint = computePanelFingerprint({ panelDir: PANEL_DIR })
assert(fingerprint, 'could not compute panel source fingerprint')
const listing = listPanelModules({ panelDir: PANEL_DIR })
const files = [listing.shell, listing.styles, ...listing.modules]
  .filter((f) => f.exists)
  .map((f) => (f.name === listing.shell.name || f.name === listing.styles.name)
    ? f.name
    : 'js/' + f.name)
console.log('  fingerprint: ' + fingerprint)
console.log('  sources: ' + files.length + ' files')

// 4) Write the prebuilt artifact + manifest atomically (temp file then rename).
fs.mkdirSync(DIST, { recursive: true })
const bytes = Buffer.byteLength(html, 'utf8')
const manifest = {
  fingerprint,
  builtAt: new Date().toISOString(),
  bytes,
  files,
}

function writeAtomic(file, data) {
  const tmp = file + '.tmp'
  fs.writeFileSync(tmp, data)
  fs.renameSync(tmp, file)
}

writeAtomic(BUILT, html)
writeAtomic(MANIFEST, JSON.stringify(manifest, null, 2) + '\n')

console.log('  wrote ' + path.relative(ROOT, BUILT) + ' (' + bytes + ' bytes)')
console.log('  wrote ' + path.relative(ROOT, MANIFEST))
console.log('panel prebuild complete')
