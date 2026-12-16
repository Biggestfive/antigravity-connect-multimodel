// Self-check for the modular panel split (resources/panel/) and its runtime assembler
// (src/ui/panel-loader.mjs). Run with:  node scripts/test-panel-loader.mjs
//
// Verifies:
//   1. loadPanelHtml() assembles a complete document from shell.html + styles.css + js/*.js
//   2. the assembled HTML carries every key DOM id plus <style> and <script id="app-script">
//   3. the extracted <script id="app-script"> body parses via `new Function(...)`
//   4. every split file stays under MAX_MODULE_LINES (900)
//   5. the fallback to the monolithic resources/panel.html works
//   6. when the monolith is present, the assembled HTML is byte-identical to it

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadPanelHtml, listPanelModules, MAX_MODULE_LINES } from '../src/ui/panel-loader.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PANEL_DIR = path.join(ROOT, 'resources', 'panel')
const FALLBACK_HTML = path.join(ROOT, 'resources', 'panel.html')

const failures = []
let checks = 0

function check(name, fn) {
  checks += 1
  try {
    fn()
    console.log('  ok   ' + name)
  } catch (err) {
    failures.push(name + ': ' + (err && err.message ? err.message : String(err)))
    console.log('  FAIL ' + name + ' -> ' + (err && err.message ? err.message : String(err)))
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg)
}

// Ids the sidebar script binds to at boot; a missing one silently breaks the UI.
const KEY_IDS = [
  'app-script',
  'toast',
  'runBtn',
  'dryBtn',
  'sendBtn',
  'promptPreview',
  'task',
  'workDir',
  'routePills',
  'model',
  'modelChips',
  'ctxPills',
  'effortPills',
  'activeJobsList',
  'historyList',
  'quotaGrid',
  'quotaBtn',
  'usageTableBody',
  'vizKpis',
  'accountSection',
  'mgrRoutePills',
  'mgrList',
  'mgrSaveBtn',
  'mgrSearch',
  'syncBtn',
  'checkConnBtn',
  'connList',
  'updateAllConnBtn',
  'autoCheckinEnabled',
  'checkinRunBtn',
  'checkinStatusList',
  'cpRoute',
  'cpName',
  'cpBaseURL',
  'cpApiKey',
  'cpScanBtn',
  'cpModelList',
  'cpSaveBtn',
  'cpOpenBtn',
  'orchCard',
  'orchPresets',
  'orchRoles',
  'orchSaveBtn',
  'tabbtn-dispatch',
  'tabbtn-quota',
  'tabbtn-manage',
  'tab-dispatch',
  'tab-quota',
  'tab-manage',
  'mainScroll',
]

console.log('panel-loader self-check')
console.log('  root: ' + ROOT)

const listing = listPanelModules({ panelDir: PANEL_DIR })
const html = loadPanelHtml({ baseDir: ROOT, panelDir: PANEL_DIR, fallbackHtmlPath: FALLBACK_HTML })

check('module directory lists shell + styles + js modules', () => {
  assert(listing.shell.exists, 'shell.html missing')
  assert(listing.styles.exists, 'styles.css missing')
  assert(listing.modules.length >= 5, 'expected at least 5 js modules, got ' + listing.modules.length)
  assert(listing.modules.length <= 8, 'expected at most 8 js modules, got ' + listing.modules.length)
})

check('js modules are listed in lexicographic order', () => {
  const names = listing.modules.map((m) => m.name)
  const sorted = names.slice().sort()
  assert(JSON.stringify(names) === JSON.stringify(sorted), 'module order is not lexicographic: ' + names.join(', '))
})

check('assembled HTML is a full document', () => {
  assert(html.startsWith('<!DOCTYPE html>'), 'missing doctype')
  assert(html.trimEnd().endsWith('</html>'), 'missing closing </html>')
  assert(!html.includes('<!-- INLINE:styles.css -->'), 'styles placeholder was not replaced')
  assert(!html.includes('<!-- INLINE:scripts -->'), 'scripts placeholder was not replaced')
})

check('assembled HTML has exactly one <style> and one <script id="app-script">', () => {
  const styles = html.match(/<style>/g) || []
  const styleEnds = html.match(/<\/style>/g) || []
  const scripts = html.match(/<script id="app-script">/g) || []
  const scriptEnds = html.match(/<\/script>/g) || []
  assert(styles.length === 1 && styleEnds.length === 1, 'expected 1 <style> block, got ' + styles.length + '/' + styleEnds.length)
  assert(scripts.length === 1 && scriptEnds.length === 1, 'expected 1 app-script block, got ' + scripts.length + '/' + scriptEnds.length)
})

check('assembled HTML carries every key DOM id', () => {
  const missing = KEY_IDS.filter((id) => !html.includes('id="' + id + '"'))
  assert(missing.length === 0, 'missing ids: ' + missing.join(', '))
})

check('extracted app-script parses with new Function()', () => {
  const open = '<script id="app-script">'
  const start = html.indexOf(open)
  assert(start >= 0, 'app-script block not found')
  const bodyStart = start + open.length
  const end = html.indexOf('</script>', bodyStart)
  assert(end > bodyStart, 'closing </script> not found')
  const code = html.slice(bodyStart, end)
  assert(code.includes('(function () {'), 'app-script body does not start the expected IIFE')
  assert(/\}\)\(\);/.test(code), 'app-script body does not close the IIFE')
  // Throws SyntaxError on any unbalanced bracket / stray token.
  new Function(code)
})

check('every split file stays under ' + MAX_MODULE_LINES + ' lines', () => {
  const all = [listing.shell, listing.styles, ...listing.modules]
  const tooBig = all.filter((f) => f.lines > MAX_MODULE_LINES)
  assert(tooBig.length === 0, 'oversized files: ' + tooBig.map((f) => f.name + '=' + f.lines).join(', '))
})

check('no module contains a raw closing </script> tag', () => {
  for (const mod of listing.modules) {
    const code = fs.readFileSync(path.join(PANEL_DIR, 'js', mod.name), 'utf8')
    assert(!/<\/script/i.test(code), mod.name + ' contains </script>')
  }
})

check('fallback to monolithic panel.html works when shell.html is absent', () => {
  const noShellDir = path.join(ROOT, 'resources') // has no shell.html
  const out = loadPanelHtml({ baseDir: ROOT, panelDir: noShellDir, fallbackHtmlPath: FALLBACK_HTML })
  const raw = fs.readFileSync(FALLBACK_HTML, 'utf8')
  assert(out === raw, 'fallback output differs from resources/panel.html')
})

check('fallback also works for a non-existent panel directory', () => {
  const missingDir = path.join(ROOT, 'resources', 'panel-does-not-exist')
  const out = loadPanelHtml({ baseDir: ROOT, panelDir: missingDir, fallbackHtmlPath: FALLBACK_HTML })
  assert(out.includes('<script id="app-script">'), 'fallback output is not the panel document')
})

check('loadPanelHtml throws when neither module dir nor fallback exists', () => {
  let threw = false
  try {
    loadPanelHtml({
      baseDir: ROOT,
      panelDir: path.join(ROOT, 'resources', 'panel-does-not-exist'),
      fallbackHtmlPath: path.join(ROOT, 'resources', 'panel-does-not-exist.html'),
    })
  } catch {
    threw = true
  }
  assert(threw, 'expected an error for a fully missing panel source')
})

if (fs.existsSync(FALLBACK_HTML)) {
  check('assembled HTML is byte-identical to the original panel.html', () => {
    const raw = fs.readFileSync(FALLBACK_HTML, 'utf8')
    assert(html === raw, 'assembled HTML differs from resources/panel.html (len ' + html.length + ' vs ' + raw.length + ')')
  })
} else {
  console.log('  skip original panel.html not present; byte-identity check skipped')
}

console.log('')
console.log('modules:')
for (const f of [listing.shell, listing.styles, ...listing.modules]) {
  console.log('  ' + String(f.lines).padStart(5) + ' lines  ' + String(f.bytes).padStart(7) + ' B  ' + f.name)
}
console.log('  ' + String(listing.totalLines).padStart(5) + ' lines  total')
console.log('')

if (failures.length) {
  console.log('FAILED (' + failures.length + '/' + checks + ')')
  for (const f of failures) console.log('  - ' + f)
  process.exit(1)
}
console.log('PASSED (' + checks + '/' + checks + ')')
