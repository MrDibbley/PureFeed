/*
 * PureFeed feed filter (assets/filter.js)
 * =============================================
 *
 * Injected into every m.facebook.com page by FilterInjector.kt. It hides feed
 * posts (and a few page elements) that match the rules the user has enabled.
 *
 * HOW IT FITS TOGETHER
 *
 *   Kotlin ──configure({ rules, settings })──▶ this file
 *     rules    = the contents of rules.json (WHAT to look for: selectors, label text)
 *     settings = the user's choices (WHICH rules are on, keywords, muted names, debug)
 *
 *   this file ──PureFeedBridge.onCounts(json)──▶ Kotlin   (hidden-post counter)
 *   this file ──PureFeedBridge.onDomChunk(...)──▶ Kotlin  ("Dump DOM" debug action)
 *   this file ──PureFeedBridge.onFeedsOpened()──▶ Kotlin   (so Back can skip the menu)
 *   this file ──PureFeedBridge.onSaveStarted()──▶ Kotlin   ("Saving photo…" as soon as Save is tapped)
 *
 * It also has one job that isn't filtering: "Start on Feeds" (see openFeeds() below),
 * which switches the ranked home feed to Facebook's chronological Feeds screen.
 *
 * WHERE TO EDIT WHEN FACEBOOK CHANGES THINGS
 *
 *   1. A label or selector changed (most common): edit rules.json, not this file.
 *      Push it to the remote rules URL and the app picks it up without a rebuild.
 *   2. A new KIND of signal is needed (e.g. "a unit containing an element with
 *      attribute X"): add a matcher type in compileMatchers() below and use it
 *      from rules.json.
 *   3. The overall page structure changed (feed units are no longer
 *      [data-tracking-duration-id] children of a vscroller): update "units" in
 *      rules.json; if that's not enough, look at findUnit()/allUnits().
 *
 * HOW HIDING WORKS
 *
 *   A matched element gets data-fbm-match="<ruleId>" and data-fbm-label="<label>".
 *   One injected stylesheet does the rest:
 *     normal mode → [data-fbm-match] { display: none }
 *     debug mode  → coloured outline plus a corner tag naming the rule
 *   Facebook rewrites inline styles when it re-renders, which would wipe out an
 *   inline display:none. A stylesheet rule keyed on our own attribute survives that.
 *
 * Facebook's mobile markup is documented in docs/selectors.md.
 */
(function () {
  'use strict';

  // The feed only lives in the top frame; skip ad/tracking iframes.
  if (window.top !== window) return;
  // Kotlin may inject this file more than once per page (document-start script plus
  // a re-injection on SPA navigation). Only the first copy installs itself.
  if (window.__fbm) return;

  var VERSION = 1;
  var ATTR_MATCH = 'data-fbm-match';   // id of the rule that matched, e.g. "sponsored"
  var ATTR_LABEL = 'data-fbm-label';   // human label shown in debug mode
  var ATTR_DEBUG = 'data-fbm-debug';   // set on <html> while debug mode is on
  var ATTR_SWITCHING = 'data-fbm-switching'; // set on <html> while openFeeds() runs
  var ATTR_FRAME = 'data-fbm-frame';     // set on <html> while the native frame is on
  var ATTR_CHROME = 'data-fbm-chrome';   // Facebook navigation the native frame replaces
  var ATTR_UNPAD = 'data-fbm-unpad';     // container padded for a header the frame hides
  var BRIDGE = 'PureFeedBridge';      // name of the @JavascriptInterface (FilterBridge.kt)

  var configJson = null;   // last configure() argument, to skip identical re-configures
  var compiled = null;     // config turned into ready-to-run tests; see compile()
  var observer = null;
  var fixedScanTimer = 0;
  var countTimer = 0;
  var lastCountsJson = '';
  var feedsAttempted = false;   // openFeeds() runs at most once per page load

  // Cost counters, read with __fbm.stats() (chrome://inspect, soak tests). Cheap enough
  // to leave on: two performance.now() calls per mutation batch.
  var stats = { batches: 0, unitsTested: 0, totalMs: 0, maxBatchMs: 0, rescans: 0, rescanMs: 0 };

  // -------------------------------------------------------------------------
  // Text helpers
  // -------------------------------------------------------------------------

  /**
   * Normalises visible text for comparison: strips Facebook's icon-font glyphs
   * (Private Use Area characters, see rules.json "text.strip"), collapses
   * whitespace and lower-cases. "Ad" followed by two icon glyphs → "ad".
   */
  function clean(s) {
    return s.replace(compiled.strip, '').replace(/\s+/g, ' ').trim().toLowerCase();
  }

  function escapeRegExp(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  // -------------------------------------------------------------------------
  // Compiling the config into tests
  // -------------------------------------------------------------------------

  /**
   * Turns a rules.json "match" object into a test function over unit facts.
   * A rule matches if ANY of its matchers match.
   *
   * Matcher types (all case-insensitive, after clean()):
   *   headerText:    ["Ad", …]  one of the unit's first few TextAreas, or one PART of
   *                             one, equals one of these. Parts are the pieces between
   *                             icon glyphs: "Sponsored<glyph>Paid for by X" has the
   *                             parts "sponsored" and "paid for by x".
   *   headerPattern: "regex"    one of those header texts or parts matches this regex
   *   anyText:       ["…"]      any TextArea in the unit equals one of these
   *   selector:      "css"      the unit contains an element matching this selector
   */
  function compileMatchers(match) {
    var tests = [];
    if (match.headerText) {
      var header = match.headerText.map(function (t) { return t.toLowerCase(); });
      tests.push(function (f) { return f.headerParts.some(function (t) { return header.indexOf(t) >= 0; }); });
    }
    if (match.headerPattern) {
      var re = new RegExp(match.headerPattern, 'i');
      tests.push(function (f) { return f.headerParts.some(function (t) { return re.test(t); }); });
    }
    if (match.anyText) {
      var any = match.anyText.map(function (t) { return t.toLowerCase(); });
      tests.push(function (f) { return f.allTexts().some(function (t) { return any.indexOf(t) >= 0; }); });
    }
    if (match.selector) {
      var sel = match.selector;
      tests.push(function (f) { return f.unit.querySelector(sel) !== null; });
    }
    return function (facts) {
      for (var i = 0; i < tests.length; i++) if (tests[i](facts)) return true;
      return false;
    };
  }

  /**
   * Keyword filter: whole-word / whole-phrase, case-insensitive, anywhere in the
   * unit's visible text. "cat" matches "Cat videos" but not "category".
   * Note: Facebook truncates long posts ("… See more"); words past the cut are
   * not in the DOM and can't be matched.
   */
  function compileKeywords(keywords) {
    var parts = keywords
      .map(function (k) { return k.trim().toLowerCase(); })
      .filter(function (k) { return k.length > 0; })
      .map(escapeRegExp);
    if (!parts.length) return null;
    // Unicode-aware word boundaries: not preceded/followed by a letter or digit.
    var re = new RegExp('(?<![\\p{L}\\p{N}])(?:' + parts.join('|') + ')(?![\\p{L}\\p{N}])', 'iu');
    return function (f) { return re.test(f.fullText()); };
  }

  /** Mute by name: the author/page name is one of the first header texts. */
  function compileMuted(names, textsToCheck) {
    var list = names
      .map(function (n) { return n.trim().toLowerCase(); })
      .filter(function (n) { return n.length > 0; });
    if (!list.length) return null;
    return function (f) {
      return f.header.slice(0, textsToCheck).some(function (t) { return list.indexOf(t) >= 0; });
    };
  }

  /**
   * Builds everything the scanner needs from { rules, settings }.
   * Rules the user hasn't enabled are left out entirely.
   */
  function compile(cfg) {
    var rules = cfg.rules;
    var settings = cfg.settings;
    var enabled = settings.enabled || {};
    var c = {
      strip: new RegExp(rules.text.strip, 'gu'),
      unitSelector: rules.units.selector,
      parentSelector: rules.units.parentSelector,
      textSelector: rules.text.selector,
      headerLimit: rules.text.headerTextLimit || 5,
      unitRules: [],    // tested against each feed unit, in order; first match wins
      sectionRules: [], // tested against feed-list children that AREN'T posts (e.g. the Stories tray)
      blockRules: [],   // a box found by its heading, inside a larger block (see scanBlocks)
      fixedRules: [],   // page-level: hide the position:fixed container around some text
      colors: {},       // rule id → colour, for debug outlines
      debug: !!settings.debug,
      customCss: settings.customCss || '',
      // Layout corrections for Facebook's own glitches, from rules.json "cssFixes"
      // (a list of {why, css}); fixable remotely like any other rule.
      cssFixes: (rules.cssFixes || []).map(function (f) { return '/* ' + String(f.why || '').replace(/\*\//g, '') + ' */\n' + f.css; }).join('\n'),
      noAutoplay: !!settings.noAutoplay,
      videoBox: (rules.video && rules.video.containerSelector) || '[data-mcomponent="MVideo"]',
      feeds: rules.feeds || null,
      preload: rules.preload || null,
      photoSave: rules.photoSave || { buttonSelector: '[aria-label="Save"]', pathPattern: '^/photo', timeoutMs: 30000 },
      startOnFeeds: !!settings.startOnFeeds,
      nativeFrame: !!settings.nativeFrame,
      nav: rules.nav || null,
      feedsFilter: settings.feedsFilter || 'all'
    };

    Object.keys(rules.rules).forEach(function (id) {
      var rule = rules.rules[id];
      c.colors[id] = rule.color;
      // "enabledWith": switched on by another rule's setting (e.g. Related groups under
      // posts follows Group suggestions), so new rules don't need a new app switch.
      if (!enabled[id] && !(rule.enabledWith && enabled[rule.enabledWith])) return;
      if (rule.kind === 'fixed') {
        c.fixedRules.push({
          id: id,
          label: rule.label,
          texts: (rule.match.anyText || []).map(function (t) { return t.toLowerCase(); }),
          maxDepth: rule.maxAncestorDepth || 10
        });
      } else if (rule.kind === 'block') {
        c.blockRules.push({
          id: id,
          label: rule.label,
          headings: (rule.match.blockHeading || []).map(function (t) { return t.toLowerCase(); }),
          maxDepth: rule.maxAncestorDepth || 8
        });
      } else if (rule.kind === 'section') {
        c.sectionRules.push({ id: id, label: rule.label, test: compileMatchers(rule.match) });
      } else {
        c.unitRules.push({ id: id, label: rule.label, test: compileMatchers(rule.match) });
      }
    });

    var user = rules.userRules || {};
    if (user.muted) {
      c.colors.muted = user.muted.color;
      var mutedTest = enabled.muted && compileMuted(settings.muted || [], user.muted.headerTextsToCheck || 2);
      if (mutedTest) c.unitRules.unshift({ id: 'muted', label: user.muted.label, test: mutedTest });
    }
    if (user.keywords) {
      c.colors.keywords = user.keywords.color;
      var keywordTest = enabled.keywords && compileKeywords(settings.keywords || []);
      if (keywordTest) c.unitRules.push({ id: 'keywords', label: user.keywords.label, test: keywordTest });
    }
    return c;
  }

  // -------------------------------------------------------------------------
  // Styles
  // -------------------------------------------------------------------------

  function styleElement(id) {
    var el = document.getElementById(id);
    if (!el) {
      el = document.createElement('style');
      el.id = id;
    }
    // At document start <head> may not exist yet; <html> always does. Re-attach if
    // Facebook's navigation threw our element away.
    if (!el.isConnected) (document.head || document.documentElement).appendChild(el);
    return el;
  }

  function applyStyles() {
    var css = [
      // Normal mode: matched things are gone.
      'html:not([' + ATTR_DEBUG + ']) [' + ATTR_MATCH + '] { display: none !important; }',
      preloadCss(),
      // Debug mode: outline plus a tag in the top-right corner naming the rule.
      'html[' + ATTR_DEBUG + '] [' + ATTR_MATCH + '] { outline: 3px solid #888 !important; outline-offset: -3px; }',
      'html[' + ATTR_DEBUG + '] [' + ATTR_MATCH + ']::before {' +
        ' content: attr(' + ATTR_LABEL + '); position: absolute; top: 0; right: 0; z-index: 2147483647;' +
        ' background: #888; color: #fff; font: 600 11px/18px sans-serif; padding: 0 6px;' +
        ' border-bottom-left-radius: 6px; pointer-events: none; }',
      // Native frame: Facebook's own header, tab bar and Feeds header are replaced.
      'html[' + ATTR_FRAME + '] [' + ATTR_CHROME + '] { display: none !important; }',
      'html[' + ATTR_FRAME + '] [' + ATTR_UNPAD + '] { padding-top: 0 !important; }',
      // Short pages (alerts, menu) leave the canvas showing below them; paint it in
      // PureFeed's ground colour (ui/theme/Theme.kt) instead of the browser's grey.
      'html[' + ATTR_FRAME + '] { background: #F2F5F4 !important; }',
      '@media (prefers-color-scheme: dark) { html[' + ATTR_FRAME + '] { background: #0E1416 !important; } }',
      // While openFeeds() switches screens, cover the page with an "Opening Feeds…"
      // message (rather than a blank screen) so the ranked feed and the menu don't
      // flash past. pointer-events: none, so it can never trap the user.
      'html[' + ATTR_SWITCHING + ']::after { content: "Opening Feeds\u2026"; position: fixed; inset: 0;' +
        ' z-index: 2147483647; display: flex; align-items: center; justify-content: center;' +
        ' background: #fff; color: #65676b; font: 500 16px/1.4 sans-serif; pointer-events: none; }',
      '@media (prefers-color-scheme: dark) { html[' + ATTR_SWITCHING + ']::after { background: #18191a; color: #b0b3b8; } }'
    ];
    Object.keys(compiled.colors).forEach(function (id) {
      var color = compiled.colors[id];
      var sel = 'html[' + ATTR_DEBUG + '] [' + ATTR_MATCH + '="' + id + '"]';
      css.push(sel + ' { outline-color: ' + color + ' !important; }');
      css.push(sel + '::before { background: ' + color + '; }');
    });
    styleElement('fbm-style').textContent = css.join('\n');
    styleElement('fbm-fixes').textContent = compiled.cssFixes;
    styleElement('fbm-custom').textContent = compiled.customCss;

    if (compiled.nativeFrame) document.documentElement.setAttribute(ATTR_FRAME, '');
    else document.documentElement.removeAttribute(ATTR_FRAME);
    if (compiled.debug) document.documentElement.setAttribute(ATTR_DEBUG, '');
    else document.documentElement.removeAttribute(ATTR_DEBUG);
  }

  // -------------------------------------------------------------------------
  // Finding and testing feed units
  // -------------------------------------------------------------------------

  /** True if el is a feed unit: matches the unit selector AND sits directly in a vscroller. */
  function isUnit(el) {
    return el.matches(compiled.unitSelector) &&
      el.parentElement !== null && el.parentElement.matches(compiled.parentSelector);
  }

  /** The feed unit containing el (or el itself), or null. */
  function findUnit(el) {
    var cur = el.closest(compiled.unitSelector);
    while (cur && !isUnit(cur)) cur = cur.parentElement && cur.parentElement.closest(compiled.unitSelector);
    return cur;
  }

  function allUnits(root) {
    return Array.prototype.filter.call(
      root.querySelectorAll(compiled.parentSelector + ' > ' + compiled.unitSelector), isUnit);
  }

  /**
   * Facts about a unit that rules test against. The header is computed eagerly
   * (every rule needs it); the full text is computed only if a rule asks.
   *
   *   header      the first few TextAreas, cleaned: ["acme ltd", "sponsoredpaid for by acme ltd", …]
   *   headerParts header plus each TextArea split at its icon glyphs:
   *               […, "sponsored", "paid for by acme ltd", …]
   *               Facebook separates label pieces with glyphs, and clean() deleting
   *               them would glue "Sponsored" onto the next piece.
   */
  function unitFacts(unit) {
    var textEls = unit.querySelectorAll(compiled.textSelector);
    var header = [];
    var headerParts = [];
    for (var i = 0; i < textEls.length && header.length < compiled.headerLimit; i++) {
      var raw = textEls[i].textContent;
      var t = clean(raw);
      if (!t) continue;   // icon-only TextAreas clean to "" and don't use up a slot
      header.push(t);
      headerParts.push(t);
      var parts = raw.split(compiled.strip);
      if (parts.length > 1) {
        parts.forEach(function (p) {
          p = clean(p);
          if (p && p !== t) headerParts.push(p);
        });
      }
    }
    var all = null, full = null;
    return {
      unit: unit,
      header: header,
      headerParts: headerParts,
      allTexts: function () {
        if (!all) all = Array.prototype.map.call(textEls, function (e) { return clean(e.textContent); });
        return all;
      },
      fullText: function () {
        if (full === null) full = clean(unit.textContent);
        return full;
      }
    };
  }

  function mark(el, rule) {
    el.setAttribute(ATTR_MATCH, rule.id);
    el.setAttribute(ATTR_LABEL, rule.label);
  }

  /**
   * Tests one unit against the enabled rules. Once matched, a unit stays hidden
   * until the config changes. Units that don't match yet are re-tested whenever
   * their content changes, because Facebook often inserts an empty shell first
   * and fills in the header a moment later.
   */
  function testUnit(unit) {
    if (unit.hasAttribute(ATTR_MATCH)) return;
    var facts = unitFacts(unit);
    if (!facts.header.length) return;   // not filled in yet; the observer will bring us back
    for (var i = 0; i < compiled.unitRules.length; i++) {
      var rule = compiled.unitRules[i];
      if (rule.test(facts)) {
        mark(unit, rule);
        return;
      }
    }
  }

  // -------------------------------------------------------------------------
  // Section rules: non-post strips in the feed list, e.g. the Stories tray
  // -------------------------------------------------------------------------

  /**
   * The direct child of a feed list (vscroller) that contains el, if that child
   * is NOT a post. Posts are handled by the unit rules above.
   */
  function sectionOf(el) {
    while (el && el.parentElement && !el.parentElement.matches(compiled.parentSelector)) el = el.parentElement;
    if (!el || !el.parentElement || el.matches(compiled.unitSelector)) return null;
    return el;
  }

  /** Same idea as testUnit(), using rules.json rules with "kind": "section". */
  function testSection(section) {
    if (section.hasAttribute(ATTR_MATCH)) return;
    var facts = unitFacts(section);
    if (!facts.header.length) return;
    for (var i = 0; i < compiled.sectionRules.length; i++) {
      if (compiled.sectionRules[i].test(facts)) {
        mark(section, compiled.sectionRules[i]);
        return;
      }
    }
  }

  function allSections() {
    var out = [];
    document.querySelectorAll(compiled.parentSelector).forEach(function (list) {
      Array.prototype.forEach.call(list.children, function (child) {
        if (!child.matches(compiled.unitSelector)) out.push(child);
      });
    });
    return out;
  }

  // -------------------------------------------------------------------------
  // Page-level ("fixed") rules, e.g. the "Open app" bar
  // -------------------------------------------------------------------------

  /**
   * For each fixed rule: find TextAreas whose text is one of the rule's strings,
   * walk up to the nearest position:fixed ancestor, and hide that. Uses
   * getComputedStyle, so it runs debounced rather than on every mutation.
   */
  /**
   * Block rules: hide a box identified by its heading (e.g. "Related groups" under a
   * post) without hiding what shares its feed-list block (the post's comments). From the
   * heading, walk up while the heading is still the container's first text; the last
   * such container is the box. Stops at the feed list. Rules use match.blockHeading, a
   * key older app versions don't know, so for them the rule never matches.
   */
  function firstText(el) {
    var els = el.querySelectorAll(compiled.textSelector);
    for (var i = 0; i < els.length; i++) {
      var t = clean(els[i].textContent);
      if (t) return t;
    }
    return '';
  }

  function scanBlocks() {
    if (!compiled.blockRules.length) return;
    var textEls = document.querySelectorAll(compiled.textSelector);
    compiled.blockRules.forEach(function (rule) {
      for (var i = 0; i < textEls.length; i++) {
        var heading = clean(textEls[i].textContent);
        if (rule.headings.indexOf(heading) < 0) continue;
        var box = textEls[i];
        for (var d = 0; d < rule.maxDepth; d++) {
          var parent = box.parentElement;
          if (!parent || parent.matches(compiled.parentSelector) || firstText(parent) !== heading) break;
          box = parent;
        }
        if (box !== textEls[i] && !box.closest('[' + ATTR_MATCH + ']')) mark(box, rule);
      }
    });
  }

  function scanFixed() {
    scanBlocks();
    markChrome();
    reportNav();
    if (!compiled.fixedRules.length) return;
    var textEls = document.querySelectorAll(compiled.textSelector);
    compiled.fixedRules.forEach(function (rule) {
      for (var i = 0; i < textEls.length; i++) {
        var t = clean(textEls[i].textContent);
        if (rule.texts.indexOf(t) < 0) continue;
        var el = textEls[i];
        for (var d = 0; el && el !== document.body && d < rule.maxDepth; d++, el = el.parentElement) {
          if (getComputedStyle(el).position === 'fixed') {
            if (!el.hasAttribute(ATTR_MATCH)) mark(el, rule);
            break;
          }
        }
      }
    });
    scheduleCounts();
  }

  /**
   * Runs scanFixed (fixed-element rules, native-frame chrome and nav report) at most
   * every 250 ms. A throttle, not a debounce: while Facebook renders, mutations never
   * stop, and a debounce kept postponing the scan until the home screen's tab bar (the
   * only place unread counts appear) had already been replaced by Feeds.
   */
  function scheduleFixedScan() {
    if (fixedScanTimer) return;
    fixedScanTimer = setTimeout(function () {
      fixedScanTimer = 0;
      scanFixed();
    }, 250);
  }

  // -------------------------------------------------------------------------
  // Counting (hidden-post counter in the app)
  // -------------------------------------------------------------------------

  /** Counts what is currently marked on the page, per rule, and tells Kotlin if it changed. */
  function reportCounts() {
    var counts = {};
    document.querySelectorAll('[' + ATTR_MATCH + ']').forEach(function (el) {
      var id = el.getAttribute(ATTR_MATCH);
      counts[id] = (counts[id] || 0) + 1;
    });
    var json = JSON.stringify(counts);
    if (json === lastCountsJson) return;
    lastCountsJson = json;
    var bridge = window[BRIDGE];
    if (bridge && bridge.onCounts) bridge.onCounts(json);
  }

  function scheduleCounts() {
    clearTimeout(countTimer);
    countTimer = setTimeout(reportCounts, 400);
  }

  // -------------------------------------------------------------------------
  // Scanning and observing
  // -------------------------------------------------------------------------

  /** Clears every mark and re-tests the whole page (used when the config changes). */
  function rescanAll(clearMarks) {
    var started = performance.now();
    if (clearMarks) {
      document.querySelectorAll('[' + ATTR_MATCH + ']').forEach(function (el) {
        el.removeAttribute(ATTR_MATCH);
        el.removeAttribute(ATTR_LABEL);
      });
    }
    allUnits(document).forEach(testUnit);
    if (compiled.sectionRules.length) allSections().forEach(testSection);
    scheduleFixedScan();
    scheduleCounts();
    stats.rescans++;
    stats.rescanMs += performance.now() - started;
  }

  /**
   * MutationObserver callbacks run before the browser paints, so units are
   * hidden in the same frame they appear and ads don't flash on screen.
   * Each batch is reduced to the set of affected units, each tested once.
   */
  function onMutations(records) {
    var started = performance.now();
    var touched = new Set();
    var sections = new Set();
    var checkSections = compiled.sectionRules.length > 0;
    for (var i = 0; i < records.length; i++) {
      var rec = records[i];
      var target = rec.target.nodeType === 1 ? rec.target : rec.target.parentElement;
      if (!target) continue;
      var unit = findUnit(target);
      if (unit) touched.add(unit);
      else if (checkSections) {
        var section = sectionOf(target);
        if (section) sections.add(section);
        for (var k = 0; k < rec.addedNodes.length; k++) {
          var added = rec.addedNodes[k];
          if (added.nodeType === 1 && (section = sectionOf(added))) sections.add(section);
        }
      }
      for (var j = 0; j < rec.addedNodes.length; j++) {
        var node = rec.addedNodes[j];
        if (node.nodeType !== 1) continue;
        if (isUnit(node)) touched.add(node);
        else if (node.querySelector && node.querySelector(compiled.unitSelector)) {
          allUnits(node).forEach(function (u) { touched.add(u); });
        }
      }
    }
    touched.forEach(testUnit);
    sections.forEach(testSection);
    scheduleFixedScan();
    scheduleCounts();
    var ms = performance.now() - started;
    stats.batches++;
    stats.unitsTested += touched.size;
    stats.totalMs += ms;
    if (ms > stats.maxBatchMs) stats.maxBatchMs = ms;
  }

  function startObserving() {
    if (observer) return;
    observer = new MutationObserver(onMutations);
    // Observe the whole document: at document start <body> doesn't exist yet, and
    // SPA navigations replace large parts of the tree.
    observer.observe(document.documentElement, { childList: true, subtree: true });
  }

  // -------------------------------------------------------------------------
  // Load the next posts early
  // -------------------------------------------------------------------------

  function preloadOn() {
    return !!(compiled && compiled.preload && compiled.preload.screens > 0);
  }

  /**
   * Facebook puts content-visibility: auto on feed-list children, so the browser skips
   * what's inside the marker until it is about 1.5 screens away, and a skipped element
   * never counts as visible, whatever the margin. Switch that off for the marker only
   * (it's a spinner, so it costs nothing); posts keep it.
   */
  function preloadCss() {
    if (!preloadOn()) return '';
    return compiled.parentSelector + ' > :is(' + compiled.preload.markerSelector + '):not(' +
      compiled.unitSelector + ') { content-visibility: visible !important; }';
  }

  /**
   * The feed list ends with a small marker element. Facebook watches it with an
   * IntersectionObserver and asks for the next posts only once it is ON SCREEN; they
   * take about 3 s, which is the pause at the bottom of the feed.
   *
   * So IntersectionObserver is replaced by a subclass that behaves the same except for
   * that marker (and what's inside it), which is watched by a twin observer (same
   * callback) whose bottom edge is extended by preload.screens screens. Facebook then
   * loads the next batch itself, just earlier: nothing is scrolled, faked or requested
   * by us. Hidden posts take no space, so only posts you can see count.
   *
   * Must run at document start: Facebook creates its shared observer while loading.
   * Marker selector, page and distance: rules.json "preload". screens 0 = off.
   */
  function installPreload() {
    var Native = window.IntersectionObserver;
    if (!Native || Native.__fbm) return;

    // The marker: a feed-list child matching preload.markerSelector with no post after it.
    // Anything inside it counts too: on Feeds the element that really triggers loading is
    // a tracking image (data-fd-action) in the marker, watched separately.
    function isEndMarker(target) {
      var p = compiled && compiled.preload;
      if (!preloadOn() || !new RegExp(p.pathPattern).test(location.pathname)) return false;
      // Ranked feed, groups, profiles: a 1 px trigger a few posts before the end.
      // (Taller children with the same attribute are page sections, so check the height.)
      if (p.triggerSelector && target.matches && target.matches(p.triggerSelector) && !isUnit(target) &&
          target.parentElement && target.parentElement.matches(compiled.parentSelector)) {
        return target.offsetHeight <= 2;
      }
      var el = target.closest && target.closest(p.markerSelector);
      if (!el || isUnit(el)) return false;
      if (!el.parentElement || !el.parentElement.matches(compiled.parentSelector)) return false;
      for (var next = el.nextElementSibling; next; next = next.nextElementSibling) {
        if (isUnit(next)) return false;
      }
      return true;
    }

    class EarlyObserver extends Native {
      constructor(callback, options) {
        super(callback, options);
        // Only observers of the whole screen; ones inside a scrolling box are left alone.
        this.fbmCallback = options && (options.root || options.rootMargin) ? null : callback;
        this.fbmTwin = null;   // created the first time this observer is given the marker
      }
      observe(el) {
        if (!this.fbmCallback || !isEndMarker(el)) return super.observe(el);
        if (!this.fbmTwin) {
          var self = this;
          this.fbmTwin = new Native(function (entries) { self.fbmCallback.call(self, entries, self); }, {
            threshold: this.thresholds,
            rootMargin: '0px 0px ' + Math.round(compiled.preload.screens * 100) + '% 0px'
          });
        }
        this.fbmTwin.observe(el);
      }
      unobserve(el) {
        super.unobserve(el);
        if (this.fbmTwin) this.fbmTwin.unobserve(el);
      }
      disconnect() {
        super.disconnect();
        if (this.fbmTwin) this.fbmTwin.disconnect();
      }
      takeRecords() {
        var records = super.takeRecords();
        return this.fbmTwin ? records.concat(this.fbmTwin.takeRecords()) : records;
      }
    }
    EarlyObserver.__fbm = true;
    window.IntersectionObserver = EarlyObserver;
  }

  // -------------------------------------------------------------------------
  // No video autoplay
  // -------------------------------------------------------------------------

  /**
   * Facebook starts feed videos itself, muted, by calling video.play() from
   * script; there is no autoplay attribute to remove. So, while the setting is
   * on, play() is refused unless the user has just tapped (the browser's
   * "transient user activation", about 5 seconds after a tap). Tapping a video
   * therefore still plays it.
   *
   * Installed once, at document start, before Facebook's scripts run. The
   * setting is read on every call, so turning it off takes effect at once.
   *
   * Thumbnails: Facebook shows a thumbnail <img> until the post is fully in view,
   * then hides it (display: none) and shows the <video>, expecting it to play. A
   * paused video with no poster gets the WebView's grey play-button placeholder,
   * so when a start is refused, keepThumbnail() makes that hidden image the poster.
   */
  function installAutoplayBlock() {
    var proto = window.HTMLMediaElement && HTMLMediaElement.prototype;
    if (!proto || proto.play.__fbm) return;
    var originalPlay = proto.play;

    // Poster = the thumbnail <img> Facebook left inside the video's container
    // (rules.json "video.containerSelector"), else the nearest image a few levels up.
    function keepThumbnail(v) {
      if (!v || v.tagName !== 'VIDEO' || v.getAttribute('poster')) return;
      var box = (compiled && v.closest(compiled.videoBox)) || v.parentElement;
      for (var d = 0; box && d < 3; d++, box = box.parentElement) {
        var img = box.querySelector('img');
        if (img && (img.currentSrc || img.src)) {
          v.setAttribute('poster', img.currentSrc || img.src);
          return;
        }
      }
    }

    function userJustTapped() {
      return !navigator.userActivation || navigator.userActivation.isActive;
    }
    var play = function () {
      if (compiled && compiled.noAutoplay && !userJustTapped()) {
        keepThumbnail(this);
        return Promise.reject(new DOMException('Autoplay blocked by PureFeed', 'NotAllowedError'));
      }
      return originalPlay.apply(this, arguments);
    };
    play.__fbm = true;
    proto.play = play;
    // Backstop for media that starts without play() (e.g. an autoplay attribute).
    document.addEventListener('play', function (e) {
      if (compiled && compiled.noAutoplay && !userJustTapped() && e.target.pause) {
        e.target.pause();
        keepThumbnail(e.target);
      }
    }, true);
  }

  // -------------------------------------------------------------------------
  // Saving photos: let Kotlin read the blob behind a download
  // -------------------------------------------------------------------------

  /**
   * Facebook's photo "Save" makes the image a Blob, gives it a blob: URL and clicks a
   * download link for it. The WebView hands Kotlin (DownloadHandler.kt) only the URL,
   * and the page can't fetch() a blob: URL because Facebook's Content Security Policy
   * blocks it. So keep each Blob for a minute after createObjectURL, keyed by its URL,
   * and let readBlob() read it directly with a FileReader (no network, no CSP).
   * Only Blobs are kept (not the MediaSource objects videos use).
   */
  var keptBlobs = new Map();
  var saveBusyUntil = 0;   // a photo save is under way until then (see installSaveWatcher)

  function installBlobKeeper() {
    if (!window.URL || !URL.createObjectURL || URL.createObjectURL.__fbm) return;
    var originalCreate = URL.createObjectURL;
    var create = function (obj) {
      var url = originalCreate.apply(URL, arguments);
      if (obj instanceof Blob) {
        keptBlobs.set(url, obj);
        saveBusyUntil = 0;   // Facebook has produced the file; the save is Kotlin's now
        setTimeout(function () { keptBlobs.delete(url); }, 60000);
      }
      return url;
    };
    create.__fbm = true;
    URL.createObjectURL = create;
  }

  /**
   * Facebook takes about 4–5 s between a tap on Save (photo ⋯ menu) and producing the
   * file, while it fetches the full-size image. With no feedback people tap again, and
   * each tap starts another fetch. So: tell Kotlin the moment Save is tapped (it shows
   * "Saving photo…"), and swallow further taps until the file arrives or
   * photoSave.timeoutMs passes. Selector and page pattern: rules.json "photoSave".
   */
  function installSaveWatcher() {
    if (window.__fbmSaveWatcher) return;
    window.__fbmSaveWatcher = true;
    document.addEventListener('click', function (ev) {
      var cfg = compiled && compiled.photoSave;
      if (!cfg || !new RegExp(cfg.pathPattern).test(location.pathname)) return;
      if (!ev.target.closest || !ev.target.closest(cfg.buttonSelector)) return;
      if (Date.now() < saveBusyUntil) {
        ev.preventDefault();
        ev.stopImmediatePropagation();
        return;
      }
      saveBusyUntil = Date.now() + (cfg.timeoutMs || 30000);
      var bridge = window[BRIDGE];
      if (bridge && bridge.onSaveStarted) bridge.onSaveStarted();
    }, true);
  }

  /** The Blob behind a blob: URL as a data: URL, or '' if it isn't one we kept. */
  function readBlob(url) {
    return new Promise(function (resolve) {
      var blob = keptBlobs.get(url);
      if (!blob) return resolve('');
      var reader = new FileReader();
      reader.onload = function () { resolve(reader.result); };
      reader.onerror = function () { resolve(''); };
      reader.readAsDataURL(blob);
    });
  }

  // -------------------------------------------------------------------------
  // Start on Feeds (chronological feed)
  // -------------------------------------------------------------------------

  /**
   * Facebook's chronological feed ("Feeds", formerly "Most recent") has no URL on
   * m.facebook.com: every Most Recent URL redirects to the ranked feed. It can only
   * be opened from the menu. So, once per page load, if the page is the ranked home
   * feed, this taps ☰ → Feeds (→ a filter chip such as "Friends") for the user.
   *
   * This only navigates, the same as tapping. It changes no Facebook settings.
   * The automatic taps leave history entries the WebView won't go back through
   * (Chromium skips entries created without a real tap), so Kotlin is told
   * (onFeedsOpened) and handles Back from Feeds by reloading the ranked feed.
   * Feeds is not re-opened until the next full load (app start or pull to refresh).
   *
   * Two phases, so a slow or unexpected page is never hidden:
   *   1. Wait (up to feeds.timeoutMs) for the menu button, which only exists on the
   *      logged-in home screen. Nothing is covered yet. Login, "save your login",
   *      checkpoint and logged-out pages never get past this.
   *   2. Cover the page with "Opening Feeds…" and tap through, giving up after
   *      feeds.switchTimeoutMs. Whatever page was reached is then shown.
   * (A fresh login made phase 2 slow enough to look like a blank screen when the
   * cover started immediately and lasted up to 10s.)
   *
   * Selectors, labels and timeouts live in rules.json "feeds".
   */
  function openFeeds() {
    var f = compiled.feeds;
    // Only the first configure of a page load counts, even if the setting was off
    // then: opening a notification link and then tapping Home should show Home, and
    // the app turns the setting off for one load when Back returns to the ranked feed.
    if (feedsAttempted) return;
    feedsAttempted = true;
    if (!compiled.startOnFeeds || !f) return;
    if (location.pathname !== '/' && location.pathname !== '/home.php') return;
    switchToFeeds(compiled.feedsFilter);
  }

  /** True when Facebook is showing the Feeds screen (its nav bar title says so). */
  function onFeedsScreen() {
    var f = compiled && compiled.feeds;
    if (!f) return false;
    var el = document.querySelector(f.titleSelector);
    return !!el && f.titleText.map(function (t) { return t.toLowerCase(); }).indexOf(clean(el.textContent)) >= 0;
  }

  /**
   * Facebook's Feeds chips (All, Friends…) as [{ key, el, selected }], looked up only in
   * the header that holds the "Feeds" title, so a "Groups" button in a post can't match.
   *
   * Which one is selected: aria-selected where Facebook sets it. Since December 2026 it
   * doesn't, and only the text colour differs, so it's the one chip whose colour no
   * other chip shares (this works in light and dark mode alike).
   */
  function feedsChips() {
    var f = compiled.feeds;
    var labels = (f && f.filterChips) || {};
    var title = f && document.querySelector(f.titleSelector);
    var header = title && (fixedAncestor(title) || title.parentElement);
    if (!header) return [];
    var chips = [];
    header.querySelectorAll(f.chipSelector || '[role="tab"], [role="button"][aria-label]').forEach(function (el) {
      var text = clean(el.textContent);
      Object.keys(labels).forEach(function (key) {
        if (labels[key].toLowerCase() === text) {
          chips.push({ key: key, el: el, selected: el.getAttribute('aria-selected') === 'true' });
        }
      });
    });
    if (chips.length > 2 && !chips.some(function (c) { return c.selected; })) {
      var colors = chips.map(function (c) { return textColor(c.el); });
      var odd = chips.filter(function (c, i) { return colors.indexOf(colors[i]) === colors.lastIndexOf(colors[i]); });
      if (odd.length === 1) odd[0].selected = true;
    }
    return chips;
  }

  // The colour an element's text is really drawn in: read from the parent of its first
  // non-blank text node, because empty decorative boxes can come first.
  function textColor(el) {
    var walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      if (clean(walker.currentNode.nodeValue)) return getComputedStyle(walker.currentNode.parentElement).color;
    }
    return '';
  }

  // Facebook's click handlers sit on the nearest ancestor with data-action-id.
  function tapFb(el) {
    var target = el;
    for (var d = 0; d < 8 && target && !target.hasAttribute('data-action-id'); d++) target = target.parentElement;
    (target && target.hasAttribute('data-action-id') ? target : el).click();
  }

  /**
   * Opens Feeds from the logged-in home screen (☰ → Feeds) and picks the chip
   * [filterKey] (a rules.json feeds.filterChips key). Used by Start on Feeds and by
   * the native frame's Feed button and chips. If already on Feeds, only the chip.
   */
  function switchToFeeds(filterKey) {
    var f = compiled.feeds;
    if (!f) return;
    var root = document.documentElement;
    var deadline = Date.now() + (f.timeoutMs || 10000);   // phase 1; reset for phase 2
    var wanted = function (list) { return list.map(function (t) { return t.toLowerCase(); }); };
    var menuTexts = wanted(f.menuItemText);
    var titleTexts = wanted(f.titleText);

    var onFeeds = onFeedsScreen;

    // TextArea with the given (cleaned) text, outside the nav bar title.
    function findText(texts) {
      var els = document.querySelectorAll(compiled.textSelector);
      for (var i = 0; i < els.length; i++) {
        if (texts.indexOf(clean(els[i].textContent)) >= 0 && !els[i].closest(f.titleSelector)) return els[i];
      }
      return null;
    }

    var tap = tapFb;

    // Polls until find() returns something, then calls next(it). Gives up at the deadline.
    function waitFor(find, next) {
      var found = find();
      if (found) return next(found);
      if (Date.now() > deadline) return done();
      setTimeout(function () { waitFor(find, next); }, 150);
    }

    function done() { root.removeAttribute(ATTR_SWITCHING); }

    var onFeedsAlready = onFeeds();
    // Phase 1: wait for the logged-in home screen, without covering anything.
    waitFor(function () {
      if (onFeeds()) return 'already';
      return document.querySelector(f.menuButtonSelector);
    }, function (menu) {
      if (menu === 'already') return chooseFilter();
      // Phase 2: cover, tap through, and give up after switchTimeoutMs.
      var switchMs = f.switchTimeoutMs || 6000;
      deadline = Date.now() + switchMs;
      root.setAttribute(ATTR_SWITCHING, '');
      setTimeout(done, switchMs + 300);   // never leave the page covered
      tap(menu);
      waitFor(function () { return findText(menuTexts); }, function (item) {
        tap(item);
        waitFor(function () { return onFeeds(); }, function () {
          var bridge = window[BRIDGE];
          if (bridge && bridge.onFeedsOpened) bridge.onFeedsOpened();
          chooseFilter();
        });
      });
    });

    function chooseFilter() {
      var label = f.filterChips && f.filterChips[filterKey];
      // "All" is what Feeds opens on; tap it only when switching back from another chip.
      if (!label || (filterKey === 'all' && !onFeedsAlready)) return done();
      waitFor(function () {
        return feedsChips().filter(function (c) { return c.key === filterKey; })[0];
      }, function (chip) {
        tap(chip.el);
        setTimeout(done, 600);
      });
    }
  }

  // -------------------------------------------------------------------------
  // Native frame (PureFeed's own top bar, chips and bottom bar)
  // -------------------------------------------------------------------------

  /**
   * When settings.nativeFrame is on, the app draws its own navigation and this:
   *  - hides Facebook's own chrome (marked data-fbm-chrome, hidden by applyStyles):
   *    on the home screen the feed-list children holding nav.homeChrome (logo/search
   *    bar, tab bar); on Feeds the fixed header around the "Feeds" title and chips.
   *  - reports where Facebook is (active tab, unread counts from the tab labels, the
   *    selected Feeds chip) to Kotlin via PureFeedBridge.onNav, when it changes.
   *  - acts on the native buttons: navigate(target) and feedsChip(key).
   * Selectors and addresses: rules.json "nav" (and "feeds" for the chips).
   */
  var lastNavJson = '';
  var knownBadges = {};

  function navTabs(nav) {
    var re = new RegExp(nav.tabPattern, 'i');
    var out = [];
    document.querySelectorAll(nav.tabSelector).forEach(function (t) {
      var m = re.exec(t.getAttribute('aria-label') || '');
      if (m) out.push({ el: t, name: m[1].toLowerCase(), badge: m[2] ? parseInt(m[2], 10) : 0, selected: t.getAttribute('aria-selected') === 'true' });
    });
    return out;
  }

  /** The direct child of a feed list that contains el (any child, post or not). */
  function listChildOf(el) {
    while (el && el.parentElement && !el.parentElement.matches(compiled.parentSelector)) el = el.parentElement;
    return el && el.parentElement ? el : null;
  }

  function fixedAncestor(el) {
    for (var d = 0; el && el !== document.body && d < 12; d++, el = el.parentElement) {
      if (getComputedStyle(el).position === 'fixed') return el;
    }
    return null;
  }

  function markChrome() {
    var nav = compiled.nav;
    if (!compiled.nativeFrame || !nav) {
      document.querySelectorAll('[' + ATTR_CHROME + ']').forEach(function (e) { e.removeAttribute(ATTR_CHROME); });
      return;
    }
    (nav.homeChrome || []).forEach(function (sel) {
      document.querySelectorAll(sel).forEach(function (e) {
        var child = listChildOf(e);
        if (child && !child.hasAttribute(ATTR_CHROME)) child.setAttribute(ATTR_CHROME, '');
      });
    });
    if (onFeedsScreen()) {
      var header = fixedAncestor(document.querySelector(compiled.feeds.titleSelector));
      if (header && !header.hasAttribute(ATTR_CHROME)) header.setAttribute(ATTR_CHROME, '');
      // The feed list is padded down to clear that header, and Facebook's own
      // pull-to-refresh spinner sits in the padding: drop both, or they show as a gap.
      var list = document.querySelector(compiled.parentSelector);
      if (list && !list.hasAttribute(ATTR_UNPAD)) list.setAttribute(ATTR_UNPAD, '');
      var first = list && list.firstElementChild;
      if (first && !first.matches(compiled.unitSelector) && !first.hasAttribute(ATTR_CHROME)) first.setAttribute(ATTR_CHROME, '');
    }
  }

  function readNav() {
    var nav = compiled.nav;
    var tabs = navTabs(nav);
    var badges = {};
    if (tabs.length) {
      tabs.forEach(function (t) { var key = nav.tabNames[t.name]; if (key) badges[key] = t.badge; });
      knownBadges = badges;   // tabs only exist on the home screen; keep the counts elsewhere
    } else {
      badges = knownBadges;
    }
    var path = location.pathname;
    var feeds = onFeedsScreen();
    var active = null;
    if (feeds) {
      active = 'feed';
    } else if (tabs.length) {
      var sel = tabs.filter(function (t) { return t.selected; })[0];
      active = sel ? (nav.tabNames[sel.name] || null) : null;
    } else {
      Object.keys(nav.paths || {}).forEach(function (key) {
        var p = nav.paths[key];
        if (p !== '/' && path.indexOf(p) === 0) active = key;
      });
    }
    var chip = null;
    if (feeds) {
      feedsChips().forEach(function (c) { if (c.selected) chip = c.key; });
      if (!chip) chip = 'all';
    }
    return { active: active, badges: badges, feedScreen: path === '/' || path === '/home.php', chip: chip };
  }

  function reportNav() {
    if (!compiled.nav || !compiled.nativeFrame) return;
    var json = JSON.stringify(readNav());
    if (json === lastNavJson) return;
    lastNavJson = json;
    var bridge = window[BRIDGE];
    if (bridge && bridge.onNav) bridge.onNav(json);
  }

  /** Native bottom bar / search: go to a destination (a nav.tabNames value, "menu" or "search"). */
  function navigate(target) {
    var nav = compiled.nav;
    if (!nav) return;
    if (target === 'feed') {
      if (onFeedsScreen()) return window.scrollTo({ top: 0, behavior: 'smooth' });
      if (document.querySelector(compiled.feeds.menuButtonSelector)) return switchToFeeds(compiled.feedsFilter);
      return location.assign('/');
    }
    if (target === 'menu' || target === 'search') {
      var btn = document.querySelector(target === 'menu' ? compiled.feeds.menuButtonSelector : nav.searchSelector);
      if (btn) return tapFb(btn);
      return location.assign(nav.paths[target]);
    }
    var tab = navTabs(nav).filter(function (t) { return nav.tabNames[t.name] === target; })[0];
    if (tab) return tapFb(tab.el);
    if (nav.paths[target]) location.assign(nav.paths[target]);
  }

  /** Native chips: Feeds with chip [key] ("all", "friends", …). */
  function feedsChip(key) {
    var label = compiled.feeds && compiled.feeds.filterChips && compiled.feeds.filterChips[key];
    if (!label) return;
    if (onFeedsScreen()) {
      var chip = feedsChips().filter(function (c) { return c.key === key; })[0];
      if (chip) tapFb(chip.el);
      return;
    }
    if (document.querySelector(compiled.feeds.menuButtonSelector)) return switchToFeeds(key);
    location.assign('/');
  }

  // -------------------------------------------------------------------------
  // Debug: DOM dump
  // -------------------------------------------------------------------------

  /**
   * Sends a sanitised copy of the current page HTML to Kotlin in chunks (bridge
   * calls have size limits). Scripts, iframes and form values are removed, and
   * long attributes are cut, so the file doesn't carry session tokens. It still
   * contains whatever posts are on screen, so treat it as private.
   */
  function dumpDom(requestId) {
    var bridge = window[BRIDGE];
    if (!bridge || !bridge.onDomChunk) return;
    var clone = document.documentElement.cloneNode(true);
    clone.querySelectorAll('script, noscript, iframe, link[rel="preload"]').forEach(function (e) { e.remove(); });
    clone.querySelectorAll('input, textarea').forEach(function (e) {
      e.removeAttribute('value');
      e.textContent = '';
    });
    clone.querySelectorAll('*').forEach(function (e) {
      Array.prototype.slice.call(e.attributes).forEach(function (a) {
        if (a.name === 'style') return;
        if (a.value.length > 500 || /dtsg|token|lsd|jazoest/i.test(a.value)) {
          e.setAttribute(a.name, '[removed ' + a.value.length + ' chars]');
        }
      });
    });
    var html = '<!-- PureFeed DOM dump | ' + location.pathname + ' | ' + new Date().toISOString() +
      ' | ' + navigator.userAgent + ' -->\n' + clone.outerHTML;
    var size = 200000;
    var total = Math.ceil(html.length / size);
    for (var i = 0; i < total; i++) {
      bridge.onDomChunk(requestId, i, total, html.substr(i * size, size));
    }
  }

  // -------------------------------------------------------------------------
  // Public API (called from Kotlin via evaluateJavascript)
  // -------------------------------------------------------------------------

  window.__fbm = {
    version: VERSION,

    /**
     * Applies a { rules, settings } config. Called at document start and again
     * after every page load / SPA navigation. An identical config only re-scans;
     * a changed one clears all marks first so turning a rule off un-hides its posts.
     */
    configure: function (cfg) {
      var json = JSON.stringify(cfg);
      var changed = json !== configJson;
      if (changed) {
        configJson = json;
        compiled = compile(cfg);
      }
      applyStyles();
      installPreload();
      installAutoplayBlock();
      installBlobKeeper();
      installSaveWatcher();
      startObserving();
      rescanAll(changed);
      openFeeds();
    },

    dumpDom: dumpDom,

    /** Native frame buttons (FilterInjector.navigate / feedsChip). */
    navigate: navigate,
    feedsChip: feedsChip,
    /** For chrome://inspect: what the native frame was last told. */
    navState: function () { return lastNavJson ? JSON.parse(lastNavJson) : null; },

    /** For DownloadHandler.kt: the Blob behind a download's blob: URL, as a data: URL. */
    readBlob: readBlob,

    /** Time spent filtering on this page so far: mutation batches, units tested, ms. */
    stats: function () {
      var s = {};
      Object.keys(stats).forEach(function (k) { s[k] = Math.round(stats[k] * 100) / 100; });
      s.marked = document.querySelectorAll('[' + ATTR_MATCH + ']').length;
      return s;
    },

    /** For poking at from chrome://inspect: what would each rule see for this unit? */
    explain: function (el) {
      var unit = findUnit(el);
      if (!unit) return 'not inside a feed unit';
      var f = unitFacts(unit);
      return {
        header: f.header,
        headerParts: f.headerParts,
        matched: unit.getAttribute(ATTR_MATCH),
        rules: compiled.unitRules.map(function (r) { return r.id + ': ' + r.test(f); })
      };
    }
  };
})();
