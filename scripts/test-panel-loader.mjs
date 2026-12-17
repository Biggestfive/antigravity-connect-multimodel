// Self-check for the modular panel split (resources/panel/) and its runtime assembler
// (src/ui/panel-loader.mjs). Run with:  node scripts/test-panel-loader.mjs
//
// Verifies:
//   1. loadPanelHtml() assembles a complete document from shell.html + styles.css + js/*.js
//   2. the assembled HTML carries every key DOM id plus <style> and <script id="app-script">
//   3. the extracted <script id="app-script"> body parses via `new Function(...)`
//   4. every split file stays under MAX_MODULE_LINES (900) and has no bare </script>
//   5. all 01~08 JS modules are wrapped in PanelModules.define(...) and the dependency
//      graph has no missing deps and no cycles
//   6. 00-module-registry.js really injects only declared deps and rejects cycles
//   7. the fallback to the monolithic resources/panel.html still works

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  loadPanelHtml,
  listPanelModules,
  inspectPanelModules,
  MAX_MODULE_LINES,
} from '../src/ui/panel-loader.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PANEL_DIR = path.join(ROOT, 'resources', 'panel')
const JS_DIR = path.join(PANEL_DIR, 'js')
const FALLBACK_HTML = path.join(ROOT, 'resources', 'panel.html')
const REGISTRY_FILE = path.join(JS_DIR, '00-module-registry.js')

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
  'checkinProbeBtn',
  'checkinForce',
  'checkinStatusList',
  'checkinFeedbackBox',
  'modelPerfSection',
  'modelPerfBody',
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
  'orchPresetBar',
  'orchPresetSaveBtn',
  'orchPresetNewBtn',
  'orchPresetResetBtn',
  'orchPresetForm',
  'orchPresetNameInput',
  'orchPresetDescInput',
  'orchPresetConfirmBtn',
  'orchPresetCancelBtn',
  'tabbtn-dispatch',
  'tabbtn-quota',
  'tabbtn-manage',
  'tab-dispatch',
  'tab-quota',
  'tab-manage',
  'mainScroll',
]

// Ids of the v1.9 guard / verification UI (default-collapsed 高级护栏 box in the dispatch card).
const GUARD_IDS = [
  'dispatch-guards-box',
  'verify-cmd-input',
  'auto-fix-rounds-select',
  'max-tool-calls-input',
  'stall-timeout-sec-input',
]

// Ids of the progressive-disclosure heavy orchestration box (default single = 日常单兵).
const HEAVY_IDS = [
  'heavy-modes-box',
  'heavyModePills',
  'heavyModePanel',
  'heavyRacePane',
  'heavyRaceLanes',
  'heavyRaceJudge',
  'heavyAllowPaid',
  'heavyReviewPane',
  'heavyReviewRoute',
  'heavyReviewModel',
  'heavyReviewEffort',
  'heavyReviewRounds',
  'heavyDagPane',
  'heavyContractFile',
  'heavyDagPresetFanout',
  'heavyDagPresetCleanup',
  'heavyDagTopology',
  'heavyModeSummary',
  'heavyModePreview',
  'heavyCopyBtn',
  'heavySyncBtn',
]

// Ids of the preset-management bar / inline "save as new preset" form inside #orchBody.
const ORCH_PRESET_IDS = [
  'orchPresetBar',
  'orchPresetSaveBtn',
  'orchPresetNewBtn',
  'orchPresetResetBtn',
  'orchPresetForm',
  'orchPresetNameInput',
  'orchPresetDescInput',
  'orchPresetConfirmBtn',
  'orchPresetCancelBtn',
]

console.log('panel-loader self-check')
console.log('  root: ' + ROOT)

const listing = listPanelModules({ panelDir: PANEL_DIR })
const html = loadPanelHtml({ baseDir: ROOT, panelDir: PANEL_DIR, fallbackHtmlPath: FALLBACK_HTML })
const modules01to08 = Array.from({ length: 8 }, (_, i) => String(i + 1).padStart(2, '0'))

check('module directory lists shell + styles + js modules', () => {
  assert(listing.shell.exists, 'shell.html missing')
  assert(listing.styles.exists, 'styles.css missing')
  assert(listing.modules.length >= 5, 'expected at least 5 js modules, got ' + listing.modules.length)
  assert(listing.modules.length <= 14, 'expected at most 14 js modules, got ' + listing.modules.length)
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

check('assembled HTML carries the v1.9 guard DOM ids', () => {
  const missing = GUARD_IDS.filter((id) => !html.includes('id="' + id + '"'))
  assert(missing.length === 0, 'missing guard ids: ' + missing.join(', '))
  assert(/<details[^>]*id="dispatch-guards-box"/.test(html), 'dispatch-guards-box must be a <details> element')
  assert(!/<details[^>]*id="dispatch-guards-box"[^>]*\sopen/.test(html), 'dispatch-guards-box must default to collapsed')
  // The 4 guard controls must be reachable from the box (all of them live inside it).
  const boxStart = html.indexOf('id="dispatch-guards-box"')
  const boxEnd = html.indexOf('</details>', boxStart)
  assert(boxStart >= 0 && boxEnd > boxStart, 'dispatch-guards-box is not closed')
  const box = html.slice(boxStart, boxEnd)
  const outside = GUARD_IDS.filter((id) => id !== 'dispatch-guards-box' && !box.includes('id="' + id + '"'))
  assert(outside.length === 0, 'guard inputs outside the box: ' + outside.join(', '))
})

check('dispatch module wires the v1.9 guards and badges', () => {
  const file = listing.modules.find((m) => m.name.startsWith('02-'))
  assert(file, 'missing js module starting with 02-')
  const code = fs.readFileSync(path.join(JS_DIR, file.name), 'utf8')
  // Request-body fields: only forwarded when the user filled a valid value.
  for (const token of ['readDispatchGuards', 'verifyCmd', 'autoFixRounds', 'maxToolCalls', 'stallTimeoutMs']) {
    assert(code.includes(token), file.name + ' does not wire ' + token)
  }
  // Live badges: pipeline stage progress, watchdog states and host verification.
  for (const token of ['stageIndex', 'stageTotal', 'killReason', 'stallDetected', 'budgetExceeded', 'partialWorkRecovered', 'graceUsedMs', 'verification', 'fixRounds']) {
    assert(code.includes(token), file.name + ' does not render ' + token)
  }
  assert(code.includes('Object.assign(args, readDispatchGuards())'), 'guards are not merged into the deepseek_code args')
})

check('assembled HTML carries the heavy-mode DOM ids', () => {
  const missing = HEAVY_IDS.filter((id) => !html.includes('id="' + id + '"'))
  assert(missing.length === 0, 'missing heavy-mode ids: ' + missing.join(', '))
  // 4 选 1 模式分段条：日常单兵默认选中，其余三个重型模式按需展开。
  for (const mode of ['single', 'race', 'review', 'dag']) {
    assert(html.includes('data-mode="' + mode + '"'), 'heavyModePills is missing data-mode="' + mode + '"')
  }
  const singleBtn = /<button[^>]*data-mode="single"[^>]*>/.exec(html)
  assert(singleBtn, 'heavyModePills has no single button')
  assert(/aria-checked="true"/.test(singleBtn[0]), 'single must be the default checked heavy mode')
  // 渐进式披露：配置区默认 hidden，single 模式下不渲染任何重型配置。
  assert(/id="heavyModePanel"[^>]*\shidden/.test(html), 'heavyModePanel must default to hidden')
  // 位置：#dispatch-guards-box 下方、composer-feedback 上方。
  const guardsAt = html.indexOf('id="dispatch-guards-box"')
  const heavyAt = html.indexOf('id="heavy-modes-box"')
  const feedbackAt = html.indexOf('class="composer-feedback"')
  assert(guardsAt >= 0 && heavyAt > guardsAt, 'heavy-modes-box must sit below dispatch-guards-box')
  assert(feedbackAt > heavyAt, 'heavy-modes-box must sit above composer-feedback')
})

check('heavy-modes module renders race / review / dag and never breaks single', () => {
  const file = listing.modules.find((m) => m.name === '02c-heavy-modes.js')
  assert(file, 'missing js module 02c-heavy-modes.js')
  const code = fs.readFileSync(path.join(JS_DIR, file.name), 'utf8')
  assert(/PanelModules\.define\s*\(\s*(['"])heavy-modes\1/.test(code), '02c-heavy-modes.js does not define "heavy-modes"')
  // 结构化派单指令必须落在真实工具上。
  assert(code.includes('multimodel_parallel'), 'heavy-modes does not build a multimodel_parallel call')
  assert(code.includes('multimodel_pipeline'), 'heavy-modes does not build a multimodel_pipeline call')
  for (const token of ["mode: 'race'", 'reviewBy', 'dependsOn', 'contractFile', 'allowPaidInRace', 'promptPreview']) {
    assert(code.includes(token), file.name + ' does not wire ' + token)
  }
  // single 模式：配置区保持 hidden，不接管 dispatch 的派单与护栏流程。
  assert(code.includes("h.mode === 'single'"), 'heavy-modes does not special-case the single mode')
  assert(!/deepseek_code/.test(code), 'heavy-modes must not touch the deepseek_code dispatch flow')
})

check('init declares heavy-modes and mounts it', () => {
  const file = listing.modules.find((m) => m.name === '08-init.js')
  assert(file, 'missing js module 08-init.js')
  const code = fs.readFileSync(path.join(JS_DIR, file.name), 'utf8')
  assert(/'heavy-modes'/.test(code), 'init does not declare the heavy-modes dependency')
  assert(code.includes('initHeavyModes'), 'init never mounts the heavy-modes panel')
  assert(code.includes('renderHeavyModes'), 'init never refreshes the heavy-modes panel')
})

check('every split file stays under ' + MAX_MODULE_LINES + ' lines', () => {
  const all = [listing.shell, listing.styles, ...listing.modules]
  const tooBig = all.filter((f) => f.lines > MAX_MODULE_LINES)
  assert(tooBig.length === 0, 'oversized files: ' + tooBig.map((f) => f.name + '=' + f.lines).join(', '))
})

check('every split file stays strictly below ' + MAX_MODULE_LINES + ' lines', () => {
  const all = [listing.shell, listing.styles, ...listing.modules]
  const atLimit = all.filter((f) => f.lines >= MAX_MODULE_LINES)
  assert(atLimit.length === 0, 'files at/over the red line: ' + atLimit.map((f) => f.name + '=' + f.lines).join(', '))
})

check('no module contains a raw closing </script> tag', () => {
  for (const mod of listing.modules) {
    const code = fs.readFileSync(path.join(JS_DIR, mod.name), 'utf8')
    assert(!/<\/script/i.test(code), mod.name + ' contains </script>')
  }
})

check('all 01~08 JS modules use PanelModules.define(...)', () => {
  const re = /PanelModules\.define\s*\(\s*(['"])(.*?)\1\s*,\s*\[[^\]]*\]/
  for (const num of modules01to08) {
    const file = listing.modules.find((m) => m.name.startsWith(num + '-'))
    assert(file, 'missing js module starting with ' + num + '-')
    const code = fs.readFileSync(path.join(JS_DIR, file.name), 'utf8')
    assert(re.test(code), file.name + ' is not wrapped in PanelModules.define(...)')
  }
})

check('the 02b / 02c / 03b helper modules are declared through PanelModules.define(...)', () => {
  const re = /PanelModules\.define\s*\(\s*(['"])(.*?)\1\s*,\s*\[([^\]]*)\]/
  const expected = {
    '02b-usage-viz.js': { name: 'usage-viz', deps: ['state-bridge', 'dispatch'] },
    '02c-heavy-modes.js': { name: 'heavy-modes', deps: ['state-bridge', 'dispatch'] },
    '03b-checkin-feedback.js': { name: 'checkin-feedback', deps: ['state-bridge'] },
  }
  for (const [fileName, want] of Object.entries(expected)) {
    const file = listing.modules.find((m) => m.name === fileName)
    assert(file, 'missing js module ' + fileName)
    const code = fs.readFileSync(path.join(JS_DIR, fileName), 'utf8')
    const match = re.exec(code)
    assert(match, fileName + ' is not wrapped in PanelModules.define(...)')
    assert(match[2] === want.name, fileName + ' defines "' + match[2] + '", expected "' + want.name + '"')
    const deps = match[3].split(',').map((d) => d.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean)
    assert(JSON.stringify(deps) === JSON.stringify(want.deps), fileName + ' deps are ' + JSON.stringify(deps))
  }
})

check('accounts module wires the live probe and the inline feedback box', () => {
  const file = listing.modules.find((m) => m.name === '03-accounts.js')
  assert(file, 'missing js module 03-accounts.js')
  const code = fs.readFileSync(path.join(JS_DIR, file.name), 'utf8')
  for (const token of ['probeCheckinStatus', 'probe: true', 'checkinProbeBtn', 'checkinForce', 'normalizeCheckinStatus', 'feedback.begin', 'feedback.finish', 'feedback.fail']) {
    assert(code.includes(token), file.name + ' does not wire ' + token)
  }
  // The badge must read the backend's real per-channel map, not only the legacy spellings.
  assert(/sc\.routes/.test(code), file.name + ' does not read the backend `routes` field')
  // The summary must report all three counters, failures included.
  assert(code.includes('feedback.summaryText'), file.name + ' does not delegate the summary to checkin-feedback')
})

check('checkin-feedback parses the backend check-in fields', () => {
  const file = listing.modules.find((m) => m.name === '03b-checkin-feedback.js')
  assert(file, 'missing js module 03b-checkin-feedback.js')
  const code = fs.readFileSync(path.join(JS_DIR, file.name), 'utf8')
  for (const token of ['claimed', 'already', 'failed', 'routes', 'probeRoutes', 'accountName', 'rewardAmount', 'checkinFeedbackBox']) {
    assert(code.includes(token), file.name + ' does not handle ' + token)
  }
})

check('checkin-feedback does not repeat a channel error next to per-account rows', () => {
  const file = listing.modules.find((m) => m.name === '03b-checkin-feedback.js')
  assert(file, 'missing js module 03b-checkin-feedback.js')
  const code = fs.readFileSync(path.join(JS_DIR, file.name), 'utf8')
  // The header error must be gated on "no rows": rowList(entry) renders each row.error, so
  // printing entry.error / entry.lastError again in the header would duplicate the sentence.
  const header = /var\s+err\s*=\s*([^;]+);/.exec(code)
  assert(header, 'routeHtml has no header `err` assignment')
  assert(/rows\.length/.test(header[1]),
    'the header error is not gated on rows.length: ' + header[1])
  assert(/^\s*rows\.length\s*\?\s*''\s*:\s*\(entry\.error\s*\|\|\s*entry\.lastError/.test(header[1]),
    'the header error is not the rows-gated fallback: ' + header[1])
  // Static guard: the row renderer is the ONLY place that prints row.error.
  assert(/row\.error\s*\?/.test(code), 'rowsHtml does not render row.error')
  assert(/ckfb-err/.test(code), 'no error element is rendered at all')
})

check('manage-tools gives the check-in sweep and the live probe a 60s timeout', () => {
  const file = listing.modules.find((m) => m.name === '04-manage-tools.js')
  assert(file, 'missing js module 04-manage-tools.js')
  const code = fs.readFileSync(path.join(JS_DIR, file.name), 'utf8')
  assert(/isCheckinRun\s*\|\|\s*isLiveProbe\s*\?\s*60000/.test(code), 'check-in calls are not given a 60000ms timeout')
  assert(code.includes("p.action === 'checkin_run'"), 'checkin_run is not detected')
  assert(/p\.probe === true/.test(code), 'the probe flag is not detected')
  // A partially failed sweep still carries its counters: it must not be thrown away.
  assert(code.includes('isCheckinPayload'), 'check-in payloads with ok:false are not preserved')
})

check('usage-viz renders the model performance profile and KPI sub-metrics', () => {
  const file = listing.modules.find((m) => m.name === '02b-usage-viz.js')
  assert(file, 'missing js module 02b-usage-viz.js')
  const code = fs.readFileSync(path.join(JS_DIR, file.name), 'utf8')
  for (const token of ['modelPerfBody', 'modelPerfHint', 'byModel', 'byRoute', 'state.history', 'vizKpiSpentSub', 'vizKpiAccountsSub']) {
    assert(code.includes(token), file.name + ' does not render ' + token)
  }
})

check('init declares usage-viz and binds the check-in probe button', () => {
  const file = listing.modules.find((m) => m.name === '08-init.js')
  assert(file, 'missing js module 08-init.js')
  const code = fs.readFileSync(path.join(JS_DIR, file.name), 'utf8')
  assert(/'usage-viz'/.test(code), 'init does not declare the usage-viz dependency')
  assert(code.includes('checkinProbeBtn'), 'init does not bind #checkinProbeBtn')
  assert(code.includes('renderUsageViz'), 'init never refreshes the usage visualization')
})

check('assembled HTML carries the preset-management DOM ids inside #orchBody', () => {
  const missing = ORCH_PRESET_IDS.filter((id) => !html.includes('id="' + id + '"'))
  assert(missing.length === 0, 'missing preset ids: ' + missing.join(', '))
  // 内联新建表单默认折叠；按钮按当前状态由 07b-orch-presets.js 显隐。
  assert(/<div[^>]*id="orchPresetForm"[^>]*\shidden/.test(html), '#orchPresetForm must default to hidden')
  assert(/<button[^>]*id="orchPresetSaveBtn"[^>]*\shidden/.test(html), '#orchPresetSaveBtn must default to hidden')
  assert(/<button[^>]*id="orchPresetResetBtn"[^>]*\shidden/.test(html), '#orchPresetResetBtn must default to hidden')
  assert(/<button[^>]*id="orchPresetNewBtn"[^>]*>/.test(html), '#orchPresetNewBtn must be a <button> element')
  // 整个预设管理区必须落在 #orchBody 之内（明细折叠时不外泄）。
  const bodyAt = html.indexOf('id="orchBody"')
  const endAt = html.indexOf('class="card composer-card"')
  assert(bodyAt >= 0 && endAt > bodyAt, '#orchBody is not delimited by the composer card')
  const body = html.slice(bodyAt, endAt)
  const outside = ORCH_PRESET_IDS.filter((id) => !body.includes('id="' + id + '"'))
  assert(outside.length === 0, 'preset controls outside #orchBody: ' + outside.join(', '))
  // 样式必须复用现有编排样式族（窄屏 / 深浅色主题都靠 CSS 变量）。
  const styles = fs.readFileSync(path.join(PANEL_DIR, 'styles.css'), 'utf8')
  assert(/\.orch-preset-bar\s*\{/.test(styles), 'styles.css is missing .orch-preset-bar')
  assert(/\.orch-preset-form\s*\{/.test(styles), 'styles.css is missing .orch-preset-form')
})

check('orch-presets module is registered and mounted by init', () => {
  const file = listing.modules.find((m) => m.name === '07b-orch-presets.js')
  assert(file, 'missing js module 07b-orch-presets.js')
  const code = fs.readFileSync(path.join(JS_DIR, file.name), 'utf8')
  const re = /PanelModules\.define\s*\(\s*(['"])(.*?)\1\s*,\s*\[([^\]]*)\]/
  const match = re.exec(code)
  assert(match, file.name + ' is not wrapped in PanelModules.define(...)')
  assert(match[2] === 'orch-presets', file.name + ' defines "' + match[2] + '", expected "orch-presets"')
  const deps = match[3].split(',').map((d) => d.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean)
  assert(
    JSON.stringify(deps) === JSON.stringify(['state-bridge', 'connectors-orchestration']),
    file.name + ' deps are ' + JSON.stringify(deps)
  )
  for (const token of [
    'save_preset',
    'delete_preset',
    'applyPreset: true',
    'presetName',
    'presetDesc',
    'lastPresetId',
    'overridesBuiltin',
    'applyOrchPayload',
    'renderOrchestration',
    'orchPresetSaveBtn',
    'orchPresetNewBtn',
    'orchPresetResetBtn',
    'orchPresetForm',
    'orchPresetNameInput',
    'orchPresetDescInput',
    'orchPresetConfirmBtn',
    'orchPresetCancelBtn',
  ]) {
    assert(code.includes(token), file.name + ' does not wire ' + token)
  }
  // 07-connectors-orchestration.js 已接近 900 行红线：预设 CRUD 不允许回流到那里。
  const orch07 = fs.readFileSync(path.join(JS_DIR, '07-connectors-orchestration.js'), 'utf8')
  assert(!orch07.includes('save_preset'), '07-connectors-orchestration.js must not own the preset CRUD')
  assert(!orch07.includes('delete_preset'), '07-connectors-orchestration.js must not own the preset CRUD')

  const init = listing.modules.find((m) => m.name === '08-init.js')
  assert(init, 'missing js module 08-init.js')
  const initCode = fs.readFileSync(path.join(JS_DIR, init.name), 'utf8')
  assert(/'orch-presets'/.test(initCode), 'init does not declare the orch-presets dependency')
  assert(initCode.includes('initOrchPresets'), 'init never mounts the preset-management bar')
})

check('topbar exposes the restart button and init wires it', () => {
  assert(html.includes('id="topRestartBtn"'), 'assembled HTML is missing #topRestartBtn')
  const btn = /<button[^>]*id="topRestartBtn"[^>]*>/.exec(html)
  assert(btn, '#topRestartBtn is not a <button> element')
  assert(btn[0].includes('btn btn--ghost btn--icon'), '#topRestartBtn must reuse the topbar icon button classes')
  assert(/title="重启侧边栏并重连"/.test(btn[0]), '#topRestartBtn is missing the title attribute')
  assert(/aria-label="重启侧边栏并重连"/.test(btn[0]), '#topRestartBtn is missing the aria-label attribute')
  const after = html.indexOf('id="topRefreshBtn"')
  const at = html.indexOf('id="topRestartBtn"')
  assert(after >= 0 && at > after, '#topRestartBtn must sit next to #topRefreshBtn')

  const file = listing.modules.find((m) => m.name === '08-init.js')
  assert(file, 'missing js module 08-init.js')
  const code = fs.readFileSync(path.join(JS_DIR, file.name), 'utf8')
  assert(code.includes("$('topRestartBtn').addEventListener('click'"), 'init does not bind #topRestartBtn')
  // 软重启：MCP Apps 侧边栏运行在宿主管理的 srcdoc / 沙箱 iframe 中，整页 reload 会让 iframe
  // 失联白屏，所以重启只做原位重连刷新，任何地方都不得再调用 window.location.reload()。
  assert(code.includes('restartPanel'), 'init does not implement restartPanel()')
  assert(/async function restartPanel\s*\(/.test(code), 'restartPanel is not an async function')
  assert(!code.includes('window.location.reload('), 'init must not call window.location.reload(')
  for (const token of [
    'clearLoginOAuthPolling()',
    'clearQwenworkOAuthPolling()',
    'loadSavedState()',
    'refreshModels()',
    "switchTab('dispatch')",
  ]) {
    assert(code.includes(token), 'init restart handler does not call ' + token)
  }
})

check('inspectPanelModules reports a valid dependency graph', () => {
  const info = inspectPanelModules({ panelDir: PANEL_DIR })
  assert(info.ok === true, 'inspectPanelModules ok !== true')
  assert(Array.isArray(info.missingDeps) && info.missingDeps.length === 0, 'missingDeps: ' + JSON.stringify(info.missingDeps))
  assert(Array.isArray(info.cycles) && info.cycles.length === 0, 'cycles: ' + JSON.stringify(info.cycles))
  assert(info.modules.length >= 8, 'expected at least 8 defined modules, got ' + info.modules.length)
  const names = info.modules.map((m) => m.name)
  assert(new Set(names).size === names.length, 'duplicate module names: ' + names.join(', '))
  assert(info.modules.every((m) => m.file && m.name && Array.isArray(m.deps) && Number.isInteger(m.lines)), 'malformed module report')
})

check('00-module-registry.js injects only declared deps and rejects cycles', () => {
  const registry = fs.readFileSync(REGISTRY_FILE, 'utf8')
  // Minimal sandbox: the registry only needs `window`/`globalThis` to publish its API.
  const sandbox = {}
  const factory = new Function('window', 'globalThis', registry + '\nreturn globalThis.PanelModules;')
  const PM = factory(sandbox, sandbox)
  assert(PM && typeof PM.define === 'function' && typeof PM.boot === 'function', 'PanelModules API not published')

  // Dependency injection: a module only receives its declared deps via ctx.
  PM.define('dep-a', [], () => ({ value: 1 }))
  PM.define('consumer', ['dep-a'], (ctx) => {
    assert(Object.keys(ctx).join(',') === 'dep-a', 'ctx leaked undeclared deps: ' + Object.keys(ctx).join(','))
    assert(ctx['dep-a'] && ctx['dep-a'].value === 1, 'declared dep was not injected')
    return { ok: true }
  })
  const exportedNames = PM.boot()
  assert(exportedNames['dep-a'] && exportedNames['dep-a'].value === 1, 'dep-a exports missing after boot')
  assert(exportedNames.consumer && exportedNames.consumer.ok === true, 'consumer exports missing after boot')
  assert(PM.isBooted() === true, 'registry did not mark itself booted')

  // A fresh sandbox must report a circular dependency as an error.
  const sandbox2 = {}
  const PM2 = new Function('window', 'globalThis', registry + '\nreturn globalThis.PanelModules;')(sandbox2, sandbox2)
  PM2.define('a', ['b'], () => ({}))
  PM2.define('b', ['a'], () => ({}))
  let cycleError = null
  try {
    PM2.boot()
  } catch (err) {
    cycleError = err
  }
  assert(cycleError && /circular dependency/i.test(cycleError.message), 'expected a circular dependency error, got: ' + (cycleError && cycleError.message))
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
