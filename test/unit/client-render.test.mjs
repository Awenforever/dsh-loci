import assert from 'node:assert/strict';
import { test } from 'node:test';

/**
 * Payload patterns a single test can prepend, so it can shape one endpoint without editing the shared table. Module scope on
 * purpose: the test that uses it lives outside the renderer factory.
 */
const OVERRIDES = [];

/**
 * Every component the client registers must survive a render.
 *
 * The bug this exists for: the sidebar card referenced a variable that had been deleted, so it threw on every render. The Host
 * has no error boundary around the sidebar footer slot, so that one component took ustc-quota's and codex-advisor's cards down
 * with it — three plugins vanished from the interface and nothing reported an error. `node --check` cannot see it (it is a
 * ReferenceError, not a syntax error) and the existing client test could not either: its `createElement` returned null and
 * **never invoked a component**.
 *
 * So this file renders them for real. React is not a dependency of this plugin — the shell supplies it through the module
 * table — so the renderer here is a small stand-in: `createElement` invokes function components, state persists across passes,
 * and effects run once per pass. That is enough for the failure class: a component whose body throws.
 */

/** A fetch replacement: every endpoint answers with a plausible payload, so the loaded branch renders too. */
const PAYLOADS = [
  [/\/stats/, () => ({
    schemaVersion: 21,
    indexRev: 3,
    revisions: 5,
    heads: 3,
    byStatus: { active: 3, superseded: 1 },
    byKind: { boundary: 1, episode: 2 },
    byScope: { workspace: 3 },
    hostVersion: '0.2.2-rc.5',
    withheld: 1,
    lastInjection: null,
    dbBytes: 1024,
    vector: { mode: 'off', healthy: true },
    memoryRoot: 'C:/tmp/loci',
    usage: [{ id: 'm_1', status: 'active', injections: 0, reads: 2, title: 'a memory' }],
    mu: {
      now: 12.5,
      entries: [
        // A real shape: without `p` the axis places nothing, and any code reading a position takes a short-circuit.
        { id: 'm_1', class: 'episode', title: 'a memory', p: 300, region: 'entrance', pinned: false, injections: 0, sinceRecall: 5, sinceActive: 4, tracked: true },
      ],
      regions: { entrance: 0, digesting: 1, habitat: 2, compressing: 0, forgotten: 0 },
      parameters: { entranceDepth: 400, recallBase: 30 },
      retireAfter: 0,
    },
    muTrail: [],
    audit: [],
    injections: [],
    pluginVersion: '8.0.0',
    generatedAt: 1_700_000_000_000,
  })],
  [/\/knowledge/, () => ({ items: [{ id: 'm_1', title: 'a memory', class: 'episode', pinned: false }] })],
  [/\/config/, () => ({ config: { sectionMaxBytes: 3584, recallMode: 'off' } })],
  [/\/update/, () => ({ version: '8.0.0', status: 'ok', updateAvailable: false })],
  [/\/list/, () => ({ items: [{ id: 'm_2', title: 'listed memory', kind: 'episode', class: 'episode', archivedAt: null }] })],
  [/\/activity/, () => ({ items: [{ id: 'm_1', action: 'recorded', ts: 1_700_000_000_000 }] })],
  [/\/audit/, () => ({ items: [] })],
  [/\/preview/, () => ({ entries: [], bytes: 0, budget: 3584 })],
  [/\/version/, () => ({ version: '8.0.0' })],
  [/\/api\/loci/, () => ({})],
];

function fakeFetch(url) {
  const path = String(url);
  for (const [pattern, payload] of [...OVERRIDES, ...PAYLOADS]) {
    if (pattern.test(path)) {
      const body = JSON.stringify(payload());
      return Promise.resolve({
        ok: true,
        status: 200,
        text: () => Promise.resolve(body),
        json: () => Promise.resolve(JSON.parse(body)),
      });
    }
  }
  return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve('{}') });
}

/**
 * The smallest renderer that can run these components.
 *
 * State is stored per component function and persists across passes, so a second render after effects have run reaches the
 * loaded branch rather than the loading one.
 */
function createRenderer() {
  const stateByComponent = new WeakMap();
  const effects = [];
  let currentState = null;
  let cursor = 0;
  let currentComponent = null;

  const enter = (fn) => {
    currentComponent = fn;
    if (!stateByComponent.has(fn)) stateByComponent.set(fn, []);
    currentState = stateByComponent.get(fn);
    cursor = 0;
  };

  const react = {
    createElement(type, props, ...children) {
      if (typeof type === 'function') {
        enter(type);
        const merged = { ...(props ?? {}) };
        if (children.length === 1) merged.children = children[0];
        else if (children.length > 1) merged.children = children;
        return type(merged);
      }
      // Host elements come back as a descriptor rather than null, so a test can walk the tree and count chrome. Returning null
      // made the previous guard blind to the failure it most needed to catch: a card that drew two frames and two headers
      // because both the dock wrapper and the body believed they were the outermost element.
      return { type, props: props ?? {}, children };
    },
    useState(initial) {
      const index = cursor;
      cursor += 1;
      // Capture the array, not the module-level pointer.
      //
      // A setter runs later, from a promise callback, long after another component has taken over `currentState`. Closing over
      // the variable wrote every async result into whichever component rendered last, so the card never left its loading
      // branch and the loaded branch — the one that threw — was never reached.
      const slots = currentState;
      if (!(index in slots)) {
        slots[index] = typeof initial === 'function' ? initial() : initial;
      }
      return [
        slots[index],
        (next) => {
          slots[index] = typeof next === 'function' ? next(slots[index]) : next;
        },
      ];
    },
    useEffect(fn) {
      effects.push({ component: currentComponent, fn });
    },
    useMemo(fn) {
      return fn();
    },
    useCallback(fn) {
      return fn;
    },
    useRef(value) {
      const index = cursor;
      cursor += 1;
      if (!(index in currentState)) currentState[index] = { current: value };
      return currentState[index];
    },
  };

  const reset = () => {
    effects.length = 0;
  };

  /**
   * Render a component as a root.
   *
   * Calling a component directly skips the hook setup `createElement` does, and a hook then reads a null slot array. Real
   * renderers always enter through a root, so this is the only supported way to start a pass.
   */
  const render = (fn, props) => {
    enter(fn);
    return fn(props);
  };

  const runEffects = async () => {
    for (const { fn } of effects) {
      try {
        const cleanup = fn();
        if (typeof cleanup === 'function') cleanup();
      } catch (error) {
        throw error;
      }
    }
    // Let the fetch promises settle so setState lands before the next pass.
    await new Promise((resolve) => setTimeout(resolve, 0));
  };

  return { react, reset, render, runEffects };
}

/**
 * The bundle is imported exactly once.
 *
 * ES module imports are cached, so a second `import('../../client.js')` does not re-run the module and the module-loader
 * global never fires again — the first version of this test failed with "factory is not a function" on the second mount for
 * that reason. One import, one captured factory; each mount calls the factory again, which is what produces a fresh plugin.
 */
let capturedFactory = null;
async function loadFactoryOnce() {
  if (capturedFactory !== null) return capturedFactory;
  const previousWindow = globalThis.window;
  const previousFetch = globalThis.fetch;
  globalThis.window = {
    __ModuleLoader__: {
      load: ({ factory: registered }) => {
        capturedFactory = registered;
      },
    },
  };
  globalThis.fetch = (url) => fakeFetch(url);
  try {
    await import('../../client.js');
  } finally {
    globalThis.window = previousWindow;
    globalThis.fetch = previousFetch;
  }
  assert.equal(typeof capturedFactory, 'function', 'client.js must register a factory');
  return capturedFactory;
}

/** Mount the bundle the way the Host does, with a renderer that actually invokes components. */
async function mountClient(options = {}) {
  const renderer = createRenderer();
  const factory = await loadFactoryOnce();
  const previousWindow = globalThis.window;
  const previousFetch = globalThis.fetch;

  globalThis.window = {
    ...(options.dock === undefined ? {} : { __dshPanelDock: options.dock }),
  };
  globalThis.fetch = (url) => fakeFetch(url);

  const plugin = factory((specifier) => {
    // The real shell module table supplies `react` and `react-dom` (dsh-panel-dock already uses `react-dom.createPortal`). A
    // test that wants the portal path passes its own stand-in; everything else behaves as a shell without react-dom.
    if (specifier === 'react-dom') {
      if (options.reactDom) return options.reactDom;
      throw new Error('react-dom is not supplied in this test mount');
    }
    assert.equal(specifier, 'react', 'the shell module table only supplies react');
    return renderer.react;
  });

  const registrations = [];
  const localeRegistrations = [];
  const ctx = {
    effect: (fn) => {
      const disposer = fn();
      return typeof disposer === 'function' ? disposer : () => {};
    },
    locale: {
      register: (ns, dict) => {
        localeRegistrations.push({ ns, dict });
        return () => {};
      },
      bind: () => (key) => key,
    },
    slots: {
      inject: (slot, register) => {
        registrations.push({ slot });
        register();
        return () => {};
      },
      register: (opts, Component) => {
        registrations.at(-1).options = opts;
        registrations.at(-1).component = Component;
        return () => {};
      },
    },
    layout: { selectPanel: () => {} },
    get: () => undefined,
  };
  plugin.apply(ctx);

  const restore = () => {
    globalThis.window = previousWindow;
    globalThis.fetch = previousFetch;
  };

  return { renderer, registrations, localeRegistrations, restore };
}

/** Visit every host-element descriptor in a rendered tree. */
function walkTree(node, visit) {
  if (node === null || node === undefined) return;
  if (Array.isArray(node)) {
    for (const child of node) walkTree(child, visit);
    return;
  }
  if (typeof node !== 'object') return;
  visit(node);
  walkTree(node.children, visit);
}

/** All direct text children of host elements, flattened. */
function treeText(node) {
  const out = [];
  walkTree(node, (n) => {
    for (const child of n.children ?? []) {
      if (typeof child === 'string' || typeof child === 'number') out.push(String(child));
    }
  });
  return out;
}

function treeHasProp(node, name) {
  let found = false;
  walkTree(node, (n) => {
    if (n.props && Object.prototype.hasOwnProperty.call(n.props, name)) found = true;
  });
  return found;
}

/** Render one component twice: once as it mounts, once after its effects have produced data. */
async function renderTwice(renderer, Component, props) {
  const pass = { t: (key) => key, wide: true, ...props };
  renderer.reset();
  renderer.render(Component, pass);
  await renderer.runEffects();
  renderer.reset();
  renderer.render(Component, pass);
  await renderer.runEffects();
}

test('every registered component renders without throwing', async () => {
  const { renderer, registrations, restore } = await mountClient();
  try {
    assert.ok(registrations.length >= 5, `expected at least the five known registrations, got ${registrations.length}`);
    for (const entry of registrations) {
      const name = entry.options?.id ?? entry.slot;
      await assert.doesNotReject(
        () => renderTwice(renderer, entry.component, { openPanel: () => {} }),
        `the component registered for ${entry.slot} (${name}) threw while rendering`,
      );
    }
  } finally {
    restore();
  }
});

test('the sidebar card renders as a card in the host slot', async () => {
  const { renderer, registrations, restore } = await mountClient();
  try {
    const card = registrations.find((entry) => entry.slot === 'sidebar.footer.action');
    assert.ok(card, 'the sidebar card must be registered');

    // `wide: false` is the narrow rail variant: a bare icon, and a different branch in the same component.
    for (const wide of [true, false]) {
      renderer.reset();
      await assert.doesNotReject(
        async () => {
          renderer.render(card.component, { t: (key) => key, wide, openPanel: () => {} });
        },
        `the card threw with wide=${wide}`,
      );
      await renderer.runEffects();
    }
  } finally {
    restore();
  }
});

test('the sidebar card counts live entries from stats.live, not status active (round 257)', async () => {
  // Archiving keeps status 'active' and quarantine is a flag, so a payload's byStatus.active (4 here) and byKind
  // (3 kinds) can disagree with the live picture (1 live entry of 1 kind) — as they do on a store holding archived,
  // withheld or deleted entries. The card's "live" and "kinds" must use the host's live/liveByKind fields; withheld
  // stays a separate counter. Old payloads without live fall back to byStatus (the default fixture above covers that).
  OVERRIDES.unshift([
    /\/stats/,
    () => ({
      schemaVersion: 23,
      indexRev: 3,
      revisions: 8,
      heads: 6,
      byStatus: { active: 4, deleted: 1, superseded: 1 },
      byKind: { episode: 3, boundary: 2, procedure: 1 },
      live: 1,
      liveByKind: { episode: 1 },
      byScope: { workspace: 6 },
      hostVersion: '0.2.2-rc.5',
      withheld: 1,
      lastInjection: null,
      dbBytes: 1024,
      vector: { mode: 'off', healthy: true },
      memoryRoot: 'C:/tmp/loci',
      usage: [],
      mu: { now: 12.5, entries: [], regions: { entrance: 0, digesting: 0, habitat: 0, compressing: 0, forgotten: 0, unknown: 0 }, parameters: { entranceDepth: 400, recallBase: 30 }, untracked: 0, retireAfter: 0 },
      muTrail: [],
      audit: [],
      injections: [],
      pluginVersion: '8.6.204',
      generatedAt: 1_700_000_000_000,
    }),
  ]);

  const { renderer, registrations, restore } = await mountClient();
  try {
    const card = registrations.find((entry) => entry.slot === 'sidebar.footer.action');
    assert.ok(card, 'the sidebar card is registered');
    const pass = { t: (key) => key, wide: true, openPanel: () => {} };
    renderer.reset();
    renderer.render(card.component, pass);
    await renderer.runEffects();
    renderer.reset();
    const tree = renderer.render(card.component, pass);
    const statsLine = collect(tree, (node) => String(node.props?.className ?? '').split(/\s+/).includes('loci-card-stats'))[0];
    assert.ok(statsLine, 'the counts line is drawn');
    const flatText = (node) => {
      if (typeof node === 'string') return node;
      if (node === null || node === undefined) return '';
      if (Array.isArray(node)) return node.map(flatText).join('');
      const kids = node.children === undefined ? [] : Array.isArray(node.children) ? node.children : [node.children];
      return kids.map(flatText).join('');
    };
    const text = flatText(statsLine);
    assert.ok(text.includes('1 card.active'), `live comes from stats.live (saw ${text})`);
    assert.equal(text.includes('4 card.active'), false, 'archived/withheld heads are not counted as live');
    assert.ok(text.includes('1 card.classes'), `kinds come from stats.liveByKind (saw ${text})`);
    assert.equal(text.includes('3 card.classes'), false, 'kinds present only in archived/withheld rows are not in use');
    assert.ok(text.includes('1 card.withheld'), 'the withheld counter stays separate');
  } finally {
    OVERRIDES.length = 0;
    restore();
  }
});

test('the card still renders when a dock answers', async () => {
  // With a dock present the card is expected to hand over. A stub that reports our panel keeps DockedCard on the path that
  // reads the side and asks the dock for its shell, which is the code a real dock would exercise.
  const dock = {
    version: '0.5.1',
    panels: () => [{ id: 'loci-memory', title: 'Memory', side: 'left' }],
    getSide: () => 'right',
    setSide: () => 'right',
    toggleSide: () => 'right',
    subscribe: () => () => {},
    define: () => () => {},
    CardShell: (props) => ({ shell: props.id }),
  };
  const { renderer, registrations, restore } = await mountClient({ dock });
  try {
    const card = registrations.find((entry) => entry.slot === 'sidebar.footer.action');
    await assert.doesNotReject(
      () => renderTwice(renderer, card.component, { openPanel: () => {} }),
      'the host-slot fallback threw while a dock was present',
    );
  } finally {
    restore();
  }
});

/**
 * Count, in a rendered tree, how many elements carry a class.
 * The shim returns host elements as `{type, props, children}`, so the tree is walkable.
 */
function countClass(node, name) {
  if (node === null || node === undefined || typeof node !== 'object') return 0;
  if (Array.isArray(node)) return node.reduce((n, child) => n + countClass(child, name), 0);
  const className = typeof node.props?.className === 'string' ? node.props.className : '';
  const here = className.split(/\s+/).includes(name) ? 1 : 0;
  return here + countClass(node.children, name);
}

test('a dock that does not hold our card lets the fallback draw', async () => {
  // The missing-card bug: the sidebar slot used to surrender as soon as *any* dock existed, while the dock itself had no record of our
  // panel (HMR/dock reload). Both surfaces drew nothing. The judgement must be `dock.has(id)`, not `Boolean(dock)`.
  const dock = {
    version: '0.6.7',
    has: () => false,
    panels: () => [],
    subscribe: () => () => {},
    define: () => () => {},
    getSide: () => 'left',
  };
  const { renderer, registrations, restore } = await mountClient({ dock });
  try {
    const card = registrations.find((entry) => entry.slot === 'sidebar.footer.action');
    const view = await renderTwice(renderer, card.component, { openPanel: () => {} });
    assert.notEqual(view, null, 'the fallback must draw when the dock does not hold the card');
    assert.ok(view !== null, 'and it is a real tree');
  } finally {
    restore();
  }
});

test('a docked card draws exactly one frame and one top bar', async () => {
  // The freeze of 2026-11-21: DockedCard drew the outer frame and the top bar, and was also passing `chrome: 'own'`, so the body
  // drew a second frame and a second header — two instances of the same component, eight polling endpoints, one stuttering
  // sidebar. Neither surface was wrong on its own; the mode flag was.
  let dockedComponent = null;
  const dock = {
    version: '0.6.0',
    panels: () => [{ id: 'loci-memory', title: 'Memory', side: 'right' }],
    getSide: () => 'right',
    setSide: () => 'right',
    toggleSide: () => 'right',
    subscribe: () => () => {},
    define: (definition) => {
      dockedComponent = definition.component;
      return () => {};
    },
  };
  const { renderer, registrations, restore } = await mountClient({ dock });
  try {
    const card = registrations.find((entry) => entry.slot === 'sidebar.footer.action');
    assert.ok(card, 'the sidebar card must be registered');

    // With a dock present the host slot renders nothing: that is the handover working, and it must be all-or-nothing.
    renderer.reset();
    const slotTree = renderer.render(card.component, { t: (key) => key, wide: true, openPanel: () => {} });
    assert.equal(slotTree, null, 'the host slot must render nothing while a dock is present');

    assert.notEqual(dockedComponent, null, 'the dock must have been given a component');
    renderer.reset();
    const tree = renderer.render(dockedComponent, {
      t: (key) => key,
      'data-panel-dock-item': 'loci-memory',
      style: { width: '100%' },
      // Without `wide` the body takes its narrow-rail early return, so nothing below it is executed — the hole that let a
      // ReferenceError in the full body pass every test.
      wide: true,
    });

    assert.equal(countClass(tree, 'loci-card-root'), 1, 'a docked card must have exactly one framed root');
    assert.equal(countClass(tree, 'loci-card-head'), 1, 'a docked card must have exactly one top bar');
  } finally {
    restore();
  }
});

/** Walk a rendered tree and collect every host element that satisfies a predicate. */
function collect(node, predicate, found = []) {
  if (node === null || node === undefined || typeof node !== 'object') return found;
  if (Array.isArray(node)) {
    for (const child of node) collect(child, predicate, found);
    return found;
  }
  if (predicate(node)) found.push(node);
  collect(node.children, predicate, found);
  return found;
}

test('the side switch shows a dock glyph on hover, brand mark otherwise', async () => {
  // Both sibling cards in this sidebar do this (ustc-quota's TokenWorksMark `showSwitch`, codex-advisor's DockMark), and the
  // reason is affordance: a static brand mark reads as decoration, so nobody discovers that it moves the card. This asserts the
  // morph exists and that the glyph points at the destination side.
  let dockedComponent = null;
  const dock = {
    version: '0.6.0',
    panels: () => [{ id: 'loci-memory', title: 'Memory', side: 'left' }],
    getSide: () => 'left',
    setSide: () => 'left',
    toggleSide: () => 'right',
    subscribe: () => () => {},
    define: (definition) => {
      dockedComponent = definition.component;
      return () => {};
    },
  };
  const { renderer, restore } = await mountClient({ dock });
  try {
    const props = { t: (key) => key, 'data-panel-dock-item': 'loci-memory', style: { width: '100%' }, wide: true };

    renderer.reset();
    let tree = renderer.render(dockedComponent, props);
    const idle = collect(tree, (node) => node.props?.['data-loci-mark'] === 'switch');
    assert.equal(idle.length, 0, 'the switch glyph must not show while the card is idle');

    // Hover the mark (the control carries the toggle attribute).
    const [control] = collect(tree, (node) => node.props?.['data-loci-position-toggle'] !== undefined);
    assert.ok(control, 'the side control must exist');
    control.props.onMouseEnter();

    renderer.reset();
    tree = renderer.render(dockedComponent, props);
    const hovered = collect(tree, (node) => node.props?.['data-loci-mark'] === 'switch');
    assert.equal(hovered.length, 1, 'hovering the mark must reveal exactly one switch glyph');

    // The band sits on the destination side: with the card on the left it must point right.
    const bands = collect(tree, (node) => node.type === 'rect' && node.props?.fill === 'currentColor');
    assert.equal(bands.length, 1, 'the glyph must have exactly one destination band');
    assert.ok(bands[0].props.x > 12, `the band must sit on the right for a left-side card, got x=${bands[0].props.x}`);

    // Leaving the mark puts the brand back.
    control.props.onMouseLeave();
    renderer.reset();
    tree = renderer.render(dockedComponent, props);
    assert.equal(
      collect(tree, (node) => node.props?.['data-loci-mark'] === 'switch').length,
      0,
      'the brand mark must return when the pointer leaves',
    );
  } finally {
    restore();
  }
});

test('co-located memories are drawn as one clustered symbol on the panel axis, not a smear', async () => {
  // The status tab drew 24 memories sitting at the entrance as 24 blurred stars on top of each other: a black blob that read as a
  // rendering fault. Overlap is not density, so the axis now collapses a stack into one symbol plus its count. This walks to the
  // stats tab and counts what actually renders.
  const entries = Array.from({ length: 24 }, (_, index) => ({
    id: `m_${index}`,
    class: 'episode',
    title: `memory ${index}`,
    // All at one position, which is what a fresh store looks like: everything is created at the entrance.
    p: 300,
    pinned: index === 0,
    injections: 0,
    sinceRecall: index === 0 ? 3 : null,
    region: 'entrance',
    tracked: true,
  }));

  OVERRIDES.unshift([
    /\/stats/,
    () => ({
      schemaVersion: 21,
      indexRev: 3,
      revisions: 5,
      heads: 24,
      byStatus: { active: 24 },
      byKind: { episode: 24 },
      byScope: { workspace: 24 },
      hostVersion: '0.2.2-rc.5',
      withheld: 0,
      lastInjection: null,
      dbBytes: 1024,
      vector: { mode: 'off', healthy: true },
      memoryRoot: 'C:/tmp/loci',
      usage: [],
      mu: {
        now: 0,
        entries,
        regions: { entrance: 24, digesting: 0, habitat: 0, compressing: 0, forgotten: 0, unknown: 0 },
        parameters: { entranceDepth: 400, recallBase: 30 },
        untracked: 0,
        retireAfter: 0,
      },
      muTrail: [],
      audit: [],
      injections: [],
      pluginVersion: '8.0.0',
      generatedAt: 1_700_000_000_000,
    }),
  ]);

  const { renderer, registrations, restore } = await mountClient({ dock: null });
  try {
    const panel = registrations.find((entry) => entry.slot === 'main');
    assert.ok(panel, 'the main-area panel must be registered');

    const props = { t: (key) => key };
    renderer.reset();
    let tree = renderer.render(panel.component, props);
    await renderer.runEffects();
    renderer.reset();
    tree = renderer.render(panel.component, props);

    // Walk to the stats tab: the axis lives there. The tab strip is the only place with that label.
    const tab = collect(tree, (node) => {
      const kids = Array.isArray(node.children) ? node.children : [node.children];
      return kids.some((child) => child === 'panel.stats') && typeof node.props?.onClick === 'function';
    })[0];
    assert.ok(tab, 'the stats tab control must be reachable, or this test is not testing the axis');

    tab.props.onClick();
    // The stats tab fetches on mount, so its first pass is the loading branch. Settle the effects before looking for symbols.
    renderer.reset();
    tree = renderer.render(panel.component, props);
    await renderer.runEffects();
    renderer.reset();
    tree = renderer.render(panel.component, props);

    const markers = collect(
      tree,
      (node) => typeof node.props?.className === 'string' && node.props.className.includes('loci-axis-star'),
    );
    assert.equal(markers.length, 1, 'twenty-four co-located memories must collapse to one marker');

    // The count is the marker's own tooltip, because an SVG has no room for a text badge at every cluster.
    const titles = collect(
      tree,
      (node) => node.type === 'title' || (Array.isArray(node.children) && node.children.some((child) => typeof child === 'string' && child.includes('24 '))),
    );
    assert.ok(
      titles.some((node) => {
        const kids = Array.isArray(node.children) ? node.children : [node.children];
        return kids.some((child) => typeof child === 'string' && /^24 /.test(child));
      }),
      'the marker must say how many memories it stands for',
    );
  } finally {
    OVERRIDES.length = 0;
    restore();
  }
});

test("the archive tab lists quarantined entries beside archived ones, without a restore button on them", async () => {
  // The tab has always described itself as "things you set aside, and entries the store quarantined", but only the
  // archived half was requested and rendered. The API now adds `quarantined`, and the tab must show both lists.
  OVERRIDES.unshift([
    /\/archived/,
    () => ({
      entries: [{ id: 'm_a', title: 'archived rule', class: 'episode', archivedAt: 1_700_000_000_000, evidence: { quote: 'archived quote' } }],
      total: 1,
      quarantined: {
        entries: [{ id: 'm_q', title: 'quarantined rule', class: 'episode', archivedAt: null, evidence: { quote: 'withheld quote' } }],
        total: 1,
      },
    }),
  ]);
  const { renderer, registrations, restore } = await mountClient({ dock: null });
  try {
    const panel = registrations.find((entry) => entry.slot === 'main');
    const props = { t: (key) => key };
    const render = async () => {
      renderer.reset();
      const tree = renderer.render(panel.component, props);
      await renderer.runEffects();
      return tree;
    };
    await render();
    let tree = await render();
    const tab = collect(tree, (node) => {
      const kids = Array.isArray(node.children) ? node.children : [node.children];
      return kids.some((child) => child === 'panel.archive') && typeof node.props?.onClick === 'function';
    })[0];
    assert.ok(tab, 'the archive tab control must be reachable');
    tab.props.onClick();
    await render();
    tree = await render();
    const textOf = (node) => (Array.isArray(node.children) ? node.children.join('') : String(node.children ?? ''));
    const names = collect(tree, (node) => node.props?.className === 'loci-name').map(textOf);
    assert.ok(names.includes('archived rule'), 'the archived list still renders');
    assert.ok(names.includes('quarantined rule'), 'the quarantined list renders beside it');
    const titles = collect(tree, (node) => node.props?.className === 'loci-section').map(textOf);
    assert.ok(titles.some((title) => title.startsWith('panel.quarantined (1)')), 'a titled section carries the quarantined count');
    const buttons = collect(tree, (node) => node.type === 'button').map(textOf);
    assert.equal(buttons.filter((label) => label === 'panel.unarchive').length, 1, 'only the archived row offers Restore');
    assert.ok(tree, 'tree renders');
  } finally {
    OVERRIDES.length = 0;
    restore();
  }
});

test('the index tab renders the section it was given, not a loading placeholder', async () => {
  OVERRIDES.unshift([
    /\/preview/,
    () => ({
      text: '- [m_1] a boundary about retries\n- [m_2] an episode about ports\n',
      bytes: 412,
      listed: 2,
      hidden: 0,
      scopeKeys: ['workspace:w'],
      scopeLabel: 'default-workspace',
      surface: { sectionMaxBytes: 3584, recallMode: 'index' },
    }),
  ]);

  const { renderer, registrations, restore } = await mountClient({ dock: null });
  try {
    const panel = registrations.find((entry) => entry.slot === 'main');
    const props = { t: (key) => key };
    renderer.reset();
    let tree = renderer.render(panel.component, props);
    await renderer.runEffects();
    renderer.reset();
    tree = renderer.render(panel.component, props);

    const tab = collect(tree, (node) => {
      const kids = Array.isArray(node.children) ? node.children : [node.children];
      return kids.some((child) => child === 'panel.index') && typeof node.props?.onClick === 'function';
    })[0];
    assert.ok(tab, 'the index tab control must be reachable');

    tab.props.onClick();
    renderer.reset();
    tree = renderer.render(panel.component, props);
    await renderer.runEffects();
    renderer.reset();
    tree = renderer.render(panel.component, props);

    const pre = collect(tree, (node) => node.props?.className === 'loci-index-pre')[0];
    assert.ok(pre, 'the section text must render in its own block');
    assert.match(String(pre.children?.[0] ?? ''), /a boundary about retries/, 'and it must be the text from /preview');

    // The gauge denominator comes from the payload, not from a hard-coded ceiling.
    const gauge = collect(tree, (node) => node.props?.className === 'loci-gauge-value')[0];
    assert.ok(gauge, 'the gauge renders');
    assert.match(String(gauge.children), /412/, 'with the real byte count');
  } finally {
    OVERRIDES.length = 0;
    restore();
  }
});

test('the index tab entries view renders the stored entries the list route returns (items, not hits)', async () => {
  // Round 251 (8.6.198): the entries switch under Index read `listed.data?.hits`, but /api/loci/list answers an empty
  // query with `{items, total, offset, limit, hasMore}`. The view therefore always drew the "No entries are stored yet"
  // note, even on a store full of entries, and the entries it was supposed to show were never reachable from the panel.
  OVERRIDES.unshift([
    /\/preview/,
    () => ({
      text: '- [m_1] a boundary about retries\n',
      bytes: 120,
      listed: 1,
      hidden: 0,
      scopeKeys: ['workspace:w'],
      scopeLabel: 'default-workspace',
      surface: { sectionMaxBytes: 3584, recallMode: 'index' },
    }),
  ]);
  OVERRIDES.unshift([
    /\/list/,
    () => ({
      items: [{ id: 'm_listed_1', title: 'listed memory item', class: 'episode', scope: 'workspace', status: 'active', pinned: false, validFrom: 1_700_000_000_000, snippet: 'listed snippet' }],
      total: 1,
      offset: 0,
      limit: 60,
      hasMore: false,
    }),
  ]);
  const { renderer, registrations, restore } = await mountClient({ dock: null });
  try {
    const panel = registrations.find((entry) => entry.slot === 'main');
    const props = { t: (key) => key };
    const render = async () => {
      renderer.reset();
      const tree = renderer.render(panel.component, props);
      await renderer.runEffects();
      renderer.reset();
      return renderer.render(panel.component, props);
    };
    await render();
    let tree = await render();
    const tab = collect(tree, (node) => {
      const kids = Array.isArray(node.children) ? node.children : [node.children];
      return kids.some((child) => child === 'panel.index') && typeof node.props?.onClick === 'function';
    })[0];
    assert.ok(tab, 'the index tab control must be reachable');
    tab.props.onClick();
    tree = await render();
    const toggle = collect(tree, (node) => {
      const kids = Array.isArray(node.children) ? node.children : [node.children];
      return kids.some((child) => child === 'panel.indexEntries') && typeof node.props?.onClick === 'function';
    })[0];
    assert.ok(toggle, 'the entries view switch must be reachable');
    toggle.props.onClick();
    tree = await render();
    const textOf = (node) => (Array.isArray(node.children) ? node.children.join('') : String(node.children ?? ''));
    const names = collect(tree, (node) => node.props?.className === 'loci-name').map(textOf);
    assert.ok(names.includes('listed memory item'), 'the entries from /list items render');
    const emptyNotes = collect(tree, (node) => node.props?.className === 'loci-empty-note').length;
    assert.equal(emptyNotes, 0, 'the empty note must not claim nothing is stored while entries exist');
  } finally {
    OVERRIDES.length = 0;
    restore();
  }
});

test('the axis draws a different shape per class, and one flare for a cluster', async () => {
  // The four marks are a vocabulary, not decoration: diamond = boundary, sparkle = episode, star5 = procedure, flare = a cluster. This pins
  // the mapping at the level that renders, because a shape that silently falls back to the default makes the legend a lie.
  const entry = (id, cls, p) => ({
    id,
    class: cls,
    title: `${cls} at ${p}`,
    p,
    pinned: false,
    injections: 0,
    sinceRecall: null,
    region: 'compressing',
    tracked: true,
  });
  const entries = [
    entry('m_b', 'boundary', 300),
    entry('m_e', 'episode', 120),
    entry('m_p', 'procedure', -40),
    // Two at the same spot: a cluster, which must beat the class shape.
    entry('m_c1', 'episode', 380),
    entry('m_c2', 'boundary', 380.4),
  ];

  OVERRIDES.unshift([
    /\/stats/,
    () => ({
      schemaVersion: 21,
      indexRev: 3,
      revisions: 5,
      heads: 5,
      byStatus: { active: 5 },
      byKind: { episode: 3, boundary: 1, procedure: 1 },
      byScope: { workspace: 5 },
      hostVersion: '0.2.2-rc.5',
      withheld: 0,
      lastInjection: null,
      dbBytes: 1024,
      vector: { mode: 'off', healthy: true },
      memoryRoot: 'C:/tmp/loci',
      usage: [],
      mu: {
        now: 10,
        entries,
        regions: { entrance: 0, digesting: 0, habitat: 0, compressing: 5, forgotten: 0, unknown: 0 },
        parameters: { entranceDepth: 400, recallBase: 30 },
        untracked: 0,
        retireAfter: 0,
      },
      muTrail: [],
      audit: [],
      injections: [],
      pluginVersion: '8.0.0',
      generatedAt: 1_700_000_000_000,
    }),
  ]);

  const { renderer, registrations, restore } = await mountClient({ dock: null });
  try {
    const panel = registrations.find((entryPoint) => entryPoint.slot === 'main');
    const props = { t: (key) => key };
    renderer.reset();
    let tree = renderer.render(panel.component, props);
    await renderer.runEffects();
    renderer.reset();
    tree = renderer.render(panel.component, props);

    const tab = collect(tree, (node) => {
      const kids = Array.isArray(node.children) ? node.children : [node.children];
      return kids.some((child) => child === 'panel.stats') && typeof node.props?.onClick === 'function';
    })[0];
    tab.props.onClick();
    renderer.reset();
    tree = renderer.render(panel.component, props);
    await renderer.runEffects();
    renderer.reset();
    tree = renderer.render(panel.component, props);

    const marks = collect(tree, (node) => typeof node.props?.className === 'string' && node.props.className.includes('loci-axis-star'));
    assert.equal(marks.length, 4, `three single memories and one cluster, each with one mark (saw ${marks.length})`);
    const shapes = marks.map((mark) => String(mark.props.d));
    assert.equal(new Set(shapes).size, 4, 'every mark has a distinct path: no silent fallback to one shape');
  } finally {
    OVERRIDES.length = 0;
    restore();
  }
});

test('the stats tab draws the memory space, and the window pans and zooms', async () => {
  const nodes = [
    { id: 'user:local', kind: 'user', label: 'local', parentId: null, total: 0, byClass: {}, memories: [] },
    {
      id: 'workspace:w1',
      kind: 'workspace',
      label: 'default-workspace',
      parentId: 'user:local',
      total: 3,
      byClass: { episode: 2, boundary: 1 },
      memories: [
        { id: 'm_1', title: '第一条记忆', class: 'episode', p: 399, region: 'entrance', age: 1, sinceActive: null, injections: 0, reads: 0, bytes: 40, pinned: false },
        { id: 'm_2', title: '第二条记忆', class: 'boundary', p: 398, region: 'entrance', age: 2, sinceActive: 1, injections: 1, reads: 0, bytes: 30, pinned: false },
      ],
    },
    { id: 'orphan:scope', kind: 'unattached', label: 'orphan:scope', parentId: null, total: 2, byClass: { episode: 2 }, memories: [] },
  ];

  OVERRIDES.unshift([
    /\/space/,
    () => ({
      tree: { nodes, roots: ['user:local', 'orphan:scope'] },
      shape: { now: 12.5, total: 3, regions: { entrance: 3, digesting: 0, habitat: 0, compressing: 0, forgotten: 0, unknown: 0 }, untracked: 0, ages: null },
      generatedAt: 1_700_000_000_000,
    }),
  ]);

  const { renderer, registrations, restore } = await mountClient({ dock: null });
  try {
    const panel = registrations.find((entry) => entry.slot === 'main');
    const props = { t: (key) => key };
    renderer.reset();
    renderer.render(panel.component, props);
    await renderer.runEffects();
    renderer.reset();
    let tree = renderer.render(panel.component, props);

    const tab = collect(tree, (node) => {
      const kids = Array.isArray(node.children) ? node.children : [node.children];
      return kids.some((child) => child === 'panel.stats') && typeof node.props?.onClick === 'function';
    })[0];
    assert.ok(tab, 'the stats tab control must be reachable');
    tab.props.onClick();

    const settle = async () => {
      renderer.reset();
      let view = renderer.render(panel.component, props);
      await renderer.runEffects();
      renderer.reset();
      view = renderer.render(panel.component, props);
      return view;
    };

    tree = await settle();
    const byClass = (view, name) =>
      collect(view, (node) => typeof node.props?.className === 'string' && node.props.className.split(/\s+/).includes(name));

    const map = byClass(tree, 'loci-map');
    assert.equal(map.length, 1, 'the memory space is a window with a board inside it');
    const svg = byClass(tree, 'loci-map-svg');
    assert.equal(svg.length, 1, 'the board is drawn as svg');

    const minimap = byClass(tree, 'loci-minimap');
    assert.equal(minimap.length, 1, 'the board carries a minimap, because it has no edges to find');
    const viewRect = byClass(tree, 'loci-minimap-view');
    assert.equal(viewRect.length, 1, 'the minimap shows where the window is looking');

    const drawn = byClass(tree, 'loci-tree-node');
    assert.equal(drawn.length, 3, 'every node is drawn');

    // A branch is now a group (underlay + core + optional pulse), so the unit is the group, not every path carrying "edge" in its class.
    const edges = collect(svg[0], (node) => typeof node.props?.className === 'string' && /(^|\s)loci-map-branch(\s|$)/.test(node.props.className));
    assert.equal(edges.length, 2, 'one branch per non-root node');
    const dashed = collect(svg[0], (node) => typeof node.props?.className === 'string' && /(^|\s)loci-map-edge(\s|$)/.test(node.props.className) && String(node.props.strokeDasharray ?? '').length > 0);
    assert.equal(dashed.length, 1, 'the branch with no provenance row is marked as incomplete');

    const board = () => collect(tree, (node) => node.type === 'g' && typeof node.props?.transform === 'string' && node.props.transform.includes('scale'))[0];
    const before = board()?.props.transform;
    assert.ok(before, 'the board has a camera transform');

    // Scroll to zoom: the window stays put, the board grows. Without this the picture is a static drawing again.
    map[0].props.onWheel({
      deltaY: -600,
      clientX: 480,
      clientY: 210,
      currentTarget: { getBoundingClientRect: () => ({ left: 0, top: 0, width: 960, height: 420 }) },
      preventDefault() {},
    });
    tree = await settle();
    const after = board()?.props.transform;
    assert.notEqual(after, before, 'scrolling changes the board transform');

    const scaleOf = (transform) => Number(String(transform).match(/scale\(([\d.]+)\)/)?.[1] ?? 0);
    assert.ok(scaleOf(after) > scaleOf(before), 'scrolling up zooms in');

    // Once the zoom is deep enough, each memory under a node is a leaf with a twig joining it to the node.
    const leaves = byClass(tree, 'loci-map-leaf');
    const twigs = byClass(tree, 'loci-map-twig');
    assert.ok(leaves.length >= 2, `the workspace's memories are drawn as leaves (saw ${leaves.length})`);
    assert.equal(twigs.length, leaves.length, 'every leaf has exactly one twig');

    // Drag to pan: pointer down, move, up.
    const mapNow = byClass(tree, 'loci-map')[0];
    mapNow.props.onPointerDown({
      button: 0,
      clientX: 400,
      clientY: 200,
      currentTarget: { getBoundingClientRect: () => ({ left: 0, top: 0, width: 960, height: 420 }) },
    });
    tree = await settle();
    byClass(tree, 'loci-map')[0].props.onPointerMove({
      clientX: 460,
      clientY: 240,
      currentTarget: { getBoundingClientRect: () => ({ left: 0, top: 0, width: 960, height: 420 }) },
    });
    tree = await settle();
    byClass(tree, 'loci-map')[0].props.onPointerUp({});
    tree = await settle();
    const panned = board()?.props.transform;
    assert.notEqual(panned, after, 'dragging moves the board');

    // Click a node: its memories are listed, so the map leads somewhere instead of being decoration.
    const workspaceNode = collect(tree, (node) => node.type === 'circle' && String(node.props?.className ?? '').includes('loci-tree-node') && String(node.props?.className ?? '').includes('is-workspace'))[0];
    assert.ok(workspaceNode, 'the workspace node is drawn');
    workspaceNode.props.onClick({ stopPropagation() {} });
    tree = await settle();

    const rows = byClass(tree, 'loci-map-row');
    assert.equal(rows.length, 2, 'clicking a node lists what hangs off it');
    const titles = rows.map((row) => String(row.children?.[1]?.children ?? ''));
    assert.deepEqual(titles.sort(), ['第一条记忆', '第二条记忆'].sort(), 'the rows are the node\'s memories');

    // Selection is a state the reader left behind, so it must be visible after the click: one selected group, and its halo drawn *before*
    // the node so the ring sits under the class colour instead of hiding it.
    const selectedGroups = byClass(tree, 'is-selected');
    assert.equal(selectedGroups.length, 1, 'the clicked node keeps a selected state');
    const kids = Array.isArray(selectedGroups[0].children) ? selectedGroups[0].children : [selectedGroups[0].children];
    const haloIndex = kids.findIndex((child) => String(child?.props?.className ?? '').includes('loci-map-halo'));
    const nodeIndex = kids.findIndex((child) => String(child?.props?.className ?? '').includes('loci-tree-node'));
    assert.ok(haloIndex >= 0, 'the selected node has a halo');
    assert.ok(haloIndex < nodeIndex, 'the halo is drawn under the node, not over it');
  } finally {
    OVERRIDES.length = 0;
    restore();
  }
});

test('the drawn board stays inside its window after the camera transform', async () => {
  // A board is only usable if what it draws lands inside the window it is seen through. The layout works in world coordinates and the
  // camera maps them into the viewBox, so this asserts against the mapped position — the earlier version checked raw layout numbers
  // and passed while the picture was off-screen.
  const sessions = Array.from({ length: 10 }, (_, index) => ({
    id: `session:s${index}`,
    kind: 'session',
    label: '',
    parentId: 'workspace:w1',
    total: index === 0 ? 2 : 0,
    byClass: index === 0 ? { episode: 2 } : {},
    memories: index === 0
      ? [{ id: 'm_x', title: '一条记忆', class: 'episode', p: 399, region: 'entrance', age: 1, sinceActive: null, injections: 0, reads: 0, bytes: 20, pinned: false }]
      : [],
  }));
  const nodes = [
    { id: 'user:local', kind: 'user', label: 'local', parentId: null, total: 0, byClass: {}, memories: [] },
    { id: 'device:d1', kind: 'device', label: 'DESKTOP', parentId: 'user:local', total: 0, byClass: {}, memories: [] },
    { id: 'agent:a1', kind: 'agent', label: 'DeepSeek Harness 0.2.2-rc.5', parentId: 'device:d1', total: 0, byClass: {}, memories: [] },
    { id: 'agent:a2', kind: 'agent', label: 'DeepSeek Harness unknown', parentId: 'device:d1', total: 0, byClass: {}, memories: [] },
    { id: 'workspace:w1', kind: 'workspace', label: 'default-workspace', parentId: 'agent:a1', total: 9, byClass: { episode: 9 }, memories: [] },
    { id: 'workspace:w2', kind: 'workspace', label: 'skill-extractor', parentId: 'agent:a1', total: 0, byClass: {}, memories: [] },
    ...sessions,
  ];

  OVERRIDES.unshift([
    /\/space/,
    () => ({
      tree: { nodes, roots: ['user:local'] },
      shape: { now: 17, total: 9, regions: { entrance: 9, digesting: 0, habitat: 0, compressing: 0, forgotten: 0, unknown: 0 }, untracked: 0, ages: null },
      generatedAt: 1_700_000_000_000,
    }),
  ]);

  const { renderer, registrations, restore } = await mountClient({ dock: null });
  try {
    const panel = registrations.find((entry) => entry.slot === 'main');
    const props = { t: (key) => key };
    renderer.reset();
    renderer.render(panel.component, props);
    await renderer.runEffects();
    renderer.reset();
    let tree = renderer.render(panel.component, props);
    const tab = collect(tree, (node) => {
      const kids = Array.isArray(node.children) ? node.children : [node.children];
      return kids.some((child) => child === 'panel.stats') && typeof node.props?.onClick === 'function';
    })[0];
    tab.props.onClick();
    renderer.reset();
    tree = renderer.render(panel.component, props);
    await renderer.runEffects();
    renderer.reset();
    tree = renderer.render(panel.component, props);

    const svg = collect(tree, (node) => String(node.props?.className ?? '').includes('loci-map-svg'))[0];
    assert.ok(svg, 'the board svg must render');
    const [, , width, height] = String(svg.props.viewBox).split(/\s+/).map(Number);

    const board = collect(tree, (node) => node.type === 'g' && typeof node.props?.transform === 'string' && node.props.transform.includes('scale'))[0];
    const translate = String(board.props.transform).match(/translate\(([-\d.]+) ([-\d.]+)\)/);
    const scale = Number(String(board.props.transform).match(/scale\(([\d.]+)\)/)?.[1] ?? 1);
    const [tx, ty] = [Number(translate?.[1] ?? 0), Number(translate?.[2] ?? 0)];
    const mapX = (x) => tx + Number(x) * scale;
    const mapY = (y) => ty + Number(y) * scale;

    const dots = collect(board, (node) => String(node.props?.className ?? '').startsWith('loci-tree-node'));
    assert.equal(dots.length, nodes.length, 'every node is drawn');
    for (const dot of dots) {
      const x = mapX(dot.props.cx);
      const y = mapY(dot.props.cy);
      const r = Number(dot.props.r) * scale;
      assert.ok(x - r >= 0 && x + r <= width, `node must land inside the window horizontally (${x.toFixed(1)} of ${width})`);
      assert.ok(y - r >= 0 && y + r <= height, `node must land inside the window vertically (${y.toFixed(1)} of ${height})`);
    }

    // World coordinates are unaffected by a uniform scale, so overlap is checked there.
    for (let i = 0; i < dots.length; i += 1) {
      for (let j = i + 1; j < dots.length; j += 1) {
        const dx = Number(dots[i].props.cx) - Number(dots[j].props.cx);
        const dy = Number(dots[i].props.cy) - Number(dots[j].props.cy);
        const apart = Math.hypot(dx, dy);
        const needed = Number(dots[i].props.r) + Number(dots[j].props.r);
        assert.ok(apart >= needed, `nodes ${dots[i].props.key} and ${dots[j].props.key} overlap: ${apart.toFixed(1)} < ${needed.toFixed(1)}`);
      }
    }
  } finally {
    OVERRIDES.length = 0;
    restore();
  }
});

test('the hover card stays inside the window instead of being clipped', async () => {
  // The card used to be positioned in board units (960×420) while CSS `left/top` are pixels, so it drifted away from the cursor and,
  // near the bottom edge, was cut in half by the window's overflow. Both halves of that bug are visible in the same assertion: the
  // card must be inside the box, and it must not hang below the pointer when there is no room.
  const nodes = [
    { id: 'user:local', kind: 'user', label: 'local', parentId: null, total: 0, byClass: {}, memories: [] },
    {
      id: 'workspace:w1',
      kind: 'workspace',
      label: 'default-workspace',
      parentId: 'user:local',
      total: 2,
      byClass: { episode: 2 },
      memories: [
        { id: 'm_1', title: '一条记忆', class: 'episode', p: 399, region: 'entrance', age: 1, sinceActive: null, injections: 0, reads: 0, bytes: 20, pinned: false },
      ],
    },
  ];

  OVERRIDES.unshift([
    /\/space/,
    () => ({
      tree: { nodes, roots: ['user:local'] },
      shape: { now: 10, total: 2, regions: { entrance: 2, digesting: 0, habitat: 0, compressing: 0, forgotten: 0, unknown: 0 }, untracked: 0, ages: null },
      generatedAt: 1_700_000_000_000,
    }),
  ]);

  const { renderer, registrations, restore } = await mountClient({ dock: null });
  try {
    const panel = registrations.find((entry) => entry.slot === 'main');
    const props = { t: (key) => key };
    const settle = async () => {
      renderer.reset();
      let view = renderer.render(panel.component, props);
      await renderer.runEffects();
      renderer.reset();
      view = renderer.render(panel.component, props);
      return view;
    };

    let tree = await settle();
    const tab = collect(tree, (node) => {
      const kids = Array.isArray(node.children) ? node.children : [node.children];
      return kids.some((child) => child === 'panel.stats') && typeof node.props?.onClick === 'function';
    })[0];
    tab.props.onClick();
    tree = await settle();

    const box = { left: 0, top: 0, width: 1000, height: 420 };
    const circle = collect(tree, (node) => node.type === 'circle' && String(node.props?.className ?? '').includes('loci-tree-node') && String(node.props?.className ?? '').includes('is-workspace'))[0];
    assert.ok(circle, 'the workspace node is drawn');

    // Hover near the bottom edge: there is no room below, so the card has to go above the pointer.
    circle.props.onMouseEnter({ clientX: 800, clientY: 405, currentTarget: { getBoundingClientRect: () => box } });
    tree = await settle();

    const tip = collect(tree, (node) => String(node.props?.className ?? '').split(/\s+/).includes('loci-map-tip'))[0];
    assert.ok(tip, 'hovering a node shows a card');
    const left = Number(String(tip.props.style.left).replace('px', ''));
    const top = Number(String(tip.props.style.top).replace('px', ''));
    assert.ok(left >= 6 && left <= box.width - 236 - 6, `left ${left} must be clamped inside the window`);
    assert.ok(top >= 6 && top <= box.height - 75 - 6, `top ${top} must be clamped inside the window`);
    assert.ok(top < 405, 'with no room below, the card flips above the pointer');
  } finally {
    OVERRIDES.length = 0;
    restore();
  }
});

test('the list view and the agent label both keep what identifies a node', async () => {
  // Two things a reader needs and the board was dropping: an agent's version (head-truncation gave every agent the same label), and
  // a view that works without pointing — the list.
  const nodes = [
    { id: 'user:local', kind: 'user', label: 'local', parentId: null, total: 0, byClass: {}, memories: [] },
    { id: 'agent:a1', kind: 'agent', label: 'DeepSeek Harness 0.2.2-rc.5', parentId: 'user:local', total: 5, byClass: { episode: 5 }, memories: [] },
    { id: 'agent:a2', kind: 'agent', label: 'DeepSeek Harness unknown', parentId: 'user:local', total: 1, byClass: { episode: 1 }, memories: [] },
  ];

  OVERRIDES.unshift([
    /\/space/,
    () => ({
      tree: { nodes, roots: ['user:local'] },
      shape: { now: 9, total: 6, regions: { entrance: 6, digesting: 0, habitat: 0, compressing: 0, forgotten: 0, unknown: 0 }, untracked: 0, ages: null },
      generatedAt: 1_700_000_000_000,
    }),
  ]);

  const { renderer, registrations, restore } = await mountClient({ dock: null });
  try {
    const panel = registrations.find((entry) => entry.slot === 'main');
    const props = { t: (key) => key };
    const settle = async () => {
      renderer.reset();
      let view = renderer.render(panel.component, props);
      await renderer.runEffects();
      renderer.reset();
      view = renderer.render(panel.component, props);
      return view;
    };

    let tree = await settle();
    const tab = collect(tree, (node) => {
      const kids = Array.isArray(node.children) ? node.children : [node.children];
      return kids.some((child) => child === 'panel.stats') && typeof node.props?.onClick === 'function';
    })[0];
    tab.props.onClick();
    tree = await settle();

    // Labels are a `<text>` with a tag `<tspan>` and one `<tspan>` per wrapped line, so the string is one level deeper than it used to be.
    const textOf = (node) => {
      if (typeof node === 'string') return node;
      if (node === null || node === undefined) return '';
      if (Array.isArray(node)) return node.map(textOf).join('');
      const kids = node.children === undefined ? [] : Array.isArray(node.children) ? node.children : [node.children];
      return kids.map(textOf).join('');
    };
    const texts = collect(tree, (node) => node.type === 'text').map(textOf);
    assert.ok(texts.some((text) => text.includes('dsh@0.2.2-rc.5')), `the agent keeps its version (saw ${texts.join(' | ')})`);
    assert.ok(texts.some((text) => text.includes('dsh@unknown')), 'the other agent keeps its own distinguisher');

    // Switch to the list: rows appear, in tree order, with counts.
    const listButton = collect(tree, (node) => {
      const kids = Array.isArray(node.children) ? node.children : [node.children];
      return kids.some((child) => child === 'panel.viewList') && typeof node.props?.onClick === 'function';
    })[0];
    assert.ok(listButton, 'the list toggle is reachable');
    listButton.props.onClick();
    tree = await settle();

    const rows = collect(tree, (node) => typeof node.props?.className === 'string' && node.props.className.split(/\s+/).includes('loci-tree-row'));
    assert.equal(rows.length, 3, 'every node appears in the list');
    const totals = collect(tree, (node) => typeof node.props?.className === 'string' && node.props.className === 'loci-tree-total').map((node) => String(node.children));
    assert.deepEqual(totals, ['0', '5', '1'], 'the list carries the counts');
  } finally {
    OVERRIDES.length = 0;
    restore();
  }
});

test('a leaf is sized by its bytes and marked when it is over the hard line', async () => {
  // A fixed dot wastes the one free visual channel. Size carries the byte count (log-scaled, because 268 B to 1241 B would make the
  // small ones invisible linearly), and the over-hard mark is the only thing on the board that asks for an action.
  const memories = [
    { id: 'm_small', title: '短记忆', class: 'episode', p: 399, region: 'entrance', age: 1, sinceActive: null, injections: 0, reads: 0, bytes: 300, pinned: false, budget: { bytes: 300, suggested: 1400, hard: 1867, over: 'none' } },
    { id: 'm_big', title: '长记忆', class: 'episode', p: 398, region: 'entrance', age: 2, sinceActive: null, injections: 0, reads: 0, bytes: 1500, pinned: false, budget: { bytes: 1500, suggested: 1400, hard: 1867, over: 'suggested' } },
    { id: 'm_huge', title: '超标记忆', class: 'episode', p: 397, region: 'entrance', age: 3, sinceActive: null, injections: 0, reads: 0, bytes: 2000, pinned: false, budget: { bytes: 2000, suggested: 1400, hard: 1867, over: 'hard' } },
  ];
  const nodes = [
    { id: 'user:local', kind: 'user', label: 'local', parentId: null, total: 0, byClass: {}, memories: [] },
    { id: 'workspace:w1', kind: 'workspace', label: 'default-workspace', parentId: 'user:local', total: 3, byClass: { episode: 3 }, memories },
  ];

  OVERRIDES.unshift([
    /\/space/,
    () => ({
      tree: { nodes, roots: ['user:local'] },
      shape: { now: 10, total: 3, regions: { entrance: 3, digesting: 0, habitat: 0, compressing: 0, forgotten: 0, unknown: 0 }, untracked: 0, ages: null },
      generatedAt: 1_700_000_000_000,
    }),
  ]);

  const { renderer, registrations, restore } = await mountClient({ dock: null });
  try {
    const panel = registrations.find((entry) => entry.slot === 'main');
    const props = { t: (key) => key };
    const settle = async () => {
      renderer.reset();
      let view = renderer.render(panel.component, props);
      await renderer.runEffects();
      renderer.reset();
      view = renderer.render(panel.component, props);
      return view;
    };

    let tree = await settle();
    const tab = collect(tree, (node) => {
      const kids = Array.isArray(node.children) ? node.children : [node.children];
      return kids.some((child) => child === 'panel.stats') && typeof node.props?.onClick === 'function';
    })[0];
    tab.props.onClick();
    tree = await settle();

    // Zoom in so the leaves exist.
    const map = collect(tree, (node) => String(node.props?.className ?? '').split(/\s+/).includes('loci-map'))[0];
    map.props.onWheel({
      deltaY: -900,
      clientX: 480,
      clientY: 210,
      currentTarget: { getBoundingClientRect: () => ({ left: 0, top: 0, width: 960, height: 420 }) },
      preventDefault() {},
    });
    tree = await settle();

    const leaves = collect(tree, (node) => String(node.props?.className ?? '').startsWith('loci-map-leaf'));
    assert.equal(leaves.length, 3, 'one leaf per memory');

    const radiusOf = (index) => Number(leaves[index].props.r);
    assert.ok(radiusOf(1) > radiusOf(0), 'a bigger memory draws a bigger leaf');
    assert.ok(radiusOf(2) > radiusOf(1), 'and the largest draws the largest');

    const over = leaves.filter((leaf) => String(leaf.props.className).includes('is-over'));
    assert.equal(over.length, 1, 'only the memory over the hard line is marked');
    assert.ok(String(over[0].props.className).includes('is-episode'), 'the mark sits on the leaf that owns it');
  } finally {
    OVERRIDES.length = 0;
    restore();
  }
});

test('the feed pairs each size with its allowance, and the card draws the bar', async () => {
  // Two complaints, one test. The feed said "1211 B" — half a fact, because whether that is a problem depends on the allowance. The card
  // said the age on the line above the numbers that belong with it, and had no way to show "how much room is left" at all.
  OVERRIDES.unshift([
    /\/activity/,
    () => ({
      items: [
        {
          id: 'm_1',
          action: 'added',
          chain: ['write', 'added'],
          ts: 1_700_000_000_000,
          title: '一条记忆',
          class: 'episode',
          scope: 'workspace',
          age: 3,
          p: 390,
          bytes: 1211,
          budget: { bytes: 1211, suggested: 1400, hard: 1867, over: 'none' },
        },
      ],
      digest: { events: 1 },
      generatedAt: 1_700_000_000_000,
    }),
  ]);
  OVERRIDES.unshift([
    /\/stats/,
    () => ({
      schemaVersion: 21,
      indexRev: 3,
      revisions: 5,
      heads: 1,
      byStatus: { active: 1 },
      byKind: { episode: 1 },
      byScope: { workspace: 1 },
      hostVersion: '0.2.2-rc.5',
      withheld: 0,
      lastInjection: null,
      dbBytes: 1024,
      vector: { mode: 'off', healthy: true },
      memoryRoot: 'C:/tmp/loci',
      usage: [{ id: 'm_1', status: 'active', injections: 0, reads: 0, title: '一条记忆' }],
      mu: {
        now: 10,
        entries: [
          {
            id: 'm_1',
            title: '一条记忆',
            class: 'episode',
            p: 390,
            region: 'entrance',
            pinned: false,
            injections: 0,
            sinceRecall: null,
            sinceActive: null,
            age: 3,
            bytes: 1211,
            budget: { bytes: 1211, suggested: 1400, hard: 1867, over: 'none' },
            tracked: true,
          },
        ],
        regions: { entrance: 1, digesting: 0, habitat: 0, compressing: 0, forgotten: 0, unknown: 0 },
        parameters: { entranceDepth: 400, recallBase: 30 },
        untracked: 0,
        retireAfter: 0,
      },
      muTrail: [],
      audit: [],
      injections: [],
      pluginVersion: '8.0.0',
      generatedAt: 1_700_000_000_000,
    }),
  ]);

  const { renderer, registrations, restore } = await mountClient({ dock: null });
  try {
    const panel = registrations.find((entry) => entry.slot === 'main');
    // A templated label only becomes "1211 ≤1400" after substitution, so this test translates the few templates it asserts on.
    const dictionary = {
      'panel.bytesOf': '{bytes} ≤{allowed}',
      'panel.bytesTriple': '{bytes} | {suggested} / {hard}',
      'panel.bytesOfTip': 'suggested {suggested} B · hard {hard} B',
      'card.age': '{n}μ',
      'card.budgetTip': '{bytes} B of {allowed} B suggested ({hard} B hard)',
    };
    const props = { t: (key) => dictionary[key] ?? key };
    renderer.reset();
    renderer.render(panel.component, props);
    await renderer.runEffects();
    renderer.reset();
    let tree = renderer.render(panel.component, props);
    await renderer.runEffects();
    renderer.reset();
    tree = renderer.render(panel.component, props);

    // Open the feed tab explicitly, then let its own fetch settle.
    const feedTab = collect(tree, (node) => {
      const kids = Array.isArray(node.children) ? node.children : [node.children];
      return kids.some((child) => child === 'panel.feed') && typeof node.props?.onClick === 'function';
    })[0];
    assert.ok(feedTab, 'the feed tab control must be reachable');
    feedTab.props.onClick();
    for (let round = 0; round < 3; round += 1) {
      renderer.reset();
      tree = renderer.render(panel.component, props);
      await renderer.runEffects();
    }
    renderer.reset();
    tree = renderer.render(panel.component, props);

    const textOf = (node) => {
      if (typeof node === 'string') return node;
      if (node === null || node === undefined) return '';
      if (Array.isArray(node)) return node.map(textOf).join('');
      const kids = node.children === undefined ? [] : Array.isArray(node.children) ? node.children : [node.children];
      return kids.map(textOf).join('');
    };
    const allText = textOf(tree);
    // size | suggested / hard
    assert.ok(
      allText.includes('1211') && allText.includes('1400') && allText.includes('1867'),
      `the feed row carries size, suggestion and ceiling (saw ${allText.slice(0, 300)})`,
    );

    // The card is not part of the panel: it is registered in its own slot, and asserting on it here was looking in the wrong tree.
    const card = registrations.find((entry) => entry.slot === 'sidebar.footer.action');
    assert.ok(card, 'the sidebar card is registered');

    renderer.reset();
    let cardTree = renderer.render(card.component, { t: (key) => dictionary[key] ?? key, wide: true, openPanel: () => {} });
    await renderer.runEffects();
    renderer.reset();
    cardTree = renderer.render(card.component, { t: (key) => dictionary[key] ?? key, wide: true, openPanel: () => {} });

    const byClass = (name) =>
      collect(cardTree, (node) => String(node.props?.className ?? '').split(/\s+/).includes(name));

    const bar = byClass('loci-card-budget');
    assert.equal(bar.length, 1, 'the card draws a budget bar on the identity row');
    const fill = byClass('loci-card-budget-fill')[0];
    const mark = byClass('loci-card-budget-mark')[0];
    assert.ok(fill, 'the bar has a fill');
    assert.ok(mark, 'and a mark for the suggested size');
    // 1211 / 1867 hard ≈ 64.9%
    assert.ok(Math.abs(Number(String(fill.props.style.width).replace('%', '')) - 64.9) < 0.5, 'the fill is bytes over the hard line');
    // 1400 / 1867 ≈ 75.0%
    assert.ok(Math.abs(Number(String(mark.props.style.left).replace('%', '')) - 75.0) < 0.5, 'the mark sits at the suggested size');

    const age = byClass('loci-card-age')[0];
    assert.ok(age, 'the age is on the counts line');
    assert.match(String(age.children), /μ$/, 'and carries the unit without the word "old"');
    assert.ok(!String(age.children).includes('old'), 'the word "old" is gone');
    // This entry has never been used (`sinceActive: null`). Number(null) is 0, so the old finite check
    // printed "woken 0μ" — claiming it had just been woken when it never had.
    const statsLine = byClass('loci-card-stats')[0];
    assert.ok(statsLine, 'the counts line is drawn');
    assert.ok(!textOf(statsLine).includes('card.woken'), 'a never-used entry does not claim woken 0μ');

    // The compact star is drawn inside an inset plot: its 22px box plus pulse glow used to poke out of the card at
    // the right end and turn the host's docked session panel into a horizontal scroller. The gutter is half the symbol
    // (5 * starScale) + 6px for the glow/drop-shadow; the star and the track both live inside it.
    const axis = byClass('loci-axis-compact')[0];
    assert.ok(axis, 'the card draws the compact axis');
    const plot = byClass('loci-axis-plot')[0];
    assert.ok(plot, 'the compact axis has an inset plot');
    assert.equal(plot.props.style.left, '17px', '22px star (starScale 2.2) reserves 11px half + 6px glow gutter');
    assert.equal(plot.props.style.right, '17px');
    const sym = byClass('loci-sym')[0];
    assert.ok(sym, 'the latest entry has a star');
    assert.equal(collect(plot, (node) => node === sym).length, 1, 'the star is laid out relative to the inset plot, not the full card');
    const track = byClass('loci-axis-track')[0];
    assert.ok(collect(plot, (node) => node === track).length === 1, 'the track shares the star plot horizontal bounds');
    assert.equal(String(sym.props.style.width), '22px', 'the visible star keeps its full size');
  } finally {
    OVERRIDES.length = 0;
    restore();
  }
});

test('the fallback card offers dsh-panel-dock only while the dock is absent', async () => {
  const pass = { t: (key) => key, wide: true, openPanel: () => {} };
  const renderCard = async (renderer, card) => {
    renderer.reset();
    renderer.render(card.component, pass);
    await renderer.runEffects();
    renderer.reset();
    return renderer.render(card.component, pass);
  };

  // No dock at all: the quiet hint is shown.
  let mounted = await mountClient({});
  try {
    const card = mounted.registrations.find((entry) => entry.slot === 'sidebar.footer.action');
    assert.ok(card, 'the sidebar card must be registered');
    const tree = await renderCard(mounted.renderer, card);
    const hint = collect(tree, (node) => node.props?.className === 'loci-card-dock-hint')[0];
    assert.ok(hint, 'the fallback shows the companion hint when no dock is present');
  } finally {
    mounted.restore();
  }

  // A dock exists but does not hold this card (e.g. mid-reload): fallback draws, no hint.
  mounted = await mountClient({ dock: { has: () => false } });
  try {
    const card = mounted.registrations.find((entry) => entry.slot === 'sidebar.footer.action');
    const tree = await renderCard(mounted.renderer, card);
    assert.ok(tree, 'the fallback still draws while the dock does not hold the card');
    const hint = collect(tree, (node) => node.props?.className === 'loci-card-dock-hint')[0];
    assert.equal(hint, undefined, 'the hint must not flash while a dock exists');
  } finally {
    mounted.restore();
  }

  // The dock holds the card: the fallback draws nothing.
  mounted = await mountClient({ dock: { has: () => true } });
  try {
    const card = mounted.registrations.find((entry) => entry.slot === 'sidebar.footer.action');
    const tree = await renderCard(mounted.renderer, card);
    assert.ok(tree === null || tree === undefined, 'nothing is drawn while the dock holds the card');
  } finally {
    mounted.restore();
  }
});

test('the dock hint opens a dialog, and only its install button calls the host route', async () => {
  const mounted = await mountClient({});
  const originalFetch = globalThis.fetch;
  const posts = [];
  try {
    const card = mounted.registrations.find((entry) => entry.slot === 'sidebar.footer.action');
    const pass = { t: (key) => key, wide: true, openPanel: () => {} };
    const render = async () => {
      mounted.renderer.reset();
      mounted.renderer.render(card.component, pass);
      await mounted.renderer.runEffects();
      mounted.renderer.reset();
      return mounted.renderer.render(card.component, pass);
    };
    globalThis.fetch = (url, options) => {
      if (String(url).includes('/install-panel-dock')) {
        posts.push({ url: String(url), method: options?.method });
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, application: 'applied' }) });
      }
      return originalFetch(url, options);
    };

    let tree = await render();
    const hint = collect(tree, (node) => node.props?.className === 'loci-card-dock-hint')[0];
    assert.ok(hint, 'the hint must be there to click');
    assert.equal(posts.length, 0, 'rendering the card installs nothing');

    hint.props.onClick({ stopPropagation: () => {} });
    tree = await render();
    assert.ok(collect(tree, (node) => node.props?.className === 'loci-dock-dialog')[0], 'the dialog opens');
    assert.equal(posts.length, 0, 'opening the dialog installs nothing');

    // The dialog lives inside the card root, which is a button that opens the Memory panel. A click anywhere inside
    // the dialog (Not now, Install, the backdrop) or Enter/Space on a dialog button must not reach that root handler.
    // Seen on the rc.4 desktop fallback: pressing "Not now" opened the Memory panel underneath.
    const backdrop = collect(tree, (node) => node.props?.className === 'loci-dock-backdrop')[0];
    assert.ok(backdrop, 'the dialog is wrapped in its backdrop');
    let clickStopped = false;
    backdrop.props.onClick({ target: {}, currentTarget: {}, stopPropagation: () => { clickStopped = true; } });
    assert.equal(clickStopped, true, 'a click inside the dialog never bubbles to the card root');
    let enterStopped = false;
    backdrop.props.onKeyDown({ key: 'Enter', stopPropagation: () => { enterStopped = true; } });
    assert.equal(enterStopped, true, 'Enter inside the dialog never bubbles to the card root key handler');
    let escapeStopped = false;
    backdrop.props.onKeyDown({ key: 'Escape', stopPropagation: () => { escapeStopped = true; } });
    assert.equal(escapeStopped, false, 'Escape still reaches the window listener that closes the dialog');

    const install = collect(tree, (node) => node.props?.className === 'loci-dock-btn is-primary')[0];
    assert.ok(install, 'the dialog has a primary install button');
    await install.props.onClick();
    assert.equal(posts.length, 1, 'the button is what triggers the host route');
    assert.equal(posts[0].method, 'POST');
    assert.match(posts[0].url, /\/api\/loci\/install-panel-dock$/);

    tree = await render();
    assert.ok(collect(tree, (node) => node.props?.className === 'loci-dock-ok')[0], 'a successful install is reported in the dialog');
  } finally {
    globalThis.fetch = originalFetch;
    mounted.restore();
  }
});

test("the archive tab expands an entry's quoted evidence in place", async () => {
  // R37: an archived entry could be listed and restored, and its evidence was only reachable by
  // leaving the list for the detail view. The Evidence control must show the quote in the row.
  OVERRIDES.unshift([
    /\/archived/,
    () => ({
      entries: [
        {
          id: 'm_9',
          title: 'archived rule',
          kind: 'episode',
          class: 'boundary',
          archivedAt: 1_700_000_000_000,
          evidence: { quote: 'the quoted observation behind the rule' },
          sourceRef: 's_1',
        },
      ],
      total: 1,
    }),
  ]);
  const { renderer, registrations, restore } = await mountClient({ dock: null });
  try {
    const panel = registrations.find((entry) => entry.slot === 'main');
    const props = { t: (key) => key };
    const render = async () => {
      renderer.reset();
      const tree = renderer.render(panel.component, props);
      await renderer.runEffects();
      return tree;
    };
    await render();
    let tree = await render();

    const tab = collect(tree, (node) => {
      const kids = Array.isArray(node.children) ? node.children : [node.children];
      return kids.some((child) => child === 'panel.archive') && typeof node.props?.onClick === 'function';
    })[0];
    assert.ok(tab, 'the archive tab control must be reachable');
    tab.props.onClick();
    await render();
    tree = await render();

    const toggle = collect(tree, (node) => {
      const kids = Array.isArray(node.children) ? node.children : [node.children];
      return kids.some((child) => child === 'panel.evidence') && typeof node.props?.onClick === 'function';
    })[0];
    assert.ok(toggle, 'the Evidence control must be on the archived row');

    tree = await render();
    const evidence = collect(tree, (node) => node.props?.className === 'loci-evidence')[0];
    assert.equal(evidence, undefined, 'nothing is expanded before the click');

    toggle.props.onClick();
    tree = await render();
    const quote = collect(tree, (node) => node.props?.className === 'loci-evidence')[0];
    assert.ok(quote, 'the evidence block appears in place after the click');
    assert.match(String(quote.children?.[0] ?? ''), /the quoted observation behind the rule/);
  } finally {
    OVERRIDES.length = 0;
    restore();
  }
});

/**
 * A minimal DOM for the no-dock fallback stack. Shape follows rc.2's sidebar: the footer area is a flex column holding
 * the action row (which holds the `sidebar.footer.action` slot) and then the user footer row. An element is "present"
 * for a selector only while it is attached, so removing the stack hides it from querySelector too.
 */
function fakeHostDom(options = {}) {
  const make = (tag) => {
    const el = {
      tagName: tag.toUpperCase(),
      attributes: {},
      style: {},
      children: [],
      parentElement: null,
      get childElementCount() { return this.children.length; },
      get lastElementChild() { return this.children[this.children.length - 1] ?? null; },
      setAttribute(name, value) { this.attributes[name] = String(value); },
      getAttribute(name) { return name in this.attributes ? this.attributes[name] : null; },
      hasAttribute(name) { return name in this.attributes; },
      appendChild(child) { return this.insertBefore(child, null); },
      insertBefore(child, ref) {
        if (child.parentElement) child.remove();
        const at = ref === null || ref === undefined ? this.children.length : this.children.indexOf(ref);
        if (at < 0) throw new Error('reference node is not a child');
        this.children.splice(at, 0, child);
        child.parentElement = this;
        return child;
      },
      remove() {
        const parent = this.parentElement;
        if (!parent) return;
        const at = parent.children.indexOf(this);
        if (at >= 0) parent.children.splice(at, 1);
        this.parentElement = null;
      },
    };
    return el;
  };
  const doc = { created: [], hidden: false, addEventListener() {}, removeEventListener() {} };
  const area = make('div'); area.className = 'wtg9ga_footArea';
  const actions = make('div'); actions.className = 'wtg9ga_footerActions';
  const slot = make('div'); slot.setAttribute('data-slot', 'sidebar.footer.action');
  const settings = make('div'); settings.className = 'wtg9ga_settingsArea';
  area.appendChild(actions);
  actions.appendChild(slot);
  area.appendChild(settings);
  doc.area = area; doc.actions = actions; doc.slot = slot; doc.settings = settings;
  doc._stack = null;
  doc._dockElement = options.dockElement ? make('style') : null;
  if (doc._dockElement) area.appendChild(doc._dockElement);
  doc.createElement = (tag) => { const el = make(tag); doc.created.push(el); return el; };
  doc.querySelector = (selector) => {
    if (selector === '[data-dsh-card-stack]') {
      if (doc._stack && doc._stack.parentElement) return doc._stack;
      const born = doc.created.find((el) => el.hasAttribute('data-dsh-card-stack') && el.parentElement);
      return born ?? null;
    }
    if (selector === '[data-slot="sidebar.footer.action"]') return doc.slot.parentElement ? doc.slot : null;
    if (selector === '[data-dsh-panel-dock]') return doc._dockElement && doc._dockElement.parentElement !== null ? doc._dockElement : null;
    return null;
  };
  /** An already-created stack (another plugin arrived first). It is not counted in `doc.created`. */
  doc.addExistingStack = () => {
    const stack = make('div');
    stack.setAttribute('data-dsh-card-stack', 'sidebar-footer-stack');
    stack.style.cssText = 'display:flex;flex-direction:column;gap:8px;width:100%;min-width:0;box-sizing:border-box;';
    area.insertBefore(stack, settings);
    doc._stack = stack;
    return stack;
  };
  return doc;
}

/** A react-dom stand-in whose createPortal records the call and returns a walkable marker. */
function fakeReactDom() {
  const calls = [];
  return {
    calls,
    reactDom: { createPortal(node, container) { calls.push({ node, container }); return { __portal: true, container, node }; } },
  };
}

const CARD_PROPS = { t: (key) => key, wide: true, openPanel: () => {} };

test('no dock element: the fallback card portals into the shared stack above the user footer', async () => {
  const doc = fakeHostDom();
  const previousDocument = globalThis.document;
  globalThis.document = doc;
  const { calls, reactDom } = fakeReactDom();
  const mounted = await mountClient({ reactDom });
  try {
    const card = mounted.registrations.find((entry) => entry.slot === 'sidebar.footer.action');
    const tree = mounted.renderer.render(card.component, CARD_PROPS);
    assert.equal(tree.__portal, true, 'without a dock the card must be rendered through a portal');
    assert.equal(calls.length, 1, 'one portal call, into the shared stack');
    const stack = tree.container;
    assert.equal(stack, calls[0].container);
    assert.equal(stack.getAttribute('data-dsh-card-stack'), 'sidebar-footer-stack', 'the agreed stack attribute and value');
    assert.deepEqual(
      doc.area.children.map((child) => child.className || child.getAttribute('data-dsh-card-stack')),
      ['wtg9ga_footerActions', 'sidebar-footer-stack', 'wtg9ga_settingsArea'],
      'the stack is inserted into the footer area, just above the user footer row',
    );
    assert.equal(
      stack.style.cssText,
      'display:flex;flex-direction:column;gap:8px;width:100%;min-width:0;box-sizing:border-box;',
      'the container carries the agreed flex column style inline, whoever arrives next',
    );
    assert.equal(doc.created.length, 1, 'exactly one stack element is created');
    assert.equal(tree.node.props.className, 'loci-card-root', 'the portaled child is the normal Memory card root');
  } finally {
    mounted.restore();
    globalThis.document = previousDocument;
  }
});

test('no dock element: a stack created by another plugin is found and reused, not duplicated', async () => {
  const doc = fakeHostDom();
  const existing = doc.addExistingStack();
  const previousDocument = globalThis.document;
  globalThis.document = doc;
  const { reactDom, calls } = fakeReactDom();
  const mounted = await mountClient({ reactDom });
  try {
    const card = mounted.registrations.find((entry) => entry.slot === 'sidebar.footer.action');
    const tree = mounted.renderer.render(card.component, CARD_PROPS);
    assert.equal(tree.__portal, true);
    assert.equal(tree.container, existing, 'the pre-existing stack is used');
    assert.equal(calls[0].container, existing);
    assert.equal(doc.created.length, 0, 'no second stack element is created');
    assert.equal(doc.area.children.filter((child) => child.hasAttribute('data-dsh-card-stack')).length, 1);
  } finally {
    mounted.restore();
    globalThis.document = previousDocument;
  }
});

test('a dock element present keeps the legacy inline fallback; a dock that holds the card draws nothing', async () => {
  const previousDocument = globalThis.document;
  let doc = fakeHostDom({ dockElement: true });
  globalThis.document = doc;
  let { reactDom, calls } = fakeReactDom();
  let mounted = await mountClient({ reactDom });
  try {
    const card = mounted.registrations.find((entry) => entry.slot === 'sidebar.footer.action');
    const tree = mounted.renderer.render(card.component, CARD_PROPS);
    assert.notEqual(tree.__portal, true, 'with a dock element in the page the card stays inline');
    assert.equal(tree.props.className, 'loci-card-root');
    assert.equal(calls.length, 0, 'nothing is portaled into a stack while the dock element exists');
    assert.equal(doc.created.length, 0, 'no stack is created while the dock element exists');
  } finally {
    mounted.restore();
  }

  doc = fakeHostDom();
  globalThis.document = doc;
  ({ reactDom, calls } = fakeReactDom());
  mounted = await mountClient({ reactDom, dock: { has: () => true } });
  try {
    const card = mounted.registrations.find((entry) => entry.slot === 'sidebar.footer.action');
    const tree = mounted.renderer.render(card.component, CARD_PROPS);
    assert.equal(tree, null, 'the dock holds the card: the fallback draws nothing');
    assert.equal(calls.length, 0);
    assert.equal(doc.created.length, 0, 'no stack is created while the dock is in charge');
  } finally {
    mounted.restore();
    globalThis.document = previousDocument;
  }
});

test('without react-dom the fallback stays inline (degradation), and an emptied stack is removed on cleanup', async () => {
  const previousDocument = globalThis.document;
  globalThis.document = fakeHostDom();
  try {
    // Shell without react-dom: the card renders inline where the slot put it; no stack element is created.
    let mounted = await mountClient({});
    let card = mounted.registrations.find((entry) => entry.slot === 'sidebar.footer.action');
    let tree = mounted.renderer.render(card.component, CARD_PROPS);
    assert.notEqual(tree.__portal, true);
    assert.equal(tree.props.className, 'loci-card-root');
    assert.equal(globalThis.document.created.length, 0, 'no portal available means no stack is created');
    mounted.restore();

    // With react-dom: after the card leaves the stack, an empty stack is removed; a stack still holding another card is kept.
    const doc = fakeHostDom();
    globalThis.document = doc;
    const { reactDom } = fakeReactDom();
    mounted = await mountClient({ reactDom });
    try {
      card = mounted.registrations.find((entry) => entry.slot === 'sidebar.footer.action');
      tree = mounted.renderer.render(card.component, CARD_PROPS);
      const stack = tree.container;
      assert.equal(stack.parentElement, doc.area);
      // The stand-in portal does not attach DOM children, so the stack looks empty to cleanup.
      mounted.renderer.runEffects();
      assert.equal(stack.parentElement, null, 'an empty stack is removed by the effect cleanup');
      assert.equal(doc.area.children.some((child) => child.hasAttribute('data-dsh-card-stack')), false);

      // A stack another card still occupies is left alone.
      mounted.renderer.render(card.component, CARD_PROPS);
      const again = doc.created.find((el) => el.hasAttribute('data-dsh-card-stack') && el.parentElement);
      assert.ok(again, 'a fresh stack is created for the next mount');
      again.appendChild({ tagName: 'DIV', children: [], parentElement: null, remove() {} });
      mounted.renderer.runEffects();
      assert.equal(again.parentElement, doc.area, 'a non-empty stack is kept');
    } finally {
      mounted.restore();
    }
  } finally {
    globalThis.document = previousDocument;
  }
});

test('the stack CSS gives the card full width and the agreed order 10', async () => {
  const { readFileSync } = await import('node:fs');
  const client = readFileSync(new URL('../../client.js', import.meta.url), 'utf8');
  assert.match(client, /\[data-dsh-card-stack\]\s*\{[^}]*display:\s*flex[^}]*flex-direction:\s*column[^}]*gap:\s*8px[^}]*width:\s*100%/, 'stack container is a full-width flex column with an 8px gap');
  const child = client.match(/\[data-dsh-card-stack\]\s*>\s*\.loci-card-root\s*\{([^}]*)\}/);
  assert.ok(child, 'cards inside the stack get a rule of their own');
  assert.match(child[1], /width:\s*100%/, 'full width of the stack');
  assert.match(child[1], /margin:\s*0(?:;|\s)/, 'no outer margin inside the stack');
  assert.match(child[1], /order:\s*10(?:;|\s)/, 'order 10: loci before codex-advisor (20) and ustc-quota (30)');
});

test('the dock hint can be dismissed, and stays dismissed for that card version only', async () => {
  const store = new Map();
  const previousStorage = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => { store.set(key, String(value)); },
  };
  const pass = { t: (key) => key, wide: true, openPanel: () => {} };
  const byClass = (tree, name) => collect(tree, (node) => String(node.props?.className ?? '').split(/\s+/).includes(name));
  try {
    let mounted = await mountClient({});
    let card = mounted.registrations.find((entry) => entry.slot === 'sidebar.footer.action');
    const render = async () => {
      mounted.renderer.reset();
      mounted.renderer.render(card.component, pass);
      await mounted.renderer.runEffects();
      mounted.renderer.reset();
      return mounted.renderer.render(card.component, pass);
    };
    let tree = await render();
    assert.equal(byClass(tree, 'loci-card-dock-hint').length, 1, 'the hint is shown first');
    const close = byClass(tree, 'loci-card-dock-close')[0];
    assert.ok(close, 'the hint row carries a close control');
    assert.equal(close.props['aria-label'], 'card.dockDismiss', 'the close control is labelled');
    let stopped = false;
    close.props.onClick({ stopPropagation: () => { stopped = true; } });
    assert.equal(stopped, true, 'closing the hint does not open the Memory panel underneath');
    tree = await render();
    assert.equal(byClass(tree, 'loci-card-dock-hint').length, 0, 'the hint is gone after closing');
    assert.equal(byClass(tree, 'loci-dock-dialog').length, 0, 'closing the hint never opens the install dialog');
    assert.ok(byClass(tree, 'loci-card-root').length === 1, 'the card itself stays');
    assert.equal(store.get('dsh-loci.dockHint.dismissed'), '8.0.0', 'the card version the hint was dismissed on is remembered');
    mounted.restore();

    // A fresh mount on the same version: the hint stays closed.
    mounted = await mountClient({});
    card = mounted.registrations.find((entry) => entry.slot === 'sidebar.footer.action');
    tree = await render();
    assert.equal(byClass(tree, 'loci-card-dock-hint').length, 0, 'a remount on the same version keeps the hint closed');
    mounted.restore();

    // A new card version: it may show the hint once again.
    store.set('dsh-loci.dockHint.dismissed', '7.2.1');
    mounted = await mountClient({});
    card = mounted.registrations.find((entry) => entry.slot === 'sidebar.footer.action');
    tree = await render();
    assert.equal(byClass(tree, 'loci-card-dock-hint').length, 1, 'a different (newer) card version shows the hint again');
    mounted.restore();
  } finally {
    globalThis.localStorage = previousStorage;
  }
});

test('while the dock is absent the top-left logo opens the install dialog, not the Memory panel', async () => {
  const pass = { t: (key) => key, wide: true, openPanel: () => { opened += 1; } };
  let opened = 0;
  const mounted = await mountClient({});
  try {
    const card = mounted.registrations.find((entry) => entry.slot === 'sidebar.footer.action');
    const render = async () => {
      mounted.renderer.reset();
      mounted.renderer.render(card.component, pass);
      await mounted.renderer.runEffects();
      mounted.renderer.reset();
      return mounted.renderer.render(card.component, pass);
    };
    let tree = await render();
    const mark = collect(tree, (node) => node.type === 'button' && String(node.props?.className ?? '').split(/\s+/).includes('loci-card-mark'))[0];
    assert.ok(mark, 'the fallback mark is a button while the dock is absent');
    assert.equal(mark.props['aria-label'], 'card.dockLogoTitle');
    assert.equal(typeof mark.props.onKeyDown, 'function', 'the key handler is stopped from bubbling to the card');
    let stopped = false;
    mark.props.onClick({ stopPropagation: () => { stopped = true; } });
    assert.equal(stopped, true, 'clicking the logo does not trigger the card root (which opens the Memory panel)');
    assert.equal(opened, 0);
    tree = await render();
    assert.equal(collect(tree, (node) => node.props?.className === 'loci-dock-dialog').length, 1, 'the logo opens the same install dialog');
    assert.equal(collect(tree, (node) => node.props?.className === 'loci-dock-btn is-primary').length, 1, 'the dialog still offers the install button');
  } finally {
    mounted.restore();
  }
});

test('the hint copy names the top-left logo, and a dock-present fallback keeps a non-clickable mark', async () => {
  const { readFileSync } = await import('node:fs');
  const client = readFileSync(new URL('../../client.js', import.meta.url), 'utf8');
  assert.match(client, /'card\.dockHint':\s*"Better with dsh-panel-dock — or click the card's top-left logo to install →"/, 'the English hint tells where to click');
  assert.match(client, /'card\.dockDismiss':\s*'Dismiss this hint'/);

  const mounted = await mountClient({ dock: { has: () => false } });
  try {
    const card = mounted.registrations.find((entry) => entry.slot === 'sidebar.footer.action');
    const tree = mounted.renderer.render(card.component, { t: (key) => key, wide: true, openPanel: () => {} });
    assert.equal(collect(tree, (node) => node.type === 'button' && String(node.props?.className ?? '').split(/\s+/).includes('loci-card-mark')).length, 0, 'a dock that exists (mid-reload) leaves the mark a plain span');
    assert.equal(collect(tree, (node) => node.props?.className === 'loci-card-dock-hint').length, 0, 'and no hint');
  } finally {
    mounted.restore();
  }
});

test('the fallback card paints a deterministic surface: light and dark variables, token-overridable', async () => {
  const { readFileSync } = await import('node:fs');
  const client = readFileSync(new URL('../../client.js', import.meta.url), 'utf8');
  assert.match(client, /\.loci-card-root\s*\{\s*--loci-card-surface:\s*#fff;/, 'light default surface is white');
  assert.match(client, /body\[data-ds-dark-theme\]\s+\.loci-card-root\s*\{\s*--loci-card-surface:\s*#[0-9a-fA-F]{6};/, 'dark surfaces get their own body');
  const rootRule = client.match(/^\.loci-card-root \{ color:.*$/m)?.[0] ?? '';
  assert.match(rootRule, /background:\s*var\(--pd-card-bg,\s*var\(--loci-card-surface\)\)/, 'the surface no longer depends on --dsw-specific-sidebar-fill');
  assert.match(rootRule, /border-color:\s*var\(--pd-card-border,/, 'border keeps using the dock border when present');
});

test('settings page: grouped layout, collapsed danger zone, real diagnostics, zh labels follow the host language', async () => {
  const mounted = await mountClient({ dock: null });
  try {
    const entry = mounted.registrations.find((e) => e.slot === 'settings.section');
    assert.ok(entry, 'settings section is registered');
    const locale = mounted.localeRegistrations.find((l) => l.ns === 'loci');
    assert.ok(locale, 'the loci locale namespace is registered');
    const zhT = (key) => (typeof locale.dict.zh[key] === 'string' ? locale.dict.zh[key] : key);
    const pass = { t: zhT, ctx: { get: () => undefined } };
    mounted.renderer.reset();
    mounted.renderer.render(entry.component, pass);
    await mounted.renderer.runEffects();
    mounted.renderer.reset();
    const tree = mounted.renderer.render(entry.component, pass);
    const flat = treeText(tree);

    // Page heading, groups, localised labels (a zh host sees Chinese settings text).
    for (const key of ['settings.title', 'settings.section.recall', 'settings.section.safety', 'settings.section.diagnostics', 'settings.budget', 'settings.scopeHint']) {
      assert.ok(flat.includes(zhT(key)), `settings page must render the localised ${key}`);
    }
    assert.ok(/[\u4e00-\u9fff]/.test(zhT('settings.section.recall')), 'zh dictionary supplies Chinese settings labels');
    // Real live data, not the old hardcoded "v1" / guessed store path.
    assert.ok(flat.some((s) => s === 'v21'), 'schema version comes from /stats (v21 in the fake payload)');
    assert.ok(flat.some((s) => s.includes('C:/tmp/loci')), 'store path comes from stats.memoryRoot');
    assert.ok(flat.some((s) => s.includes('8.0.0')), 'diagnostics status shows the plugin version');
    assert.equal(flat.includes('v1'), false, 'no hardcoded schema version');
    // Danger zone is subdued: toggle visible, destructive controls not rendered until opened.
    assert.equal(treeHasProp(tree, 'data-loci-settings'), true);
    assert.equal(treeHasProp(tree, 'data-loci-settings-danger-toggle'), true);
    assert.equal(treeHasProp(tree, 'data-loci-settings-forget'), false, 'deletion controls stay collapsed by default');
    // Without the configForms service (this mount supplies none) the page must say live editing is unavailable.
    assert.equal(treeHasProp(tree, 'data-loci-settings-unavailable'), true, 'unavailable banner appears when configForms is absent');
  } finally {
    mounted.restore();
  }
});

/** Find the first host-element descriptor whose props[name] === value. */
function findByProp(node, name, value) {
  let found = null;
  walkTree(node, (n) => {
    if (found === null && n.props && n.props[name] === value) found = n;
  });
  return found;
}

/** Render the real settings component twice (mount + after effects). */
async function renderSettings(mounted, Component, pass) {
  mounted.renderer.reset();
  mounted.renderer.render(Component, pass);
  await mounted.renderer.runEffects();
  mounted.renderer.reset();
  const tree = mounted.renderer.render(Component, pass);
  await mounted.renderer.runEffects();
  mounted.renderer.reset();
  return mounted.renderer.render(Component, pass);
}

test('settings defaultScope: a stored "auto" is shown as Automatic, never mislabelled workspace; all host-allowed values are offered', async () => {
  const mounted = await mountClient({ dock: null });
  OVERRIDES.unshift([/\/config/, () => ({ config: { sectionMaxBytes: 3584, defaultScope: 'auto', recallMode: 'off' } })]);
  try {
    const entry = mounted.registrations.find((e) => e.slot === 'settings.section');
    const locale = mounted.localeRegistrations.find((l) => l.ns === 'loci');
    const t = (key) => (typeof locale.dict.en[key] === 'string' ? locale.dict.en[key] : key);
    const form = { getSnapshot: () => ({ status: 'ready', value: { defaultScope: 'auto', sectionMaxBytes: 3584 }, writable: true }), subscribe: () => () => {}, set: () => Promise.resolve(true) };
    const pass = { t, ctx: { get: (name) => (name === 'configForms' ? { get: () => form } : undefined) } };
    const tree = await renderSettings(mounted, entry.component, pass);
    const select = findByProp(tree, 'data-loci-setting', 'defaultScope');
    assert.ok(select, 'defaultScope select exists');
    // Controlled value must be the stored value, not the first option. React/HTML picks props.value as the selection.
    assert.equal(select.props.value, 'auto', 'stored auto is the controlled value');
    const optionNodes = [];
    walkTree(select, (n) => { if (n.type === 'option') optionNodes.push(n); });
    const pairs = optionNodes.map((o) => [o.props.value, typeof o.children === 'string' ? o.children : String(o.children?.[0] ?? o.props.children ?? '')]);
    assert.deepEqual(pairs.map((p) => p[0]), ['auto', 'session', 'workspace', 'project', 'global'], 'every value the host schema allows is listed, auto first');
    assert.equal(pairs[0][1], 'Automatic', 'auto has its own label; it is not shown as workspace');
    assert.equal(pairs.find((p) => p[0] === 'session')[1], 'This conversation only');
    assert.equal(pairs.find((p) => p[0] === 'workspace')[1], 'Whole workspace');
    assert.equal(pairs.find((p) => p[0] === 'project')[1], 'This project');
    assert.equal(pairs.find((p) => p[0] === 'global')[1], 'Everywhere (global)');
    // Localised labels too.
    const zhT = (key) => (typeof locale.dict.zh[key] === 'string' ? locale.dict.zh[key] : key);
    const treeZh = await renderSettings(mounted, entry.component, { t: zhT, ctx: pass.ctx });
    const selectZh = findByProp(treeZh, 'data-loci-setting', 'defaultScope');
    const zhOptions = [];
    walkTree(selectZh, (n) => { if (n.type === 'option') zhOptions.push([n.props.value, typeof n.children === 'string' ? n.children : String(n.children?.[0] ?? '')]); });
    assert.deepEqual(zhOptions.map((o) => o[1]), ['自动', '仅此对话', '整个工作区', '此项目', '所有位置（全局）']);
    assert.equal(selectZh.props.value, 'auto');
  } finally {
    OVERRIDES.length = 0;
    mounted.restore();
  }
});

test('settings defaultScope: opening the page never writes a value; choosing one writes the exact value through form.set', async () => {
  const mounted = await mountClient({ dock: null });
  OVERRIDES.unshift([/\/config/, () => ({ config: { sectionMaxBytes: 3584, defaultScope: 'auto', recallMode: 'off' } })]);
  try {
    const entry = mounted.registrations.find((e) => e.slot === 'settings.section');
    const locale = mounted.localeRegistrations.find((l) => l.ns === 'loci');
    const t = (key) => (typeof locale.dict.en[key] === 'string' ? locale.dict.en[key] : key);
    const calls = [];
    const form = { getSnapshot: () => ({ status: 'ready', value: { defaultScope: 'auto', sectionMaxBytes: 3584 }, writable: true }), subscribe: () => () => {}, set: (field, value) => { calls.push([field, value]); return Promise.resolve(true); } };
    const pass = { t, ctx: { get: (name) => (name === 'configForms' ? { get: () => form } : undefined) } };
    const tree = await renderSettings(mounted, entry.component, pass);
    assert.deepEqual(calls, [], 'mounting/rendering or loading live data must not write defaultScope back');
    const select = findByProp(tree, 'data-loci-setting', 'defaultScope');
    select.props.onChange({ target: { value: 'project' } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(calls, [['defaultScope', 'project']], 'a deliberate choice writes the chosen value');
    // Choosing auto again writes auto (it is a real option now, not a fallback to workspace).
    const tree2 = await renderSettings(mounted, entry.component, pass);
    const select2 = findByProp(tree2, 'data-loci-setting', 'defaultScope');
    select2.props.onChange({ target: { value: 'auto' } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(calls.slice(-1)[0], ['defaultScope', 'auto']);
    // No value stored at all: the host default auto is shown, and still nothing is written.
    const callsBefore = calls.length;
    OVERRIDES.length = 0;
    OVERRIDES.unshift([/\/config/, () => ({ config: { sectionMaxBytes: 3584, recallMode: 'off' } })]);
    const formEmpty = { getSnapshot: () => ({ status: 'ready', value: { sectionMaxBytes: 3584 }, writable: true }), subscribe: () => () => {}, set: (field, value) => { calls.push([field, value]); return Promise.resolve(true); } };
    const passEmpty = { t, ctx: { get: (name) => (name === 'configForms' ? { get: () => formEmpty } : undefined) } };
    const treeEmpty = await renderSettings(mounted, entry.component, passEmpty);
    const selectEmpty = findByProp(treeEmpty, 'data-loci-setting', 'defaultScope');
    assert.equal(selectEmpty.props.value, 'auto', 'missing value falls back to the real host default auto, not workspace');
    assert.equal(calls.length, callsBefore, 'fallback display is not persisted');
  } finally {
    OVERRIDES.length = 0;
    mounted.restore();
  }
});

test('settings defaultScope: an unrecognised stored value stays visible instead of pretending to be the first option', async () => {
  const mounted = await mountClient({ dock: null });
  OVERRIDES.unshift([/\/config/, () => ({ config: { sectionMaxBytes: 3584, defaultScope: 'org-future', recallMode: 'off' } })]);
  try {
    const entry = mounted.registrations.find((e) => e.slot === 'settings.section');
    const locale = mounted.localeRegistrations.find((l) => l.ns === 'loci');
    const t = (key) => (typeof locale.dict.zh[key] === 'string' ? locale.dict.zh[key] : key);
    const pass = { t, ctx: { get: () => undefined } };
    const tree = await renderSettings(mounted, entry.component, pass);
    const select = findByProp(tree, 'data-loci-setting', 'defaultScope');
    assert.equal(select.props.value, 'org-future', 'unknown stored value is preserved as the controlled value');
    const opts = [];
    walkTree(select, (n) => { if (n.type === 'option') opts.push([n.props.value, typeof n.children === 'string' ? n.children : String(n.children?.[0] ?? '')]); });
    assert.deepEqual(opts.slice(-1)[0], ['org-future', 'org-future（未识别的值）'], 'unknown value is visible instead of silently showing the first known option');
    assert.equal(opts.length, 6);
  } finally {
    OVERRIDES.length = 0;
    mounted.restore();
  }
});

test("the archive tab's quarantined rows offer a two-step Release from quarantine that posts the id", async () => {
  // Round 58: the gate was a dead end — nothing in the product could lift it. The panel Archive tab's quarantined
  // section now has a Release button; the first click only asks for confirmation, the second posts to the human-only
  // endpoint with the entry id and a reason.
  OVERRIDES.unshift([
    /\/archived/,
    () => ({
      entries: [],
      total: 0,
      quarantined: { entries: [{ id: 'm_q', title: 'quarantined rule', class: 'episode', archivedAt: null, evidence: { quote: 'withheld quote' } }], total: 1 },
    }),
  ]);
  const { renderer, registrations, restore } = await mountClient({ dock: null });
  const calls = [];
  const feed = globalThis.fetch;
  globalThis.fetch = (url, init) => {
    calls.push({ url: String(url), init });
    return feed(url, init);
  };
  try {
    const panel = registrations.find((entry) => entry.slot === 'main');
    const props = { t: (key) => key };
    const render = async () => {
      renderer.reset();
      const tree = renderer.render(panel.component, props);
      await renderer.runEffects();
      return tree;
    };
    const textOf = (node) => (Array.isArray(node.children) ? node.children.join('') : String(node.children ?? ''));
    await render();
    let tree = await render();
    const tab = collect(tree, (node) => {
      const kids = Array.isArray(node.children) ? node.children : [node.children];
      return kids.some((child) => child === 'panel.archive') && typeof node.props?.onClick === 'function';
    })[0];
    assert.ok(tab, 'the archive tab control must be reachable');
    tab.props.onClick();
    await render();
    tree = await render();
    const buttons = () => collect(tree, (node) => node.type === 'button');
    const release = buttons().find((button) => textOf(button) === 'panel.releaseQuarantine');
    assert.ok(release, 'a quarantined row offers Release from quarantine');
    assert.equal(calls.some((call) => call.url.includes('/release-quarantine')), false, 'nothing is sent before any click');

    release.props.onClick();
    tree = await render();
    assert.ok(buttons().some((button) => textOf(button) === 'panel.confirmReleaseQuarantine'), 'the first click only asks for confirmation');
    assert.equal(buttons().some((button) => textOf(button) === 'panel.releaseQuarantine'), false, 'the plain Release button is replaced by the confirm/cancel pair');
    assert.equal(calls.some((call) => call.url.includes('/release-quarantine')), false, 'still no POST before the confirmation');

    buttons().find((button) => textOf(button) === 'panel.confirmReleaseQuarantine').props.onClick();
    tree = await render();
    const post = calls.find((call) => call.url.includes('/release-quarantine'));
    assert.ok(post, 'confirming posts to the release endpoint');
    assert.match(post.url, /\/api\/loci\/release-quarantine$/);
    assert.equal(post.init.method, 'POST');
    assert.equal(post.init.headers['content-type'], 'application/json');
    assert.deepEqual(JSON.parse(post.init.body), { id: 'm_q', reason: 'released from quarantine in the archive tab' });
    assert.equal(buttons().some((button) => textOf(button) === 'panel.confirmReleaseQuarantine'), false, 'the confirmation pair closes after the action');
  } finally {
    globalThis.fetch = feed;
    OVERRIDES.length = 0;
    restore();
  }
});

// Round 61: while the release request is in flight the buttons must be disabled, so a second click cannot send a
// duplicate POST. The action now passes a busy key to `act`; before that `busy` stayed undefined and the Release
// button became clickable again the moment the confirmation pair closed.
test("the archive tab's Release from quarantine disables its buttons while the request is in flight", async () => {
  OVERRIDES.unshift([
    /\/archived/,
    () => ({
      entries: [],
      total: 0,
      quarantined: { entries: [{ id: 'm_q', title: 'quarantined rule', class: 'episode', archivedAt: null, evidence: { quote: 'withheld quote' } }], total: 1 },
    }),
  ]);
  const { renderer, registrations, restore } = await mountClient({ dock: null });
  const calls = [];
  const feed = globalThis.fetch;
  globalThis.fetch = (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).includes('/release-quarantine')) return new Promise(() => {});
    return feed(url, init);
  };
  try {
    const panel = registrations.find((entry) => entry.slot === 'main');
    const props = { t: (key) => key };
    const render = async () => {
      renderer.reset();
      const tree = renderer.render(panel.component, props);
      await renderer.runEffects();
      return tree;
    };
    const textOf = (node) => (Array.isArray(node.children) ? node.children.join('') : String(node.children ?? ''));
    await render();
    let tree = await render();
    const tab = collect(tree, (node) => {
      const kids = Array.isArray(node.children) ? node.children : [node.children];
      return kids.some((child) => child === 'panel.archive') && typeof node.props?.onClick === 'function';
    })[0];
    assert.ok(tab, 'the archive tab control must be reachable');
    tab.props.onClick();
    await render();
    tree = await render();
    const buttons = () => collect(tree, (node) => node.type === 'button');
    buttons().find((button) => textOf(button) === 'panel.releaseQuarantine').props.onClick();
    tree = await render();
    buttons().find((button) => textOf(button) === 'panel.confirmReleaseQuarantine').props.onClick();
    await new Promise((resolve) => setTimeout(resolve, 0));
    tree = await render();
    const posts = calls.filter((call) => call.url.includes('/release-quarantine'));
    assert.equal(posts.length, 1, 'confirming sends exactly one POST');
    assert.equal(buttons().some((button) => textOf(button) === 'panel.confirmReleaseQuarantine'), false, 'the confirmation pair closed');
    const release = buttons().find((button) => textOf(button) === 'panel.releaseQuarantine');
    assert.ok(release, 'the row shows its Release button again');
    assert.equal(release.props.disabled, true, 'the Release button is disabled while the first POST is still pending');
  } finally {
    globalThis.fetch = feed;
    OVERRIDES.length = 0;
    restore();
  }
});

/**
 * Round 77 — the panel's boundary entry detail offers the single-entry boundary algebra an operator reaches for while
 * reading a rule (relax / tighten / retire) over the same POST /api/loci/boundary-op the CLI uses. The form posts the
 * chosen strength, exceptions (one per line) and a required reason; server refusals show inline; Retire needs a
 * second click. Multi-entry moves (merge, split, synthesize, resolve) stay in the CLI/API and are not offered here.
 */
test('a live boundary detail posts relax/tighten/retire to boundary-op with strength, exceptions and a required reason', async () => {
  const boundaryEntry = () => ({
    id: 'm_b1', revision: 1, class: 'boundary', status: 'active', title: 'production deploy rule', body: 'never deploy on fridays',
    whenCondition: 'never deploy on fridays', strength: 'hard', exceptions: ['emergency hotfix'], archivedAt: null, pinned: false,
    scope: 'workspace', scopeLabel: 'workspace', validFrom: 1_700_000_000_000, validTo: null, budget: null,
  });
  OVERRIDES.unshift([/\/activity/, () => ({ items: [{ id: 'm_b1', action: 'recorded', ts: 1_700_000_000_000, title: 'production deploy rule', chain: ['recorded'], class: 'boundary', scope: 'workspace' }] })]);
  OVERRIDES.unshift([/\/item/, () => ({ entry: boundaryEntry(), edges: [], history: [{ revision: 1, status: 'active', validFrom: 1_700_000_000_000, validTo: null }] })]);
  OVERRIDES.unshift([/\/boundary-op/, () => ({ op: 'relax', id: 'm_b1', archived: [], entry: { id: 'm_b1', revision: 2, title: 'production deploy rule', constraint: 'never deploy on fridays', strength: 'soft', exceptions: ['emergency hotfix', 'canary waive'], lineage: {}, archived: false } })]);
  const { renderer, registrations, restore } = await mountClient({ dock: null });
  const calls = [];
  const feed = globalThis.fetch;
  let boundaryReply = null; // when set: { status, body } overrides the reply for boundary-op
  globalThis.fetch = (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).includes('/boundary-op') && boundaryReply !== null) {
      const reply = boundaryReply;
      return Promise.resolve({ ok: reply.status === 200, status: reply.status, text: () => Promise.resolve(JSON.stringify(reply.body)) });
    }
    return feed(url, init);
  };
  try {
    const panel = registrations.find((entry) => entry.slot === 'main');
    const props = { t: (key) => key };
    const render = async () => {
      renderer.reset();
      const tree = renderer.render(panel.component, props);
      await renderer.runEffects();
      return tree;
    };
    const textOf = (node) => (Array.isArray(node.children) ? node.children.join('') : String(node.children ?? ''));
    await render();
    let tree = await render();
    // Open the boundary row from the feed.
    const row = collect(tree, (node) => node.type === 'button' && typeof node.props?.className === 'string' && node.props.className.includes('loci-feed-row'))[0];
    assert.ok(row, 'the feed row for the boundary is a button');
    row.props.onClick();
    await render();
    tree = await render();
    const block = () => collect(tree, (node) => node.props?.className === 'loci-boundary-ops')[0];
    assert.ok(block(), 'a live boundary detail renders the Boundary operations block');
    assert.equal(calls.some((call) => call.url.includes('/boundary-op')), false, 'nothing is posted before a click');
    const buttons = () => collect(tree, (node) => node.type === 'button');
    const button = (label) => buttons().find((node) => textOf(node) === label);
    assert.ok(button('panel.boundaryRelax') && button('panel.boundaryTighten') && button('panel.boundaryRetire'), 'Relax, Tighten and Retire are offered');
    for (const label of ['panel.boundaryRelax', 'panel.boundaryTighten', 'panel.boundaryRetire']) {
      assert.equal(button(label).props.disabled, true, `${label} stays disabled until a reason is typed`);
    }
    // Strength defaults to the stored value; exceptions are one per line.
    const select = () => collect(tree, (node) => node.props?.className === 'loci-boundary-strength')[0];
    assert.equal(select().props.value, 'hard');
    assert.equal(collect(tree, (node) => node.props?.className === 'loci-boundary-exceptions')[0].props.value, 'emergency hotfix');
    select().props.onChange({ target: { value: 'soft' } });
    tree = await render();
    collect(tree, (node) => node.props?.className === 'loci-boundary-exceptions')[0].props.onChange({ target: { value: 'emergency hotfix\ncanary waive' } });
    tree = await render();
    collect(tree, (node) => node.props?.className === 'loci-boundary-reason')[0].props.onChange({ target: { value: '  broaden for canary  ' } });
    tree = await render();
    assert.equal(button('panel.boundaryRelax').props.disabled, false, 'a reason unlocks the buttons');
    button('panel.boundaryRelax').props.onClick();
    tree = await render();
    tree = await render();
    const relax = calls.find((call) => call.url.includes('/boundary-op'));
    assert.ok(relax, 'clicking Relax posts to boundary-op');
    assert.match(relax.url, /\/api\/loci\/boundary-op$/);
    assert.equal(relax.init.method, 'POST');
    assert.equal(relax.init.headers['content-type'], 'application/json');
    assert.deepEqual(JSON.parse(relax.init.body), { op: 'relax', id: 'm_b1', reason: 'broaden for canary', strength: 'soft', exceptions: ['emergency hotfix', 'canary waive'] });
    const hints = () => collect(tree, (node) => typeof node.props?.className === 'string' && node.props.className.split(' ').includes('loci-muted')).map(textOf);
    assert.ok(hints().some((line) => line.includes('relax ok · rev 2')), 'a successful operation reports its new revision');
    assert.equal(collect(tree, (node) => node.props?.className === 'loci-boundary-reason')[0].props.value, '', 'the reason is cleared after success');
    assert.equal(calls.filter((call) => call.url.includes('/item?id=')).length >= 2, true, 'the detail reloads after success');
    // A refusal is shown inline and never swallowed; the buttons return to idle.
    boundaryReply = { status: 400, body: { error: 'tighten cannot lower strength; use relax' } };
    collect(tree, (node) => node.props?.className === 'loci-boundary-reason')[0].props.onChange({ target: { value: 'wrong direction' } });
    tree = await render();
    button('panel.boundaryTighten').props.onClick();
    await render();
    tree = await render();
    const errors = collect(tree, (node) => node.props?.className === 'loci-error').map(textOf);
    assert.ok(errors.includes('tighten cannot lower strength; use relax'), `server refusal shown inline: ${JSON.stringify(errors)}`);
    assert.ok(button('panel.boundaryTighten'), 'buttons return to idle after the refusal');
    const tighten = calls.filter((call) => call.url.includes('/boundary-op')).at(-1);
    assert.equal(JSON.parse(tighten.init.body).op, 'tighten');
    // Retire needs a deliberate second click; cancel closes it without a request.
    boundaryReply = null;
    button('panel.boundaryRetire').props.onClick();
    tree = await render();
    assert.ok(button('panel.confirmRetire') && button('panel.cancel'), 'the first Retire click only asks for confirmation');
    const retirePosts = () => calls.filter((call) => call.url.includes('/boundary-op') && JSON.parse(call.init.body).op === 'retire');
    assert.equal(retirePosts().length, 0, 'no retire POST before the confirmation');
    button('panel.cancel').props.onClick();
    tree = await render();
    assert.equal(button('panel.confirmRetire'), undefined, 'Cancel closes the confirmation');
    button('panel.boundaryRetire').props.onClick();
    tree = await render();
    boundaryReply = { status: 200, body: { op: 'retire', id: 'm_b1', archived: ['m_b1'], entry: { id: 'm_b1', revision: 1, archived: true } } };
    button('panel.confirmRetire').props.onClick();
    await render();
    tree = await render();
    assert.equal(retirePosts().length, 1, 'confirming posts retire');
    assert.deepEqual(JSON.parse(retirePosts()[0].init.body), { op: 'retire', id: 'm_b1', reason: 'wrong direction' });
    assert.ok(hints().some((line) => line.includes('retire ok')), 'retire reports its result');
  } finally {
    globalThis.fetch = feed;
    OVERRIDES.length = 0;
    restore();
  }
});

test('the boundary operations block is only offered on a live boundary: episodes, archived, soft-deleted and withheld rules hide it', async () => {
  const cases = [
    { id: 'm_e1', cls: 'episode', status: 'active', archivedAt: null },
    { id: 'm_b2', cls: 'boundary', status: 'active', archivedAt: 1_700_000_100_000 },
    { id: 'm_b3', cls: 'boundary', status: 'deleted', archivedAt: null },
    { id: 'm_b4', cls: 'boundary', status: 'active', archivedAt: null, flags: ['instruction-like'] },
  ];
  for (const item of cases) {
    OVERRIDES.unshift([/\/activity/, () => ({ items: [{ id: item.id, action: 'recorded', ts: 1_700_000_000_000, title: `entry ${item.id}`, chain: ['recorded'], class: item.cls, scope: 'workspace' }] })]);
    OVERRIDES.unshift([/\/item/, () => ({ entry: { id: item.id, revision: 1, class: item.cls, status: item.status, title: `entry ${item.id}`, body: 'body', archivedAt: item.archivedAt, flags: item.flags ?? [], pinned: false, scope: 'workspace', scopeLabel: 'workspace', validFrom: 1_700_000_000_000, validTo: null, strength: 'hard', exceptions: [] }, edges: [], history: [] })]);
    const { renderer, registrations, restore } = await mountClient({ dock: null });
    try {
      const panel = registrations.find((entry) => entry.slot === 'main');
      const props = { t: (key) => key };
      const render = async () => {
        renderer.reset();
        const tree = renderer.render(panel.component, props);
        await renderer.runEffects();
        return tree;
      };
      await render();
      let tree = await render();
      const row = collect(tree, (node) => node.type === 'button' && typeof node.props?.className === 'string' && node.props.className.includes('loci-feed-row'))[0];
      assert.ok(row, `feed row for ${item.id}`);
      row.props.onClick();
      await render();
      tree = await render();
      assert.equal(collect(tree, (node) => node.props?.className === 'loci-boundary-ops').length, 0, `${item.id} (${item.cls}/${item.status}/archivedAt=${item.archivedAt}) must not offer boundary operations`);
      assert.equal(collect(tree, (node) => node.props?.className === 'loci-boundary-reason').length, 0);
    } finally {
      OVERRIDES.length = 0;
      restore();
    }
  }
});

/**
 * Round 78 (8.6.35) — polish after independent review reviewer-r78: (N1) a retire success line is reported in Detail so
 * it stays visible after the archived entry hides BoundaryOps; (N3) after a successful relax/tighten the form shows
 * the server-confirmed values immediately, including while the post-success /item reload is still in flight.
 */
test('a retired boundary hides its card but Detail still reports the result, and a succeeded op keeps server values during reload', async () => {
  let item = { revision: 1, strength: 'hard', exceptions: ['emergency hotfix'], archivedAt: null };
  const entryView = () => ({ id: 'm_p1', revision: item.revision, class: 'boundary', status: 'active', title: 'polish rule', body: 'never deploy on fridays', whenCondition: 'never deploy on fridays', strength: item.strength, exceptions: item.exceptions.slice(), archivedAt: item.archivedAt, pinned: false, scope: 'workspace', scopeLabel: 'workspace', validFrom: 1_700_000_000_000, validTo: null, budget: null });
  OVERRIDES.unshift([/\/activity/, () => ({ items: [{ id: 'm_p1', action: 'recorded', ts: 1_700_000_000_000, title: 'polish rule', chain: ['recorded'], class: 'boundary', scope: 'workspace' }] })]);
  OVERRIDES.unshift([/\/item/, () => ({ entry: entryView(), edges: [], history: [{ revision: item.revision, status: 'active', validFrom: 1_700_000_000_000, validTo: null }] })]);
  const { renderer, registrations, restore } = await mountClient({ dock: null });
  const calls = [];
  const feed = globalThis.fetch;
  let heldItem = null;
  let holdNextItem = false;
  let reply = null;
  globalThis.fetch = (url, init) => {
    calls.push({ url: String(url), init });
    const target = String(url);
    if (target.includes('/item') && holdNextItem) {
      holdNextItem = false;
      return new Promise((resolve) => {
        heldItem = () => resolve({ ok: true, status: 200, text: () => Promise.resolve(JSON.stringify({ entry: entryView(), edges: [], history: [] })) });
      });
    }
    if (target.includes('/boundary-op') && reply !== null) {
      const r = reply;
      if (r.status === 200 && r.body?.entry) {
        item = {
          revision: r.body.entry.revision ?? item.revision,
          strength: r.body.entry.strength ?? item.strength,
          exceptions: Array.isArray(r.body.entry.exceptions) ? r.body.entry.exceptions.slice() : item.exceptions,
          archivedAt: r.body.entry.archived === true ? 1_700_000_999_000 : item.archivedAt,
        };
      }
      return Promise.resolve({ ok: r.status === 200, status: r.status, text: () => Promise.resolve(JSON.stringify(r.body)) });
    }
    return feed(url, init);
  };
  try {
    const panel = registrations.find((entry) => entry.slot === 'main');
    const props = { t: (key) => key };
    const render = async () => {
      renderer.reset();
      const tree = renderer.render(panel.component, props);
      await renderer.runEffects();
      return tree;
    };
    const textOf = (node) => (Array.isArray(node.children) ? node.children.join('') : String(node.children ?? ''));
    await render();
    let tree = await render();
    const row = collect(tree, (node) => node.type === 'button' && typeof node.props?.className === 'string' && node.props.className.includes('loci-feed-row'))[0];
    assert.ok(row, 'feed row is reachable');
    row.props.onClick();
    await render();
    tree = await render();
    const statuses = () => collect(tree, (node) => node.props?.role === 'status').map(textOf);
    const field = (cls) => collect(tree, (node) => node.props?.className === cls)[0];
    const button = (label) => collect(tree, (node) => node.type === 'button').find((node) => textOf(node) === label);
    // N3: while the post-success /item reload is still pending, the form already shows the server-confirmed values.
    field('loci-boundary-reason').props.onChange({ target: { value: 'broaden for canary' } });
    tree = await render();
    field('loci-boundary-strength').props.onChange({ target: { value: 'soft' } });
    tree = await render();
    field('loci-boundary-exceptions').props.onChange({ target: { value: 'emergency hotfix\ncanary waive' } });
    tree = await render();
    reply = { status: 200, body: { op: 'relax', id: 'm_p1', archived: [], entry: { id: 'm_p1', revision: 2, strength: 'soft', exceptions: ['emergency hotfix', 'canary waive'], archived: false } } };
    holdNextItem = true;
    button('panel.boundaryRelax').props.onClick();
    await render();
    tree = await render();
    assert.ok(statuses().some((line) => line.includes('relax ok · rev 2')), `status reports the new revision: ${JSON.stringify(statuses())}`);
    assert.equal(field('loci-boundary-strength').props.value, 'soft', 'during the reload the select already shows the server value, not the stale hard');
    assert.equal(field('loci-boundary-exceptions').props.value, 'emergency hotfix\ncanary waive', 'during the reload the textarea already shows the server exceptions');
    if (heldItem) heldItem();
    await render();
    tree = await render();
    assert.equal(field('loci-boundary-strength').props.value, 'soft');
    assert.ok(statuses().some((line) => line.includes('relax ok · rev 2')));
    // N1: retiring archives the entry, the card disappears after reload, but Detail keeps the success line.
    field('loci-boundary-reason').props.onChange({ target: { value: 'end of freeze' } });
    tree = await render();
    button('panel.boundaryRetire').props.onClick();
    tree = await render();
    reply = { status: 200, body: { op: 'retire', id: 'm_p1', archived: ['m_p1'], entry: { id: 'm_p1', revision: 2, strength: 'soft', exceptions: ['emergency hotfix', 'canary waive'], archived: true } } };
    button('panel.confirmRetire').props.onClick();
    await render();
    tree = await render();
    assert.equal(collect(tree, (node) => node.props?.className === 'loci-boundary-ops').length, 0, 'a retired entry hides the Boundary operations card after reload');
    assert.ok(statuses().some((line) => line.includes('retire ok · rev 2')), `retire success line survives the card unmount: ${JSON.stringify(statuses())}`);
  } finally {
    globalThis.fetch = feed;
    OVERRIDES.length = 0;
    restore();
  }
});

/**
 * Round 79 (8.6.36) — reviewer-r78 N2/N5: a two-step confirm must not put the destructive button under the pointer that
 * just clicked the first step. BoundaryOps Retire and the Archive tab's Restore / Release now render Cancel first — it
 * takes the slot the acted button had — and the confirmation after it. The busy containers also announce aria-busy.
 */
test('BoundaryOps Retire puts Cancel in the clicked slot and marks the card aria-busy while a request is pending', async () => {
  const entry = { id: 'm_s1', revision: 1, class: 'boundary', status: 'active', title: 'safe slot rule', body: 'never deploy on fridays', whenCondition: 'never deploy on fridays', strength: 'hard', exceptions: [], archivedAt: null, pinned: false, scope: 'workspace', scopeLabel: 'workspace', validFrom: 1_700_000_000_000, validTo: null, budget: null };
  OVERRIDES.unshift([/\/activity/, () => ({ items: [{ id: 'm_s1', action: 'recorded', ts: 1_700_000_000_000, title: 'safe slot rule', chain: ['recorded'], class: 'boundary', scope: 'workspace' }] })]);
  OVERRIDES.unshift([/\/item/, () => ({ entry, edges: [], history: [] })]);
  const { renderer, registrations, restore } = await mountClient({ dock: null });
  const calls = [];
  const feed = globalThis.fetch;
  let releaseOp = null;
  globalThis.fetch = (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).includes('/boundary-op')) {
      return new Promise((resolve) => {
        releaseOp = () => resolve({ ok: true, status: 200, text: () => Promise.resolve(JSON.stringify({ op: 'relax', id: 'm_s1', archived: [], entry: { ...entry, revision: 2, strength: 'soft' } })) });
      });
    }
    return feed(url, init);
  };
  try {
    const panel = registrations.find((item) => item.slot === 'main');
    const props = { t: (key) => key };
    const render = async () => {
      renderer.reset();
      const tree = renderer.render(panel.component, props);
      await renderer.runEffects();
      return tree;
    };
    const textOf = (node) => (Array.isArray(node.children) ? node.children.join('') : String(node.children ?? ''));
    await render();
    let tree = await render();
    const row = collect(tree, (node) => node.type === 'button' && typeof node.props?.className === 'string' && node.props.className.includes('loci-feed-row'))[0];
    assert.ok(row, 'feed row is reachable');
    row.props.onClick();
    await render();
    tree = await render();
    const block = () => collect(tree, (node) => typeof node.props?.className === 'string' && node.props.className.split(' ').includes('loci-boundary-ops'))[0];
    const buttons = () => collect(tree, (node) => node.type === 'button');
    const button = (label) => buttons().find((node) => textOf(node) === label);
    const field = (cls) => collect(tree, (node) => node.props?.className === cls)[0];
    const cardLabels = () => buttons().map(textOf).filter((label) => ['panel.boundaryRelax', 'panel.boundaryTighten', 'panel.boundaryRetire', 'panel.cancel', 'panel.confirmRetire', 'panel.boundaryWorking'].includes(label));
    assert.deepEqual(cardLabels(), ['panel.boundaryRelax', 'panel.boundaryTighten', 'panel.boundaryRetire']);
    assert.equal(block().props['aria-busy'], false, 'an idle card is not busy');
    field('loci-boundary-reason').props.onChange({ target: { value: 'retire probe' } });
    tree = await render();
    button('panel.boundaryRetire').props.onClick({ currentTarget: { getBoundingClientRect: () => ({ width: 59.4 }) } });
    tree = await render();
    assert.deepEqual(cardLabels(), ['panel.boundaryRelax', 'panel.boundaryTighten', 'panel.cancel', 'panel.confirmRetire'], 'Cancel takes the slot the Retire button had; the confirmation follows it');
    assert.equal(button('panel.cancel').props.style?.minWidth, '60px', 'Cancel is never narrower than the clicked Retire opener (8.6.39)');
    assert.equal(calls.some((call) => call.url.includes('/boundary-op')), false, 'nothing is posted before confirming');
    button('panel.cancel').props.onClick();
    tree = await render();
    assert.deepEqual(cardLabels(), ['panel.boundaryRelax', 'panel.boundaryTighten', 'panel.boundaryRetire'], 'Cancel restores the single Retire button');
    // A pending request marks the card aria-busy and disables every card control.
    button('panel.boundaryRelax').props.onClick();
    await render();
    tree = await render();
    assert.equal(block().props['aria-busy'], true, 'the card is aria-busy while a request is in flight');
    assert.ok(button('panel.boundaryWorking'), 'the acting button reports Working…');
    for (const label of ['panel.boundaryWorking', 'panel.boundaryTighten', 'panel.boundaryRetire']) {
      assert.equal(button(label).props.disabled, true, `${label} is disabled while busy`);
    }
    assert.equal(field('loci-boundary-strength').props.disabled, true);
    assert.equal(field('loci-boundary-reason').props.disabled, true);
    releaseOp();
    await render();
    tree = await render();
    tree = await render();
    assert.equal(block().props['aria-busy'], false, 'the card is idle again once the request settles');
  } finally {
    globalThis.fetch = feed;
    OVERRIDES.length = 0;
    restore();
  }
});

test("the Archive tab's Restore and Release confirmations put Cancel in the clicked slot too, and the tab is aria-busy only while busy", async () => {
  OVERRIDES.unshift([
    /\/archived/,
    () => ({
      entries: [{ id: 'm_a', title: 'archived rule', class: 'episode', archivedAt: 1_700_000_000_000, evidence: { quote: 'archived quote' } }],
      total: 1,
      quarantined: { entries: [{ id: 'm_q', title: 'quarantined rule', class: 'episode', archivedAt: null, evidence: { quote: 'withheld quote' } }], total: 1 },
    }),
  ]);
  const { renderer, registrations, restore } = await mountClient({ dock: null });
  const calls = [];
  const feed = globalThis.fetch;
  globalThis.fetch = (url, init) => {
    calls.push({ url: String(url), init });
    return feed(url, init);
  };
  try {
    const panel = registrations.find((item) => item.slot === 'main');
    const props = { t: (key) => key };
    const render = async () => {
      renderer.reset();
      const tree = renderer.render(panel.component, props);
      await renderer.runEffects();
      return tree;
    };
    const textOf = (node) => (Array.isArray(node.children) ? node.children.join('') : String(node.children ?? ''));
    await render();
    let tree = await render();
    const tab = collect(tree, (node) => {
      const kids = Array.isArray(node.children) ? node.children : [node.children];
      return kids.some((child) => child === 'panel.archive') && typeof node.props?.onClick === 'function';
    })[0];
    assert.ok(tab, 'archive tab control is reachable');
    tab.props.onClick();
    await render();
    tree = await render();
    const buttons = () => collect(tree, (node) => node.type === 'button');
    const button = (label) => buttons().find((node) => textOf(node) === label);
    const labels = () => buttons().map(textOf);
    const busyNode = () => collect(tree, (node) => node.props !== undefined && Object.prototype.hasOwnProperty.call(node.props, 'aria-busy'))[0];
    assert.equal(busyNode().props['aria-busy'], false, 'the archive tab is not busy while idle');
    // Restore confirmation: Cancel first, then the confirmation.
    assert.ok(button('panel.unarchive'));
    button('panel.unarchive').props.onClick();
    tree = await render();
    assert.equal(labels().includes('panel.unarchive'), false);
    assert.ok(labels().includes('panel.cancel') && labels().includes('panel.confirmRestore'));
    assert.ok(labels().indexOf('panel.cancel') < labels().indexOf('panel.confirmRestore'), 'Cancel sits before the Restore confirmation');
    assert.equal(calls.some((call) => call.init?.method === 'POST' && call.url.includes('/archive')), false, 'nothing posted before confirming');
    button('panel.cancel').props.onClick();
    tree = await render();
    assert.ok(button('panel.unarchive'));
    assert.equal(labels().includes('panel.confirmRestore'), false);
    // Release confirmation: same order.
    button('panel.releaseQuarantine').props.onClick();
    tree = await render();
    assert.equal(labels().includes('panel.releaseQuarantine'), false);
    assert.ok(labels().includes('panel.cancel') && labels().includes('panel.confirmReleaseQuarantine'));
    assert.ok(labels().indexOf('panel.cancel') < labels().indexOf('panel.confirmReleaseQuarantine'), 'Cancel sits before the Release confirmation');
    assert.equal(calls.some((call) => call.init?.method === 'POST' && call.url.includes('/release-quarantine')), false, 'nothing posted before confirming');
    button('panel.cancel').props.onClick();
    tree = await render();
    assert.ok(button('panel.releaseQuarantine'));
  } finally {
    globalThis.fetch = feed;
    OVERRIDES.length = 0;
    restore();
  }
});

/**
 * Round 79 (8.6.37) — a real-browser run of 8.6.36 found that a stored exception containing a line break (legacy row,
 * only writable through a direct Store.write before 8.6.36) is shown as several lines in the textarea and, when the
 * untouched text is submitted, is split into separate single-line exceptions and accepted silently. BoundaryOps now
 * warns about untouched legacy multi-line exceptions and blocks Relax / Tighten until the operator edits the Exceptions
 * field; Retire is unaffected; once edited the split becomes an explicit decision.
 */
test('an untouched legacy multi-line exception blocks Relax and Tighten with a warning; editing Exceptions unlocks them', async () => {
  const entry = { id: 'm_leg', revision: 1, class: 'boundary', status: 'active', title: 'legacy multiline rule', body: 'legacy body', whenCondition: 'must keep legacy rule', strength: 'hard', exceptions: ['single line', 'multi\nline exception'], archivedAt: null, pinned: false, scope: 'workspace', scopeLabel: 'workspace', validFrom: 1_700_000_000_000, validTo: null, budget: null };
  OVERRIDES.unshift([/\/activity/, () => ({ items: [{ id: 'm_leg', action: 'recorded', ts: 1_700_000_000_000, title: 'legacy multiline rule', chain: ['recorded'], class: 'boundary', scope: 'workspace' }] })]);
  OVERRIDES.unshift([/\/item/, () => ({ entry, edges: [], history: [] })]);
  OVERRIDES.unshift([/\/boundary-op/, () => ({ op: 'relax', id: 'm_leg', archived: [], entry: { id: 'm_leg', revision: 2, strength: 'soft', exceptions: ['single line', 'multi line exception'], archived: false } })]);
  const { renderer, registrations, restore } = await mountClient({ dock: null });
  const calls = [];
  const feed = globalThis.fetch;
  globalThis.fetch = (url, init) => { calls.push({ url: String(url), init }); return feed(url, init); };
  try {
    const panel = registrations.find((item) => item.slot === 'main');
    const props = { t: (key) => key };
    const render = async () => {
      renderer.reset();
      const tree = renderer.render(panel.component, props);
      await renderer.runEffects();
      return tree;
    };
    const textOf = (node) => (Array.isArray(node.children) ? node.children.join('') : String(node.children ?? ''));
    await render();
    let tree = await render();
    const row = collect(tree, (node) => node.type === 'button' && typeof node.props?.className === 'string' && node.props.className.includes('loci-feed-row'))[0];
    assert.ok(row, 'feed row is reachable');
    row.props.onClick();
    await render();
    tree = await render();
    const field = (cls) => collect(tree, (node) => node.props?.className === cls)[0];
    const button = (label) => collect(tree, (node) => node.type === 'button').find((node) => textOf(node) === label);
    const warning = () => collect(tree, (node) => node.props?.['data-loci-warning'] === 'legacy-multiline')[0];
    assert.equal(field('loci-boundary-exceptions').props.value, 'single line\nmulti\nline exception', 'the stored multi-line exception is laid out as three lines');
    assert.ok(warning(), 'the legacy multi-line warning is shown');
    assert.equal(textOf(warning()), 'panel.boundaryMultilineWarning');
    // With a reason typed, Relax and Tighten stay blocked while the warning is active; Retire does not send exceptions.
    field('loci-boundary-reason').props.onChange({ target: { value: 'try relaxing' } });
    tree = await render();
    assert.equal(button('panel.boundaryRelax').props.disabled, true, 'Relax is blocked until the Exceptions field is edited');
    assert.equal(button('panel.boundaryTighten').props.disabled, true, 'Tighten is blocked too');
    assert.equal(button('panel.boundaryRetire').props.disabled, false, 'Retire does not send exceptions and stays available');
    assert.equal(calls.some((call) => call.url.includes('/boundary-op')), false, 'nothing was posted');
    // Editing the Exceptions field is the operator's explicit decision to re-state the list; the warning clears and Relax unlocks.
    field('loci-boundary-exceptions').props.onChange({ target: { value: 'single line\nmulti line exception' } });
    tree = await render();
    assert.equal(warning(), undefined, 'editing the field clears the warning');
    assert.equal(button('panel.boundaryRelax').props.disabled, false, 'Relax unlocks once the operator has edited the list');
    button('panel.boundaryRelax').props.onClick();
    await render();
    tree = await render();
    const post = calls.find((call) => call.url.includes('/boundary-op'));
    assert.ok(post, 'Relax now posts');
    assert.deepEqual(JSON.parse(post.init.body), { op: 'relax', id: 'm_leg', reason: 'try relaxing', strength: 'hard', exceptions: ['single line', 'multi line exception'] });
    assert.equal(warning(), undefined, 'no warning after the server-confirmed single-line list');
  } finally {
    globalThis.fetch = feed;
    OVERRIDES.length = 0;
    restore();
  }
});

/**
 * Round 81 (8.6.39) — reviewer-r81 F2: the legacy-multiline guard must compare the layout the textarea would submit,
 * not the raw string. A whitespace-only edit (trailing space, trailing Enter, an extra blank line) leaves the stored
 * exception layout unchanged, so the warning stays and Relax / Tighten remain blocked; only a substantive edit (here,
 * joining the broken exception into one line) clears the warning and unlocks them.
 */
test('a whitespace-only edit of a legacy multi-line Exceptions field keeps the warning and the Relax/Tighten block', async () => {
  const entry = { id: 'm_legws', revision: 1, class: 'boundary', status: 'active', title: 'legacy whitespace rule', body: 'legacy body', whenCondition: 'must keep legacy rule', strength: 'hard', exceptions: ['single line', 'multi\nline exception'], archivedAt: null, pinned: false, scope: 'workspace', scopeLabel: 'workspace', validFrom: 1_700_000_000_000, validTo: null, budget: null };
  OVERRIDES.unshift([/\/activity/, () => ({ items: [{ id: 'm_legws', action: 'recorded', ts: 1_700_000_000_000, title: 'legacy whitespace rule', chain: ['recorded'], class: 'boundary', scope: 'workspace' }] })]);
  OVERRIDES.unshift([/\/item/, () => ({ entry, edges: [], history: [] })]);
  OVERRIDES.unshift([/\/boundary-op/, () => ({ op: 'relax', id: 'm_legws', archived: [], entry: { id: 'm_legws', revision: 2, strength: 'soft', exceptions: ['single line', 'multi line exception'], archived: false } })]);
  const { renderer, registrations, restore } = await mountClient({ dock: null });
  const calls = [];
  const feed = globalThis.fetch;
  globalThis.fetch = (url, init) => { calls.push({ url: String(url), init }); return feed(url, init); };
  try {
    const panel = registrations.find((item) => item.slot === 'main');
    const props = { t: (key) => key };
    const render = async () => {
      renderer.reset();
      const tree = renderer.render(panel.component, props);
      await renderer.runEffects();
      return tree;
    };
    const textOf = (node) => (Array.isArray(node.children) ? node.children.join('') : String(node.children ?? ''));
    await render();
    let tree = await render();
    const row = collect(tree, (node) => node.type === 'button' && typeof node.props?.className === 'string' && node.props.className.includes('loci-feed-row'))[0];
    assert.ok(row, 'feed row is reachable');
    row.props.onClick();
    await render();
    tree = await render();
    const field = (cls) => collect(tree, (node) => node.props?.className === cls)[0];
    const button = (label) => collect(tree, (node) => node.type === 'button').find((node) => textOf(node) === label);
    const warning = () => collect(tree, (node) => node.props?.['data-loci-warning'] === 'legacy-multiline')[0];
    const original = 'single line\nmulti\nline exception';
    assert.equal(field('loci-boundary-exceptions').props.value, original);
    field('loci-boundary-reason').props.onChange({ target: { value: 'try relaxing' } });
    tree = await render();
    assert.ok(warning());
    // Each of these edits only changes whitespace: the submittable line list is still the same three lines.
    for (const variant of [original + ' ', original + '\n', original + '\n\n', ' ' + original, original.replace(/\n/g, '\r\n') + '  \n']) {
      field('loci-boundary-exceptions').props.onChange({ target: { value: variant } });
      tree = await render();
      assert.ok(warning(), `whitespace-only edit ${JSON.stringify(variant.slice(-6))} must keep the legacy warning`);
      assert.equal(button('panel.boundaryRelax').props.disabled, true, 'Relax stays blocked after a whitespace-only edit');
      assert.equal(button('panel.boundaryTighten').props.disabled, true, 'Tighten stays blocked after a whitespace-only edit');
      assert.equal(button('panel.boundaryRetire').props.disabled, false, 'Retire stays available');
    }
    assert.equal(calls.some((call) => call.url.includes('/boundary-op')), false, 'no operation was posted from a whitespace-only edit');
    // A substantive edit changes the submittable layout: now it is the operator's explicit re-statement.
    field('loci-boundary-exceptions').props.onChange({ target: { value: 'single line\nmulti line exception' } });
    tree = await render();
    assert.equal(warning(), undefined, 'a substantive edit clears the warning');
    assert.equal(button('panel.boundaryRelax').props.disabled, false, 'Relax unlocks only after a substantive edit');
    assert.equal(button('panel.boundaryTighten').props.disabled, false);
    button('panel.boundaryRelax').props.onClick();
    await render();
    tree = await render();
    const post = calls.find((call) => call.url.includes('/boundary-op'));
    assert.ok(post, 'Relax posts after the substantive edit');
    assert.deepEqual(JSON.parse(post.init.body).exceptions, ['single line', 'multi line exception']);
  } finally {
    globalThis.fetch = feed;
    OVERRIDES.length = 0;
    restore();
  }
});

/**
 * Round 81 (8.6.39) — reviewer-r81 F1: Cancel must cover the whole clicked opener, not merely sit in its slot. The
 * Archive tab's "Release from quarantine" opener is ~166 px wide while Cancel is ~64 px, so a plain Cancel left the
 * enabled confirmation under the opener's old hit area (its centre included): a double-click there would release the
 * quarantine. Both Archive confirmations now give Cancel the measured opener width as minWidth (and BoundaryOps does
 * the same for Retire), so the second click of any double-click lands on Cancel.
 */
test("Archive Restore and Release give Cancel the clicked opener's width so the confirmation never sits under the old hit area", async () => {
  OVERRIDES.unshift([
    /\/archived/,
    () => ({
      entries: [{ id: 'm_a', title: 'archived rule', class: 'episode', archivedAt: 1_700_000_000_000, evidence: { quote: 'archived quote' } }],
      total: 1,
      quarantined: { entries: [{ id: 'm_q', title: 'quarantined rule', class: 'episode', archivedAt: null, evidence: { quote: 'withheld quote' } }], total: 1 },
    }),
  ]);
  const { renderer, registrations, restore } = await mountClient({ dock: null });
  const calls = [];
  const feed = globalThis.fetch;
  globalThis.fetch = (url, init) => { calls.push({ url: String(url), init }); return feed(url, init); };
  try {
    const panel = registrations.find((item) => item.slot === 'main');
    const props = { t: (key) => key };
    const render = async () => {
      renderer.reset();
      const tree = renderer.render(panel.component, props);
      await renderer.runEffects();
      return tree;
    };
    const textOf = (node) => (Array.isArray(node.children) ? node.children.join('') : String(node.children ?? ''));
    await render();
    let tree = await render();
    const tab = collect(tree, (node) => {
      const kids = Array.isArray(node.children) ? node.children : [node.children];
      return kids.some((child) => child === 'panel.archive') && typeof node.props?.onClick === 'function';
    })[0];
    assert.ok(tab, 'archive tab control is reachable');
    tab.props.onClick();
    await render();
    tree = await render();
    const buttons = () => collect(tree, (node) => node.type === 'button');
    const button = (label) => buttons().find((node) => textOf(node) === label);
    const labels = () => buttons().map(textOf);
    const left = (width) => ({ currentTarget: { getBoundingClientRect: () => ({ width }) } });
    // 8.6.40: the confirmation lives on its own row below the archive row. 8.6.39 kept it in the same (right-anchored)
    // action row, which pushed Cancel left and left the enabled confirmation under the opener's old hit area; the
    // 8.6.39 real-browser run reproduced a quarantine release from a physical double-click at the opener's centre.
    const walk = (x, out = []) => {
      if (Array.isArray(x)) x.forEach((child) => walk(child, out));
      else if (x && typeof x === 'object' && 'type' in x) {
        out.push(x);
        if (Array.isArray(x.children)) x.children.forEach((child) => walk(child, out));
      }
      return out;
    };
    const classList = (node) => String(node?.props?.className ?? '').split(/\s+/).filter(Boolean);
    const archiveRows = () => walk(tree).filter((node) => node.type === 'div' && classList(node).includes('loci-archive-row'));
    const confirmRows = () => walk(tree).filter((node) => node.type === 'div' && classList(node).includes('loci-archive-confirm'));
    const parentOf = (target) => walk(tree).find((node) => Array.isArray(node.children) && node.children.includes(target));
    const inlineLabels = (row) => walk(row).filter((node) => node.type === 'button').map(textOf);
    const assertSeparateConfirmRow = (confirmLabel, openerLabel) => {
      const confirmButton = button(confirmLabel);
      assert.ok(confirmButton, `${confirmLabel} is rendered`);
      const rows = archiveRows();
      assert.equal(rows.length, 2, 'two archive rows are present');
      for (const row of rows) assert.equal(walk(row).includes(confirmButton), false, `${confirmLabel} must not sit inside any .loci-archive-row`);
      const confirmRow = parentOf(confirmButton);
      assert.ok(confirmRow, 'the confirmation has a parent element');
      assert.ok(classList(confirmRow).includes('loci-archive-confirm'), 'the confirmation lives in a .loci-archive-confirm row');
      assert.equal(confirmRows().length, 1, 'exactly one confirmation row is shown');
      assert.deepEqual(inlineLabels(confirmRow), [confirmLabel], 'the confirmation row holds only the confirmation button');
      const actingRow = rows.find((row) => inlineLabels(row).includes('panel.cancel'));
      assert.ok(actingRow, 'the acting row carries the Cancel button');
      assert.deepEqual(inlineLabels(actingRow), ['panel.evidence', 'panel.cancel', 'panel.open'], 'the action row keeps Evidence, Cancel and Open only — its width is the opener width ± rounding, so Cancel stays in the clicked region');
      assert.equal(inlineLabels(rows.find((row) => row !== actingRow)).includes(openerLabel), true, 'the other row is untouched');
    };

    // Restore: the real opener row button is ~69.4 px wide; Cancel gets minWidth 70px, the confirm moves below.
    button('panel.unarchive').props.onClick(left(69.4));
    tree = await render();
    assert.equal(button('panel.cancel').props.style?.minWidth, '70px', 'Cancel covers the Restore opener width');
    assertSeparateConfirmRow('panel.confirmRestore', 'panel.releaseQuarantine');
    button('panel.cancel').props.onClick();
    tree = await render();
    assert.ok(button('panel.unarchive'));
    assert.equal(confirmRows().length, 0, 'Cancel removes the confirmation row');

    // Release from quarantine: the opener is ~165.8 px wide; Cancel gets minWidth 166px in the action row and the
    // confirmation appears on its own row below, never under the old opener hit area.
    button('panel.releaseQuarantine').props.onClick(left(165.8));
    tree = await render();
    assert.equal(button('panel.cancel').props.style?.minWidth, '166px', 'Cancel covers the whole Release from quarantine opener');
    assertSeparateConfirmRow('panel.confirmReleaseQuarantine', 'panel.unarchive');
    assert.equal(labels().includes('panel.releaseQuarantine'), false);
    assert.equal(calls.some((call) => call.init?.method === 'POST' && call.url.includes('/release-quarantine')), false, 'nothing posted before confirming');
    button('panel.cancel').props.onClick();
    tree = await render();
    assert.ok(button('panel.releaseQuarantine'));
    assert.equal(calls.some((call) => call.init?.method === 'POST' && call.url.includes('/release-quarantine')), false, 'Cancel never releases');
    // Only an explicit click on the confirmation button (on its own row) releases: verify the callback on the button.
    button('panel.releaseQuarantine').props.onClick(left(165.8));
    tree = await render();
    assert.equal(calls.some((call) => call.init?.method === 'POST' && call.url.includes('/release-quarantine')), false, 'opening the confirmation posts nothing');
    button('panel.confirmReleaseQuarantine').props.onClick();
    await render();
    assert.ok(calls.some((call) => call.init?.method === 'POST' && call.url.includes('/release-quarantine')), 'clicking the confirmation button performs the release');
  } finally {
    globalThis.fetch = feed;
    OVERRIDES.length = 0;
    restore();
  }
});

/**
 * Round 83 (8.6.41) — reviewer-r81 N5: (a) the boundary result notice describes the last boundary operation only, so a
 * header action (Pin/Unpin, Delete, Restore) clears it; (b) the POST-response overrides bridge the reload only — once
 * the reloaded entry shows the announced revision they are dropped and the form reads the server's entry, so a later
 * refresh returning different data (another tab, an external change) is shown instead of a stale local value.
 */
test('a boundary result notice is cleared by a header action, and reloaded entry values replace the POST overrides', async () => {
  let item = { revision: 1, strength: 'hard', exceptions: ['emergency hotfix'], archivedAt: null };
  let reply = null;
  const entryView = () => ({ id: 'm_n5', revision: item.revision, class: 'boundary', status: 'active', title: 'notice rule', body: 'never deploy on fridays', whenCondition: 'never deploy on fridays', strength: item.strength, exceptions: item.exceptions.slice(), archivedAt: item.archivedAt, pinned: false, scope: 'workspace', scopeLabel: 'workspace', validFrom: 1_700_000_000_000, validTo: null, budget: null });
  OVERRIDES.unshift([/\/activity/, () => ({ items: [{ id: 'm_n5', action: 'recorded', ts: 1_700_000_000_000, title: 'notice rule', chain: ['recorded'], class: 'boundary', scope: 'workspace' }] })]);
  OVERRIDES.unshift([/\/item/, () => ({ entry: entryView(), edges: [], history: [{ revision: item.revision, status: 'active', validFrom: 1_700_000_000_000, validTo: null }] })]);
  const { renderer, registrations, restore } = await mountClient({ dock: null });
  const calls = [];
  const feed = globalThis.fetch;
  globalThis.fetch = (url, init) => {
    calls.push({ url: String(url), init });
    const target = String(url);
    if (target.includes('/boundary-op') && reply !== null) {
      const r = reply;
      if (r.status === 200 && r.body?.entry) {
        item = {
          revision: r.body.entry.revision ?? item.revision,
          strength: r.body.entry.strength ?? item.strength,
          exceptions: Array.isArray(r.body.entry.exceptions) ? r.body.entry.exceptions.slice() : item.exceptions,
          archivedAt: item.archivedAt,
        };
      }
      return Promise.resolve({ ok: r.status === 200, status: r.status, text: () => Promise.resolve(JSON.stringify(r.body)) });
    }
    return feed(url, init);
  };
  try {
    const panel = registrations.find((entry) => entry.slot === 'main');
    const props = { t: (key) => key };
    const render = async () => {
      renderer.reset();
      const tree = renderer.render(panel.component, props);
      await renderer.runEffects();
      return tree;
    };
    const textOf = (node) => (Array.isArray(node.children) ? node.children.join('') : String(node.children ?? ''));
    await render();
    let tree = await render();
    const row = collect(tree, (node) => node.type === 'button' && typeof node.props?.className === 'string' && node.props.className.includes('loci-feed-row'))[0];
    assert.ok(row, 'feed row is reachable');
    row.props.onClick();
    await render();
    tree = await render();
    const statuses = () => collect(tree, (node) => node.props?.role === 'status').map(textOf);
    const field = (cls) => collect(tree, (node) => node.props?.className === cls)[0];
    const button = (label) => collect(tree, (node) => node.type === 'button').find((node) => textOf(node) === label);

    // A successful relax: the status line appears and the form shows the POST-response values while the reload lands.
    field('loci-boundary-reason').props.onChange({ target: { value: 'broaden for canary' } });
    tree = await render();
    field('loci-boundary-strength').props.onChange({ target: { value: 'soft' } });
    tree = await render();
    field('loci-boundary-exceptions').props.onChange({ target: { value: 'emergency hotfix\ncanary waive' } });
    tree = await render();
    reply = { status: 200, body: { op: 'relax', id: 'm_n5', archived: [], entry: { id: 'm_n5', revision: 2, strength: 'soft', exceptions: ['emergency hotfix', 'canary waive'], archived: false } } };
    button('panel.boundaryRelax').props.onClick();
    await render();
    tree = await render();
    assert.ok(statuses().some((line) => line.includes('relax ok · rev 2')), `status reports the operation: ${JSON.stringify(statuses())}`);
    assert.equal(field('loci-boundary-strength').props.value, 'soft');
    assert.equal(field('loci-boundary-exceptions').props.value, 'emergency hotfix\ncanary waive');

    // (a) N5: a header action clears the stale boundary result line (and posts the Pin).
    assert.ok(button('panel.pin'), 'the header Pin action is reachable');
    button('panel.pin').props.onClick();
    await render();
    tree = await render();
    tree = await render();
    assert.equal(calls.some((call) => call.url.includes('/verify')), true, 'Pin still posts its own action');
    assert.equal(statuses().some((line) => line.includes('relax ok')), false, `a header action clears the boundary result line: ${JSON.stringify(statuses())}`);

    // (b) N5: the overrides were dropped once the reloaded rev 2 entry arrived. An external change (rev 3, advisory,
    // one exception) now shows through on the next reload instead of the stale POST overrides.
    item = { revision: 3, strength: 'advisory', exceptions: ['only one'], archivedAt: null };
    button('panel.pin').props.onClick();
    await render();
    tree = await render();
    tree = await render();
    assert.equal(field('loci-boundary-strength').props.value, 'advisory', 'after the reload the select reads the server entry, not the stale POST override "soft"');
    assert.equal(field('loci-boundary-exceptions').props.value, 'only one', 'after the reload the textarea reads the server entry, not the stale POST override');
    assert.equal(statuses().some((line) => line.includes('relax ok')), false, 'no stale boundary notice after header actions');
  } finally {
    globalThis.fetch = feed;
    OVERRIDES.length = 0;
    restore();
  }
});

/**
 * Round 85 (8.6.43) — reviewer-r85 F2: the POST-response overrides must drop when the reloaded entry reaches the
 * announced revision OR A LATER ONE. A Relax returns rev 2 (soft, two exceptions) but the follow-up /item reload
 * already returns rev 3 (advisory, ['only one']) — another edit landed in between. Before 8.6.43 the exact-equality
 * check never fired again and the form kept the stale rev 2 POST values forever while Properties showed rev 3.
 */
test('R85-F2: a reload landing a later revision than the relax response still drops the POST overrides', async () => {
  let item = { revision: 1, strength: 'hard', exceptions: ['emergency hotfix'], archivedAt: null };
  let raceAhead = false;
  const entryView = () => ({ id: 'm_race', revision: item.revision, class: 'boundary', status: 'active', title: 'race rule', body: 'never deploy on fridays', whenCondition: 'never deploy on fridays', strength: item.strength, exceptions: item.exceptions.slice(), archivedAt: item.archivedAt, pinned: false, scope: 'workspace', scopeLabel: 'workspace', validFrom: 1_700_000_000_000, validTo: null, budget: null });
  OVERRIDES.unshift([/\/activity/, () => ({ items: [{ id: 'm_race', action: 'recorded', ts: 1_700_000_000_000, title: 'race rule', chain: ['recorded'], class: 'boundary', scope: 'workspace' }] })]);
  OVERRIDES.unshift([/\/item/, () => ({ entry: entryView(), edges: [], history: [{ revision: item.revision, status: 'active', validFrom: 1_700_000_000_000, validTo: null }] })]);
  const { renderer, registrations, restore } = await mountClient({ dock: null });
  const feed = globalThis.fetch;
  globalThis.fetch = (url, init) => {
    const target = String(url);
    if (target.includes('/boundary-op')) {
      item = { revision: 2, strength: 'soft', exceptions: ['emergency hotfix', 'canary waive'], archivedAt: null };
      if (raceAhead) item = { revision: 3, strength: 'advisory', exceptions: ['only one'], archivedAt: null };
      return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(JSON.stringify({ op: 'relax', id: 'm_race', archived: [], entry: { id: 'm_race', revision: 2, strength: 'soft', exceptions: ['emergency hotfix', 'canary waive'], archived: false } })) });
    }
    return feed(url, init);
  };
  try {
    const panel = registrations.find((entry) => entry.slot === 'main');
    const props = { t: (key) => key };
    const render = async () => {
      renderer.reset();
      const tree = renderer.render(panel.component, props);
      await renderer.runEffects();
      return tree;
    };
    const textOf = (node) => (Array.isArray(node.children) ? node.children.join('') : String(node.children ?? ''));
    await render();
    let tree = await render();
    const row = collect(tree, (node) => node.type === 'button' && typeof node.props?.className === 'string' && node.props.className.includes('loci-feed-row'))[0];
    assert.ok(row, 'feed row is reachable');
    row.props.onClick();
    await render();
    tree = await render();
    const statuses = () => collect(tree, (node) => node.props?.role === 'status').map(textOf);
    const field = (cls) => collect(tree, (node) => node.props?.className === cls)[0];
    const button = (label) => collect(tree, (node) => node.type === 'button').find((node) => textOf(node) === label);
    field('loci-boundary-reason').props.onChange({ target: { value: 'broaden for canary' } });
    tree = await render();
    field('loci-boundary-strength').props.onChange({ target: { value: 'soft' } });
    tree = await render();
    field('loci-boundary-exceptions').props.onChange({ target: { value: 'emergency hotfix\ncanary waive' } });
    tree = await render();
    raceAhead = true;
    button('panel.boundaryRelax').props.onClick();
    await render();
    tree = await render();
    await new Promise((resolve) => setTimeout(resolve, 0));
    tree = await render();
    tree = await render();
    tree = await render();
    assert.ok(statuses().some((line) => line.includes('relax ok · rev 2')), `status still reports the operation: ${JSON.stringify(statuses())}`);
    const chips = collect(tree, (node) => typeof node.props?.className === 'string' && node.props.className === 'loci-id').map(textOf);
    assert.ok(chips.some((line) => line.includes('@3')), `Properties shows the reloaded revision: ${JSON.stringify(chips)}`);
    assert.equal(field('loci-boundary-strength').props.value, 'advisory', 'form reads the reloaded rev 3 strength, not the stale rev 2 POST override "soft"');
    assert.equal(field('loci-boundary-exceptions').props.value, 'only one', 'form reads the reloaded rev 3 exceptions, not the stale rev 2 override');
  } finally {
    globalThis.fetch = feed;
    OVERRIDES.length = 0;
    restore();
  }
});

test('the panel marks a withheld entry and reports when a boundary operation lands in quarantine', async () => {
  let item = { revision: 1, strength: 'hard', exceptions: [], archivedAt: null, flags: [] };
  let reply = null;
  const entryView = () => ({ id: 'm_q1', revision: item.revision, class: 'boundary', status: 'active', title: 'quarantine rule', body: 'never deploy on fridays', whenCondition: 'never deploy on fridays', strength: item.strength, exceptions: item.exceptions.slice(), archivedAt: item.archivedAt, flags: item.flags.slice(), pinned: false, scope: 'workspace', scopeLabel: 'workspace', validFrom: 1_700_000_000_000, validTo: null, budget: null });
  OVERRIDES.unshift([/\/activity/, () => ({ items: [{ id: 'm_q1', action: 'recorded', ts: 1_700_000_000_000, title: 'quarantine rule', chain: ['recorded'], class: 'boundary', scope: 'workspace' }] })]);
  OVERRIDES.unshift([/\/item/, () => ({ entry: entryView(), edges: [], history: [{ revision: item.revision, status: 'active', validFrom: 1_700_000_000_000, validTo: null }] })]);
  const { renderer, registrations, restore } = await mountClient({ dock: null });
  const feed = globalThis.fetch;
  globalThis.fetch = (url, init) => {
    const target = String(url);
    if (target.includes('/boundary-op') && reply !== null) {
      const r = reply;
      if (r.status === 200 && r.body?.entry) {
        item = {
          revision: r.body.entry.revision ?? item.revision,
          strength: r.body.entry.strength ?? item.strength,
          exceptions: Array.isArray(r.body.entry.exceptions) ? r.body.entry.exceptions.slice() : item.exceptions,
          flags: Array.isArray(r.body.entry.flags) ? r.body.entry.flags.slice() : item.flags,
          archivedAt: item.archivedAt,
        };
      }
      return Promise.resolve({ ok: r.status === 200, status: r.status, text: () => Promise.resolve(JSON.stringify(r.body)) });
    }
    return feed(url, init);
  };
  try {
    const panel = registrations.find((entry) => entry.slot === 'main');
    const props = { t: (key) => key };
    const render = async () => {
      renderer.reset();
      const tree = renderer.render(panel.component, props);
      await renderer.runEffects();
      return tree;
    };
    const textOf = (node) => (Array.isArray(node.children) ? node.children.join('') : String(node.children ?? ''));
    await render();
    let tree = await render();
    const row = collect(tree, (node) => node.type === 'button' && typeof node.props?.className === 'string' && node.props.className.includes('loci-feed-row'))[0];
    assert.ok(row, 'feed row is reachable');
    row.props.onClick();
    await render();
    tree = await render();
    const notice = () => collect(tree, (node) => typeof node.props?.className === 'string' && node.props.className.split(' ').includes('loci-boundary-notice')).map(textOf);
    const quarantine = () => collect(tree, (node) => node.props?.['data-loci-quarantine'] !== undefined).map(textOf);
    assert.deepEqual(quarantine(), [], 'a live boundary with no flags shows no quarantine notice');
    const field = (cls) => collect(tree, (node) => node.props?.className === cls)[0];
    const button = (label) => collect(tree, (node) => node.type === 'button').find((node) => textOf(node) === label);
    field('loci-boundary-reason').props.onChange({ target: { value: 'land in quarantine' } });
    tree = await render();
    field('loci-boundary-strength').props.onChange({ target: { value: 'soft' } });
    tree = await render();
    field('loci-boundary-exceptions').props.onChange({ target: { value: 'canary' } });
    tree = await render();
    reply = { status: 200, body: { op: 'relax', id: 'm_q1', archived: [], entry: { id: 'm_q1', revision: 2, strength: 'soft', exceptions: ['canary'], archived: false, flags: ['instruction-like'] } } };
    button('panel.boundaryRelax').props.onClick();
    await render();
    tree = await render();
    tree = await render();
    assert.ok(notice().some((line) => line.includes('relax ok · rev 2') && line.includes('withheld (instruction-like)')), `the success notice names the quarantine: ${JSON.stringify(notice())}`);
    const notes = quarantine();
    assert.equal(notes.length, 1, 'the reloaded withheld entry shows one quarantine banner');
    assert.ok(notes[0].includes('panel.quarantined') && notes[0].includes('instruction-like') && notes[0].includes('panel.withheldDetailNote'), `banner explains the state: ${JSON.stringify(notes)}`);
    assert.equal(collect(tree, (node) => node.props?.className === 'loci-boundary-ops').length, 0, 'Boundary operations are hidden while the boundary is withheld');
  } finally {
    globalThis.fetch = feed;
    OVERRIDES.length = 0;
    restore();
  }
});

/**
 * Round 320 (8.6.265) — the Search page's reading shape shipped two defects in one commit: every hit was drawn twice
 * (grouped by class, then again as the old flat list) and a query term holding a regex metacharacter escaped into a
 * mangled replacement string instead of its own escaped character. These tests drive the real bundle through the
 * Search tab the way a reader does: open it, submit a query, read the rows and the marks.
 */
function flatText(node) {
  if (node === null || node === undefined) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(flatText).join('');
  if (typeof node === 'object') return flatText(node.children);
  return '';
}

async function openSearchAndSubmit(renderer, registrations, query, { afterFirst = null } = {}) {
  const panel = registrations.find((entry) => entry.slot === 'main');
  const props = { t: (key) => key };
  const render = async () => {
    renderer.reset();
    const tree = renderer.render(panel.component, props);
    await renderer.runEffects();
    renderer.reset();
    return renderer.render(panel.component, props);
  };
  let tree = await render();
  const tab = collect(tree, (node) => {
    const kids = Array.isArray(node.children) ? node.children : [node.children];
    return kids.some((child) => child === 'panel.search') && typeof node.props?.onClick === 'function';
  })[0];
  assert.ok(tab, 'the search tab control must be reachable');
  tab.props.onClick();
  tree = await render();
  const submit = async (value) => {
    const input = collect(tree, (node) => node.props?.className === 'loci-input' && typeof node.props?.onChange === 'function')[0];
    assert.ok(input, 'the search input must be reachable');
    input.props.onChange({ target: { value } });
    tree = await render();
    const form = collect(tree, (node) => node.type === 'form' && typeof node.props?.onSubmit === 'function')[0];
    assert.ok(form, 'the search form must be reachable');
    form.props.onSubmit({ preventDefault() {} });
    tree = await render();
    tree = await render();
    return tree;
  };
  tree = await submit(query);
  if (afterFirst !== null) return { tree, submit };
  return { tree, submit };
}

test('the search tab draws each hit once, grouped by class, instead of a second flat copy (round 320)', async () => {
  const hits = [
    { id: 'm_hit_boundary_01', title: 'boundary hit title', class: 'boundary', status: 'active', scope: 'workspace', validFrom: 1_700_000_000_000, snippet: 'boundary snippet', pinned: false },
    { id: 'm_hit_procedure_0002', title: 'procedure hit title', class: 'procedure', status: 'active', scope: 'workspace', validFrom: 1_700_000_000_000, snippet: 'procedure snippet', pinned: false },
    { id: 'm_hit_episode_00003', title: 'episode hit title', class: 'episode', status: 'active', scope: 'workspace', validFrom: 1_700_000_000_000, snippet: 'episode snippet', pinned: false },
  ];
  OVERRIDES.unshift([/\/list\?q=/, () => ({ total: 3, matchedTotal: 3, partial: false, returned: 3, withheld: 0, limit: 20, hasMore: false, cursor: null, channels: ['lexical'], tookMs: 1, hits })]);
  const { renderer, registrations, restore } = await mountClient({ dock: null });
  try {
    const { tree } = await openSearchAndSubmit(renderer, registrations, 'hit');
    const rows = collect(tree, (node) => node.props?.className === 'loci-row');
    assert.equal(rows.length, 3, 'three hits draw three rows — not the grouped view plus a flat duplicate');
    const names = rows
      .map((row) => collect(row, (node) => node.props?.className === 'loci-name')[0])
      .map(flatText)
      .sort();
    assert.deepEqual(names, ['boundary hit title', 'episode hit title', 'procedure hit title'], 'each hit title appears once');
    const sections = collect(tree, (node) => node.props?.className === 'loci-section').map(flatText);
    assert.deepEqual(sections, ['boundary · 1', 'procedure · 1', 'episode · 1'], 'the class groups carry their counts');
    const marks = collect(tree, (node) => node.props?.className === 'loci-hit').map(flatText);
    assert.ok(marks.length >= 3 && marks.every((mark) => mark === 'hit'), `each title/snippet marks the term: ${JSON.stringify(marks)}`);
  } finally {
    OVERRIDES.length = 0;
    restore();
  }
});

test('search highlighting marks regex-metacharacter terms literally (round 320)', async () => {
  const hit = { id: 'm_hit_metachar_0001', title: 'node.js panic in the log', class: 'episode', status: 'active', scope: 'workspace', validFrom: 1_700_000_000_000, snippet: 'read node.js docs before the upgrade (v2)', pinned: false };
  OVERRIDES.unshift([/\/list\?q=/, () => ({ total: 1, matchedTotal: 1, partial: false, returned: 1, withheld: 0, limit: 20, hasMore: false, cursor: null, channels: ['lexical'], tookMs: 1, hits: [hit] })]);
  const { renderer, registrations, restore } = await mountClient({ dock: null });
  try {
    const first = await openSearchAndSubmit(renderer, registrations, 'node.js', { afterFirst: true });
    let tree = first.tree;
    assert.equal(collect(tree, (node) => node.props?.className === 'loci-row').length, 1, 'one hit, one row');
    let marks = collect(tree, (node) => node.props?.className === 'loci-hit').map(flatText);
    assert.deepEqual(marks, ['node.js', 'node.js'], 'title and snippet both mark the literal term node.js');
    assert.equal(flatText(tree).includes('function dayKeyOf'), false, 'no stray escape text leaks into the page');

    // A second metacharacter term (parentheses in "(v2)") in the same session marks literally too.
    const second = await first.submit('docs (v2)');
    tree = second;
    marks = collect(tree, (node) => node.props?.className === 'loci-hit').map(flatText);
    assert.deepEqual(marks, ['docs', '(v2)'], 'docs and (v2) are each marked literally');
    assert.equal(flatText(tree).includes('function dayKeyOf'), false, 'still no stray escape text');
  } finally {
    OVERRIDES.length = 0;
    restore();
  }
});

/**
 * Round 322 (8.6.267) — the Feed tab's title fallback named every title-less event "deleted" (except maintenance).
 * An import audit line has no id and no title (activity.js normalize gives id: null, title: null) and a purged
 * row is gone, so those rows read "deleted" beside their own "imported" / "purged" tag. The fallback now uses the
 * event's own action label — the same one its tag shows.
 */
async function renderFeedWithItems(items) {
  OVERRIDES.unshift([/\/activity/, () => ({ items, digest: {} })]);
  const { renderer, registrations, restore } = await mountClient({ dock: null });
  const panel = registrations.find((entry) => entry.slot === 'main');
  const props = { t: (key) => key };
  const render = async () => {
    renderer.reset();
    let tree = renderer.render(panel.component, props);
    await renderer.runEffects();
    renderer.reset();
    return renderer.render(panel.component, props);
  };
  await render();
  const tree = await render();
  const rows = collect(tree, (node) => typeof node.props?.className === 'string' && node.props.className.split(' ').includes('loci-feed-row'));
  const read = (row) => ({
    name: flatText(collect(row, (node) => node.props?.className === 'loci-name')[0]),
    tags: collect(row, (node) => typeof node.props?.className === 'string' && node.props.className.split(' ').includes('loci-tag')).map(flatText),
  });
  return { tree, rows: rows.map(read) };
}

test('the feed titles a title-less imported or purged row with its own action, not deleted (round 322)', async () => {
  const T0 = 1_700_000_000_000;
  const items = [
    { ts: T0 + 4000, id: null, action: 'imported', title: null, class: null, scope: null, status: null, bytes: null, budget: null, p: null, age: null, count: 3, source: 'markdown' },
    { ts: T0 + 3000, id: 'm_purged_322', action: 'purged', title: null, class: null, scope: null, status: null, bytes: null, budget: null, p: null, age: null, reason: null },
    { ts: T0 + 1000, id: 'm_added_322', action: 'added', title: 'a real memory title', class: 'episode', scope: 'workspace', status: 'active', bytes: 120, budget: { suggested: 500, hard: 666 }, p: 10, age: 1.2, revision: 1 },
  ];
  try {
    const { tree, rows } = await renderFeedWithItems(items);
    assert.equal(rows.length, 3, 'three feed events draw three rows');
    assert.deepEqual(rows[0], { name: 'action.imported', tags: ['action.imported'] }, 'a title-less import row names imported, not deleted');
    assert.deepEqual(rows[1], { name: 'action.purged', tags: ['action.purged'] }, 'a title-less purged row names purged, not deleted');
    assert.deepEqual(rows[2], { name: 'a real memory title', tags: ['action.added'] }, 'a titled row keeps its title');
    assert.equal(flatText(tree).includes('action.deleted'), false, 'no row falls back to deleted');
  } finally {
    OVERRIDES.length = 0;
  }
});

test('a title-less restored row names restored while the maintained fallback still holds (round 322)', async () => {
  const T0 = 1_700_000_000_000;
  const items = [
    { ts: T0 + 3000, id: null, action: 'maintained', title: '2 closed', class: null, scope: null, status: null, bytes: null, budget: null, p: null, age: null, detail: { expiredWorking: 0, closedCandidates: 2, reindexed: false } },
    { ts: T0 + 2000, id: null, action: 'maintained', title: null, class: null, scope: null, status: null, bytes: null, budget: null, p: null, age: null, detail: { expiredWorking: 0, closedCandidates: 0, reindexed: false } },
    { ts: T0 + 1000, id: 'm_restored_322', action: 'restored', title: null, class: null, scope: null, status: null, bytes: null, budget: null, p: null, age: null, reason: null },
  ];
  try {
    const { rows } = await renderFeedWithItems(items);
    assert.equal(rows.length, 3, 'three feed events draw three rows');
    assert.deepEqual(rows[0], { name: '2 closed', tags: ['action.maintained'] }, 'a maintenance row keeps the summary the host built');
    assert.deepEqual(rows[1], { name: 'action.maintained', tags: ['action.maintained'] }, 'without a title it falls back to its own action label');
    assert.deepEqual(rows[2], { name: 'action.restored', tags: ['action.restored'] }, 'a title-less restored row names restored, not deleted');
  } finally {
    OVERRIDES.length = 0;
  }
});

/**
 * Round 323 (8.6.268) — GET /archived has been paged since 8.1.1 (offset, limit, hasMore), but the Archive tab only
 * ever read the first page: with 120 archived entries it listed 50 rows, labelled the block "archived (50)" (the
 * loaded count, not the server's total) and offered no way to request offset=50. The older rows stayed invisible with
 * no sign of a cut. The tab now shows the server's total and appends older pages through a Load more button.
 */
function archivedPageUrl(url) {
  return String(url).replace(/^.*\/api\/loci/, '/api/loci');
}

async function openArchiveTab(renderer, registrations) {
  const panel = registrations.find((entry) => entry.slot === 'main');
  const props = { t: (key) => key };
  const render = async () => {
    renderer.reset();
    let tree = renderer.render(panel.component, props);
    await renderer.runEffects();
    renderer.reset();
    return renderer.render(panel.component, props);
  };
  let tree = await render();
  const tab = collect(tree, (node) => {
    const kids = Array.isArray(node.children) ? node.children : [node.children];
    return kids.some((child) => child === 'panel.archive') && typeof node.props?.onClick === 'function';
  })[0];
  assert.ok(tab, 'the archive tab control must be reachable');
  tab.props.onClick();
  tree = await render();
  return { tree, render };
}

test('the archive tab shows the server total and loads older pages through Load more (round 323)', async () => {
  const rows = Array.from({ length: 120 }, (_, n) => ({
    id: `m_arch_${String(n).padStart(3, '0')}`,
    title: `archived row ${n}`,
    class: 'episode',
    archivedAt: 1_700_000_000_000 + n,
    evidence: { quote: `quote ${n}` },
  }));
  const withheld = { id: 'm_quar_323', title: 'quarantined rule', class: 'boundary', archivedAt: null, evidence: { quote: 'withheld quote' } };
  const calls = [];
  const { renderer, registrations, restore } = await mountClient({ dock: null });
  const baseFetch = globalThis.fetch;
  globalThis.fetch = (url, init) => {
    const path = archivedPageUrl(url);
    if (/\/archived/.test(path)) {
      calls.push(path);
      const parsed = new URL(path, 'http://localhost');
      const offset = Number(parsed.searchParams.get('offset') ?? 0) || 0;
      const page = rows.slice(offset, offset + 50);
      const body = JSON.stringify({
        entries: page,
        total: rows.length,
        quarantined: { entries: offset === 0 ? [withheld] : [], total: 1 },
        offset,
        limit: 50,
        hasMore: offset + page.length < rows.length,
      });
      return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(body), json: () => Promise.resolve(JSON.parse(body)) });
    }
    return baseFetch(url, init);
  };
  try {
    const opened = await openArchiveTab(renderer, registrations);
    let tree = opened.tree;
    const render = opened.render;
    const sections = () => collect(tree, (node) => node.props?.className === 'loci-section').map(flatText);
    const archivedRows = () => collect(tree, (node) => typeof node.props?.className === 'string' && node.props.className.split(' ').includes('loci-archive-row')).length;
    const moreButton = () => collect(tree, (node) => node.type === 'button').find((node) => flatText(node) === 'panel.more');
    const names = () => collect(tree, (node) => node.props?.className === 'loci-name').map(flatText);
    assert.deepEqual(sections(), ['panel.archived (120)', 'panel.quarantined (1)'], 'the header shows the server totals, not the rows loaded');
    assert.equal(archivedRows(), 51, 'the first page draws its 50 archived rows plus the one quarantined row');
    assert.ok(moreButton(), 'a Load more control is offered while older rows remain');
    assert.ok(names().includes('archived row 0') && !names().includes('archived row 50'), 'only the first page is drawn yet');

    await moreButton().props.onClick();
    tree = await render();
    tree = await render();
    assert.deepEqual(sections(), ['panel.archived (120)', 'panel.quarantined (1)'], 'the total stays the server total');
    assert.equal(archivedRows(), 101, 'the second page appends 50 more archived rows');
    assert.ok(names().includes('archived row 50') && names().includes('archived row 99'), 'the second page is visible');
    assert.ok(moreButton(), 'more rows remain (100 of 120)');

    await moreButton().props.onClick();
    tree = await render();
    tree = await render();
    assert.equal(archivedRows(), 121, 'the last page adds the remaining 20 archived rows');
    assert.ok(names().includes('archived row 119'), 'the oldest row is reachable');
    assert.equal(moreButton(), undefined, 'Load more disappears once the whole list is loaded');
    assert.deepEqual(calls.filter((path) => path.includes('offset=')), ['/api/loci/archived?offset=50', '/api/loci/archived?offset=100'], 'older pages are requested at offsets 50 and 100');
  } finally {
    globalThis.fetch = baseFetch;
    OVERRIDES.length = 0;
    restore();
  }
});

test('an archive list of one page shows no Load more and keeps its counts (round 323)', async () => {
  OVERRIDES.unshift([
    /\/archived/,
    () => ({
      entries: [
        { id: 'm_a1', title: 'archived rule one', class: 'episode', archivedAt: 1_700_000_000_000, evidence: { quote: 'q1' } },
        { id: 'm_a2', title: 'archived rule two', class: 'episode', archivedAt: 1_700_000_000_001, evidence: { quote: 'q2' } },
      ],
      total: 2,
      quarantined: { entries: [], total: 0 },
      limit: 50,
      hasMore: false,
    }),
  ]);
  const { renderer, registrations, restore } = await mountClient({ dock: null });
  try {
    const { tree } = await openArchiveTab(renderer, registrations);
    const sections = collect(tree, (node) => node.props?.className === 'loci-section').map(flatText);
    assert.deepEqual(sections, ['panel.archived (2)', 'panel.quarantined (0)'], 'both headers show their totals');
    const buttons = collect(tree, (node) => node.type === 'button').map(flatText);
    assert.equal(buttons.includes('panel.more'), false, 'a complete list needs no Load more control');
    const names = collect(tree, (node) => node.props?.className === 'loci-name').map(flatText);
    assert.deepEqual(names, ['archived rule one', 'archived rule two'], 'both rows of the single page render');
  } finally {
    OVERRIDES.length = 0;
    restore();
  }
});

/**
 * Round 324 (8.6.269) — a refused header action in the entry Detail view was written to the console only. The store
 * refuses a reachable case: a soft-deleted entry's detail still offers Pin, but store.setPinned throws
 * MemoryNotFoundError for a head whose status is not active and the route answers 400 {error}. The click then looked
 * like nothing happened. Detail now shows the server's answer inline (an ErrorLine under the header) and clears it
 * when the next action starts.
 */
async function openFeedRowDetail(renderer, registrations) {
  const panel = registrations.find((entry) => entry.slot === 'main');
  const props = { t: (key) => key };
  const render = async () => {
    renderer.reset();
    let tree = renderer.render(panel.component, props);
    await renderer.runEffects();
    renderer.reset();
    return renderer.render(panel.component, props);
  };
  let tree = await render();
  const row = collect(tree, (node) => node.type === 'button' && typeof node.props?.className === 'string' && node.props.className.includes('loci-feed-row'))[0];
  assert.ok(row, 'the feed row is a button');
  row.props.onClick();
  await render();
  tree = await render();
  return { tree, render };
}

test('a refused Pin in the entry detail is shown inline and cleared by the next action (round 324)', async () => {
  const T0 = 1_700_000_000_000;
  const deleted = {
    id: 'm_del_324', revision: 1, class: 'episode', status: 'deleted', title: 'removed rule', body: 'body of removed rule',
    whenCondition: 'when x', attempt: 'a', outcome: 'o', next: 'n', pinned: false, flags: [], scope: 'workspace',
    scopeLabel: 'workspace', validFrom: T0, validTo: null, archivedAt: null, deletedAt: T0, evidence: {}, budget: null,
  };
  OVERRIDES.unshift([/\/activity/, () => ({ items: [{ ts: T0, id: 'm_del_324', action: 'deleted', title: 'removed rule', class: 'episode', scope: 'workspace', status: 'deleted', bytes: null, budget: null, p: null, age: null, reason: null, chain: ['deleted'] }], digest: {} })]);
  OVERRIDES.unshift([/\/item/, () => ({ entry: deleted, edges: [], history: [{ revision: 1, status: 'deleted', validFrom: T0, validTo: null }] })]);
  const { renderer, registrations, restore } = await mountClient({ dock: null });
  const calls = [];
  const feed = globalThis.fetch;
  let verifyReply = { status: 400, body: { error: 'memory not found: m_del_324' } };
  globalThis.fetch = (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).includes('/verify') && init?.method === 'POST') {
      const reply = verifyReply;
      const body = JSON.stringify(reply.body);
      return Promise.resolve({ ok: reply.status === 200, status: reply.status, text: () => Promise.resolve(body), json: () => Promise.resolve(JSON.parse(body)) });
    }
    return feed(url, init);
  };
  try {
    const opened = await openFeedRowDetail(renderer, registrations);
    let tree = opened.tree;
    const render = opened.render;
    const buttons = () => collect(tree, (node) => node.type === 'button');
    const button = (label) => buttons().find((node) => flatText(node) === label);
    const errors = () => collect(tree, (node) => typeof node.props?.className === 'string' && node.props.className.split(' ').includes('loci-error')).map(flatText);
    assert.ok(button('panel.pin'), 'the deleted entry detail offers Pin');
    assert.deepEqual(errors(), [], 'no error line before the click');
    const pinPosts = () => calls.filter((call) => call.url.includes('/verify') && call.init?.method === 'POST').length;

    await button('panel.pin').props.onClick();
    tree = await render();
    tree = await render();
    assert.equal(pinPosts(), 1, 'Pin posted to /verify');
    assert.ok(errors().includes('panel.error: memory not found: m_del_324'), `the server refusal is shown inline: ${JSON.stringify(errors())}`);
    assert.ok(button('panel.pin'), 'the button stays available for a retry');

    // A later successful action starts clean and clears the old error line.
    verifyReply = { status: 200, body: { entry: { ...deleted, pinned: true } } };
    await button('panel.pin').props.onClick();
    tree = await render();
    tree = await render();
    assert.equal(pinPosts(), 2, 'the retry posted to /verify');
    assert.deepEqual(errors(), [], 'a successful action clears the refusal line');
  } finally {
    globalThis.fetch = feed;
    OVERRIDES.length = 0;
    restore();
  }
});

test('a refused Delete in the entry detail is shown inline too (round 324)', async () => {
  const T0 = 1_700_000_000_000;
  const live = {
    id: 'm_live_324', revision: 1, class: 'episode', status: 'active', title: 'live rule', body: 'body of live rule',
    whenCondition: 'when x', attempt: 'a', outcome: 'o', next: 'n', pinned: false, flags: [], scope: 'workspace',
    scopeLabel: 'workspace', validFrom: T0, validTo: null, archivedAt: null, deletedAt: null, evidence: {}, budget: null,
  };
  OVERRIDES.unshift([/\/activity/, () => ({ items: [{ ts: T0, id: 'm_live_324', action: 'recorded', title: 'live rule', class: 'episode', scope: 'workspace', status: 'active', bytes: null, budget: null, p: null, age: null, chain: ['recorded'] }], digest: {} })]);
  OVERRIDES.unshift([/\/item/, () => ({ entry: live, edges: [], history: [{ revision: 1, status: 'active', validFrom: T0, validTo: null }] })]);
  const { renderer, registrations, restore } = await mountClient({ dock: null });
  const feed = globalThis.fetch;
  globalThis.fetch = (url, init) => {
    if (String(url).includes('/delete') && init?.method === 'POST') {
      const body = JSON.stringify({ error: 'm_live_324 is superseded (merged away); it cannot be deleted' });
      return Promise.resolve({ ok: false, status: 400, text: () => Promise.resolve(body), json: () => Promise.resolve(JSON.parse(body)) });
    }
    return feed(url, init);
  };
  try {
    const opened = await openFeedRowDetail(renderer, registrations);
    let tree = opened.tree;
    const render = opened.render;
    const button = (label) => collect(tree, (node) => node.type === 'button').find((node) => flatText(node) === label);
    const errors = () => collect(tree, (node) => typeof node.props?.className === 'string' && node.props.className.split(' ').includes('loci-error')).map(flatText);
    assert.ok(button('panel.delete'), 'the live entry detail offers Delete');
    await button('panel.delete').props.onClick();
    tree = await render();
    tree = await render();
    assert.ok(errors().includes('panel.error: m_live_324 is superseded (merged away); it cannot be deleted'), `the refused Delete is shown inline: ${JSON.stringify(errors())}`);
  } finally {
    globalThis.fetch = feed;
    OVERRIDES.length = 0;
    restore();
  }
});

/**
 * Round 326 (8.6.271) — the Search page's request had no generation guard and a new query never cleared the previous
 * pages: an earlier query's slower answer could replace a newer query's hits, and a failed new query showed its error
 * above the previous query's rows (and its Load more button). These helpers hold the /list?q= responses until the test
 * releases them, then read what the page shows.
 */
function searchHit(id, title) {
  return { id, title, class: 'episode', status: 'active', scope: 'workspace', validFrom: 1_700_000_000_000, snippet: `${title} snippet`, pinned: false };
}

function searchPage(row, extra = {}) {
  return { total: 1, matchedTotal: 1, partial: false, returned: 1, withheld: 0, limit: 20, hasMore: false, cursor: null, channels: ['lexical'], tookMs: 1, hits: [row], ...extra };
}

async function searchWithHeldResponses() {
  const waiters = [];
  const { renderer, registrations, restore } = await mountClient({ dock: null });
  const feed = globalThis.fetch;
  globalThis.fetch = (url, init) => {
    const target = String(url);
    if (target.includes('/list?q=')) {
      const q = new URL(target, 'http://x').searchParams.get('q');
      return new Promise((resolve) => {
        waiters.push({ q, respond: (body, status = 200) => resolve({ ok: status === 200, status, text: () => Promise.resolve(JSON.stringify(body)) }) });
      });
    }
    return feed(url, init);
  };
  const panel = registrations.find((entry) => entry.slot === 'main');
  const props = { t: (key) => key };
  let tree;
  const render = async () => {
    renderer.reset();
    let next = renderer.render(panel.component, props);
    await renderer.runEffects();
    renderer.reset();
    tree = renderer.render(panel.component, props);
    return tree;
  };
  let first = await render();
  first = await render();
  const tab = collect(first, (node) => {
    const kids = Array.isArray(node.children) ? node.children : [node.children];
    return kids.some((child) => child === 'panel.search') && typeof node.props?.onClick === 'function';
  })[0];
  assert.ok(tab, 'the search tab control must be reachable');
  tab.props.onClick();
  await render();
  const submit = async (value) => {
    const input = collect(tree, (node) => node.props?.className === 'loci-input' && typeof node.props?.onChange === 'function')[0];
    assert.ok(input, 'the search input must be reachable');
    input.props.onChange({ target: { value } });
    await render();
    const form = collect(tree, (node) => node.type === 'form' && typeof node.props?.onSubmit === 'function')[0];
    assert.ok(form, 'the search form must be reachable');
    form.props.onSubmit({ preventDefault() {} });
    return render();
  };
  const take = (q) => {
    const waiter = waiters.find((item) => item.q === q && !item.used);
    assert.ok(waiter, `a pending request for ${q} must exist (have ${waiters.map((w) => w.q).join(',')})`);
    waiter.used = true;
    return waiter;
  };
  const rows = () => collect(tree, (node) => node.props?.className === 'loci-row').map((row) => flatText(collect(row, (node) => node.props?.className === 'loci-name')[0]));
  const errors = () => collect(tree, (node) => typeof node.props?.className === 'string' && node.props.className.split(' ').includes('loci-error')).map(flatText);
  const more = () => collect(tree, (node) => node.type === 'button' && flatText(node) === 'panel.more').length;
  const cleanup = () => {
    globalThis.fetch = feed;
    restore();
  };
  return { render, submit, take, rows, errors, more, waiters, cleanup };
}

test('a slow earlier search answer never replaces the hits of a newer query (round 326)', async () => {
  const s = await searchWithHeldResponses();
  try {
    await s.submit('alpha');
    await s.submit('beta');
    s.take('beta').respond(searchPage(searchHit('m_beta_326', 'beta hit')));
    await s.render();
    assert.deepEqual(s.rows(), ['beta hit'], 'the newer query shows its own hit');
    s.take('alpha').respond(searchPage(searchHit('m_alpha_326', 'alpha hit')));
    await s.render();
    assert.deepEqual(s.rows(), ['beta hit'], 'the late answer of the older query is ignored');
    assert.deepEqual(s.errors(), []);
    assert.deepEqual(s.waiters.map((w) => w.q), ['alpha', 'beta'], 'one request per distinct query');
  } finally {
    s.cleanup();
  }
});

test('a failed search clears the previous query hits and its Load more cursor (round 326)', async () => {
  const s = await searchWithHeldResponses();
  try {
    await s.submit('alpha');
    s.take('alpha').respond(searchPage(searchHit('m_alpha_326', 'alpha hit'), { total: 30, matchedTotal: 30, returned: 20, hasMore: true, cursor: 'cursor-alpha' }));
    await s.render();
    assert.deepEqual(s.rows(), ['alpha hit']);
    assert.equal(s.more(), 1, 'the first page of alpha offers Load more');
    await s.submit('beta');
    s.take('beta').respond({ error: 'boom' }, 400);
    await s.render();
    assert.deepEqual(s.errors(), ['panel.error: boom'], 'the failed query reports its error');
    assert.deepEqual(s.rows(), [], 'the previous query rows are gone');
    assert.equal(s.more(), 0, 'the previous query Load more cursor is gone');
  } finally {
    s.cleanup();
  }
});

test('clearing the search box clears the listed hits (round 326)', async () => {
  const s = await searchWithHeldResponses();
  try {
    await s.submit('alpha');
    s.take('alpha').respond(searchPage(searchHit('m_alpha_326', 'alpha hit')));
    await s.render();
    assert.deepEqual(s.rows(), ['alpha hit']);
    await s.submit('');
    assert.deepEqual(s.rows(), [], 'an empty query shows no stale hits');
    assert.equal(s.more(), 0);
  } finally {
    s.cleanup();
  }
});

/**
 * Round 327 (8.6.272) — the Index page's Entries view drew its "No entries are stored yet" note from
 * `listedItems.length === 0` alone: that is true while the list is still loading (listed.data undefined, loading true)
 * and after the list request failed (listed.data undefined, error set), so the page claimed nothing is stored beside
 * the loading line or under the error. These tests hold or fail the entries list request and read what the page shows.
 */
async function openIndexEntries(renderer, registrations) {
  const panel = registrations.find((entry) => entry.slot === 'main');
  const props = { t: (key) => key };
  let tree;
  const render = async () => {
    renderer.reset();
    let next = renderer.render(panel.component, props);
    await renderer.runEffects();
    renderer.reset();
    tree = renderer.render(panel.component, props);
    return tree;
  };
  await render();
  tree = await render();
  const tab = collect(tree, (node) => {
    const kids = Array.isArray(node.children) ? node.children : [node.children];
    return kids.some((child) => child === 'panel.index') && typeof node.props?.onClick === 'function';
  })[0];
  assert.ok(tab, 'the index tab control must be reachable');
  tab.props.onClick();
  tree = await render();
  const toggle = collect(tree, (node) => {
    const kids = Array.isArray(node.children) ? node.children : [node.children];
    return kids.some((child) => child === 'panel.indexEntries') && typeof node.props?.onClick === 'function';
  })[0];
  assert.ok(toggle, 'the entries view switch must be reachable');
  toggle.props.onClick();
  await render();
  await render();
  return { render, state: () => tree };
}

test('the index entries view does not claim nothing is stored while its list is still loading (round 327)', async () => {
  const held = [];
  OVERRIDES.unshift([/\/preview/, () => ({ text: '- [m_x] some entry', bytes: 120, listed: 1, hidden: 0, scopeKeys: ['workspace:w'], scopeLabel: 'default-workspace', surface: { sectionMaxBytes: 3584, recallMode: 'index' } })]);
  const { renderer, registrations, restore } = await mountClient({ dock: null });
  const feed = globalThis.fetch;
  globalThis.fetch = (url, init) => {
    const target = String(url);
    if (target.includes('/list?limit=60')) {
      return new Promise((resolve) => {
        held.push(resolve);
      });
    }
    return feed(url, init);
  };
  try {
    const page = await openIndexEntries(renderer, registrations);
    const notes = (tree) => collect(tree, (node) => node.props?.className === 'loci-empty-note').map(flatText);
    const loading = (tree) => collect(tree, (node) => node.props?.className === 'loci-muted').map(flatText).filter((line) => line === 'panel.loading');
    let tree = page.state();
    assert.ok(loading(tree).length >= 1, 'the entries view shows its loading line while the list is pending');
    assert.deepEqual(notes(tree), [], 'the no-entries note must not appear while the list has not answered');
    const waiter = held.shift();
    assert.ok(waiter, 'the list request is in flight');
    waiter({ ok: true, status: 200, text: () => Promise.resolve(JSON.stringify({ items: [], total: 0, offset: 0, limit: 60, hasMore: false })) });
    tree = await page.render();
    assert.deepEqual(loading(tree), [], 'the loading line is gone once the list answered');
    assert.ok(notes(tree).includes('panel.indexNoEntries'), 'an answered empty list still says no entries are stored');
  } finally {
    globalThis.fetch = feed;
    OVERRIDES.length = 0;
    restore();
  }
});
