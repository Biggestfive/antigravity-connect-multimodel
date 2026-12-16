// Zero-build module registry for the panel app script.
//
// Every `js/NN-*.js` file is concatenated into ONE inlined script block, so the
// whole app still ships as a single inlined document (MCP Apps requirement). Before this
// registry the files shared one lexical scope and called each other through undeclared
// top-level functions. Now each file declares its dependencies explicitly:
//
//   PanelModules.define('name', ['dep-a', 'dep-b'], function (ctx) {
//     'use strict';
//     var a = ctx['dep-a'];
//     ...
//     return { /* explicit exports */ };
//   });
//
// `boot()` resolves the dependency graph (declaration order + topological order), rejects
// missing and circular dependencies, then instantiates each factory with a `ctx` object that
// only exposes the *declared* dependencies. Nothing else leaks between modules.
(function () {
  'use strict';

  var defs = [];
  var byName = Object.create(null);
  var exportsByName = Object.create(null);
  var booted = false;

  function fail(msg) { throw new Error('[PanelModules] ' + msg); }

  function define(name, deps, factory) {
    if (typeof name !== 'string' || !name) fail('define() requires a module name');
    if (byName[name]) fail('duplicate module: ' + name);
    if (!Array.isArray(deps)) fail('module ' + name + ' must declare a deps array');
    if (typeof factory !== 'function') fail('module ' + name + ' must declare a factory function');
    byName[name] = { name: name, deps: deps.slice(), factory: factory, exports: null };
    defs.push(byName[name]);
    return api;
  }

  function resolveOrder() {
    var order = [];
    var mark = Object.create(null); // 1 = visiting, 2 = resolved
    function visit(name, trail) {
      var def = byName[name];
      if (!def) fail('missing dependency "' + name + '"' + (trail.length ? ' required by ' + trail.join(' -> ') : ''));
      if (mark[name] === 2) return;
      if (mark[name] === 1) fail('circular dependency: ' + trail.concat(name).join(' -> '));
      mark[name] = 1;
      for (var i = 0; i < def.deps.length; i++) visit(def.deps[i], trail.concat(name));
      mark[name] = 2;
      order.push(def);
    }
    for (var i = 0; i < defs.length; i++) visit(defs[i].name, []);
    return order;
  }

  function boot() {
    if (booted) return exportsByName;
    var order = resolveOrder();
    for (var i = 0; i < order.length; i++) {
      var def = order[i];
      var ctx = Object.create(null);
      for (var j = 0; j < def.deps.length; j++) ctx[def.deps[j]] = exportsByName[def.deps[j]];
      var out = def.factory(ctx);
      if (!out || typeof out !== 'object') fail('module ' + def.name + ' must return an exports object');
      def.exports = out;
      exportsByName[def.name] = out;
    }
    booted = true;
    return exportsByName;
  }

  var api = {
    define: define,
    boot: boot,
    get: function (name) { return exportsByName[name]; },
    names: function () { return defs.map(function (d) { return d.name; }); },
    order: function () { return resolveOrder().map(function (d) { return d.name; }); },
    isBooted: function () { return booted; },
  };

  var root = typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : null);
  if (root) root.PanelModules = api;
})();
