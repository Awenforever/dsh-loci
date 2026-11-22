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
    assert.equal(specifier, 'react', 'the shell module table only supplies react');
    return renderer.react;
  });

  const registrations = [];
  const ctx = {
    effect: (fn) => {
      const disposer = fn();
      return typeof disposer === 'function' ? disposer : () => {};
    },
    locale: {
      register: () => () => {},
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

  return { renderer, registrations, restore };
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

    const symbols = collect(
      tree,
      (node) => typeof node.props?.className === 'string' && /(^|\s)loci-sym(\s|$)/.test(node.props.className),
    );
    assert.equal(symbols.length, 1, 'twenty-four co-located memories must collapse to one symbol');

    const counts = collect(
      tree,
      (node) => typeof node.props?.className === 'string' && node.props.className.includes('loci-cluster-count'),
    );
    assert.equal(counts.length, 1, 'the cluster must carry one count');
    assert.equal(String(counts[0].children), '24', 'the count must be the number of memories in the stack');
  } finally {
    OVERRIDES.length = 0;
    restore();
  }
});

test('the stats tab draws the provenance tree and the shape of the space', async () => {
  // Both pictures come from `/space`. The failure this prevents is the one this file exists for: a section that throws, or one that
  // silently renders nothing because the payload key was renamed — the panel has no error boundary around it.
  OVERRIDES.unshift([
    /\/space/,
    () => ({
      tree: {
        nodes: [
          { id: 'user:local', kind: 'user', label: 'local', parentId: null, total: 0, byClass: {} },
          { id: 'workspace:w1', kind: 'workspace', label: 'default-workspace', parentId: 'user:local', total: 3, byClass: { episode: 2, boundary: 1 } },
          { id: 'session:s1', kind: 'session', label: 'session one', parentId: 'workspace:w1', total: 1, byClass: { procedure: 1 } },
          { id: 'orphan:scope', kind: 'unattached', label: 'orphan:scope', parentId: null, total: 2, byClass: { episode: 2 }, synthetic: true },
        ],
        roots: ['user:local', 'orphan:scope'],
      },
      shape: {
        now: 12.5,
        total: 6,
        regions: { entrance: 4, digesting: 1, habitat: 1, compressing: 0, forgotten: 0, unknown: 0 },
        untracked: 2,
        ages: { count: 6, mean: 3.25, median: 2.5, oldest: 9, youngest: 0.5 },
      },
      generatedAt: 1_700_000_000_000,
    }),
  ]);

  const { renderer, registrations, restore } = await mountClient({ dock: null });
  try {
    const panel = registrations.find((entry) => entry.slot === 'main');
    assert.ok(panel, 'the main-area panel must be registered');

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

    renderer.reset();
    tree = renderer.render(panel.component, props);
    await renderer.runEffects();
    renderer.reset();
    tree = renderer.render(panel.component, props);

    const byClass = (name) =>
      collect(tree, (node) => typeof node.props?.className === 'string' && node.props.className.split(/\s+/).includes(name));

    const svg = byClass('loci-tree-svg');
    assert.equal(svg.length, 1, 'the tree is drawn, not indented into a list');

    const nodes = byClass('loci-tree-node');
    assert.equal(nodes.length, 4, 'every node in the answer gets a drawn node, including the unattached one');
    const kinds = nodes.map((node) => node.props.className.replace('loci-tree-node ', '')).sort();
    // Sorted, so the assertion is about the set of levels that got drawn rather than the order the layout happens to emit them.
    assert.deepEqual(kinds, ['is-session', 'is-unattached', 'is-user', 'is-workspace'], 'each node is coloured by its level');

    // One trunk: every non-root node has exactly one branch, including the orphan, which hangs off the user with a dashed edge
    // instead of pretending to be a second tree.
    const edges = collect(svg[0], (node) => node.type === 'path');
    assert.equal(edges.length, 3, 'one branch per non-root node, the orphan included');
    const dashed = edges.filter((edge) => String(edge.props.strokeDasharray ?? '').length > 0);
    assert.equal(dashed.length, 1, 'the branch with no provenance row is the one marked as incomplete');

    // The label carries the memory count when the node has any, so the tree says where the memory lives. Names longer than the
    // label budget are ellipsised, which is why this matches the prefix rather than the whole workspace name.
    const texts = collect(svg[0], (node) => node.type === 'text').map((node) => String(node.children));
    assert.ok(
      texts.some((text) => text.startsWith('default-workspa') && text.endsWith('· 3')),
      `a workspace with three entries says so (saw ${texts.join(' | ')})`,
    );
    assert.ok(texts.some((text) => text.includes('local')), 'the user root is labelled');

    const bars = byClass('loci-shape-row');
    assert.equal(bars.length, 5, 'one bar per region');
    const counts = byClass('loci-shape-count').map((node) => String(node.children));
    assert.deepEqual(counts, ['4', '1', '1', '0', '0'], 'the counts are the region counts, in axis order');
  } finally {
    OVERRIDES.length = 0;
    restore();
  }
});

test('the drawn tree stays inside its canvas and does not overlap', async () => {
  // The real store has fifteen nodes at five levels, with ten sessions on the last one. A layout that puts two nodes on top of each
  // other, or a label outside the viewBox, looks broken in exactly the way a test of "an svg exists" cannot catch — so this uses the
  // real shape and checks the geometry the layout produces.
  const sessions = Array.from({ length: 10 }, (_, index) => ({
    id: `session:s${index}`,
    kind: 'session',
    label: '',
    parentId: 'workspace:w1',
    total: index === 0 ? 2 : 0,
    byClass: index === 0 ? { episode: 2 } : {},
  }));
  const nodes = [
    { id: 'user:local', kind: 'user', label: 'local', parentId: null, total: 0, byClass: {} },
    { id: 'device:d1', kind: 'device', label: 'DESKTOP-KFSCV8C', parentId: 'user:local', total: 0, byClass: {} },
    { id: 'agent:a1', kind: 'agent', label: 'DeepSeek Harness 0.2.2-rc.5', parentId: 'device:d1', total: 0, byClass: {} },
    { id: 'agent:a2', kind: 'agent', label: 'DeepSeek Harness unknown', parentId: 'device:d1', total: 0, byClass: {} },
    { id: 'workspace:w1', kind: 'workspace', label: 'default-workspace', parentId: 'agent:a1', total: 9, byClass: { episode: 6, boundary: 3 } },
    { id: 'workspace:w2', kind: 'workspace', label: 'skill-extractor', parentId: 'agent:a1', total: 0, byClass: {} },
    { id: 'workspace:w3', kind: 'workspace', label: 'other', parentId: 'agent:a2', total: 1, byClass: { procedure: 1 } },
    ...sessions,
  ];

  OVERRIDES.unshift([
    /\/space/,
    () => ({
      tree: { nodes, roots: ['user:local'] },
      shape: { now: 17, total: 12, regions: { entrance: 12, digesting: 0, habitat: 0, compressing: 0, forgotten: 0, unknown: 0 }, untracked: 0, ages: null },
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
    renderer.reset();
    tree = renderer.render(panel.component, props);
    await renderer.runEffects();
    renderer.reset();
    tree = renderer.render(panel.component, props);

    const svg = collect(tree, (node) => node.type === 'svg' && String(node.props?.className ?? '').includes('loci-tree-svg'))[0];
    assert.ok(svg, 'the tree svg must render');
    const [minX, minY, width, height] = String(svg.props.viewBox).split(/\s+/).map(Number);
    assert.equal(minX, 0);
    assert.equal(minY, 0);

    const dots = collect(svg, (node) => String(node.props?.className ?? '').startsWith('loci-tree-node'));
    assert.equal(dots.length, nodes.length, 'every node is drawn');

    // Inside the canvas.
    for (const dot of dots) {
      const x = Number(dot.props.cx);
      const y = Number(dot.props.cy);
      const r = Number(dot.props.r);
      assert.ok(x - r >= 0 && x + r <= width, `node at x=${x} r=${r} must fit in width ${width}`);
      assert.ok(y - r >= 0 && y + r <= height, `node at y=${y} r=${r} must fit in height ${height}`);
    }

    // No two drawn nodes may sit on top of each other: a tree whose nodes overlap is a smear, which is the bug this catches.
    for (let i = 0; i < dots.length; i += 1) {
      for (let j = i + 1; j < dots.length; j += 1) {
        const dx = Number(dots[i].props.cx) - Number(dots[j].props.cx);
        const dy = Number(dots[i].props.cy) - Number(dots[j].props.cy);
        const apart = Math.hypot(dx, dy);
        const needed = Number(dots[i].props.r) + Number(dots[j].props.r);
        assert.ok(apart >= needed, `nodes ${dots[i].props.key} and ${dots[j].props.key} overlap: ${apart.toFixed(1)} < ${needed.toFixed(1)}`);
      }
    }

    const labels = collect(svg, (node) => node.type === 'text');
    assert.equal(labels.length, nodes.length, 'one label per node');
    for (const label of labels) {
      const x = Number(label.props.x);
      const y = Number(label.props.y);
      assert.ok(x >= 0 && x <= width, `label must sit inside the canvas horizontally (x=${x}, width=${width})`);
      assert.ok(y >= 0 && y <= height, `label must sit inside the canvas vertically (y=${y}, height=${height})`);
    }
  } finally {
    OVERRIDES.length = 0;
    restore();
  }
});
