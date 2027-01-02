/**
 * dsh-loci — Client half.
 *
 * Two surfaces over the Host's owner-only API:
 *
 * - a **sidebar mirror** (`sidebar.footer.action`): a flat, dense card that
 *   shows what memory changed today and last week, with the last few changes
 *   as one-liners. It is the sidebar mirror — glanceable, never modal;
 * - a **panel** (`sidebar.panellist` + `main`): the full view, with a feed,
 *   the exact injected index, search, the review queue and statistics.
 *
 * Styling follows the shell: `--dsw-alias-*` tokens only, 1px borders, no
 * shadows or gradients, 12–13px type, square-ish 6–8px radii. Version text is
 * small and quiet, like the other sidebar cards in this ecosystem.
 *
 * Hand-authored in the module-loader format (`window.__ModuleLoader__.load`),
 * which is what the Host serves for `dsh.client` packages.
 */
window.__ModuleLoader__.load({
  id: 'dsh-loci',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useCallback, useEffect, useMemo, useRef, useState } = React;

    // The client uiSession service's `current` binding source: the conversation shown in the main view.
    // Set in apply(ctx); read by the card and Stats tab so their numbers follow the session the user is
    // looking at, not whichever concurrent session most recently assembled a prompt on the Host.
    let uiSessionSource = null;
    function uiSessionIdNow() {
      try {
        const binding = uiSessionSource !== null && typeof uiSessionSource.getSnapshot === 'function' ? uiSessionSource.getSnapshot() : undefined;
        const key = binding?.key;
        return typeof key === 'string' && key.length > 0 ? key : undefined;
      } catch {
        return undefined;
      }
    }
    /** React hook over `uiSession.current`: changes when the main-view conversation changes. */
    function useUiSessionId() {
      const [id, setId] = useState(uiSessionIdNow);
      useEffect(() => {
        const source = uiSessionSource;
        if (source === null || typeof source.subscribe !== 'function') return undefined;
        const sync = () => setId(uiSessionIdNow());
        sync();
        return source.subscribe(sync);
      }, []);
      return uiSessionSource === null ? undefined : id ?? uiSessionIdNow();
    }
    /** A session-scoped API path suffix; empty when no session is in the main view (tests, fresh shell). */
    function sessionQuery(sessionId, separator) {
      return typeof sessionId === 'string' && sessionId.length > 0 ? `${separator}session=${encodeURIComponent(sessionId)}` : '';
    }

    /**
     * The memory axis as a picture.
     *
     * A list answers "what is in memory"; it cannot answer "where is everything". This draws the same signed
     * axis the store uses and puts every live entry on it, so the shape of the whole store is visible at
     * a glance: what is still arriving, what has settled, what is quietly sinking.
     *
     * Each visual property maps to something the store actually measured:
     *
     * - **horizontal position** is `p` — the axis is the model, and a second coordinate system would be a
     *   second thing to keep true;
     * - **shape** is `applies` (square = standing, circle = topical): two kinds of memory, and a shape stays
     *   legible when the dot is four pixels wide;
     * - **size** is `importance` — a mild cue, because that number is a guess the model made at write time;
     * - **opacity** falls off with distance from the habitat in *both* directions: an entry at the entrance is
     *   not settled yet and one far left is going; both are less present than one at 0;
     * - **pulse** means recalled within the last few μ, which is the only genuinely live signal here.
     *
     * **Nothing animates that is not data.** Position changes only when the clock advances, so the slide
     * between positions happens on refresh. A dot that swam for its own sake would be decoration pretending
     * to be measurement.
     */
    const PULSE_WINDOW = 40;
    /**
     * How long a recall still counts as "recently activated".
     */
    const VITALITY_WINDOW = 150;

    /**
     * Vitality: one number, 0..1, saying how alive an entry is right now.
     *
     * Two things make a memory vivid and they are the same thing measured from different sides: it has just
     * been written (it is still near the entrance) or it has just been used (it was pulled back). Everything
     * the picture shows is this one number, so the eye reads a single gradient rather than decoding several
     * encodings at once.
     *
     * @returns 1 for a brand-new or just-recalled entry, falling to 0 as it settles and then fades.
     */
    function vitalityOf(entry, R) {
      const p = Number(entry.p);
      // Newness: still near the entrance means it has not finished arriving.
      const newness = Number.isFinite(p) ? Math.max(0, Math.min(1, p / R)) : 0;
      // Recency of use: a recall pulls the entry back, and this says how long ago that was.
      const since = entry.sinceRecall;
      const recency = since === null || since === undefined ? 0 : Math.max(0, 1 - Number(since) / VITALITY_WINDOW);
      // How far into the compression region it has sunk. This is the part that never recovers on its own.
      const sunk = Number.isFinite(p) ? Math.max(0, Math.min(1, -p / (0.6 * R))) : 0;
      const alive = Math.max(newness, recency);
      return Math.max(0, Math.min(1, alive * (1 - sunk * 0.85)));
    }

    /**
     * The memory axis as a picture.
     *
     * A list answers "what is in memory"; it cannot answer "where is everything". This draws the same signed
     * axis the store uses and puts every live entry on it.
     *
     * **One symbol, one gradient.** Every entry is a four-point star; what changes between them is how much
     * life it has left, and that single number drives every optical property at once:
     *
     * | as vitality falls | what happens |
     * |---|---|
     * | 1.0 → 0.55 | the wide circular halo shrinks and vanishes |
     * | 0.55 → 0.2 | the glow that remains is *star-shaped* (it follows the spike), and dims |
     * | 0.2 → 0 | the spikes retract, brightness drops, and what is left is a dim mote |
     *
     * The vocabulary is the standard one for sparkle graphics — flare intensity, spike length, spike density,
     * glow radius ([GIMP's sparkle filter](https://docs.gimp.org/2.8/pt_BR/plug-in-sparkle.html) exposes
     * exactly these), so the picture should read the way a lens flare reads rather than being learned from
     * scratch.
     *
     * Colour stays a separate axis: **green = standing, blue = topical**. Size is still `importance`.
     */
    function memoryAxis({ entries, entranceDepth, compact = false, starScale = 1, t }) {
      const R = Number(entranceDepth) || 400;
      const list = Array.isArray(entries) ? entries : [];
      const placed = list.filter((entry) => entry.p !== null && entry.p !== undefined && Number.isFinite(Number(entry.p)));

      const furthestLeft = placed.reduce((low, entry) => Math.min(low, Number(entry.p)), 0);
      const left = Math.min(-0.6 * R, furthestLeft * 1.05);
      const span = Math.max(1e-6, R - left);
      // One mapping for the card and the panel: the same memory must sit at the same place in both pictures. `at()` stays
      // 0..100 because the compact axis draws its track and symbols inside an inset plot (see `compactInset` below); the
      // full panel axis is an SVG that already keeps its marks inside its viewBox.
      const at = (p) => ((Number(p) - left) / span) * 100;

      // The compact card draws one large star at the latest memory's position, with `translate(-50%, -50%)`: half of it
      // lies on either side of the computed left. At p = R that used to put the right half of the 22px star (plus its glow
      // and pulse drop-shadow) outside the card, which pushed the host's docked session panel into a horizontal scrollbar
      // (seen on invictus rc.4, panel-dock 1.2.1 style B). Keep a gutter of half the symbol + the 5px pulse shadow + 1px
      // for the SVG glow path on each side; the track and stars live inside this plot, so nothing escapes the content box.
      const compactInset = compact ? Math.ceil(5 * starScale + 6) : 0;

      // **A field, not a histogram.**
      //
      // Stacking entries into columns made every cluster a skyscraper: 43 of 48 entries sit in the compressing
      // region, so the axis became three towers with nothing between them. That is a truthful aggregate and a
      // poor picture — a memory space should read as a scatter of lights whose *density* shows the clustering,
      // not as a bar chart in disguise.
      //
      // Instead each star gets a small deterministic vertical offset derived from its id. Deterministic matters:
      // a random offset would make the picture rearrange itself on every refresh, and a memory that appears to
      // jump around cannot be watched over time.
      const band = compact ? 0 : 64;
      const centre = compact ? 13 : 50;
      const jitter = (id) => {
        let hash = 0;
        const text = String(id);
        for (let i = 0; i < text.length; i += 1) hash = (hash * 31 + text.charCodeAt(i)) >>> 0;
        // Two hashes so that neighbours in the id space do not line up in a diagonal.
        const a = (hash % 997) / 997;
        const b = (Math.floor(hash / 997) % 991) / 991;
        return ((a + b) / 2 - 0.5) * band;
      };

      const star = (entry) => {
        const p = Number(entry.p);
        const vitality = vitalityOf(entry, R);
        // `pinned` is the only standing signal now that `applies` is gone: a person asked for this one to stay put.
        const standing = entry.pinned === true;
        // Size used to carry `importance`, a v1 column dropped in migration 15. Reading a dropped field yields
        // `undefined`, so `Number(undefined) || 3` quietly returned 3 for every entry: a visual channel that claimed to
        // encode a judgement and encoded none. Kept at its old 3-value width so nothing moves on screen, but stated as
        // the constant it always was — a channel with no data in it should not look like one with data.
        // A quarter smaller than the first pass, at the user's request. The old note claimed 12px was the floor before
        // the spikes merge into a cross; the compact star is now 11px, so that floor is met by shape (spikes are
        // proportionally longer than they were) rather than by size.
        // `starScale` exists because the card strip is tiny: the same 10px mark reads in the panel and is a speck there.
        const size = (compact ? 10 : 13) * starScale;
        const since = entry.sinceRecall;
        const pulse = since !== null && since !== undefined && Number(since) <= PULSE_WINDOW;
        return h(
          'span',
          {
            key: entry.id,
            className: 'loci-sym' + (pulse ? ' loci-sym-pulse' : ''),
            title:
              (entry.title ?? entry.id) +
              ' — ' + Math.round(p) + ' μ' +
              (standing ? ' · always' : ' · topical') +
              ' · vitality ' + vitality.toFixed(2),
            style: {
              left: at(entry.p) + '%',
              top: centre + jitter(entry.id) + 'px',
              width: size + 'px',
              height: size + 'px',
              color: standing ? 'var(--pd-card-success, var(--dsw-alias-state-success-primary))' : 'var(--pd-card-accent, var(--dsw-alias-brand-primary))',
              '--vital': vitality.toFixed(3),
            },
          },
          // The same four-point mark the board draws, as real geometry: the CSS clip-path version had a circular halo and a diamond-shaped
          // glow, so the sidebar star and the Stats star never looked like the same symbol.
          h(
            'svg',
            { className: 'loci-star-svg', viewBox: '-12 -12 24 24', 'aria-hidden': true },
            h('path', {
              className: 'loci-star-glow-svg',
              d: starPath(10.5, 'sparkle', 1 + vitality * 0.25),
              style: { opacity: (0.12 + vitality * 0.42).toFixed(2) },
            }),
            h('path', { className: 'loci-star-core-svg', d: starPath(6.2, 'sparkle', 0.9 + vitality * 0.4) }),
          ),
        );
      };

      const at2 = (entry) => at(entry.p);

      // Entries whose positions fall within this much of the track are drawn as one cluster.
      const CLUSTER_GAP = compact ? 8 : 2.2;
      const clusters = [];
      for (const entry of [...placed].sort((a, b) => at2(a) - at2(b))) {
        const x = at2(entry);
        const last = clusters[clusters.length - 1];
        if (last !== undefined && x - last.start <= CLUSTER_GAP) {
          last.entries.push(entry);
          last.centre = (last.centre * (last.entries.length - 1) + x) / last.entries.length;
          continue;
        }
        clusters.push({ start: x, centre: x, entries: [entry] });
      }

      // A cluster borrows the strongest member's look — a group of settled memories should not be drawn as if one of them
      // just arrived — and carries the count that the overlap used to hide.
      // One marker per cluster for the SVG axis, radius growing with the count: twenty-four circles in the same pixel is a smudge, not a
      // picture, and the cluster symbol is the rule the compact axis already follows.
      const clusterPoints = clusters.map((group) => {
        const lead = group.entries.reduce(
          (best, entry) => (vitalityOf(entry, R) > vitalityOf(best, R) ? entry : best),
          group.entries[0],
        );
        return {
          id: lead.id,
          x: (group.centre / 100) * 1000,
          jitter: jitter(lead.id),
          radius: Math.min(7, 2.4 + Math.log2(group.entries.length) * 1.1),
          // One memory wears its class; two or more wear the cluster mark.
          style: group.entries.length > 1 ? 'flare' : (SHAPE_BY_CLASS[lead.class] ?? 'sparkle'),
          // Ray length is the memory's vitality: a memory that keeps being confirmed shines further along its own axes.
          degree: 0.85 + vitalityOf(lead, R) * 0.5,
          pinned: group.entries.some((entry) => entry.pinned === true),
          title:
            group.entries.length === 1
              ? `${lead.title ?? lead.id} — ${Math.round(Number(lead.p))} μ${lead.pinned === true ? ' · always' : ' · topical'}`
              : `${group.entries.length} ${t('panel.clusterAt')} — ${Math.round(Number(lead.p))} μ`,
        };
      });

      const clusterSymbol = (group) => {
        const lead = group.entries.reduce(
          (best, entry) => (vitalityOf(entry, R) > vitalityOf(best, R) ? entry : best),
          group.entries[0],
        );
        const vitality = vitalityOf(lead, R);
        const standing = group.entries.some((entry) => entry.pinned === true);
        const size = (compact ? 10 : 13) * starScale;
        const pulse = group.entries.some((entry) => {
          const since = entry.sinceRecall;
          return since !== null && since !== undefined && Number(since) <= PULSE_WINDOW;
        });
        return h(
          'span',
          {
            key: 'cluster-' + lead.id,
            className: 'loci-sym is-cluster' + (pulse ? ' loci-sym-pulse' : ''),
            title: group.entries.length + ' ' + t('panel.clusterAt') + ' — ' + Math.round(lead.p) + ' μ',
            style: {
              left: group.centre + '%',
              top: centre + jitter(lead.id) + 'px',
              width: size + 'px',
              height: size + 'px',
              color: standing ? 'var(--pd-card-success, var(--dsw-alias-state-success-primary))' : 'var(--pd-card-accent, var(--dsw-alias-brand-primary))',
              '--vital': vitality.toFixed(3),
            },
          },
          h('i', { className: 'loci-halo' }),
          h('i', { className: 'loci-glow' }),
          h('i', { className: 'loci-star' }),
          h('span', { className: 'loci-cluster-count' }, String(group.entries.length)),
        );
      };

      // The five regions, in the panel only. Same boundaries as `axisRegion` in the store: entrance above 0.6R, digesting down to
      // 0.05R, habitat inside ±0.05R, compressing down to −0.6R, then forgotten. Converted through `at()` so the bands and the
      // stars share one coordinate system.
      const bands = compact
        ? []
        : [
            ['forgotten', -Infinity, -0.6 * R],
            ['compressing', -0.6 * R, -0.05 * R],
            ['habitat', -0.05 * R, 0.05 * R],
            ['digesting', 0.05 * R, 0.6 * R],
            ['entrance', 0.6 * R, Infinity],
          ].map(([region, from, to]) => {
            const left = from === -Infinity ? 0 : at(from);
            const right = to === Infinity ? 100 : at(to);
            return h('span', {
              key: 'band-' + region,
              className: 'loci-axis-band is-' + region,
              'aria-hidden': true,
              style: { left: left + '%', width: Math.max(0, right - left) + '%' },
            });
          });

      const tick = (key, p, label) =>
        h('span', { key, className: 'loci-axis-tick', style: { left: at(p) + '%' } }, label);

      const height = compact ? 26 : band + 46;
      if (compact) {
        return h(
          'div',
          { className: 'loci-axis loci-axis-compact', style: { height: height + 'px' } },
          ...bands,
          h(
            'div',
            { className: 'loci-axis-plot', style: { left: compactInset + 'px', right: compactInset + 'px' } },
            h('div', { className: 'loci-axis-track', style: { top: centre + 'px' } }),
            ...clusters.map((group) => (group.entries.length === 1 ? star(group.entries[0]) : clusterSymbol(group))),
          ),
        );
      }

      // The full axis, as a picture with a scale: five regions named in place, their boundaries marked, and every memory a light whose
      // height carries only its own stable jitter. Star size and colour keep their old meaning; the numbers are now on the drawing.
      const svgWidth = 1000;
      const svgHeight = 104;
      const regionTop = 6;
      const regionHeight = 56;
      const centreY = regionTop + regionHeight / 2;
      const labelY = regionTop + 13;
      const xAt = (p) => (at(p) / 100) * svgWidth;
      const regions = [
        { key: 'forgotten', from: left, to: -0.6 * R, label: t('panel.axisForgotten') },
        { key: 'compressing', from: -0.6 * R, to: -0.05 * R, label: t('panel.axisCompressing') },
        { key: 'habitat', from: -0.05 * R, to: 0.05 * R, label: t('panel.axisHabitat') },
        { key: 'digesting', from: 0.05 * R, to: 0.6 * R, label: t('panel.axisDigesting') },
        { key: 'entrance', from: 0.6 * R, to: R, label: t('panel.axisEntrance') },
      ]
        // A region narrower than a label would overlap its neighbours; drop the name rather than draw mush.
        .filter((region) => xAt(region.to) - xAt(region.from) >= 26);

      return h(
        'svg',
        {
          className: 'loci-axis-svg',
          viewBox: `0 0 ${svgWidth} ${svgHeight}`,
          // Explicit height: the intrinsic ratio is right, but a parent flex column shrank the drawing to a strip without it.
          style: { height: `${svgHeight}px` },
          role: 'img',
          'aria-label': t('panel.axis'),
        },
        ...regions.map((region) =>
          h('rect', {
            key: `rg-${region.key}`,
            x: xAt(region.from).toFixed(1),
            y: regionTop,
            width: Math.max(0, xAt(region.to) - xAt(region.from)).toFixed(1),
            height: regionHeight,
            className: `loci-axis-region is-${region.key}`,
          }),
        ),
        ...regions.map((region) =>
          h(
            'text',
            {
              key: `rl-${region.key}`,
              x: Math.min(966, Math.max(34, (xAt(region.from) + xAt(region.to)) / 2)).toFixed(1),
              // Inside the band, not under it: a name that is the first thing to be clipped when space is short is not a name.
              y: regionTop + 13,
              className: 'loci-axis-name',
              textAnchor: 'middle',
            },
            region.label,
          ),
        ),
        // The axis is the hue ramp it always was: 3px, full spectrum, sitting on the baseline. The SVG rewrite replaced it with a plain
        // grey line, which threw away the one element that said "this is the memory clock" rather than "this is a table".
        h('defs', null,
          h(
            'linearGradient',
            { id: 'loci-axis-spectrum', x1: '0%', y1: '0%', x2: '100%', y2: '0%' },
            // theme-check:data-spectrum — the hue is the information (freshest at the right), so it does not follow the theme.
            h('stop', { offset: '0%', stopColor: 'hsl(352 72% 58%)' }),
            h('stop', { offset: '16%', stopColor: 'hsl(22 78% 56%)' }),
            h('stop', { offset: '33%', stopColor: 'hsl(45 80% 52%)' }),
            h('stop', { offset: '50%', stopColor: 'hsl(150 52% 46%)' }),
            h('stop', { offset: '67%', stopColor: 'hsl(190 68% 48%)' }),
            h('stop', { offset: '84%', stopColor: 'hsl(222 70% 58%)' }),
            h('stop', { offset: '100%', stopColor: 'hsl(280 62% 62%)' }),
          ),
        ),
        h('rect', {
          x: 0,
          y: (centreY - 1.5).toFixed(1),
          width: svgWidth,
          height: 3,
          rx: 1.5,
          fill: 'url(#loci-axis-spectrum)',
          opacity: 0.5,
          className: 'loci-axis-track-svg',
        }),
        ...clusterPoints.map((point) =>
          h(
            'g',
            { key: `st-${point.id}`, className: 'loci-axis-marker' },
            h('title', null, point.title),
            // The glow is the mark's own shape, scaled: a circle around a star reads as a disc with a star in it, which is exactly what a
            // light does not look like. Two soft copies give the falloff; the degree stretches their rays first, so a brighter memory
            // glows further along the same axes it already points at.
            h('path', {
              d: starPath((point.style === 'flare' ? point.radius : point.radius) * 2.6, point.style, point.degree * 1.15),
              transform: `translate(${point.x.toFixed(1)} ${(centreY + point.jitter).toFixed(1)})`,
              className: 'loci-axis-glow is-far',
            }),
            h('path', {
              d: starPath(point.radius * 1.8, point.style, point.degree),
              transform: `translate(${point.x.toFixed(1)} ${(centreY + point.jitter).toFixed(1)})`,
              className: 'loci-axis-glow',
            }),
            h('path', {
              d: starPath(point.style === 'flare' ? point.radius * 1.1 : point.radius, point.style, point.degree),
              transform: `translate(${point.x.toFixed(1)} ${(centreY + point.jitter).toFixed(1)})`,
              className: `loci-axis-star${point.pinned ? ' is-standing' : ''}`,
            }),
          ),
        ),
      );
    }

    /**
     * The memory axis as a picture.
     *
     * A list answers "what is in memory"; it cannot answer "where is everything". This draws the same signed
     * axis the store uses and puts every live entry on it.
     *
     * | property | means |
     * |---|---|
     * | horizontal position | `p` — the axis is the model, and a second coordinate system would be a second thing to keep true |
     * | symbol | lifecycle: eight-point star = still arriving, four-point star = woken recently, dim core in a breathing halo = settled and drifting |
     * | colour | `applies`: green = standing, blue = topical — two kinds of memory, not two moods |
     * | size | `importance` — a mild cue, because that number is a guess made at write time |
     * | glow and opacity | age: both fall off, so a dying memory fades rather than merely moving |
     * | pulse | a recall that actually happened within the last few μ |
     *
     * **Nothing animates that is not data.** Breathing marks an entry the store still knows about; the pulse
     * marks a recall. Position changes only when the clock advances.
     */

    // The store names regions; the panel already has a word for each one.
    const REGION_LABEL = {
      entrance: 'panel.regionEntrance',
      digesting: 'panel.regionDigesting',
      habitat: 'panel.regionHabitat',
      compressing: 'panel.regionCompressing',
      forgotten: 'panel.regionForgotten',
    };

    const NS = 'loci';
    const API = '/api/loci';
    const ENTRY_ID = 'dsh-loci';
    const PANEL_ID = 'loci';

    // panel-dock panel id. Stable on purpose: the dock stores the side the user picked against this id, so renaming it
    // would send every existing card back to the left on upgrade.
    const CARD_ID = 'loci-memory';

    // Locale binding captured at activation, so a card the dock renders still has translations when the dock hands it
    // props without `t`.
    let fallbackT = null;

    /**
     * A timer that must not keep a process alive on its own.
     *
     * panel-dock is a client plugin that may load after this one, so the card polls for it. In a browser the poll is free;
     * in a test that mounts this file and never disposes the effect, a pending timer is the difference between a passing
     * suite and one that hangs until the runner kills it — which is exactly what happened when the poll was first added.
     * `unref` exists only in Node, so this is a no-op in the browser.
     */
    /**
     * The style of a budget fill.
     *
     * The fill is a **gradient along the bar, starting at 0**: pale green at the left, the pure success colour exactly at the suggested
     * value, and ink at the hard limit. The gradient is sized to the whole track (not to the fill), so the colour under any point of the
     * bar never moves as the fill grows — the fill simply reveals more of the same scale. Past the suggestion it darkens toward black.
     */
    function budgetFillStyle(bytes, suggested, hard) {
      const limit = Number(hard ?? 0) > 0 ? Number(hard) : 1;
      const usedPct = Math.max(0, Math.min(100, (Number(bytes ?? 0) / limit) * 100));
      const suggestedPct = Math.max(0, Math.min(100, (Number(suggested ?? 0) / limit) * 100));
      // The fill element is `usedPct` of the track wide; stretch the background so one gradient spans the track.
      const size = usedPct > 0 ? 10000 / usedPct : 100;
      return {
        width: `${usedPct.toFixed(1)}%`,
        background: `linear-gradient(90deg, color-mix(in srgb, var(--pd-card-success, var(--dsw-alias-state-success-primary)) 55%, transparent) 0%, var(--pd-card-success, var(--dsw-alias-state-success-primary)) ${suggestedPct.toFixed(1)}%, var(--pd-card-fg, var(--dsw-alias-label-primary)) 100%)`,
        backgroundSize: `${size.toFixed(1)}% 100%`,
        backgroundRepeat: 'no-repeat',
      };
    }

    function pollTimer(fn, ms) {
      const id = setTimeout(fn, ms);
      if (id !== null && typeof id === 'object' && typeof id.unref === 'function') id.unref();
      return id;
    }
    // The card and the panel mount separately, so a request to open a specific tab has
    // to travel through module scope. The panel consumes it once, then clears it.
    let requestedTab;

    // Board <-> clock axis: a hovered tree node names a moment (muNow - its youngest entry's age), a hovered bar names a moment too. One
    // module-level bus is enough because both live in the same client bundle; it keeps them from having to share a parent's state.
    const linkBus = { mu: null, source: null, listeners: new Set() };
    function linkEmit(mu, origin) {
      linkBus.mu = mu;
      linkBus.source = origin;
      for (const listener of [...linkBus.listeners]) {
        try {
          listener({ mu, source: origin });
        } catch {
          /* one listener's failure must not stop the other */
        }
      }
    }
    function linkSubscribe(listener) {
      linkBus.listeners.add(listener);
      return () => {
        linkBus.listeners.delete(listener);
      };
    }
    // Which dock instance holds our card, and which client generation registered it. See the sidebar effect in `apply` for why the
    // generation matters: a disposer is keyed by card id, so an old teardown can otherwise delete a newer registration.
    let dockGeneration = 0;
    let dockRegistration = { dock: null, generation: 0, dispose: null };

    const EN = {
      'meta.title': 'Loci memory palace',
      'meta.description':
        'Layered long-term memory: full text is one lookup away, nothing enters the prompt unless the model asks, and a static index is opt-in.',

      'card.title': 'Memory',
      'card.moveRight': 'Move to the right side',
      'card.moveLeft': 'Move to the left side',
      'card.empty': 'Nothing saved yet',
      'card.metrics': 'Memory at a glance',
      'card.emptyHint': 'Ask the agent to remember something, then confirm it here.',
      'card.active': 'live',
      'card.classes': 'kinds',
      'card.withheld': 'withheld',
      'card.opened': 'opened',
      'card.activeTip': 'Memories this conversation can read right now',
      'card.classesTip': 'How many of the three kinds are in use: procedure, boundary, episode',
      'card.withheldTip': 'Kept out of recall because the text reads like an instruction to a model',
      'card.openedTip': 'Times a memory was opened in full after being listed',
      'card.archive': 'Archive',
      'card.pendingHint': '{n} item(s) waiting for you in Review.',
      'card.archiveHint': '{n} item(s) set aside or quarantined — open Archive to look.',
      'card.withheldHint': '{n} kept out of recall because the text reads like an instruction. Open the panel to review.',
      'card.latest': 'Latest',
      'card.age': '{n}μ',
      'card.budgetTip': '{bytes} B of {allowed} B suggested ({hard} B hard)',
      'card.zoomHint': 'Ctrl + wheel to zoom the panel',
      'card.woken': 'woken {n}μ',
      'card.wokenTip': 'μ since this entry was last injected into a prompt or read in full',
      'card.usedTip': 'How many times the full text was opened',
      'card.used': 'used {n}×',
      'card.hitTip': 'Times this entry came back in a recall (the summary was consumed)',
      'card.hit': 'hit {n}×',
      'card.ageHint': 'How much of the memory space this entry has lived through since it was written',
      'card.standing': 'always',
      'card.topical': 'topic',
      'card.updated': 'updated',
      'card.pendingSentence': '{n} still need your review',
      'card.pinned': 'pinned',
      'card.open': 'Open memory',
      'card.check': 'Check for updates',
      'card.upToDate': 'Up to date',
      'card.updateTo': 'Update available',
      'card.checkOff': 'Update check off',
      'card.checking': 'Checking…',
      'card.unknown': 'Version check unavailable',
      'card.unpublished': 'Not on npm yet',
      // Companion discovery: shown only while dsh-panel-dock is absent (not while it is
      // merely mid-reload). The dialog is the only place an install can start.
      'card.dockHint': "Better with dsh-panel-dock — or click the card's top-left logo to install →",
      'card.dockDismiss': 'Dismiss this hint',
      'card.dockLogoTitle': 'Install dsh-panel-dock',
      'card.dockTitle': 'Dock Memory beside the conversation',
      'card.dockBody':
        'dsh-panel-dock gives plugin cards a column on the right side of the conversation: it remembers which side each card sits on, and draws one shared frame around them. Nothing here needs configuring.',
      'card.dockStrong': 'This card keeps working without it, in the left sidebar. Installing is optional.',
      'card.dockManual': 'Manual install: Settings → Plugins → Install bundle → dsh-panel-dock',
      'card.dockReadme': 'Read the docs',
      'card.dockCancel': 'Not now',
      'card.dockInstall': 'Install dsh-panel-dock',
      'card.dockInstalling': 'Installing…',
      'card.dockInstalled': 'Installed. The card will move into the dock.',
      'card.dockFailed': 'Install failed',

      'prose.agreed': 'we agreed ',
      'prose.lesson': 'lesson — ',

      'kind.rule': 'agreed',
      'kind.procedural': 'lesson',
      'kind.semantic': 'fact',
      'kind.episodic': 'event',
      'kind.working': 'draft',

      'since.now': 'just now',
      'since.minutes': '{n}m ago',
      'since.hours': '{n}h ago',
      'since.yesterday': 'yesterday',
      'since.days': '{n}d ago',

      // The values buildActivity() sends after normalising the audit log — not the raw audit verbs, which the client
      // never sees. Every value the feed can carry has a label here, and a test checks that list against `activity.js`.
      'action.added': 'added',
      'action.revised': 'revised',
      'action.pinned': 'pinned',
      'action.unpinned': 'unpinned',
      'action.active': 'active',
      'action.deleted': 'deleted',
      'action.purged': 'purged',
      'action.restored': 'restored',
      'action.imported': 'imported',
      'action.maintained': 'maintenance',

      'settings.title': 'Loci',
      'settings.intro': 'Long-term memory for this agent. Fields marked live apply immediately.',
      'settings.unavailable': 'Live editing needs the settings service; these are the effective values.',
      'settings.saved': 'saved',
      'settings.rejected': 'rejected by the host',
      'settings.failed': 'write failed',
      'settings.budget': 'Index budget',
      'settings.budgetHint': 'bytes for the whole injected section',
      'settings.scope': 'Default scope for new facts',
      'settings.capture': 'Session capture',
      'settings.assist': 'First-turn recall assist',
      'settings.maintenance': 'Background maintenance',
      'settings.secret': 'Secrets in memory',
      'settings.vector': 'Embedding channel',
      'settings.diagnostics': 'Diagnostics',
      'settings.danger': 'Delete everything',
      'settings.dangerHint': 'Type the phrase to confirm. Entries are soft-deleted: history stays readable and exportable.',
      'settings.dangerPhrase': 'forget everything',
      'settings.dangerRun': 'Delete all memory',
      'settings.dangerBusy': 'Deleting…',
      'settings.dangerDone': 'Deleted {n} entries.',
      'off': 'off',
      'captureRules': 'rules only',
      'secretRedact': 'redact',
      'secretReject': 'refuse the write',
      'vectorOff': 'off (lexical only)',
      'vectorHttp': 'HTTP endpoint',

      // Settings page v2 (2026-12-19): grouped layout, per-field explanations and explicit save states.
      'settings.lead': 'Long-term memory for this agent. Everything here is a durable preference; changes are saved through the host settings form and apply live.',
      'settings.saving': 'Saving…',
      'settings.savedShort': 'Saved',
      'settings.section.recall': 'Recall and budget',
      'settings.section.safety': 'Background work and privacy',
      'settings.section.diagnostics': 'Diagnostics',
      'settings.budgetUnit': 'bytes',
      'settings.scopeHint': 'The scope stamped on new memories when the model does not choose one. Automatic uses the project when the directory is inside one, otherwise this conversation.',
      'settings.scopeAuto': 'Automatic',
      'settings.scopeSession': 'This conversation only',
      'settings.scopeWorkspace': 'Whole workspace',
      'settings.scopeProject': 'This project',
      'settings.scopeGlobal': 'Everywhere (global)',
      'settings.scopeUnknown': '{value} (unrecognised value)',
      'settings.maintenanceHint': 'Periodic sweep that lets settled entries decay and retire. Off leaves them untouched.',
      'settings.maintenanceSweep': 'Every 6 hours',
      'settings.maintenanceOff': 'Off',
      'settings.secretHint': 'What happens when a write looks like it contains a credential.',
      'settings.secretRedact': 'Redact',
      'settings.secretReject': 'Refuse the write',
      'settings.vectorHint': 'Optional embedding endpoint used beside keyword search. Off keeps recall lexical.',
      'settings.vectorOff': 'Off (lexical only)',
      'settings.vectorHttp': 'HTTP endpoint',
      'settings.dangerToggle': 'Show deletion controls',
      'settings.dangerToggleHide': 'Hide deletion controls',
      'settings.dangerWarning': 'This soft-deletes every memory entry for this agent. History stays readable in Archive.',
      'settings.diagnosticsHint': 'Read-only facts about the store this settings page is connected to.',
      'settings.diagStore': 'Store',
      'settings.diagSchema': 'Schema',
      'settings.diagStatus': 'Status',
      'settings.diagReady': 'ready',
      'settings.diagLoading': 'loading…',
      'settings.diagUnavailable': 'unavailable',

      'panel.title': 'Memory',
      'panel.feed': 'Feed',
      'panel.index': 'Index',
      'panel.search': 'Search',
      'panel.archive': 'Archive',
      'panel.stats': 'Stats',
      'panel.refresh': 'Refresh',
      'panel.loading': 'Loading…',
      'panel.empty': 'Nothing here yet.',
      'legend.added': 'recorded with an observation, and available to recall',
      'legend.revised': 'an edit replaced the text; the earlier revision is kept, not overwritten',
      'legend.pinned': 'held steady by a person, so it outranks what merely matches',
      'panel.openHint': 'Open this entry',
      'panel.today': 'Today',
      'panel.yesterday': 'Yesterday',
      'panel.feedHint': 'What was remembered, revised, archived or removed. Newest first.',
      'panel.searchEmpty': 'Search the memory store: every word must match, and the store ranks whole entries rather than single fields.',
      'panel.searchExamples': 'timeout|hook not firing|fuzz false positive|read-only window',
      'panel.searchResults': '{n} results shown · {total} match',
      'panel.searchNone': 'Nothing matched. Try fewer words, or a word that appears in the body rather than the title.',
      'panel.searchOther': 'Other',
      'panel.searchHint': 'Search titles and bodies across this project\'s memory.',
      // These described a product that filled a prompt every turn: "approved, so it is injected", "this many bytes of
      // system prompt". Nothing injects now — recall is a tool the model calls — so the wording has to say what the
      // controls actually do. `verify`/`dispute` no longer grade trust either: pin is the verdict a person can pass, and
      // a dispute is a fact about the text (it reads like an instruction), not about the memory.
      'panel.statsHint': 'How this memory is being used: what gets read, what gets revised, what never comes back.',
      'panel.verifyHint': 'Hold this steady: pinned entries outrank what merely matches.',
      'panel.disputeHint': 'Withhold it from recall: the text reads like an instruction.',
      'panel.rejectHint': 'Reject this proposal and close it.',
      'panel.restoreHint': 'Bring a removed entry back.',
      'panel.pinHint': 'Pinned entries sort to the top of both the index and the panel.',
      'panel.deleteHint': 'Soft delete: the row leaves the index and stays readable in history.',
      'panel.indexHint': 'What a protocol-driven recall would surface first, with its byte cost.',
      'panel.bytes': 'bytes',
      'panel.bytesOf': '{bytes} ≤{allowed}',
      'panel.bytesTriple': '{bytes} | {suggested} / {hard}',
      'panel.bytesOfTip': 'suggested {suggested} B · hard {hard} B',
      'panel.sessionUntitled': 'session {id} (no title recorded)',
      'panel.sessionHint': 'Which conversation recorded this; the store records the id, and a title only when the writer supplied one',
      'panel.listed': 'listed',
      'panel.hidden': 'hidden',
      'panel.searchPlaceholder': 'Search titles and bodies…',
      'panel.more': 'Load more',
      'panel.total': 'total',
      'panel.verify': 'Verify',
      'panel.dispute': 'Dispute',
      'panel.delete': 'Delete',
      'panel.restore': 'Restore',
      'panel.pin': 'Pin',
      'panel.unpin': 'Unpin',
      'panel.back': 'Back',
      'panel.history': 'History',
      'panel.evidence': 'Evidence',
      'panel.noEvidence': 'No quoted evidence was recorded with this entry.',
      'panel.source': 'Source',
      'panel.lesson': 'Lesson',
      'panel.lesson.pattern': 'pattern',
      'panel.lesson.fix': 'fix',
      'panel.lesson.prevents': 'prevents',
      'panel.lesson.when': 'when',
      'panel.relations': 'Relations',
      'panel.candidates': 'Candidates',
      'panel.disputed': 'Disputed',
      'panel.noCandidates': 'Nothing waiting for review.',
      'panel.confirmRestore': 'Restore it?',
      'panel.cancel': 'Cancel',
      'panel.archiveHint': 'Things you set aside, and entries the store quarantined because their text reads like an instruction. Restoring one puts it back in recall; nothing here is waiting for a verdict.',
      'panel.archived': 'Set aside',
      'panel.noArchived': 'Nothing set aside.',
      'panel.unarchive': 'Restore',
      'panel.archivedOn': 'set aside',
      'panel.noDisputed': 'Nothing quarantined.',
      'panel.releaseQuarantine': 'Release from quarantine',
      'panel.confirmReleaseQuarantine': 'Release it into recall?',
      'panel.quarantined': 'Quarantined (withheld from recall)',
      'panel.quarantinedHint': 'Entries the safety gate keeps out of recall and injection because their text reads like an instruction to a model or echoes the stored index. They are not awaiting approval: if you have read one and judge it benign, Release from quarantine lifts that gate for the current text (a later edit is sanitised again).',
      // 8.6.211 (round 264): the detail view marks a withheld entry in place and says why boundary operations are absent.
      'panel.withheldDetailNote': 'Kept out of recall, search and injection until a person releases it from quarantine; boundary operations are unavailable while it is held.',
      'panel.clearDispute': 'Clear',
      'panel.open': 'Open',
      'panel.reviewHint': 'Only entries that could be injected are listed. A summary of a past session is history, not a claim.',
      'panel.reject': 'Reject',
      'panel.digestOf': '{n} proposed together',
      'panel.verifyGroup': 'Verify these {n}',
      'panel.verifyAll': 'Verify all {n}',
      'panel.actionFailed': 'Action failed',
      'panel.injections': 'Recent injections',
      'panel.deadWeight': 'Injected but never opened',
      'panel.injected': 'injected',
      'panel.opened': 'opened',
      'panel.hit': 'hit',
      'panel.store': 'Store',
      // The signed axis replaced the four distance bands. "fresh" stopped meaning anything once the
      // entrance became a place rather than a small distance, so the labels describe regions of the axis.
      'panel.axis': 'Position on the axis',
      'panel.axisHint':
        'New memories land at the entrance and drift left as the clock advances; a recall moves them back right. ' +
        'The habitat near zero is where settled, useful memories live. Everything here is in memory units, not dates.',
      'panel.regionEntrance': 'entrance',
      'panel.regionDigesting': 'digesting',
      'panel.regionHabitat': 'habitat',
      'panel.regionCompressing': 'compressing',
      'panel.regionForgotten': 'forgotten',
      'panel.muClock': 'μ clock',
      'panel.age': '{n}μ',
      'panel.ageHint': 'Age in memory units: how much of the memory space has passed since this entry was written',
      'panel.revision': 'rev {n}',
      'panel.body': 'Body',
      'panel.properties': 'Properties',
      'panel.tree': 'Memory Yggdrasil',
      'panel.viewTree': 'tree',
      'panel.viewList': 'list',
      'panel.zoomIn': 'Zoom in',
      'panel.zoomOut': 'Zoom out',
      'panel.fit': 'Fit',
      'panel.mapHint': 'Drag to move the board · scroll to zoom · hover for details · click a node to list what it holds, a dot to open the entry',
      'panel.nodeMeta': '{kind} · {count} memories',
      'panel.leafMeta': '{class} · {region} · {age} μ old · used {used}× · hit {hit}×',
      'panel.leafSize': '{bytes}B of {allowed}B allowed {verdict}',
      'panel.overSoft': '· over',
      'panel.overHard': '· over the hard line',
      'panel.sizeHint': 'Bytes against the allowance the axis gives this memory; compress when it is over',
      'panel.treeHint': 'Where each memory came from: user → device → agent → workspace → session, with how many live entries hang off each node.',
      'panel.shape': 'Shape of the memory space',
      'panel.indexText': 'Section',
      'panel.indexEntries': 'Entries',
      'panel.indexNoEntries': 'No entries are stored yet, so the section would name none.',
      'panel.indexOff': 'nothing is injected while the mode is off',
      'panel.indexOffBody': 'The prompt section is empty because recallMode is "off": that switch means no memory content reaches the prompt, and the blank page is the switch working.',
      'panel.clockHistory': 'Memory clock, recent work',
      'panel.enterFullscreen': 'Fullscreen',
      'panel.leaveFullscreen': 'Leave fullscreen',
      'panel.entry': 'Memory entry',
      'panel.close': 'Close',
      'panel.trailWritten': 'written',
      'panel.trailUsed': 'used',
      'panel.trailPeak': 'peak +{n} / step',
      'panel.trailWindow': '{n} of {of} steps',
      'panel.trailHint': 'Scroll to pan the clock; Alt+scroll to change the window',
      'panel.noTrail': 'No clock history yet',
      'panel.trailCaption': 'μ {from} → {to} · +{add} written · +{use} used',
      'panel.injCounts': '{listed} listed · {hidden} withheld',
      'panel.injCountsTip': 'How many entries the section showed, and how many the instruction-like gate withheld',
      'panel.injectionsHint': 'Every time the prompt section was assembled (mode: {mode}). Bytes are the section, not memory content; 0 listed with a hidden count means the gate withheld every candidate.',
      'panel.shapeHint': 'How the entries are spread across the five regions, and how old they are in memory units.',
      'panel.ages': 'mean {mean} μ · median {median} μ · oldest {oldest} μ',
      'panel.untracked': '{n} entries have no position on the axis yet',
      'panel.muClockHint': 'The one clock the store keeps. It advances by work done — writes, supersessions, turns, activity — never by wall time, and it belongs to the store as a whole rather than to any single memory. A memory carries a position on this clock, not a reading of its own.',
      'panel.clusterAt': 'memories here',
      'panel.axisForgotten': 'forgotten',
      'panel.axisCompressing': 'compressing',
      'panel.axisDigesting': 'digesting',
      'panel.axisHabitat': 'habitat',
      'panel.axisEntrance': 'entrance',
      'panel.distance': 'Distance from the working set',
      'panel.distanceHint':
        'Measured in memory units — units of work, not dates. Retirement is off until a threshold is calibrated, so this is where growth shows up first.',
      'panel.confirmDelete': 'Soft-delete this entry?',
      'panel.boundaryOps': 'Boundary operations',
      'panel.boundaryOpsHint':
        'Single-entry algebra on this rule. Every change needs a reason; the server refuses a no-op or a wrong direction (relax cannot raise strength; tighten cannot lower it). Merge, split, synthesize and resolve stay in the CLI/API.',
      'panel.boundaryStrength': 'Strength',
      'panel.boundaryExceptions': 'Exceptions',
      'panel.boundaryExceptionsHint': 'one per line',
      'panel.boundaryReason': 'Reason',
      'panel.boundaryReasonHint': 'why this rule changes (required)',
      'panel.boundaryRelax': 'Relax',
      'panel.boundaryTighten': 'Tighten',
      'panel.boundaryRetire': 'Retire',
      'panel.confirmRetire': 'Retire it?',
      'panel.boundaryWorking': 'Working…',
      'panel.boundaryMultilineWarning':
        'This rule has a stored exception that spans several lines. The panel edits one exception per line, so submitting as-is would split it. Edit the Exceptions field to put each exception on one line before relaxing or tightening (Retire is unaffected).',
      'panel.error': 'Request failed',
      'panel.updated': 'Updated',
      'panel.version': 'version',
    };

    // Settings-page localisation (2026-12-19). The rest of the UI stays English by product decision
    // (test/unit/english-only.test.mjs); only the settings page follows the host language. When the host is
    // zh we register a dictionary that is EN plus these overrides, so no non-settings lookup can fall through
    // to a raw key under a zh locale.
    const ZH_SETTINGS = {
      'settings.title': 'Loci 记忆',
      'settings.intro': '这个 Agent 的长期记忆。标记为即时的字段会立即生效。',
      'settings.lead': '这个 Agent 的长期记忆。这里都是持久偏好；改动通过宿主设置表单保存，并即时生效。',
      'settings.unavailable': '实时编辑需要宿主设置服务；这里显示的是当前生效值。',
      'settings.saved': '已保存',
      'settings.rejected': '被宿主拒绝',
      'settings.failed': '写入失败',
      'settings.saving': '正在保存…',
      'settings.savedShort': '已保存',
      'settings.budget': '索引预算',
      'settings.budgetHint': '整段注入内容的字节上限',
      'settings.budgetUnit': '字节',
      'settings.scope': '新事实的默认作用域',
      'settings.scopeHint': '模型未指定作用域时，新记忆所带的作用域。自动：目录在项目内时用项目，否则仅当前对话。',
      'settings.scopeAuto': '自动',
      'settings.scopeSession': '仅此对话',
      'settings.scopeWorkspace': '整个工作区',
      'settings.scopeProject': '此项目',
      'settings.scopeGlobal': '所有位置（全局）',
      'settings.scopeUnknown': '{value}（未识别的值）',
      'settings.capture': '会话捕获',
      'settings.assist': '首轮召回辅助',
      'settings.maintenance': '后台维护',
      'settings.maintenanceHint': '周期性清理：让沉淀的条目衰减并退休。关闭则保持不动。',
      'settings.maintenanceSweep': '每 6 小时',
      'settings.maintenanceOff': '关闭',
      'settings.secret': '记忆中的敏感信息',
      'settings.secretHint': '当写入内容看起来包含凭据时采取的动作。',
      'settings.secretRedact': '脱敏',
      'settings.secretReject': '拒绝写入',
      'settings.vector': '嵌入通道',
      'settings.vectorHint': '与关键词检索并用的可选向量端点。关闭时召回仅使用词法匹配。',
      'settings.vectorOff': '关闭（仅词法）',
      'settings.vectorHttp': 'HTTP 端点',
      'settings.section.recall': '召回与预算',
      'settings.section.safety': '后台任务与隐私',
      'settings.section.diagnostics': '诊断',
      'settings.danger': '删除全部记忆',
      'settings.dangerHint': '输入确认短语以确认。条目会被软删除：历史仍可读、可导出。',
      'settings.dangerPhrase': 'forget everything',
      'settings.dangerRun': '删除全部记忆',
      'settings.dangerBusy': '正在删除…',
      'settings.dangerDone': '已删除 {n} 条。',
      'settings.dangerToggle': '显示删除控件',
      'settings.dangerToggleHide': '隐藏删除控件',
      'settings.dangerWarning': '这会软删除该 Agent 的全部记忆条目。历史仍可在 Archive 中阅读。',
      'settings.diagnostics': '诊断',
      'settings.diagnosticsHint': '这个设置页所连接存储的只读事实。',
      'settings.diagStore': '存储位置',
      'settings.diagSchema': '数据结构版本',
      'settings.diagStatus': '状态',
      'settings.diagReady': '就绪',
      'settings.diagLoading': '加载中…',
      'settings.diagUnavailable': '不可用',
    };

    const CSS = `
.loci-root { display: flex; flex-direction: column; height: 100%; min-height: 0; color: var(--pd-card-fg, var(--dsw-alias-label-primary)); font-size: 13px; line-height: 1.5; }
/* Dark surfaces need their own shadow weight; the tokens handle every colour, these two carry depth. */
/* theme-check:fallback-surface — without the dock a card must keep a card face even on hosts that do not publish the alias tokens, or whose sidebar fill equals the sidebar background (old 0.2.x UI, user report 2026-12-16). A fixed light #fff and a dark-body #232324 pair; --pd-card-bg from the dock, when present, still wins. */
.loci-card-root { --loci-card-surface: #fff; --loci-card-line: rgba(15, 23, 42, 0.10); }
:root:not([data-pd-theme]) body[data-ds-dark-theme] .loci-card-root { --loci-card-surface: #232324; --loci-card-line: rgba(255, 255, 255, 0.12); }
:root:not([data-pd-theme]) body[data-ds-dark-theme] .loci-card-root { box-shadow: 0 3px 12px rgba(0, 0, 0, 0.45); }
:root:not([data-pd-theme]) body[data-ds-dark-theme] .loci-map-tip { box-shadow: 0 6px 20px rgba(0, 0, 0, 0.6); }
.loci-card-root { color: var(--pd-card-fg, var(--dsw-alias-label-primary)); display: flex; flex-direction: column; gap: 5px; flex: 0 0 100%; order: 1; grid-column: 1 / -1; width: 100%; min-width: 0; box-sizing: border-box; margin: 0 0 6px; padding: 10px 9px 8px; border: 1px solid var(--pd-card-border, var(--dsw-alias-border-l1)); border-radius: 12px; background: var(--pd-card-bg, var(--loci-card-surface)); border-color: var(--pd-card-border, var(--dsw-alias-border-l1, var(--loci-card-line))); box-shadow: var(--pd-card-shadow, 0 3px 12px rgba(0, 0, 0, 0.16)); }
.loci-card-root:hover { background: color-mix(in srgb, var(--pd-card-bg, var(--loci-card-surface)) 94%, var(--pd-card-fg, var(--dsw-alias-label-primary, currentColor))); }
/* The body is content; the root is the rectangle. Nothing to paint here — a second surface would be a card inside a card. */
.loci-card-body { display: flex; flex-direction: column; gap: 5px; width: 100%; min-width: 0; box-sizing: border-box; }
/* panel-dock 0.7.x owns the rectangle once it wraps us in CardFrame: the root stops painting, and its hover must not paint either. */
[data-panel-dock-frame] .loci-card-root { padding: 0; margin: 0; border: 0; border-radius: 0; background: transparent; box-shadow: none; gap: 0; }
[data-panel-dock-frame] .loci-card-body { padding: 0; margin: 0; border: 0; border-radius: 0; background: transparent; box-shadow: none; }
[data-panel-dock-frame] .loci-card-head { margin-bottom: var(--pd-header-bottom, 6px); }
[data-panel-dock-frame] .loci-card-root:hover { background: transparent; }
.loci-card-root.is-rail { flex: 0 0 auto; padding: 6px; align-items: center; justify-content: center; }
/* No dsh-panel-dock: the sidebar cards share one vertical stack at the bottom of the left sidebar, above the user footer.
   The first plugin to arrive creates [data-dsh-card-stack="sidebar-footer-stack"]; the rest append themselves. Order is by
   agreement: loci(Memory) 10 → codex-advisor 20 → ustc-quota 30. */
[data-dsh-card-stack] { display: flex; flex-direction: column; flex-wrap: nowrap; gap: 8px; width: 100%; min-width: 0; box-sizing: border-box; }
[data-dsh-card-stack]:empty { display: none !important; }
[data-dsh-card-stack] > .loci-card-root { flex: 0 0 auto; width: 100%; min-width: 0; margin: 0; order: 10; grid-column: auto; }
.loci-card-head { display: flex; align-items: center; gap: var(--pd-header-gap, 6px); min-width: 0; width: 100%; }
.loci-card-side { display: inline-flex; align-items: center; justify-content: center; width: var(--pd-header-mark, 14px); height: var(--pd-header-mark, 14px); padding: 0; border: 0; border-radius: 4px; background: transparent; color: inherit; cursor: pointer; flex: 0 0 auto; }
.loci-card-side:hover { background: var(--dsw-alias-bg-layer-2); }
.loci-card-title { font-size: var(--pd-header-title-size, 13px); font-weight: var(--pd-header-title-weight, 700); line-height: 1.2; letter-spacing: -.01em; white-space: nowrap; }
.loci-card-ver { flex: 0 0 auto; margin: 0; padding: 0; border: 0; background: transparent; color: var(--pd-card-muted, var(--dsw-alias-label-secondary)); display: inline-flex; align-items: center; justify-content: flex-end; gap: var(--pd-header-actions-gap, 5px); font-size: var(--pd-header-version-size, 9px); line-height: 1.2; font-family: inherit; font-variant-numeric: tabular-nums; cursor: pointer; white-space: nowrap; }
.loci-card-ver:hover { color: var(--pd-card-fg, var(--dsw-alias-label-primary)); }
.loci-card-dot { width: 5px; height: 5px; border-radius: 50%; background: var(--pd-card-accent, var(--dsw-alias-brand-primary)); flex: 0 0 auto; }
.loci-card-dot.is-warn { background: var(--pd-card-warn, var(--dsw-alias-state-warn-primary)); }
.loci-card-dot.is-error { background: var(--pd-card-danger, var(--dsw-alias-state-error-primary)); }
.loci-card-meta { flex: 1 1 auto; min-width: 0; font-size: 8.5px; color: var(--pd-card-muted, var(--dsw-alias-label-secondary)); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; text-align: right; }
.loci-card-mark { display: flex; align-items: center; color: var(--pd-card-accent, var(--dsw-alias-brand-primary)); flex: 0 0 auto; }
button.loci-card-mark { margin: 0; padding: 1px; border: 0; border-radius: 4px; background: transparent; font: inherit; line-height: 0; cursor: pointer; }
button.loci-card-mark:hover, button.loci-card-mark:focus-visible { background: var(--dsw-alias-bg-layer-2, transparent); }
.loci-card-barline { display: flex; align-items: center; flex: 1 1 24px; min-width: 16px; margin-left: auto; }
.loci-card-bar { position: relative; flex: 1 1 auto; min-width: 20px; height: 5px; border-radius: 999px; background: var(--pd-card-track, var(--pd-card-border, var(--dsw-alias-border-l1))); box-shadow: inset 0 0 0 1px var(--pd-card-track, var(--pd-card-border, var(--dsw-alias-border-l1))); overflow: hidden; }
.loci-card-bar-fill { position: relative; height: 100%; border-radius: 999px; background: var(--pd-card-accent, var(--dsw-alias-brand-primary)); min-width: 2px; }
.loci-card-bar-fill.is-warn { background: var(--pd-card-warn, var(--dsw-alias-state-warn-primary)); }
.loci-card-bar-label { font-size: 8.5px; color: var(--pd-card-muted, var(--dsw-alias-label-secondary)); white-space: nowrap; }
.loci-card-stats { display: flex; align-items: baseline; gap: 5px; width: 100%; font-size: 9px; color: var(--pd-card-muted, var(--dsw-alias-label-secondary)); white-space: nowrap; overflow: hidden; }
.loci-card-stats b { font-weight: 600; color: var(--pd-card-fg, var(--dsw-alias-label-primary)); font-variant-numeric: tabular-nums; }
.loci-card-stats .is-warn b { color: var(--pd-card-warn, var(--dsw-alias-state-warn-primary)); }
.loci-card-stats .is-error b { color: var(--pd-card-danger, var(--dsw-alias-state-error-primary)); }
.loci-card-sep { opacity: .45; }
.loci-card-foot-grow { flex: 1 1 auto; }
.loci-card-empty { font-size: 9.5px; color: var(--pd-card-muted, var(--dsw-alias-label-secondary)); }
.loci-card-hint { font-size: 9px; color: var(--pd-card-muted, var(--dsw-alias-label-secondary)); }
.loci-card-empty-row { display: flex; align-items: center; gap: 8px; width: 100%; }
.loci-card-known { display: flex; gap: 5px; align-items: center; min-width: 0; flex-wrap: wrap; row-gap: 3px; }
.loci-card-known-tag { flex: 0 0 auto; font-size: 8px; letter-spacing: .05em; text-transform: uppercase; color: var(--pd-card-muted, var(--dsw-alias-label-secondary)); }
/* No line clamp: a memory title that is cut off cannot be recognised, and recognising it is the whole point of
   showing it. The card grows instead. */
/* The size, then a bar that takes whatever room is left on the line. */
.loci-card-budget-wrap { display: flex; align-items: center; gap: 6px; flex: 1 1 auto; min-width: 60px; margin-left: auto; }
.loci-card-budget-bytes { font-size: 9px; color: var(--pd-card-muted, var(--dsw-alias-label-secondary)); font-variant-numeric: tabular-nums; }
/* One budget bar, three surfaces. The Feed version is the reference: a 6px pill track, no border, a solid fill, and a bare hairline for
   the suggested mark. The card used to be a 3px line with a glowing diamond, the detail page another variant — that is what "each place
   its own style" looked like. */
.loci-card-budget { position: relative; flex: 1 1 auto; min-width: 36px; height: 6px; border-radius: 999px;
  background: var(--pd-card-track, color-mix(in srgb, var(--pd-card-muted, var(--pd-card-muted, var(--dsw-alias-label-secondary))) 18%, transparent)); overflow: hidden; }
.loci-card-budget-fill { position: absolute; left: 0; top: 0; bottom: 0; border-radius: 999px;
  background: var(--pd-card-success, var(--dsw-alias-state-success-primary)); }
/* The suggested size is a target, not a second fill: a bare hairline. */
.loci-card-budget-mark { position: absolute; top: 0; bottom: 0; width: 1px; margin-left: -0.5px;
  background: var(--pd-card-warn, var(--dsw-alias-state-warn-primary)); }
/* The feed's version: a 26px inline bar before the numbers. */
.loci-row-budget { display: inline-flex; align-items: center; gap: 5px; font-variant-numeric: tabular-nums; }
.loci-row-budget-bar { position: relative; display: inline-block; width: 30px; height: 6px; border-radius: 999px;
  background: var(--pd-card-track, color-mix(in srgb, var(--pd-card-muted, var(--pd-card-muted, var(--dsw-alias-label-secondary))) 18%, transparent)); overflow: hidden; }
.loci-row-budget-fill { position: absolute; left: 0; top: 0; bottom: 0; border-radius: 999px;
  background: var(--pd-card-success, var(--dsw-alias-state-success-primary)); }
.loci-row-budget-mark { position: absolute; top: 0; bottom: 0; width: 1px; background: var(--pd-card-warn, var(--dsw-alias-state-warn-primary)); }
.loci-card-age { margin-left: auto; color: var(--pd-card-idle, var(--dsw-alias-state-idle-primary)); }
.is-over-soft { color: var(--pd-card-warn, var(--dsw-alias-state-warn-primary)); }
.is-over-hard { color: var(--pd-card-danger, var(--dsw-alias-state-error-primary)); }
.loci-card-known-text { min-width: 0; flex: 1 1 100%; font-size: 11.5px; line-height: 1.5; font-family: "Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", sans-serif; color: var(--pd-card-fg, var(--dsw-alias-label-primary)); white-space: normal; word-break: break-word; }
/* What kind of memory it is: does it apply to every task, or only when the topic comes up. */
/* Right-aligned on the tag line: margin-left:auto pushes it to the end of that line, while the title below keeps the full
   width because it is flex: 1 1 100%. */
.loci-card-known-mu { flex: 0 0 auto; margin-left: auto; font-size: 9px; letter-spacing: .02em;
  color: var(--pd-card-idle, var(--dsw-alias-state-idle-primary)); font-variant-numeric: tabular-nums; }

.loci-card-chip { flex: 0 0 auto; font-size: 8.5px; line-height: 1.4; padding: 0 4px; border-radius: 3px;
  border: 1px solid var(--pd-card-border, var(--dsw-alias-border-l1)); color: var(--pd-card-muted, var(--dsw-alias-label-secondary)); text-transform: lowercase; }
.loci-card-chip.is-standing { border-color: var(--pd-card-success, var(--dsw-alias-state-success-primary)); color: var(--pd-card-success, var(--dsw-alias-state-success-primary)); }
.loci-card-chip.is-quiet { border-color: transparent; padding: 0 2px; }
.loci-card-hint-action { align-self: flex-start; margin: 0; padding: 2px 6px; border: 1px solid var(--pd-card-border, var(--dsw-alias-border-l1)); border-radius: 6px; background: var(--dsw-alias-bg-layer-2); color: var(--pd-card-fg, var(--dsw-alias-label-primary)); font: inherit; font-size: 9px; line-height: 1.2; cursor: pointer; text-align: left; }
.loci-card-hint-action:hover { border-color: var(--pd-card-accent, var(--dsw-alias-brand-primary)); color: var(--pd-card-accent, var(--dsw-alias-brand-primary)); }
.loci-card-dock-row { display: flex; align-items: flex-start; gap: 4px; margin: 2px 0 0; min-width: 0; }
.loci-card-dock-hint { flex: 1 1 auto; min-width: 0; margin: 0; padding: 0; border: 0; background: transparent; color: var(--dsw-alias-link, var(--pd-card-accent, var(--dsw-alias-brand-primary))); font: inherit; font-size: 9.5px; line-height: 1.4; cursor: pointer; text-align: left; }
.loci-card-dock-hint:hover { text-decoration: underline; }
.loci-card-dock-close { flex: 0 0 auto; display: inline-flex; align-items: center; justify-content: center; width: 14px; height: 14px; margin: 0; padding: 0; border: 0; border-radius: 4px; background: transparent; color: var(--dsw-alias-label-secondary, var(--pd-card-muted, inherit)); font: inherit; font-size: 11px; line-height: 1; cursor: pointer; }
.loci-card-dock-close:hover { background: var(--dsw-alias-bg-layer-2, transparent); color: var(--dsw-alias-label-primary, inherit); }
.loci-dock-backdrop { position: fixed; inset: 0; z-index: 1000; display: flex; align-items: center; justify-content: center; padding: 20px; background: color-mix(in srgb, var(--dsw-alias-label-primary) 34%, transparent); }
.loci-dock-dialog { width: 100%; max-width: 420px; padding: 16px 16px 13px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 12px; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); box-shadow: 0 12px 40px rgba(0, 0, 0, 0.28); display: flex; flex-direction: column; gap: 10px; }
.loci-dock-title { font-size: 13px; font-weight: 700; letter-spacing: -0.01em; }
.loci-dock-text { font-size: 11.5px; line-height: 1.5; color: var(--dsw-alias-label-secondary); }
.loci-dock-quote { font-size: 11.5px; line-height: 1.5; padding: 7px 9px; border-radius: 8px; background: var(--dsw-alias-bg-module-platform); color: var(--dsw-alias-label-primary); }
.loci-dock-manual { font-size: 10.5px; line-height: 1.45; color: var(--dsw-alias-label-secondary); }
.loci-dock-actions { display: flex; align-items: center; justify-content: flex-end; gap: 8px; margin-top: 2px; }
.loci-dock-link { margin-right: auto; font-size: 10.5px; color: var(--dsw-alias-link, var(--dsw-alias-brand-primary)); }
.loci-dock-btn { font: inherit; font-size: 11.5px; padding: 5px 10px; border-radius: 7px; border: 1px solid var(--dsw-alias-border-l1); background: transparent; color: var(--dsw-alias-label-primary); cursor: pointer; }
.loci-dock-btn.is-primary { border-color: var(--dsw-alias-link, var(--dsw-alias-brand-primary)); background: var(--dsw-alias-link, var(--dsw-alias-brand-primary)); color: var(--dsw-alias-bg-layer-1); }
.loci-dock-btn:disabled { opacity: 0.6; cursor: default; }
.loci-dock-error { font-size: 11px; color: var(--dsw-alias-state-error-primary); word-break: break-word; }
:root:not([data-pd-theme]) body[data-ds-dark-theme] .loci-dock-dialog { box-shadow: 0 12px 40px rgba(0, 0, 0, .55); }
.loci-dock-ok { font-size: 11px; color: var(--dsw-alias-state-success-primary); }
.loci-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--pd-card-accent, var(--dsw-alias-brand-primary)); flex: 0 0 auto; }

/* ---------------------------------------------------------------- the memory axis
 *
 * One track, one four-point star per entry, stacked into columns.
 *
 * '--vital' (0..1) is the only input. Every optical property below is derived from it, so the picture has a
 * single gradient to read instead of several encodings to decode:
 *
 *   vital 1.0   bright core, long sharp spikes, wide circular halo
 *   vital 0.55  the circular halo is gone; what remains of the glow follows the spike, so it is star-shaped
 *   vital 0.2   the spikes have retracted; a dim, small star
 *   vital 0.0   a dull mote — the memory is still there, but only just
 *
 * The parameter names come from the standard sparkle vocabulary (flare intensity, spike length, glow
 * radius), which is why the thing reads as a flare rather than as a shape nobody has seen before.
 */
.loci-axis { position: relative; margin: 4px 0 0; }
.loci-axis-svg { display: block; width: 100%; overflow: visible; }
.loci-axis-region.is-forgotten { fill: var(--pd-card-danger, var(--dsw-alias-state-error-primary)); opacity: .1; }
.loci-axis-region.is-compressing { fill: var(--pd-card-warn, var(--dsw-alias-state-warn-primary)); opacity: .1; }
.loci-axis-region.is-habitat { fill: var(--pd-card-accent, var(--dsw-alias-brand-primary)); opacity: .12; }
.loci-axis-region.is-digesting { fill: var(--pd-card-muted, var(--dsw-alias-label-secondary)); opacity: .1; }
.loci-axis-region.is-entrance { fill: var(--pd-card-success, var(--dsw-alias-state-success-primary)); opacity: .12; }
.loci-axis-name { font-size: 9px; letter-spacing: .04em; fill: var(--pd-card-muted, var(--dsw-alias-label-secondary)); }
.loci-axis-track-svg { pointer-events: none; }
/* A halo under each mark: the glow is what makes a mark read as a light rather than as a bullet. */
.loci-axis-glow { fill: var(--pd-card-accent, var(--dsw-alias-brand-primary)); opacity: .16; pointer-events: none; }
.loci-axis-glow.is-far { opacity: .08; }
.loci-axis-glow.is-standing { fill: var(--pd-card-success, var(--dsw-alias-state-success-primary)); }
.loci-axis-star { fill: var(--pd-card-accent, var(--dsw-alias-brand-primary)); opacity: .92; }
.loci-axis-star.is-standing { fill: var(--pd-card-success, var(--dsw-alias-state-success-primary)); opacity: .98; }
/* The track is the baseline of the picture and is deliberately substantial: it is the axis, not a decoration. */
/* Region tints. Very low opacity on purpose: they are a coordinate system, not a decoration, and the rainbow track plus the
   stars must stay the thing you look at. */
.loci-axis-band { position: absolute; top: 0; bottom: 0; border-radius: 3px; pointer-events: none; }
.loci-axis-band.is-entrance { background: var(--pd-card-success, var(--dsw-alias-state-success-primary)); opacity: .07; }
.loci-axis-band.is-digesting { background: var(--pd-card-muted, var(--dsw-alias-label-secondary)); opacity: .06; }
.loci-axis-band.is-habitat { background: var(--pd-card-accent, var(--dsw-alias-brand-primary)); opacity: .07; }
.loci-axis-band.is-compressing { background: var(--pd-card-warn, var(--dsw-alias-state-warn-primary)); opacity: .08; }
.loci-axis-band.is-forgotten { background: var(--pd-card-danger, var(--dsw-alias-state-error-primary)); opacity: .06; }

.loci-axis-track { position: absolute; left: 0; right: 0; height: 3px; border-radius: 2px;
  /* A hue ramp, not the semantic palette. The old gradient ended on the brand token, which in this theme is near-black, so
     the freshest end of the axis was the darkest thing on the card and read as "fades out here" — the opposite of what the
     right end means. Lightness stays level across the ramp, so no end reads as faded, and the stops are evenly spaced so the
     track reads as one spectrum instead of three moods. */
  /* theme-check:data-spectrum — a fixed hue ramp; the hue is the information, so it does not follow the theme. */
  background: linear-gradient(90deg,
    hsl(352 72% 58%) 0%,
    hsl(22 78% 56%) 16%,
    hsl(45 80% 52%) 33%,
    hsl(150 52% 46%) 50%,
    hsl(190 68% 48%) 67%,
    hsl(222 70% 58%) 84%,
    hsl(280 62% 62%) 100%);
  opacity: .45; }

.loci-sym { position: absolute; transform: translate(-50%, -50%);
  transition: left .7s cubic-bezier(.22,.61,.36,1), opacity .7s ease, width .5s ease, height .5s ease; }
.loci-sym > i { position: absolute; display: block; pointer-events: none; }
.loci-star-svg { position: absolute; inset: 0; width: 100%; height: 100%; overflow: visible; pointer-events: none; }
.loci-star-glow-svg { fill: currentColor; }
.loci-star-core-svg { fill: currentColor; }

/* 1. The circular halo. Gone by vitality 0.55 — this is the first thing a fading memory loses. */
.loci-halo { inset: -52%; border-radius: 50%;
  background: radial-gradient(circle, currentColor 0%, transparent 66%);
  opacity: clamp(0, calc((var(--vital) - 0.55) * 2.8), .5); }

/* 2. The star-shaped glow. It is the spike shape, blurred, so a dying memory's glow keeps the star's form
      instead of collapsing into a circle — the halo above is what makes it round, and the halo goes first. */
.loci-glow { inset: 0; background: currentColor;
  clip-path: polygon(50% 0%, 55% 42%, 100% 50%, 55% 58%, 50% 100%, 45% 58%, 0% 50%, 45% 42%);
  filter: blur(2px);
  transform: scale(calc(1.05 + var(--vital) * 0.55));
  opacity: clamp(0, calc(var(--vital) * 1.15), .8); }

/* 3. The star itself. Spike length and brightness both fall with vitality, so the last stage of a memory's
      life is the spikes retracting into a small dull core rather than the symbol switching off. */
.loci-star { inset: 0; background: currentColor;
  clip-path: polygon(50% 0%, 53.5% 42%, 100% 50%, 53.5% 58%, 50% 100%, 46.5% 58%, 0% 50%, 46.5% 42%);
  transform: scale(calc(0.42 + var(--vital) * 0.58));
  opacity: clamp(.3, calc(0.3 + var(--vital) * 0.7), 1);
  filter: brightness(calc(0.55 + var(--vital) * 0.95)) saturate(calc(0.6 + var(--vital) * 0.7)); }

/* A recall that actually happened within the last few μ. Layered on top of whatever the star already shows,
   never instead of it. */
.loci-sym-pulse .loci-star-core-svg { animation: loci-recall 1.4s ease-out 2; }
@keyframes loci-recall {
  0%   { filter: brightness(calc(0.55 + var(--vital) * 0.95)); }
  45%  { filter: brightness(2.1) drop-shadow(0 0 5px currentColor); }
  100% { filter: brightness(calc(0.55 + var(--vital) * 0.95)); }
}

.loci-cluster-count { position: absolute; left: calc(100% + 3px); top: 50%; transform: translateY(-50%);
  font-size: 9px; line-height: 1; color: var(--pd-card-muted, var(--dsw-alias-label-secondary)); font-variant-numeric: tabular-nums;
  white-space: nowrap; }

.loci-axis-tick { position: absolute; bottom: 0; font-size: 10px; color: var(--pd-card-muted, var(--dsw-alias-label-secondary));
  transform: translateX(-50%); pointer-events: none; white-space: nowrap; }

/* The card miniature shows one entry — the latest — on a track as substantial as the budget bar beside it. The plot is
   inset horizontally by the compactInset inline style so the star's half-width, SVG glow and pulse drop-shadow cannot
   leave the card's content box and create a horizontal scrollbar in a docked session panel. */
.loci-axis-compact { margin: 0; }
.loci-axis-compact .loci-axis-plot { position: absolute; top: 0; bottom: 0; }
.loci-axis-compact .loci-axis-track { height: 3px; opacity: .34; }

.loci-bar { display: flex; align-items: center; gap: 12px; padding: 18px max(24px, calc((100% - 960px) / 2)) 10px; }
.loci-title { font-size: 20px; font-weight: 600; line-height: 28px; letter-spacing: -0.01em; }
.loci-tabs { display: flex; gap: 2px; }
.loci-tab { border: 0; background: transparent; color: var(--pd-card-muted, var(--dsw-alias-label-secondary)); padding: 6px 12px; border-radius: 8px; cursor: pointer; font: inherit; font-size: 13px; }
.loci-tab:hover { background: var(--dsw-alias-bg-layer-2); color: var(--pd-card-fg, var(--dsw-alias-label-primary)); }
.loci-tab.is-active { background: var(--dsw-alias-bg-layer-2); color: var(--pd-card-fg, var(--dsw-alias-label-primary)); font-weight: 600; }
.loci-grow { flex: 1 1 auto; }
.loci-body { flex: 1 1 auto; min-height: 0; overflow: auto; padding: 4px max(24px, calc((100% - 960px) / 2)) 32px; }
.loci-btn { border: 1px solid var(--pd-card-border, var(--dsw-alias-border-l2)); background: transparent; color: var(--pd-card-fg, var(--dsw-alias-label-primary)); border-radius: 8px; padding: 5px 12px; font: inherit; font-size: 13px; line-height: 20px; cursor: pointer; }
.loci-btn:hover { border-color: var(--pd-card-border, var(--dsw-alias-border-l2)); background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-2)); }
.loci-btn:disabled { opacity: .5; cursor: default; }
.loci-btn.is-primary { border-color: var(--pd-card-accent, var(--dsw-alias-brand-primary)); color: var(--pd-card-accent, var(--dsw-alias-brand-primary)); }
.loci-btn.is-danger { color: var(--pd-card-danger, var(--dsw-alias-state-error-primary)); }
.loci-btn.is-quiet { border-color: transparent; background: transparent; color: var(--pd-card-muted, var(--dsw-alias-label-secondary)); padding: 2px 8px; font-size: 12px; }
.loci-btn.is-quiet:hover { color: var(--pd-card-fg, var(--dsw-alias-label-primary)); background: var(--dsw-alias-bg-layer-2); }
.loci-input { width: 100%; box-sizing: border-box; border: 1px solid var(--pd-card-border, var(--dsw-alias-border-l2)); background: var(--dsw-alias-bg-base); color: var(--pd-card-fg, var(--dsw-alias-label-primary)); border-radius: 8px; padding: 8px 12px; font: inherit; font-size: 13px; }

/* Provenance tree: one row per node, counts right-aligned so the column can be scanned. */
.loci-section-row { display: flex; align-items: center; gap: 10px; }
.loci-view-toggle { display: inline-flex; gap: 2px; padding: 2px; border-radius: 7px;
  border: 1px solid var(--pd-card-border, var(--dsw-alias-border-l1)); }
.loci-view-btn { font: inherit; font-size: 10px; line-height: 14px; padding: 1px 8px; border-radius: 5px;
  border: 0; background: transparent; color: var(--pd-card-muted, var(--dsw-alias-label-secondary)); cursor: pointer; }
.loci-view-btn.is-on { background: var(--dsw-alias-bg-layer-2); color: var(--pd-card-fg, var(--dsw-alias-label-primary)); }
.loci-tree { display: flex; flex-direction: column; gap: 1px; margin-top: 2px; }
.loci-tree-row { display: flex; align-items: baseline; gap: 8px; font-size: 12px; line-height: 20px;
  border-radius: 5px; padding-right: 4px; }
.loci-tree-row:hover { background: var(--dsw-alias-bg-layer-2); }
.loci-tree-kind { flex: 0 0 62px; font-size: 9px; letter-spacing: .04em; text-transform: uppercase;
  color: var(--pd-card-muted, var(--dsw-alias-label-secondary)); }
.loci-tree-name { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.loci-tree-total { flex: 0 0 auto; min-width: 24px; text-align: right; font-variant-numeric: tabular-nums;
  color: var(--pd-card-fg, var(--dsw-alias-label-primary)); }
.loci-map-shell { position: relative; }
/* The screen's fullscreen: the board takes the display, on the sidebar's fill rather than a white sheet. ESC is the browser's own exit. */
.loci-map-shell:fullscreen { background: var(--dsw-specific-sidebar-fill, var(--dsw-alias-bg-module-platform));
  padding: 18px 20px 10px; display: flex; flex-direction: column; box-sizing: border-box; }
.loci-map-shell:fullscreen .loci-map { max-height: none; flex: 1 1 auto; }
.loci-peek { position: absolute; right: 16px; top: 52px; width: min(360px, 34vw); max-height: min(70vh, 620px);
  display: flex; flex-direction: column; gap: 6px; padding: 14px 16px; border-radius: 12px; overflow: auto;
  background: color-mix(in srgb, var(--dsw-alias-bg-layer-1) 88%, transparent);
  backdrop-filter: blur(10px); border: 1px solid var(--pd-card-border, var(--dsw-alias-border-l2));
  box-shadow: var(--pd-card-shadow, 0 12px 40px rgba(0, 0, 0, .18)); z-index: 3; }
:root:not([data-pd-theme]) body[data-ds-dark-theme] .loci-peek { box-shadow: 0 12px 40px rgba(0, 0, 0, .55); }
.loci-peek-head { display: flex; align-items: flex-start; gap: 8px; }
.loci-peek-title { flex: 1 1 auto; font-size: 13px; line-height: 19px; font-weight: 600; color: var(--pd-card-fg, var(--dsw-alias-label-primary)); }
.loci-peek-meta { font-size: 10.5px; color: var(--pd-card-muted, var(--dsw-alias-label-secondary)); }
.loci-peek-body { font-size: 12px; line-height: 1.65; color: var(--pd-card-fg, var(--dsw-alias-label-primary)); white-space: pre-wrap; }
.loci-map { position: relative; width: 100%; max-height: 78vh;
  background: var(--dsw-specific-sidebar-fill, var(--dsw-alias-bg-module-platform)); margin-top: 4px; border: 1px solid var(--pd-card-border, var(--dsw-alias-border-l1));
  border-radius: 10px; overflow: hidden; cursor: crosshair; touch-action: none;
  overscroll-behavior: contain; color: var(--pd-card-muted, var(--dsw-alias-label-secondary)); }
.loci-map.is-dragging { cursor: grabbing; }
.loci-map-svg { display: block; width: 100%; height: 100%; user-select: none; }
.loci-map-label { font-size: 10px; fill: var(--pd-card-muted, var(--dsw-alias-label-secondary)); paint-order: stroke; stroke-width: 2.4px;
  transition: fill .16s ease, opacity .16s ease; }
.loci-map-label.is-dim { opacity: .35; }
.loci-map-label.is-on-path { fill: var(--pd-card-fg, var(--dsw-alias-label-primary)); }
/* The count inside a node. No halo: a solid node carries the page colour as ink, a pale node carries label ink. */
.loci-node-count { font-size: 8px; font-weight: 600; pointer-events: none; font-variant-numeric: tabular-nums; }
.loci-node-count.is-session, .loci-node-count.is-revision { fill: var(--pd-card-fg, var(--dsw-alias-label-primary)); }
.loci-node-count.is-user, .loci-node-count.is-device, .loci-node-count.is-agent,
.loci-node-count.is-workspace { fill: var(--dsw-alias-bg-base); }
.loci-map-tag { font-size: 7.5px; letter-spacing: .07em; text-transform: uppercase; fill: var(--pd-card-muted, var(--dsw-alias-label-secondary));
  opacity: .8; }
.loci-map-label.is-on-path .loci-map-tag { fill: var(--pd-card-accent, var(--dsw-alias-brand-primary)); opacity: 1; }
  stroke: var(--dsw-alias-bg-base); stroke-width: 3px; stroke-linejoin: round; pointer-events: none; }
.loci-map-node { cursor: pointer; transition: opacity .18s ease; }
.loci-map-node-glow { pointer-events: none; opacity: .1; transition: opacity .18s ease; }
.loci-map-node-glow.is-user { fill: var(--pd-card-accent, var(--dsw-alias-brand-primary)); }
.loci-map-node-glow.is-device { fill: var(--pd-card-fg, var(--dsw-alias-label-primary)); }
.loci-map-node-glow.is-agent { fill: var(--pd-card-success, var(--dsw-alias-state-success-primary)); }
.loci-map-node-glow.is-workspace { fill: var(--pd-card-accent, var(--dsw-alias-brand-primary)); }
.loci-map-node-glow.is-session { fill: var(--pd-card-idle, var(--dsw-alias-state-idle-primary)); opacity: .08; }
.loci-map-node-glow.is-revision { fill: var(--pd-card-muted, var(--dsw-alias-label-secondary)); opacity: .07; }
.loci-map-node:hover .loci-map-node-glow { opacity: .2; }
.loci-map-node.is-selected .loci-map-node-glow { opacity: .26; }
/* The pulse: a short bright dash marching along the path from the root to the node under the pointer. */
@keyframes loci-flow { to { stroke-dashoffset: -24; } }
.loci-map-pulse { animation: loci-flow 1.1s linear infinite; opacity: .8; }
/* Hover and selection are the board's only motion, and both are quiet: the crown is already busy, so a change has to read as "this one"
   rather than as an event. The selected node gets a ring that eases in; leaves lift under the pointer. */
.loci-map-node:hover .loci-tree-node { stroke: var(--pd-card-fg, var(--dsw-alias-label-primary)); stroke-width: 1.4; }
.loci-map-node .loci-tree-node { transition: stroke .16s ease, stroke-width .16s ease; }
.loci-map-node.is-selected .loci-tree-node { stroke: var(--pd-card-accent, var(--dsw-alias-brand-primary)); stroke-width: 2; }
/* The axis is pointing here: a warn ring, the same colour the axis uses for its own marks. */
.loci-map-node .loci-tree-node.is-linked { stroke: var(--pd-card-warn, var(--dsw-alias-state-warn-primary)); stroke-width: 2; }
.loci-map-node.is-selected .loci-map-halo { opacity: 1; }
.loci-map-halo { opacity: 0; fill: var(--pd-card-accent, var(--dsw-alias-brand-primary)); transition: opacity .2s ease; pointer-events: none; }
.loci-map-leaf { transition: r .16s ease, opacity .16s ease, stroke .16s ease; }
.loci-map-leaf:hover { stroke: var(--pd-card-fg, var(--dsw-alias-label-primary)); }
.loci-map-node .loci-tree-node.is-active { stroke: var(--pd-card-fg, var(--dsw-alias-label-primary)); stroke-width: 1.5; }
.loci-map-twig.is-hot { stroke: var(--pd-card-accent, var(--dsw-alias-brand-primary)); opacity: .9; }
.loci-map-leaf.is-hot { stroke: var(--pd-card-fg, var(--dsw-alias-label-primary)); stroke-width: 1.8; }
.loci-map-leaf.is-linked { stroke: var(--pd-card-warn, var(--dsw-alias-state-warn-primary)); stroke-width: 2; }
.loci-map-twig { pointer-events: none; }
.loci-map-leaf { cursor: pointer; stroke: var(--dsw-alias-bg-base); stroke-width: 1; }
.loci-map-leaf.is-episode { fill: var(--pd-card-muted, var(--dsw-alias-label-secondary)); }
.loci-map-leaf.is-boundary { fill: var(--pd-card-warn, var(--dsw-alias-state-warn-primary)); }
.loci-map-leaf.is-procedure { fill: var(--pd-card-success, var(--dsw-alias-state-success-primary)); }
/* Over the hard line: the one mark on the board that asks for an action. */
.loci-map-leaf.is-over { stroke: var(--pd-card-danger, var(--dsw-alias-state-error-primary)); stroke-width: 1.6; }
.loci-minimap { position: absolute; right: 8px; bottom: 8px; width: 132px; height: 92px; cursor: pointer;
  color: var(--pd-card-muted, var(--dsw-alias-label-secondary)); background: var(--dsw-alias-bg-layer-1);
  border: 1px solid var(--pd-card-border, var(--dsw-alias-border-l1)); border-radius: 6px; opacity: .92; }
.loci-minimap:hover { opacity: 1; }
.loci-minimap-view { fill: var(--pd-card-accent, var(--dsw-alias-brand-primary)); fill-opacity: .12; stroke: var(--pd-card-accent, var(--dsw-alias-brand-primary)); stroke-width: 1; }
/* Four controls, one box: same 26px square, the icon centred by flex. Text glyphs (plus/minus/arrows) never line up with SVG icons
   because their bearings differ, so every control is an SVG of the same 14px frame. */
.loci-map-controls { position: absolute; right: 8px; top: 8px; display: flex; align-items: center; gap: 6px; z-index: 2; }
.loci-map-btn { width: 26px; height: 26px; display: inline-flex; align-items: center; justify-content: center;
  padding: 0; border-radius: 8px; border: 1px solid var(--pd-card-border, var(--dsw-alias-border-l1)); background: var(--dsw-alias-bg-layer-1);
  color: var(--pd-card-muted, var(--dsw-alias-label-secondary)); cursor: pointer; box-sizing: border-box; }
.loci-map-btn:hover { color: var(--pd-card-fg, var(--dsw-alias-label-primary)); border-color: var(--pd-card-border, var(--dsw-alias-border-l2)); }
.loci-map-btn.is-active { color: var(--pd-card-accent, var(--dsw-alias-brand-primary)); border-color: var(--pd-card-accent, var(--dsw-alias-brand-primary)); }
.loci-map-tip { position: absolute; max-width: 268px; padding: 8px 10px; border-radius: 8px; pointer-events: none;
  background: var(--dsw-alias-bg-layer-2); border: 1px solid var(--pd-card-border, var(--dsw-alias-border-l2));
  box-shadow: var(--pd-card-shadow, 0 6px 20px rgba(0,0,0,.22)); z-index: 2; }
.loci-map-tip-title { font-size: 12px; line-height: 17px; color: var(--pd-card-fg, var(--dsw-alias-label-primary)); font-weight: 500;
  overflow-wrap: anywhere; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
.loci-map-tip-meta { font-size: 11px; line-height: 15px; color: var(--pd-card-muted, var(--dsw-alias-label-secondary)); margin-top: 3px; }
.loci-map-tip-id { font-size: 10px; line-height: 13px; color: var(--pd-card-muted, var(--dsw-alias-label-secondary)); margin-top: 3px;
  word-break: break-all; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
.loci-map-list { border-top: 1px solid var(--pd-card-border, var(--dsw-alias-border-l1)); max-height: 184px; overflow-y: auto; padding: 4px 0; }
.loci-map-list-head { font-size: 11px; line-height: 16px; color: var(--pd-card-fg, var(--dsw-alias-label-primary)); padding: 2px 2px 4px; }
.loci-map-row { display: flex; gap: 8px; align-items: baseline; width: 100%; border: 0; background: transparent;
  font: inherit; font-size: 12px; line-height: 20px; color: inherit; text-align: left; cursor: pointer;
  padding: 2px 4px; border-radius: 6px; }
.loci-map-row:hover { background: var(--dsw-alias-bg-layer-2); }
.loci-map-chip { flex: 0 0 auto; font-size: 9px; text-transform: uppercase; letter-spacing: .03em;
  color: var(--pd-card-muted, var(--dsw-alias-label-secondary)); }
.loci-map-chip.is-boundary { color: var(--pd-card-warn, var(--dsw-alias-state-warn-primary)); }
.loci-map-chip.is-procedure { color: var(--pd-card-success, var(--dsw-alias-state-success-primary)); }
.loci-map-row-title { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.loci-map-row-meta { flex: 0 0 auto; font-size: 10px; color: var(--pd-card-muted, var(--dsw-alias-label-secondary)); font-variant-numeric: tabular-nums; }
.loci-map-hint { font-size: 10px; line-height: 14px; color: var(--pd-card-idle, var(--dsw-alias-state-idle-primary)); padding: 4px 2px 0; }
.loci-tree { display: block; margin-top: 2px; color: var(--pd-card-muted, var(--dsw-alias-label-secondary)); }
.loci-tree-svg { display: block; width: 100%; height: auto; max-height: 460px; overflow: visible; }
.loci-tree-svg .loci-tree-label { font-size: 10px; fill: var(--pd-card-muted, var(--dsw-alias-label-secondary));
  /* A stroked halo behind the glyphs, so a label crossing a branch stays readable in either theme. */
  paint-order: stroke; stroke: var(--dsw-alias-bg-base); stroke-width: 3px; stroke-linejoin: round; }
.loci-map-svg .loci-tree-node.is-user { stroke: var(--pd-card-fg, var(--dsw-alias-label-primary)); stroke-width: 1; }
/* Node colour is the level, because that is what the tree is: user → device → agent → workspace → session. */
.loci-map-svg .loci-tree-node { fill: var(--pd-card-idle, var(--dsw-alias-state-idle-primary)); }
.loci-map-svg .loci-tree-node.is-user { fill: var(--pd-card-accent, var(--dsw-alias-brand-primary)); }
.loci-map-svg .loci-tree-node.is-device { fill: var(--pd-card-fg, var(--dsw-alias-label-primary)); }
.loci-map-svg .loci-tree-node.is-agent { fill: var(--pd-card-success, var(--dsw-alias-state-success-primary)); }
.loci-map-svg .loci-tree-node.is-workspace { fill: var(--pd-card-accent, var(--dsw-alias-brand-primary)); opacity: .8; }
.loci-map-svg .loci-tree-node.is-session { fill: var(--pd-card-idle, var(--dsw-alias-state-idle-primary)); }
.loci-map-svg .loci-tree-node.is-unattached { fill: var(--pd-card-warn, var(--dsw-alias-state-warn-primary)); }
/* A revision is a step in the memory's own history: a small, quiet ring between the session and the leaf. */
.loci-map-svg .loci-tree-node.is-revision { fill: var(--dsw-alias-bg-base); stroke: var(--pd-card-muted, var(--dsw-alias-label-secondary)); stroke-width: 1; }

/* Space shape: one bar per region. */
.loci-shape { display: flex; flex-direction: column; gap: 4px; margin-top: 2px; }
.loci-shape-row { display: flex; align-items: center; gap: 8px; font-size: 11px; }
.loci-shape-label { flex: 0 0 92px; color: var(--pd-card-muted, var(--dsw-alias-label-secondary)); }
.loci-shape-bar { flex: 1 1 auto; height: 8px; border-radius: 4px; background: var(--pd-card-border, var(--dsw-alias-border-l1)); overflow: hidden; }
.loci-shape-fill { display: block; height: 100%; border-radius: 4px; background: var(--pd-card-accent, var(--dsw-alias-brand-primary)); }
.loci-shape-fill.is-entrance { background: var(--pd-card-success, var(--dsw-alias-state-success-primary)); }
.loci-shape-fill.is-digesting { background: var(--pd-card-muted, var(--dsw-alias-label-secondary)); }
.loci-shape-fill.is-habitat { background: var(--pd-card-accent, var(--dsw-alias-brand-primary)); }
.loci-shape-fill.is-compressing { background: var(--pd-card-warn, var(--dsw-alias-state-warn-primary)); }
.loci-shape-fill.is-forgotten { background: var(--pd-card-danger, var(--dsw-alias-state-error-primary)); }
/* Index page: a gauge (bytes against the section ceiling) and a readable document block. */
.loci-gauge { margin-bottom: 10px; padding: 8px 10px; border: 1px solid var(--pd-card-border, var(--dsw-alias-border-l1));
  border-radius: 8px; background: var(--dsw-alias-bg-layer-1); }
.loci-gauge-head { display: flex; align-items: baseline; gap: 6px; }
.loci-gauge-value { font-size: 14px; font-weight: 600; color: var(--pd-card-fg, var(--dsw-alias-label-primary)); font-variant-numeric: tabular-nums; }
.loci-gauge-limit { font-size: 10px; color: var(--pd-card-muted, var(--dsw-alias-label-secondary)); font-variant-numeric: tabular-nums; }
.loci-view-switch { display: inline-flex; border: 1px solid var(--pd-card-border, var(--dsw-alias-border-l1)); border-radius: 6px; overflow: hidden; }
.loci-view-btn { font-size: 9.5px; padding: 1px 7px; border: 0; cursor: pointer; background: transparent;
  color: var(--pd-card-muted, var(--dsw-alias-label-secondary)); }
.loci-view-btn.is-on { background: var(--dsw-alias-bg-layer-2); color: var(--pd-card-fg, var(--dsw-alias-label-primary)); }
.loci-gauge-chip { font-size: 9px; letter-spacing: .04em; text-transform: uppercase;
  color: var(--pd-card-muted, var(--dsw-alias-label-secondary)); border: 1px solid var(--pd-card-border, var(--dsw-alias-border-l1));
  border-radius: 4px; padding: 0 4px; }
.loci-gauge-track { height: 4px; border-radius: 2px; background: var(--pd-card-border, var(--dsw-alias-border-l1)); margin: 6px 0 4px; overflow: hidden; }
.loci-gauge-fill { height: 100%; border-radius: 2px; background: var(--pd-card-accent, var(--dsw-alias-brand-primary)); }
.loci-gauge-foot { display: flex; gap: 10px; font-size: 10px; color: var(--pd-card-muted, var(--dsw-alias-label-secondary)); }
.loci-index-pre { margin: 0; padding: 12px 14px; border-radius: 10px; background: var(--dsw-alias-bg-layer-1);
  border: 1px solid var(--pd-card-border, var(--dsw-alias-border-l1));
  font-family: "Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", system-ui, sans-serif;
  font-size: 12.5px; line-height: 1.85; white-space: pre-wrap; word-break: break-word; color: var(--pd-card-fg, var(--dsw-alias-label-primary));
  max-height: 62vh; overflow: auto; }
.loci-empty-note { padding: 12px; border-radius: 8px; border: 1px dashed var(--pd-card-border, var(--dsw-alias-border-l1));
  font-size: 11px; line-height: 1.6; color: var(--pd-card-muted, var(--dsw-alias-label-secondary)); }
.loci-trail-card { margin-top: 6px; padding: 10px 12px 8px; border-radius: 12px;
  border: 1px solid var(--pd-card-border, var(--dsw-alias-border-l1));
  background: color-mix(in srgb, var(--dsw-alias-bg-layer-1) 82%, transparent);
  backdrop-filter: blur(6px); }
.loci-trail-head { display: flex; align-items: center; gap: 10px; font-size: 10px;
  color: var(--pd-card-muted, var(--dsw-alias-label-secondary)); margin-bottom: 4px; }
.loci-trail-legend { display: inline-flex; align-items: center; gap: 5px; }
.loci-trail-dot { display: inline-block; width: 7px; height: 7px; border-radius: 2px; }
.loci-trail-dot.is-add { background: linear-gradient(90deg, var(--pd-card-warn, var(--dsw-alias-state-warn-primary)), var(--pd-card-success, var(--dsw-alias-state-success-primary))); }
/* theme-check:data-spectrum — same violet as the used bars, so the legend and the chart agree. */
/* theme-check:data-spectrum — the same violet ramp as the used bars. */
.loci-trail-dot.is-use { background: linear-gradient(180deg, #8b7cf0, #5b48b8); opacity: .95; }
:root:not([data-pd-theme]) body[data-ds-dark-theme] .loci-trail-dot.is-use { background: #8b7cf0; }
[data-pd-theme="dark"] .loci-trail-dot.is-use { background: #8b7cf0; }
.loci-trail-peak { font-variant-numeric: tabular-nums; opacity: .8; }
.loci-trail-host { position: relative; overflow: hidden; border-radius: 8px;
  /* The window continues past both sides; the artwork fades instead of being covered by a painted band. */
  mask-image: linear-gradient(to right, transparent 0, black 7%, black 93%, transparent 100%);
  -webkit-mask-image: linear-gradient(to right, transparent 0, black 7%, black 93%, transparent 100%); }
.loci-trail-svg { display: block; width: 100%; height: auto; }
/* Hairline marks in ink, not borders: the scale should look printed, not boxed. */
/* One weight for all majors, one for all minors: the scale is a printed rule, not a set of hairlines with varying strength. */
.loci-trail-tickmark { stroke: var(--pd-card-fg, var(--dsw-alias-label-primary)); stroke-width: .8; opacity: .9; shape-rendering: crispEdges; }
.loci-trail-tickmark.is-major { stroke-width: 1; opacity: 1; }
.loci-trail-axis { stroke: var(--pd-card-fg, var(--dsw-alias-label-primary)); stroke-width: .7; opacity: 1; }
/* An inset groove with a light lip above it: the two lines together read as an engraved channel rather than a flat bar. */

/* The bevel: a light line one pixel beside each major tick, so the mark looks cut into the rail. */
.loci-ruler-bevel { stroke: var(--dsw-alias-bg-layer-2); stroke-width: .7; opacity: .7; }
.loci-trail-overview-rail { fill: var(--pd-card-border, var(--dsw-alias-border-l1)); opacity: .45; }
/* Weight and opacity by distance from the window centre, as classes: no per-render inline style writes. */
.loci-trail-mini { stroke: var(--pd-card-fg, var(--dsw-alias-label-primary)); stroke-width: .8; opacity: .3; }
.loci-trail-mini.is-1 { stroke-width: 1.05; opacity: .45; }
.loci-trail-mini.is-2 { stroke-width: 1.3; opacity: .62; }
.loci-trail-mini.is-3 { stroke-width: 1.7; opacity: .85; }
/* A pale slider: a tinted pill on the rail, no outline — the shape itself says "this part of the clock is on screen". */
/* Coloured like the series it selects, and borderless: the fill alone marks the window. */
.loci-trail-window { fill: url(#loci-window-grad); stroke: none; rx: 6; cursor: grab; }
.loci-trail-window:active { cursor: grabbing; }
/* Each grip takes the hue of the gradient under it: amber at the left end, green at the right. */
.loci-trail-grip { opacity: .55; rx: 1.25; cursor: ew-resize; }
.loci-trail-grip.is-left { fill: var(--pd-card-warn, var(--dsw-alias-state-warn-primary)); }
.loci-trail-grip.is-right { fill: var(--pd-card-success, var(--dsw-alias-state-success-primary)); }
/* Three levels, three weights: every line at a level has the same stroke. */
.loci-trail-subtick { stroke: var(--pd-card-fg, var(--dsw-alias-label-primary)); stroke-width: .7; opacity: .32; shape-rendering: crispEdges; }
.loci-trail-subtick.is-mid { stroke-width: 1; opacity: .55; }
.loci-trail-empty { font-size: 10px; color: var(--pd-card-muted, var(--dsw-alias-label-secondary)); padding: 6px 0; }
.loci-trail-grid { stroke: var(--pd-card-border, var(--dsw-alias-border-l1)); stroke-width: 1; stroke-dasharray: 2 4; }

@keyframes loci-breath { 0%, 100% { opacity: .18; } 50% { opacity: .9; } }
/* One guide at the exact moment, not a band over the nearest bar: the bar is an event, the moment is a position. */
/* The tree points at a bar: the bar itself is the marker. */
/* The tree is pointing at one bar: that bar stays lit, the rest recede, so the link is legible at a glance. */
.loci-trail-bar rect { transition: opacity .18s ease; }
.loci-trail-bar.is-dimmed rect { opacity: .2; }
.loci-trail-bar.is-linked rect { stroke: var(--pd-card-warn, var(--dsw-alias-state-warn-primary)); stroke-width: 2; }
.loci-trail-bar.is-linked { filter: drop-shadow(0 0 2px var(--pd-card-warn, var(--dsw-alias-state-warn-primary))); }
.loci-trail-live { fill: var(--pd-card-success, var(--dsw-alias-state-success-primary)); animation: loci-breath 2.8s ease-in-out infinite;
  pointer-events: none; }
.loci-trail-tick { font-size: 8.5px; fill: var(--pd-card-fg, var(--dsw-alias-label-primary)); opacity: .78; font-variant-numeric: tabular-nums;
  letter-spacing: .01em; }
.loci-trail-add { fill: var(--pd-card-warn, var(--dsw-alias-state-warn-primary)); opacity: .85; }
/* A deliberate clash with the amber→green sweep: violet reads as a different quantity without borrowing a state colour.
   theme-check:data-spectrum — a fixed hue, outside the token set by design. */
/* theme-check:data-spectrum — the violet family, as a gradient so it is a material rather than a flat swatch. */
.loci-trail-use { fill: url(#loci-used-grad); opacity: .95; }
:root:not([data-pd-theme]) body[data-ds-dark-theme] .loci-trail-use { fill: #8b7cf0; opacity: .92; }
[data-pd-theme="dark"] .loci-trail-use { fill: #8b7cf0; opacity: .92; }
[data-pd-theme="light"] .loci-trail-use { fill: url(#loci-used-grad); opacity: .95; }
/* Centred under the axis: the caption is the chart's summary, so it belongs to the chart, not to the left margin. */
.loci-trail-caption { margin-top: 4px; text-align: center; font-size: 10px; color: var(--pd-card-muted, var(--dsw-alias-label-secondary)); }
.loci-injection-row { display: flex; align-items: center; gap: 8px; font-size: 11px; line-height: 18px;
  padding: 1px 0; }
.loci-injection-time { flex: 0 0 42px; color: var(--pd-card-muted, var(--dsw-alias-label-secondary)); font-variant-numeric: tabular-nums; }
.loci-injection-bar { position: relative; flex: 1 1 auto; height: 3px; border-radius: 2px;
  background: var(--pd-card-border, var(--dsw-alias-border-l1)); }
.loci-injection-fill { display: block; height: 100%; border-radius: 2px; background: var(--pd-card-idle, var(--dsw-alias-state-idle-primary)); }
.loci-injection-bytes { flex: 0 0 48px; text-align: right; font-variant-numeric: tabular-nums;
  color: var(--pd-card-fg, var(--dsw-alias-label-primary)); }
.loci-injection-counts { flex: 0 0 64px; text-align: right; color: var(--pd-card-muted, var(--dsw-alias-label-secondary));
  font-variant-numeric: tabular-nums; }
.loci-shape-count { flex: 0 0 34px; text-align: right; font-variant-numeric: tabular-nums;
  color: var(--pd-card-fg, var(--dsw-alias-label-primary)); }

.loci-row { display: flex; gap: 12px; align-items: flex-start; width: 100%; box-sizing: border-box; margin: 0 -10px; padding: 12px 10px; border: 0; border-radius: var(--dsw-radius-xl, 12px); background: transparent; color: inherit; font: inherit; text-align: left; cursor: pointer; }
.loci-chevron { color: var(--dsw-alias-state-idle-primary, var(--pd-card-muted, var(--dsw-alias-label-secondary))); font-size: 13px; line-height: 20px; transition: transform .12s ease; }
.loci-row:hover .loci-chevron { transform: translateX(2px); color: var(--pd-card-fg, var(--dsw-alias-label-primary)); }
.loci-row:hover { background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-2)); }
.loci-id { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; color: var(--pd-card-muted, var(--dsw-alias-label-secondary)); flex: 0 0 auto; }
.loci-main { min-width: 0; flex: 1 1 auto; }
.loci-name { font-size: 14px; font-weight: 500; line-height: 20px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.loci-meta { font-size: 12px; color: var(--pd-card-muted, var(--dsw-alias-label-secondary)); display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin-top: 3px; }
.loci-snippet { font-size: 13px; color: var(--pd-card-muted, var(--dsw-alias-label-secondary)); margin-top: 4px; overflow: hidden; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
.loci-actions { display: flex; gap: 6px; flex: 0 0 auto; align-items: center; }
.loci-pill { font-size: 10px; font-weight: 500; line-height: 16px; border-radius: 999px; padding: 0 8px; border: 1px solid var(--pd-card-border, var(--dsw-alias-border-l2)); color: var(--pd-card-muted, var(--dsw-alias-label-secondary)); white-space: nowrap; }
/* memory_head.status holds exactly two values; styling anything else was styling a value that cannot occur. */
.loci-pill.is-active { color: var(--pd-card-success, var(--dsw-alias-state-success-primary)); border-color: var(--pd-card-success, var(--dsw-alias-state-success-primary)); }
.loci-pill.is-superseded { color: var(--pd-card-muted, var(--dsw-alias-label-secondary)); border-color: var(--pd-card-border, var(--dsw-alias-border-l1)); }
/* Day headers: sticky, quiet, and the only element on the page that is not a row. */
mark.loci-hit { background: var(--pd-card-warn, var(--dsw-alias-state-warn-primary)); color: var(--pd-card-fg, var(--dsw-alias-label-primary));
  border-radius: 2px; padding: 0 1px; }
.loci-suggest { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 7px; }
.loci-suggest-chip { font-size: 10px; padding: 2px 8px; border-radius: 999px; cursor: pointer;
  border: 1px solid var(--pd-card-border, var(--dsw-alias-border-l1)); background: var(--dsw-alias-bg-layer-2);
  color: var(--pd-card-muted, var(--dsw-alias-label-secondary)); }
.loci-suggest-chip:hover { color: var(--pd-card-fg, var(--dsw-alias-label-primary)); border-color: var(--pd-card-border, var(--dsw-alias-border-l2)); }
.loci-search-summary { margin-bottom: 4px; }
.loci-search-group { margin-top: 6px; }
.loci-day-group { margin-bottom: 2px; }
.loci-day { position: sticky; top: 0; z-index: 1; padding: 3px 0 2px;
  font-size: 9.5px; letter-spacing: .06em; text-transform: uppercase;
  color: var(--pd-card-muted, var(--dsw-alias-label-secondary)); background: var(--dsw-alias-bg-base); }
.loci-feed-row { align-items: flex-start; }
.loci-archive-when { flex: 0 0 58px; font-size: 9.5px; line-height: 1.9; color: var(--pd-card-muted, var(--dsw-alias-label-secondary));
  font-variant-numeric: tabular-nums; }
.loci-archive-row:hover { background: var(--dsw-alias-bg-layer-2); border-radius: 6px; }
.loci-archive-evidence { margin: 0 0 8px 58px; padding: 4px 0 4px 2px; font-size: 12px; }
        .loci-archive-confirm { margin: 0 0 8px 58px; padding: 0; justify-content: flex-start; flex-wrap: wrap; }
.loci-archive-evidence .loci-id { display: block; margin-top: 4px; }
.loci-feed-time { flex: 0 0 38px; font-size: 9.5px; line-height: 1.9; color: var(--pd-card-muted, var(--dsw-alias-label-secondary));
  font-variant-numeric: tabular-nums; }
.loci-feed-row:hover { background: var(--dsw-alias-bg-layer-2); border-radius: 6px; }
.loci-legend { display: flex; flex-direction: column; align-items: flex-start; flex-wrap: nowrap; gap: 6px; margin: 0 0 10px; padding: 8px 10px; border: 1px solid var(--pd-card-border, var(--dsw-alias-border-l1)); border-radius: 8px; background: var(--dsw-alias-bg-layer-2); font-size: 12px; color: var(--pd-card-muted, var(--dsw-alias-label-secondary)); }
.loci-legend-item { display: inline-flex; align-items: center; gap: 5px; }
.loci-legend-key { font-weight: 500; color: var(--pd-card-fg, var(--dsw-alias-label-primary)); }
.loci-tag { font-size: 10px; border: 1px solid var(--pd-card-border, var(--dsw-alias-border-l1)); border-radius: 4px; padding: 0 5px; color: var(--pd-card-muted, var(--dsw-alias-label-secondary)); }
/* Classes are the feed's action values, so every tag that can render has a colour. */
.loci-tag.is-added, .loci-tag.is-pinned, .loci-tag.is-active { color: var(--pd-card-success, var(--dsw-alias-state-success-primary)); border-color: var(--pd-card-success, var(--dsw-alias-state-success-primary)); }
.loci-tag.is-revised, .loci-tag.is-unpinned, .loci-tag.is-restored { color: var(--pd-card-accent, var(--dsw-alias-brand-primary)); border-color: var(--pd-card-accent, var(--dsw-alias-brand-primary)); }
.loci-tag.is-deleted, .loci-tag.is-purged { color: var(--pd-card-danger, var(--dsw-alias-state-error-primary)); border-color: var(--pd-card-danger, var(--dsw-alias-state-error-primary)); }
.loci-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; }
.loci-cell { border: 1px solid var(--pd-card-border, var(--dsw-alias-border-l1)); background: var(--dsw-alias-bg-layer-1); border-radius: 8px; padding: 10px 12px; }
.loci-cell b { display: block; font-size: 18px; font-weight: 600; margin-top: 2px; font-variant-numeric: tabular-nums; }
.loci-label { font-size: 11px; color: var(--pd-card-muted, var(--dsw-alias-label-secondary)); }
.loci-pre { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; line-height: 1.5; white-space: pre-wrap; word-break: break-word; background: var(--dsw-alias-bg-layer-1); border: 1px solid var(--pd-card-border, var(--dsw-alias-border-l1)); border-radius: 8px; padding: 10px 12px; margin: 0; }
.loci-section { margin: 20px 0 8px; font-size: 14px; font-weight: 500; color: var(--pd-card-fg, var(--dsw-alias-label-primary)); }
.loci-field { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 9px 0; border-bottom: 1px solid var(--pd-card-border, var(--dsw-alias-border-l1)); }
.loci-field:last-child { border-bottom: 0; }
.loci-field select, .loci-field input[type="number"] { border: 1px solid var(--pd-card-border, var(--dsw-alias-border-l1)); background: var(--dsw-alias-bg-base); color: var(--pd-card-fg, var(--dsw-alias-label-primary)); border-radius: 6px; padding: 4px 8px; font: inherit; }
.loci-error { color: var(--pd-card-danger, var(--dsw-alias-state-error-primary)); font-size: 12px; margin: 6px 0; }
.loci-boundary-ops { margin: 14px 0 4px; padding: 2px 12px 12px; border: 1px solid var(--pd-card-border, var(--dsw-alias-border-l1)); border-radius: 8px; background: var(--dsw-alias-bg-layer-1); }
.loci-boundary-notice { margin: 10px 0 0; }
.loci-quarantine-note { margin: 10px 0 4px; padding: 8px 10px; border: 1px solid var(--pd-card-border, var(--dsw-alias-border-l1)); border-radius: 6px; background: var(--dsw-alias-bg-layer-1); font-size: 12px; line-height: 18px; }
.loci-boundary-ops .loci-section { margin-top: 12px; }
.loci-boundary-form { display: flex; flex-wrap: wrap; gap: 8px 12px; margin: 8px 0; }
.loci-boundary-field { display: flex; flex-direction: column; gap: 4px; flex: 1 1 150px; min-width: 0; font-size: 12px; color: var(--pd-card-muted, var(--dsw-alias-label-secondary)); }
.loci-boundary-field select, .loci-boundary-field textarea, .loci-boundary-field input { box-sizing: border-box; width: 100%; font: inherit; font-size: 13px; line-height: 18px; padding: 4px 6px; border: 1px solid var(--pd-card-border, var(--dsw-alias-border-l1)); border-radius: 6px; background: var(--dsw-alias-bg-base); color: var(--pd-card-fg, var(--dsw-alias-label-primary)); }
.loci-boundary-ops .loci-actions { gap: 8px; flex-wrap: wrap; }
.loci-muted { color: var(--pd-card-muted, var(--dsw-alias-label-secondary)); font-size: 13px; }
.loci-kv { display: grid; grid-template-columns: max-content 1fr; gap: 4px 14px; font-size: 12px; }
.loci-kv dt { color: var(--pd-card-muted, var(--dsw-alias-label-secondary)); }
.loci-kv dd { margin: 0; }
.loci-detail-head { display: flex; align-items: center; gap: 10px; margin-bottom: 8px; }
/* The summary strip: chips on one line, a slim budget bar among them, and nothing that reads like prose. */
.loci-detail-summary { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-bottom: 8px;
  font-size: 10.5px; }
.loci-detail-chip { padding: 1px 6px; border-radius: 999px; border: 1px solid var(--pd-card-border, var(--dsw-alias-border-l1));
  color: var(--pd-card-muted, var(--dsw-alias-label-secondary)); background: var(--dsw-alias-bg-layer-1); }
.loci-detail-chip.is-quiet { border-color: transparent; background: transparent; }
.loci-detail-budget { display: inline-flex; align-items: center; gap: 6px; font-variant-numeric: tabular-nums;
  color: var(--pd-card-muted, var(--dsw-alias-label-secondary)); }
.loci-detail-budget-bar { position: relative; display: inline-block; width: 46px; height: 6px; border-radius: 999px;
  background: var(--pd-card-track, color-mix(in srgb, var(--pd-card-muted, var(--pd-card-muted, var(--dsw-alias-label-secondary))) 18%, transparent)); overflow: hidden; }
.loci-detail-budget-fill { position: absolute; left: 0; top: 0; bottom: 0; border-radius: 999px;
  background: var(--pd-card-success, var(--dsw-alias-state-success-primary)); }
.loci-detail-budget-mark { position: absolute; top: 0; bottom: 0; width: 1px; margin-left: -0.5px;
  background: var(--pd-card-warn, var(--dsw-alias-state-warn-primary)); }
/* The entry's own text reads as a document, not as a dump. */
.loci-entry-body { margin: 0 0 4px; padding: 10px 12px; border-radius: 8px; border: 1px solid var(--pd-card-border, var(--dsw-alias-border-l1));
  background: var(--dsw-alias-bg-layer-1); font-size: 12px; line-height: 1.7; white-space: pre-wrap;
  word-break: break-word; max-height: 46vh; overflow: auto; }
.loci-kv { font-size: 11.5px; row-gap: 5px; }
.loci-kv dd { word-break: break-word; }
.loci-evidence { border-left: 2px solid var(--pd-card-accent, var(--dsw-alias-brand-primary)); padding-left: 10px; color: var(--pd-card-muted, var(--dsw-alias-label-secondary)); font-size: 12px; white-space: pre-wrap; }
`;

    /** Locale binding that never throws on a missing key. */
    function tOf(bind) {
      return (key) => {
        try {
          const value = bind(key);
          return typeof value === 'string' && value.length > 0 ? value : key;
        } catch {
          return key;
        }
      };
    }

    /** Fetch JSON with the session cookie; throws a readable error. */
    async function apiFetch(path, options = {}) {
      const response = await fetch(`${API}${path}`, {
        credentials: 'same-origin',
        headers: options.body === undefined ? {} : { 'content-type': 'application/json' },
        ...options,
      });
      const text = await response.text();
      let payload;
      try {
        payload = text.length === 0 ? {} : JSON.parse(text);
      } catch {
        throw new Error(`HTTP ${response.status}: ${text.slice(0, 160)}`);
      }
      if (!response.ok) throw new Error(payload?.error ?? `HTTP ${response.status}`);
      return payload;
    }

    /** Subscribe to one GET endpoint with an optional poll interval. */
    function useJson(path, options = {}) {
      const { intervalMs, enabled = true } = options;
      const [state, setState] = useState({ loading: true, data: undefined, error: undefined });
      const [nonce, setNonce] = useState(0);
      const reload = useCallback(() => setNonce((value) => value + 1), []);
      useEffect(() => {
        if (path === undefined || enabled !== true) return undefined;
        const controller = new AbortController();
        setState((previous) => ({ ...previous, loading: true }));
        apiFetch(path, { signal: controller.signal })
          .then((data) => setState({ loading: false, data, error: undefined }))
          .catch((error) => {
            if (controller.signal.aborted) return;
            setState({ loading: false, data: undefined, error: String(error?.message ?? error) });
          });
        return () => controller.abort();
      }, [path, nonce, enabled]);
      useEffect(() => {
        if (intervalMs === undefined || enabled !== true) return undefined;
        // No point polling a window nobody is looking at. It is not only about the fetch: a state update behind a hidden window
        // still schedules a render, and a render of this card is layout plus a blurred axis, which is the expensive half.
        const tick = () => {
          if (typeof document !== 'undefined' && document.hidden) return;
          reload();
        };
        const timer = setInterval(tick, intervalMs);
        // Coming back from hidden: refresh once instead of waiting up to a full interval for stale numbers.
        const onVisible = () => {
          if (typeof document === 'undefined' || document.hidden) return;
          reload();
        };
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible);
        return () => {
          clearInterval(timer);
          if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible);
        };
      }, [intervalMs, reload, enabled]);
      return { ...state, reload };
    }

    const fmtDate = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 10) : '—');

    /**
     * Render one detail-field value.
     *
     * The detail view lists **every** field the API returns rather than a hand-written subset, because a hand-written subset is a
     * promise to update it every time the store grows a column — and the last three bugs on this panel were all fields that had
     * drifted out of sync. Objects and arrays are shown as JSON, which is ugly and never wrong.
     */
    const fmtDetailValue = (value, key) => {
      // Timestamps: a millisecond count is a number, not an answer. Keys that end in At/From/To are times by construction.
      if (typeof value === 'number' && /At$|From$|To$/.test(String(key ?? '')) && value > 1e12) return fmtDate(value);
      if (Array.isArray(value)) {
        if (value.length === 0) return '—';
        if (value.every((item) => item === null || typeof item !== 'object')) return value.join(', ');
        if (value.every((item) => item !== null && typeof item === 'object')) {
          // A list of records: say how many and show the label most of them share, rather than the raw shape.
          const first = value[0];
          const label = first.title ?? first.name ?? first.id ?? Object.keys(first)[0];
          return value.length === 1 ? String(label) : `${value.length} × ${String(label)}`;
        }
        return JSON.stringify(value);
      }
      if (value !== null && typeof value === 'object') {
        const pairs = Object.entries(value)
          .filter(([, item]) => item !== null && item !== undefined && item !== '')
          .map(([name, item]) => `${name}: ${typeof item === 'object' ? JSON.stringify(item) : String(item)}`);
        return pairs.length === 0 ? '—' : pairs.join(' · ');
      }
      if (typeof value === 'boolean') return value ? 'true' : 'false';
      return String(value);
    };
    const fmtBytes = (n) => `${Math.round(Number(n) || 0)} B`;

    /**
     * Turn the few things currently understood into one paragraph.
     *
     * The card is a page of notes, so this reads as prose rather than a list: one
     * clause per entry, joined with 。or ， and cut when it stops fitting. Consensus
     * items lead with the agreement verb and a fact leads with its own subject, because "we
     * agreed" and "it happens to be true" are different kinds of knowing.
     */
    function proseOf(notes, t) {
      const clauses = [];
      for (const note of notes) {
        const title = String(note.title ?? '').trim().replace(/[。.]$/, '');
        if (title.length === 0) continue;
        const gist = typeof note.gist === 'string' && note.gist !== title ? note.gist : null;
        const body = gist === null ? title : `${title}，${gist}`;
        if (note.class === 'boundary') clauses.push(`${t('prose.agreed')}${body}`);
        else if (note.class === 'procedure') clauses.push(`${t('prose.lesson')}${body}`);
        else clauses.push(body);
        // The card is narrow; three clauses already fill it. A fourth only shows
        // up when the first ones are unusually short.
        if (clauses.join('；').length > 90) break;
      }
      return `${clauses.join('；')}。`;
    }

    /** `2026-11-13 21:11`, matching the note style of the other sidebars. */
    function stampOf(ms) {
      if (!Number.isFinite(ms)) return '';
      const date = new Date(ms);
      const pad = (value) => String(value).padStart(2, '0');
      return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
    }


    /**
     * How long ago something was understood, in words rather than numbers.
     *
     * "yesterday" and "just now" are the whole point of the card: they are what makes a
     * reader believe the memory is alive. A bare timestamp makes them do the
     * arithmetic instead.
     */
        /**
     * The calendar day a timestamp belongs to, in the reader's own time zone.
     *
     * The feed was a flat list, so "what happened today" and "what happened last week" looked the same and the only way to tell was the
     * relative time on every row. A day header answers it once per group, which is how a log is read.
     */
        /**
     * The query's terms, marked inside a string.
     *
     * A search result that does not show *where* it matched makes the reader hunt for the reason it is on screen. The split is
     * case-insensitive and literal — the store's own matching is not regex, so highlighting must not be either.
     */
    function highlightTerms(text, terms) {
      const value = String(text ?? '');
      const usable = (terms ?? []).filter((term) => term.length > 0);
      if (usable.length === 0) return value;
      // 8.6.265 (round 320): the replacement string had been mangled to a stray `\function dayKeyOf(ts) {`, so a
      // term holding a regex metacharacter (node.js, $pid, a(b) escaped into a regex that matched nothing and the
      // query's marks silently vanished. The matched character is put back with one backslash, as intended.
      const escaped = usable.map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
      const pattern = new RegExp(`(${escaped.join('|')})`, 'ig');
      const parts = value.split(pattern);
      return parts.map((part, index) =>
        index % 2 === 1 ? h('mark', { key: `hit-${index}`, className: 'loci-hit' }, part) : part,
      );
    }

    /**
     * The star drawn for one memory on the axis.
     *
     * The panel's stars were always a thin four-point sparkle (a `clip-path` polygon), and the SVG rewrite turned them into solid discs —
     * which read as bullets on a timeline rather than as lights in a space. The shape lives here as a path so it stays vector at any
     * scale; variants exist because choosing a mark is a visual judgement, not a code one.
     *
     * `STAR_STYLE` selects one: `sparkle` (the original), `star5`, `flare` (dot plus rays), `diamond` (wider waist).
     */
    /**
     * Which mark a memory gets.
     *
     * The four shapes are not interchangeable decoration; each one answers a different question at a glance:
     *
     * | shape | means | why that shape |
     * |---|---|---|
     * | diamond | `boundary` | a hard edge: something that must not happen has corners |
     * | sparkle | `episode` | an event: one point of light |
     * | star5 | `procedure` | a skill to aim with: the star on a badge |
     * | flare | a **cluster** (two or more memories at one spot) | a brighter light: the rays say "several here" |
     *
     * Colour still carries standing (green) versus topical (blue), and size carries how many memories a cluster stands for. When a cluster
     * mixes classes there is no single class shape, which is another reason the cluster mark is its own shape rather than one member's.
     */
    const SHAPE_BY_CLASS = { boundary: 'diamond', episode: 'sparkle', procedure: 'star5' };

    /** A normalised path (unit radius) scaled to `r`, for one of the four styles. */
    function starPath(r, style = 'sparkle', degree = 1) {
      // `degree` stretches only the outer points, so the rays lengthen while the centre stays put — a brighter light, not a bigger one.
      const outer = (x, y) => Math.hypot(x, y) > 0.66;
      const scale = (points) =>
        points
          .map(([x, y]) => {
            const k = outer(x, y) ? degree : 1;
            return `${(x * r * k).toFixed(2)},${(y * r * k).toFixed(2)}`;
          })
          .join(' ');
      const polygon = (points) => {
        const scaled = scale(points);
        return `M ${scaled.replace(/ /g, ' L ')} Z`;
      };
      // Points are [x, y] with the centre at 0,0 and the outer radius 1.
      const sparkle = [
        [0, -1], [0.075, -0.16], [1, 0], [0.075, 0.16],
        [0, 1], [-0.075, 0.16], [-1, 0], [-0.075, -0.16],
      ];
      const star5 = [];
      for (let index = 0; index < 10; index += 1) {
        const radius = index % 2 === 0 ? 1 : 0.45;
        const angle = -Math.PI / 2 + (index * Math.PI) / 5;
        star5.push([Math.cos(angle) * radius, Math.sin(angle) * radius]);
      }
      const diamond = [
        [0, -1], [0.3, -0.3], [1, 0], [0.3, 0.3],
        [0, 1], [-0.3, 0.3], [-1, 0], [-0.3, -0.3],
      ];
      if (style === 'star5') return polygon(star5);
      if (style === 'diamond') return polygon(diamond);
      if (style === 'flare') {
        // A dot with four tapering rays: reads as a distant light, and keeps a solid centre at small sizes.
        const rays = [
          [0, -1], [0.16, -0.2], [0.16, -0.16], [1, 0], [0.16, 0.16], [0.16, 0.2],
          [0, 1], [-0.16, 0.2], [-0.16, 0.16], [-1, 0], [-0.16, -0.16], [-0.16, -0.2],
        ];
        return `${polygon(rays)} ${polygon([[0, -0.34], [0.34, 0], [0, 0.34], [-0.34, 0]])}`;
      }
      return polygon(sparkle);
    }

    /**
     * Wrap a node label for the board.
     *
     * CJK has no spaces, so the text is measured by display width: a CJK glyph counts as 2 and a Latin one as 1, and the line breaks when
     * the next word (or glyph run) would exceed `maxWidth`. The last line ellipsises instead of overflowing sideways into its neighbours.
     */
    function wrapLabel(text, maxWidth = 20, maxLines = 2) {
      const value = String(text ?? '');
      if (value.length === 0) return [''];
      const widthOf = (glyph) => (/[\u3000-\u9fff\uff00-\uffef]/.test(glyph) ? 2 : 1);
      const lines = [];
      let current = '';
      let used = 0;
      for (const word of value.split(/(\s+)/)) {
        const wordWidth = [...word].reduce((sum, glyph) => sum + widthOf(glyph), 0);
        if (used > 0 && used + wordWidth > maxWidth) {
          lines.push(current);
          current = '';
          used = 0;
          if (lines.length === maxLines) break;
        }
        for (const glyph of word) {
          const glyphWidth = widthOf(glyph);
          if (used + glyphWidth > maxWidth && current.length > 0) {
            lines.push(current);
            current = '';
            used = 0;
            if (lines.length === maxLines) break;
          }
          current += glyph;
          used += glyphWidth;
        }
        if (lines.length === maxLines) break;
      }
      if (lines.length < maxLines && current.length > 0) lines.push(current);
      if (lines.length === maxLines) {
        const last = lines[maxLines - 1];
        const joined = lines.join('');
        if (joined.length < value.length) lines[maxLines - 1] = `${last.slice(0, Math.max(1, last.length - 1))}…`;
      }
      return lines;
    }

    function dayKeyOf(ts) {
      const date = new Date(ts);
      return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
    }

    /** "Today" / "Yesterday" / a date, because the first two are the ones a reader actually uses. */
    function dayLabelOf(ts, t) {
      const same = (offset) => {
        const probe = new Date();
        probe.setDate(probe.getDate() - offset);
        return dayKeyOf(probe.getTime()) === dayKeyOf(ts);
      };
      if (same(0)) return t('panel.today');
      if (same(1)) return t('panel.yesterday');
      const date = new Date(ts);
      return `${date.getMonth() + 1}/${date.getDate()}`;
    }

    function fmtSince(ms, t, now = Date.now()) {
      if (!Number.isFinite(ms)) return '';
      const delta = Math.max(0, now - ms);
      const minute = 60_000;
      if (delta < minute) return t('since.now');
      if (delta < 60 * minute) return t('since.minutes').replace('{n}', String(Math.floor(delta / minute)));
      if (delta < 24 * 60 * minute) return t('since.hours').replace('{n}', String(Math.floor(delta / (60 * minute))));
      if (delta < 48 * 60 * minute) return t('since.yesterday');
      if (delta < 30 * 24 * 60 * minute) {
        return t('since.days').replace('{n}', String(Math.floor(delta / (24 * 60 * minute))));
      }
      return new Date(ms).toISOString().slice(0, 10);
    }

    const ACTION_KEY = (action) => `action.${action}`;

    function StatusPill({ status, t }) {
      return h('span', { className: `loci-pill is-${status}` }, status);
    }

    function ErrorLine({ error, t }) {
      if (error === undefined) return null;
      return h('div', { className: 'loci-error' }, `${t('panel.error')}: ${error}`);
    }

    function Tabs({ value, onChange, tabs }) {
      return h(
        'div',
        { className: 'loci-tabs', role: 'tablist' },
        tabs.map((tab) =>
          h(
            'button',
            {
              key: tab.id,
              type: 'button',
              role: 'tab',
              'aria-selected': value === tab.id,
              className: `loci-tab${value === tab.id ? ' is-active' : ''}`,
              onClick: () => onChange(tab.id),
            },
            tab.label,
          ),
        ),
      );
    }

    /** The small version line shared by the card and the panel footer. */
    function VersionLabel({ t, update, onCheck, checking, stateOnly = false }) {
      // A chip, not a sentence. The old label said "update check is off" inline, which
      // is why the card header read like body copy; the state now lives in the tooltip.
      const version = update?.version;
      const hasUpdate = update?.updateAvailable === true;
      const note = checking
        ? t('card.checking')
        : update === undefined || update === null
          ? t('card.unknown')
          : hasUpdate
            ? t('card.updateTo')
            : update.status === 'disabled'
              ? t('card.checkOff')
              : t('card.upToDate');
      return h(
        'button',
        {
          type: 'button',
          className: 'loci-card-ver',
          title: note,
          'aria-label': note,
          disabled: checking,
          onClick: (event) => {
            event.stopPropagation();
            onCheck?.();
          },
        },
        stateOnly
            ? t(hasUpdate ? 'card.updateTo' : 'card.upToDate')
            : version
              ? `v${version}`
              : t('card.unpublished'),
        hasUpdate ? h('span', { className: 'loci-card-dot is-error', 'aria-hidden': true }) : null,
      );
    }

    // ------------------------------------------------------------ sidebar card


    /**
     * The side-switch glyph, shown in place of the brand mark while the card is hovered.
     *
     * Same construction the two sibling cards use: a frame, a divider, and a band on the destination side. A static brand mark
     * reads as decoration and nobody clicks it; this reads as "click and I move".
     */
    function SwitchMark({ target }) {
      const toRight = target !== 'left';
      const divider = toRight ? 15.4 : 8.6;
      const bandX = toRight ? 17.1 : 3.9;
      return h(
        'svg',
        {
          width: 13,
          height: 13,
          viewBox: '0 0 24 24',
          fill: 'none',
          'aria-hidden': true,
          'data-loci-mark': 'switch',
          style: { display: 'block' },
        },
        h('rect', {
          x: 2.6,
          y: 4.4,
          width: 18.8,
          height: 15.2,
          rx: 3,
          stroke: 'currentColor',
          strokeWidth: 1.5,
        }),
        h('path', {
          d: `M${divider} 4.4V19.6`,
          stroke: 'currentColor',
          strokeWidth: 1.5,
          strokeLinecap: 'round',
        }),
        h('rect', { x: bandX, y: 9.4, width: 2.9, height: 5.2, rx: 1.45, fill: 'currentColor' }),
      );
    }

    // The hint stays dismissed for the card version it was dismissed on; a new version may show it once again.
    const DOCK_HINT_STORE_KEY = 'dsh-loci.dockHint.dismissed';
    function readDismissedHintVersion() {
      try {
        return typeof localStorage !== 'undefined' && typeof localStorage.getItem === 'function' ? localStorage.getItem(DOCK_HINT_STORE_KEY) : null;
      } catch {
        return null; // storage blocked: the dismissal only lasts for this mount
      }
    }
    function rememberDismissedHint(version) {
      try {
        if (typeof localStorage !== 'undefined' && typeof localStorage.setItem === 'function' && typeof version === 'string' && version.length > 0) {
          localStorage.setItem(DOCK_HINT_STORE_KEY, version);
        }
      } catch {
        /* storage blocked: the dismissal only lasts for this mount */
      }
    }

    function MemoryBody(props) {
      const t = props?.t ?? ((key) => key);
      const wide = props?.wide !== false;
      const open = props?.openPanel;
      // Which surface this card is drawn on. The dock can move a card between the sidebar and the band beside the
      // conversation, so the frame cannot assume it is always the left one.
      const placement = props?.placement === 'right' ? 'right' : 'left';
      // `bare` means an enclosing component already drew the frame and the top bar; this then renders the inner content only.y must not draw its own.
      const shell = props?.chrome === 'bare';
      // A compact readout, not a note: the counts are the reason a person looks at this
      // strip at all. The earlier version showed one prose sentence and no numbers, which
      // read as bare text inside the sidebar rather than as a card — and the audit's own
      // "no dashboard" objection was about refusing to interrupt, not about hiding data.
      const sessionId = useUiSessionId();
      // Round 43 (E147 observation): a write could take up to 30s to appear on the card. Poll every 10s while the
      // window is visible (useJson skips hidden tabs and reloads on visibilitychange); hidden work stays zero.
      const stats = useJson(`/stats${sessionQuery(sessionId, '?')}`, { intervalMs: 10_000 });
      const knowledge = useJson(`/knowledge?limit=1${sessionQuery(sessionId, '&')}`, { intervalMs: 10_000 });
      const config = useJson('/config');
      const update = useJson('/update');
      const [checking, setChecking] = useState(false);
      const [fresh, setFresh] = useState(undefined);
      // Companion discovery: `discover` is true only while dsh-panel-dock is genuinely
      // absent (not while it is merely mid-reload without holding this card).
      const discover = props?.discover === true;
      const [dockDialog, setDockDialog] = useState(false);
      // Dismissed for this mount (no storage), or for good on this card version (localStorage holds that version).
      const [hintClosed, setHintClosed] = useState(false);
      const dismissedHintVersion = readDismissedHintVersion();

      const check = useCallback(async () => {
        setChecking(true);
        try {
          const answer = await apiFetch('/update?refresh=1');
          setFresh(answer);
        } catch {
          setFresh({ version: undefined, status: 'unavailable', updateAvailable: false });
        } finally {
          setChecking(false);
        }
      }, []);

      const data = stats.data;
      const byStatus = data?.byStatus ?? {};
      // Live means: readable by this conversation right now. It replaces three counters that all measured this, under three
      // names, one of which (verified) no longer exists as a status value at all.
      // 8.6.204 (round 257): byStatus.active includes archived and withheld heads (archiving keeps status 'active' and
      // quarantine is a flag), so the card counted archived/withheld entries as live and showed a withheld entry twice.
      // The host now reports `live` / `liveByKind` over the live/injectable predicate; old payloads fall back to byStatus.
      const active = Number(data?.live ?? byStatus.active ?? data?.heads ?? 0);
      const byKind = data?.byKind ?? {};
      const classes = Object.keys(data?.liveByKind ?? byKind).length;
      // The gate's own count. This is the one number here that a person may need to act on, because a withheld entry is
      // invisible to the model but visible in the panel.
      const withheld = Number(data?.withheld ?? 0);
      const usage = Array.isArray(data?.usage) ? data.usage : [];
      const opened = usage.reduce((total, row) => total + Number(row.reads ?? 0), 0);
      // What the agent most recently used — injected into a prompt or read in full — with the most recent first. Numbers
      // answer "how much";
      // this answers "what".
      const top = knowledge.data?.items?.[0];
      const latest = typeof top?.title === 'string' && top.title.length > 0 ? top.title : null;

      if (!wide) {
        return h(
          'button',
          {
            type: 'button',
            className: 'loci-card-root is-rail',
            title: t('card.open'),
            'aria-label': t('card.open'),
            onClick: () => open?.(),
          },
          h('style', null, CSS),
          h(LociMark, { size: 14 }),
        );
      }

      // Resolved once, so the header line and the miniature below cannot describe different entries.
      const latestEntry = (data?.mu?.entries ?? []).find((entry) => entry.id === top?.id);
      // Age, from the store's own birth stamp — not `p`, which a recall rewinds. `null` means "not recorded /
      // never used"; Number(null) is 0, so a null check must come before Number.isFinite or the card invents
      // "0.0μ" / "woken 0μ" for a value that does not exist.
      const latestAge =
        latestEntry !== undefined && latestEntry.age !== null && latestEntry.age !== undefined && Number.isFinite(Number(latestEntry.age))
          ? Number(latestEntry.age)
          : null;
      // Where this memory is on its way: the region is the model's own name for it, and it answers "how close is this to being
      // compressed" without a second picture.
      const latestRegion = latestEntry?.region ?? null;
      // μ since the entry was last used — injected into a prompt or read in full — or null when it never was. This is stamped
      // separately from the axis anchor precisely so it cannot be confused with the age of a freshly written entry.
      const latestWoken =
        latestEntry !== undefined && latestEntry.sinceActive !== null && latestEntry.sinceActive !== undefined && Number.isFinite(Number(latestEntry.sinceActive))
          ? Math.round(Number(latestEntry.sinceActive))
          : null;
      // The latest memory's size and allowance, for the card's bar: bytes against the hard line, with the suggestion marked.
      const latestBytes = latestEntry !== undefined && Number.isFinite(Number(latestEntry.bytes)) ? Number(latestEntry.bytes) : null;
      const latestBudget = latestEntry?.budget ?? null;
      const latestUsageRow = usage.find((row) => row.id === top?.id);
      // The entry itself carries the counters (`mu.entries`), and they are not subject to the usage report's scope/limit: trusting only
      // the report hid the latest entry's numbers whenever it fell outside the page. The report stays as the fallback.
      const latestUsed =
        latestEntry !== undefined && Number.isFinite(Number(latestEntry.reads))
          ? Number(latestEntry.reads)
          : latestUsageRow === undefined
            ? null
            : Number(latestUsageRow.reads ?? 0);
      const latestHit =
        latestEntry !== undefined && Number.isFinite(Number(latestEntry.hit))
          ? Number(latestEntry.hit)
          : latestUsageRow === undefined
            ? null
            : Number(latestUsageRow.hit ?? 0);

      const dotClass = stats.error !== undefined ? 'is-error' : withheld > 0 ? 'is-warn' : '';
      const stamp = data === undefined ? '' : stampOf(data.generatedAt ?? Date.now());
      // The card's own version as the Host reports it: the update endpoint first, the stats stamp as a backstop.
      const cardVersion =
        typeof update.data?.version === 'string'
          ? update.data.version
          : typeof data?.pluginVersion === 'string'
            ? data.pluginVersion
            : null;
      // Dismissed on this version → hidden; a different (newer) version shows it once again. Unknown version: shown until closed.
      const dockHintVisible = discover && !hintClosed && (cardVersion === null || dismissedHintVersion !== cardVersion);

      return h(
        'div',
        {
          // Under the dock shell this element is an inner container: DockedCard owns the outer one, its frame and its props.
          // Drawing a second frame here is what produced double borders and a doubled shadow.
          className: shell ? 'loci-card-body' : 'loci-card-root',
          ...(shell
            ? {}
            : {
                role: 'button',
                tabIndex: 0,
                onClick: () => open?.(),
                onKeyDown: (event) => {
                  if (event.key === 'Enter' || event.key === ' ') open?.();
                },
              }),
        },
        shell ? null : h('style', null, CSS),
        shell
          ? null
          : h(
          'div',
          { className: 'loci-card-head' },
          discover
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'loci-card-mark is-action',
                  title: t('card.dockLogoTitle'),
                  'aria-label': t('card.dockLogoTitle'),
                  onClick: (event) => {
                    event.stopPropagation();
                    setDockDialog(true);
                  },
                  onKeyDown: (event) => event.stopPropagation(),
                },
                h(LociMark, { size: 14 }),
              )
            : h('span', { className: 'loci-card-mark', 'aria-hidden': true }, h(LociMark, { size: 14 })),
          h('span', { className: 'loci-card-title' }, t('card.title')),
          h(VersionLabel, { t, update: fresh ?? update.data, onCheck: check, checking }),
        // Only when there is something to say: amber for pending or disputed, red for an error. The
        // "all clear" state used the brand accent, which in a dark-accent theme is a coloured dot
        // indistinguishable from decoration — a signal that is always on is not a signal.
        dotClass === '' ? null : h('span', { className: `loci-card-dot ${dotClass}`, 'aria-hidden': true }),
          h('span', { className: 'loci-card-meta' }, stamp ? `${t('card.updated')} ${stamp}` : ''),
        ),
        stats.error !== undefined
          ? h('div', { className: 'loci-card-empty' }, stats.error)
          : data === undefined
            ? h('div', { className: 'loci-card-empty' }, t('panel.loading'))
            : active === 0
              ? h(
                  'div',
                  null,
                  h(
                    'div',
                    { className: 'loci-card-empty-row' },
                    h('span', { className: 'loci-card-empty' }, t('card.empty')),
                  ),
                  h('div', { className: 'loci-card-hint' }, t('card.emptyHint')),
                )
              : null,
        // Only when a prompt has actually been assembled since the store was last reset: an empty gauge
        // labelled `0 / 3584 B` reads as a measurement when it is really an absence of one.
        //
        // **The gauge lives on the same line as the memory it describes.** It used to sit on a row of its own,
        // which spent a whole line on a two-word label and a bar; beside `Latest` it costs nothing and puts
        // "what is in the prompt" next to "what the prompt is worth". When there is no latest memory it shares
        // the "nothing saved yet" line instead, so it never appears alone.
        data !== undefined && latest !== null
          ? h(
              'div',
              { className: 'loci-card-known' },
              h('span', { className: 'loci-card-known-tag' }, t('card.latest')),
              // What kind of memory this is. The chip used to read `applies` — always versus topical — which v17
              // dropped along with the injector that needed it. `pinned` is the standing signal that survived: it is a
              // person saying "keep this one where I can see it", which is the thing this line is trying to convey.
              top?.pinned === true
                ? h('span', { className: 'loci-card-chip is-standing' }, t('card.pinned'))
                : null,
              top?.class ? h('span', { className: 'loci-card-chip is-quiet' }, top.class) : null,
              latestRegion === null
                ? null
                : h('span', { className: 'loci-card-chip is-quiet' }, t(REGION_LABEL[latestRegion] ?? latestRegion)),
              // How far this memory has travelled, pushed to the far end of the same line. The raw position is in the
              // tooltip: the number on screen answers "how recent", which is the question the line is already asking.
              // Its age in μ: how much of the memory space has passed since it was written. The position is already drawn below, and a
              // recall moves the position without making the entry younger, so position would be the wrong number here.

              // How much room this memory has used: the fill is bytes against the hard line, and the gold mark is where the suggestion
              // sits. No numbers — the card is a glance, and the exact pair is one hover away.
              latestBudget === null || Number(latestBudget?.hard) <= 0 || latestBytes === null
                ? null
                : h(
                    'span',
                    {
                      className: 'loci-card-budget-wrap',
                      title: t('card.budgetTip')
                        .replace('{bytes}', String(latestBytes))
                        .replace('{allowed}', String(latestBudget.suggested))
                        .replace('{hard}', String(latestBudget.hard)),
                    },
                    // The size itself is written; the two allowances live in the bar and in the tooltip, because three numbers on a
                    // two-word line is a table, not a glance.
                    h('span', { className: 'loci-card-budget-bytes' }, fmtBytes(latestBytes)),
                    h(
                      'span',
                      { className: 'loci-card-budget' },
                      h('span', {
                        className: 'loci-card-budget-fill',
                        style: budgetFillStyle(latestBytes, latestBudget.suggested, latestBudget.hard),
                      }),
                      h('span', {
                        className: 'loci-card-budget-mark',
                        style: { left: `${Math.min(100, (latestBudget.suggested / latestBudget.hard) * 100).toFixed(1)}%` },
                      }),
                    ),
                  ),
              h('span', { className: 'loci-card-known-text' }, latest),
            )
          : null,
        // The miniature shows **one** entry — the latest, the same memory named above — not the whole store.
        // Drawing all 45 in a 12-pixel strip produced a smear that said nothing and competed with the text; a
        // single symbol on a track says where that one memory sits, which is the only question this strip can
        // answer. It uses the same lifecycle symbols as the full axis so it reads as the same picture.
        (() => {
          if (latestEntry === undefined) return null;
          return memoryAxis({
            entries: [latestEntry],
            entranceDepth: data.mu.parameters?.entranceDepth,
            compact: true,
            // The card is a glance: the mark has to be findable without hovering.
            starScale: 2.2,
            t,
          });
        })(),
        // All the counts in one line, because they answer one question between them: what is in this
        // store, and is it being used. They used to sit in a three-column grid at the top *and* a
        // footer at the bottom, which spent a row on each.
        //
        // `disputed` appears only when it is non-zero: it is an alarm, not a statistic, and a
        // permanent zero trains the eye to skip the line. The old `dead` count is gone — it was
        // derived (injected but never opened), and while nothing is ever opened it is simply the
        // number of injected entries, i.e. the same fact twice.
        // All the counts in one line, because they answer one question between them: what is in this store, and is any of it
        // being used. `withheld` appears only when it is non-zero — it is an alarm, not a statistic, and a permanent zero
        // trains the eye to skip the line.
        data !== undefined && (active > 0 || withheld > 0)
          ? (() => {
              const items = [
                { value: active, label: t('card.active'), tip: t('card.activeTip'), tone: '' },
                { value: classes, label: t('card.classes'), tip: t('card.classesTip'), tone: '' },
                ...(withheld > 0
                  ? [{ value: withheld, label: t('card.withheld'), tip: t('card.withheldTip'), tone: 'is-warn' }]
                  : []),
                ...(opened > 0 ? [{ value: opened, label: t('card.opened'), tip: t('card.openedTip'), tone: '' }] : []),
              ];
              return h(
                'div',
                { className: 'loci-card-stats' },
                ...items.flatMap((item, index) => [
                  index > 0 ? h('span', { className: 'loci-card-sep', 'aria-hidden': true }, '·') : null,
                  h('span', { className: item.tone, title: item.tip }, h('b', null, String(item.value)), ` ${item.label}`),
                ]),
                // The newest memory's own two facts, on the same line as the store's counts: they are all small numbers that
                // answer "how much is here, and is it being used". `woken` is μ since the entry was last used, `used` is how many times
                // the full text was actually opened.
                latestWoken === null && latestUsed === null ? null : h('span', { className: 'loci-card-sep', 'aria-hidden': true }, '·'),
                latestWoken === null
                  ? null
                  : h('span', { title: t('card.wokenTip') }, t('card.woken').replace('{n}', String(latestWoken))),
                latestWoken !== null && latestUsed !== null
                  ? h('span', { className: 'loci-card-sep', 'aria-hidden': true }, '·')
                  : null,
                latestUsed === null
                  ? null
                  : h('span', { title: t('card.usedTip') }, t('card.used').replace('{n}', String(latestUsed))),
                latestHit === null || latestHit === 0
                  ? null
                  : h('span', { className: 'loci-card-sep', 'aria-hidden': true }, '·'),
                latestHit === null || latestHit === 0
                  ? null
                  : h('span', { title: t('card.hitTip') }, t('card.hit').replace('{n}', String(latestHit))),
                h('span', { className: 'loci-card-foot-grow' }),
                // The age sits with the other two numbers about the same entry, at the end of the line, and without the word "old":
                // the unit is the label.
                latestAge === null
                  ? null
                  : h('span', { className: 'loci-card-age', title: t('card.ageHint') }, t('card.age').replace('{n}', Number(latestAge).toFixed(1))),

              );
            })()
          : null,
        withheld > 0
          ? h(
              'button',
              {
                type: 'button',
                className: 'loci-card-hint loci-card-hint-action',
                title: t('card.withheldHint').replace('{n}', String(withheld)),
                onClick: (event) => {
                  event.stopPropagation();
                  requestedTab = 'stats';
                  open?.();
                },
              },
              `${t('card.withheld')} ${withheld} →`,
            )
          : null,
        discover && dockHintVisible
          ? h(
              'div',
              { className: 'loci-card-dock-row' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'loci-card-dock-hint',
                  title: t('card.dockTitle'),
                  onClick: (event) => {
                    event.stopPropagation();
                    setDockDialog(true);
                  },
                },
                t('card.dockHint'),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'loci-card-dock-close',
                  title: t('card.dockDismiss'),
                  'aria-label': t('card.dockDismiss'),
                  onClick: (event) => {
                    event.stopPropagation();
                    setHintClosed(true);
                    rememberDismissedHint(cardVersion);
                  },
                },
                '×',
              ),
            )
          : null,
        dockDialog ? h(DockInstallDialog, { t, onClose: () => setDockDialog(false) }) : null,
      );
    }

    /**
     * The install dialog behind the fallback card's hint line.
     *
     * Nothing is installed until the person presses the primary button, and the button
     * only calls the Host route that pins dsh-panel-dock to an exact release. Without a
     * plugin manager the route answers 409 and this shows the manual path instead.
     */
    function DockInstallDialog(props) {
      const t = props?.t ?? ((key) => key);
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState(undefined);
      const [done, setDone] = useState(false);
      useEffect(() => {
        const hasEvents = typeof window !== 'undefined' && typeof window.addEventListener === 'function';
        if (!hasEvents) return undefined;
        const onKey = (event) => {
          if (event.key === 'Escape' && !busy) props?.onClose?.();
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
      }, [busy]);
      const install = async () => {
        if (busy || done) return;
        setBusy(true);
        setError(undefined);
        try {
          const response = await fetch(`${API}/install-panel-dock`, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({}),
          });
          const body = await response.json().catch(() => ({}));
          if (!response.ok || body.ok === false) throw new Error(body.message ?? body.error ?? `HTTP ${response.status}`);
          setDone(true);
        } catch (failure) {
          setError(String(failure?.message ?? failure));
        } finally {
          setBusy(false);
        }
      };
      return h(
        'div',
        {
          className: 'loci-dock-backdrop',
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': t('card.dockTitle'),
          // The dialog is rendered inside the card root (`loci-card-root`), which is itself a button that opens the
          // Memory panel. Without stopping propagation here, closing the dialog ("Not now"), pressing the primary
          // button or clicking the backdrop also opened the Memory panel underneath — seen on the rc.4 desktop
          // fallback. Stop every click; only a blank-backdrop click closes.
          onClick: (event) => {
            event.stopPropagation();
            if (event.target === event.currentTarget && !busy) props?.onClose?.();
          },
          // Keep Enter/Space inside the dialog from reaching the card root's key handler. Escape still bubbles to the
          // window-level listener above, which closes the dialog.
          onKeyDown: (event) => {
            if (event.key !== 'Escape') event.stopPropagation();
          },
        },
        h(
          'div',
          { className: 'loci-dock-dialog' },
          h('div', { className: 'loci-dock-title' }, t('card.dockTitle')),
          h('div', { className: 'loci-dock-text' }, t('card.dockBody')),
          h('div', { className: 'loci-dock-quote' }, t('card.dockStrong')),
          done ? h('div', { className: 'loci-dock-ok' }, t('card.dockInstalled')) : null,
          error !== undefined ? h('div', { className: 'loci-dock-error' }, `${t('card.dockFailed')}: ${error}`) : null,
          h('div', { className: 'loci-dock-manual' }, t('card.dockManual')),
          h(
            'div',
            { className: 'loci-dock-actions' },
            h(
              'a',
              { className: 'loci-dock-link', href: 'https://github.com/Awenforever/dsh-panel-dock#readme', target: '_blank', rel: 'noreferrer' },
              t('card.dockReadme'),
            ),
            h(
              'button',
              { type: 'button', className: 'loci-dock-btn', disabled: busy || done, onClick: () => props?.onClose?.() },
              t('card.dockCancel'),
            ),
            h(
              'button',
              { type: 'button', className: 'loci-dock-btn is-primary', disabled: busy || done, onClick: install },
              busy ? t('card.dockInstalling') : t('card.dockInstall'),
            ),
          ),
        ),
      );
    }
    /**
     * The shared fallback stack — what draws when dsh-panel-dock is not installed at all.
     *
     * Without the dock every sidebar card was a direct flex item of the footer's `flex-direction: row` action row, so two
     * or more cards squeezed each other (measured on rc.2: a 264px card beside a 20px sliver of the next). The three card
     * plugins agreed on one vertical container, `[data-dsh-card-stack="sidebar-footer-stack"]`, in the left sidebar above
     * the user footer: whoever arrives first creates it, later ones find it and append. Attribute, inline container style,
     * anchor and insertion position follow dsh-ustc-quota 3.25.x so either plugin can be the first one.
     */
    const CARD_STACK_SELECTOR = '[data-dsh-card-stack]';
    const SIDEBAR_FOOTER_SLOT = '[data-slot="sidebar.footer.action"]';
    const DOCK_ELEMENT_SELECTOR = '[data-dsh-panel-dock]';
    let cardPortal; // undefined = not looked up yet; null = this shell has no react-dom portal; function = usable
    function cardStackHost() {
      if (typeof document === 'undefined') return null;
      try {
        const existing = typeof document.querySelector === 'function' ? document.querySelector(CARD_STACK_SELECTOR) : null;
        if (existing) return existing;
        // Same anchor as dsh-ustc-quota: climb from the footer-action slot to the footer area (the parent that also holds the
        // user footer row) and insert just before that last child; if the structure is different, append to the action row.
        const slot = typeof document.querySelector === 'function' ? document.querySelector(SIDEBAR_FOOTER_SLOT) : null;
        let area = null;
        if (slot && slot.parentElement) {
          const actions = slot.parentElement;
          const parent = actions.parentElement;
          area = parent && parent.children && parent.children.length >= 2 ? parent : actions;
        }
        if (!area || typeof area.appendChild !== 'function') return null;
        const stack = document.createElement('div');
        stack.setAttribute('data-dsh-card-stack', 'sidebar-footer-stack');
        stack.style.cssText = 'display:flex;flex-direction:column;gap:8px;width:100%;min-width:0;box-sizing:border-box;';
        if (area.children && area.children.length >= 2 && typeof area.insertBefore === 'function') area.insertBefore(stack, area.lastElementChild);
        else area.appendChild(stack);
        return stack;
      } catch {
        return null;
      }
    }
    /** Only a host without the dock element joins the stack; a dock that is merely mid-reload keeps the legacy inline fallback. */
    function dockElementPresent() {
      try {
        return typeof document !== 'undefined' && typeof document.querySelector === 'function' && Boolean(document.querySelector(DOCK_ELEMENT_SELECTOR));
      } catch {
        return false;
      }
    }
    function cardPortalFactory() {
      if (cardPortal === undefined) {
        try {
          const reactDom = require('react-dom');
          cardPortal = reactDom && typeof reactDom.createPortal === 'function' ? reactDom.createPortal : null;
        } catch {
          cardPortal = null;
        }
      }
      return cardPortal;
    }
    function intoCardStack(node) {
      if (dockElementPresent()) return node;
      const createPortal = cardPortalFactory();
      if (!createPortal) return node; // a shell without react-dom's portal keeps the legacy inline fallback
      const container = cardStackHost();
      if (!container) return node; // no DOM (unit renderer) or no sidebar anchor: draw inline as before
      return createPortal(node, container);
    }
    function releaseCardStack(container) {
      try {
        if (!container || typeof container.remove !== 'function') return;
        if (container.childElementCount !== 0) return; // another card is still in the stack: it is shared, not ours to remove
        if (typeof document !== 'undefined' && typeof document.querySelector === 'function' && document.querySelector(CARD_STACK_SELECTOR) === container) container.remove();
      } catch {
        /* best effort: an empty stack is also hidden by the :empty rule */
      }
    }

    /**
     * The host-slot fallback.
     *
     * Returns null once panel-dock holds the card, because the dock renders the same body through `DockedCard`. Leaving both
     * registered is deliberate — the slot is what a host without the dock falls back to — but only one may draw, or the
     * sidebar shows the card twice.
     */
    function MemoryCard(props) {
      // The fallback draws unless the dock holds *this* card. Testing "the dock exists" was wrong: a dock can be present with our
      // registration missing (HMR, a dock reload), and then the dock has nothing to draw and this slot drew nothing either — the card
      // vanished from both surfaces. `has(id)` is the question that matters (panel-dock 0.6.7+).
      //
      // The dock global is read inside the effect, never captured from the render closure. Capturing it once latched a null dock
      // forever when this card first mounted during a reload gap (the dock's global is deleted in its apply cleanup and set again by
      // the next instance), so the fallback stayed drawn beside the dock's own copy. Re-read it on every sync and listen for the
      // dock's ready/gone events; the timer is only a backstop for an older dock without those events.
      const readDock = () => (typeof window === 'undefined' ? null : window.__dshPanelDock);
      const holds = (dock) => {
        if (!dock) return false;
        return typeof dock.has === 'function' ? Boolean(dock.has(CARD_ID)) : true;
      };
      // `absent` (no dock object at all) is what the companion hint keys on: a dock that
      // exists but is mid-reload is not absent, so the hint must not flash there.
      const [dockState, setDockState] = useState(() => {
        const initial = readDock();
        return { docked: holds(initial), absent: !initial };
      });
      useEffect(() => {
        let disposed = false;
        let subscribed = null;
        let unsubscribe = null;
        let timer = 0;
        const sync = () => {
          if (disposed) return;
          clearTimeout(timer);
          const dock = readDock();
          if (dock !== subscribed) {
            if (unsubscribe) {
              try { unsubscribe(); } catch { /* the dock may already be gone */ }
              unsubscribe = null;
            }
            subscribed = dock;
            if (dock && typeof dock.subscribe === 'function') {
              try { unsubscribe = dock.subscribe(sync); } catch { unsubscribe = null; }
            }
          }
          const next = holds(dock);
          setDockState({ docked: next, absent: !dock });
          timer = setTimeout(sync, next ? 2000 : 250);
        };
        sync();
        const hasEvents = typeof window !== 'undefined' && typeof window.addEventListener === 'function';
        if (hasEvents) {
          window.addEventListener('dsh-panel-dock-ready', sync);
          window.addEventListener('dsh-panel-dock-gone', sync);
        }
        return () => {
          disposed = true;
          clearTimeout(timer);
          if (hasEvents) {
            window.removeEventListener('dsh-panel-dock-ready', sync);
            window.removeEventListener('dsh-panel-dock-gone', sync);
          }
          if (unsubscribe) {
            try { unsubscribe(); } catch { /* the dock may already be gone */ }
          }
        };
      }, []);
      // Fallback stack membership: while the dock does not hold this card AND there is no dock element in the page, we live
      // in the shared vertical stack. This effect runs after every render on purpose — the dock element can appear before
      // its global or registration does, and the sync above already re-renders at least every 250ms while undocked, so the
      // decision is re-made on each tick. Cleanup runs before the next setup and on unmount, after React has removed the
      // portal's children; an empty stack (and only an empty one) is removed then.
      useEffect(() => {
        if (!dockState.docked && !dockElementPresent() && cardPortalFactory()) cardStackHost(); // first arriver creates the stack; a later arriver keeps it
        return () => {
          let container = null;
          try {
            container = typeof document !== 'undefined' && typeof document.querySelector === 'function' ? document.querySelector(CARD_STACK_SELECTOR) : null;
          } catch {
            container = null;
          }
          releaseCardStack(container);
        };
      });
      if (dockState.docked) return null;
      return intoCardStack(h(MemoryBody, Object.assign({}, props, { placement: 'left', chrome: 'own', discover: dockState.absent })));
    }

    /**
     * The dock-hosted card.
     *
     * The dock owns the geometry, which side the card is on, and the top bar; this only supplies the body. The side is read
     * from the dock rather than assumed, because the user can move the card and the frame has to follow.
     */
      function DockedCard(props) {
        const dock = typeof window !== 'undefined' ? window.__dshPanelDock : null;
        // `panel(id).effective` is where the card actually landed; `side` is only the preference. Prefer the former, because a right
        // rail that cannot open still reports the preference. Older docks without `panel()` fall back to `getSide`.
        const record = dock && typeof dock.panel === 'function' ? dock.panel(CARD_ID) : null;
        const side = record?.effective ?? (dock && typeof dock.getSide === 'function' ? dock.getSide(CARD_ID) : 'left');
        const t = props?.t ?? fallbackT ?? ((key) => key);

        // The version comes from the Host, not from this bundle: a client module cannot import its own package.json, and a
        // hardcoded number would be wrong the first time the plugin is updated without rebuilding the client.
        const update = useJson('/update');
        const [checking, setChecking] = useState(false);
        const check = useCallback(async () => {
          setChecking(true);
          try {
            await apiFetch('/update?refresh=1');
            update.reload();
          } catch {
            /* the label already says the check is unavailable */
          } finally {
            setChecking(false);
          }
        }, [update]);

        // The dock hands the card a style with width/flex/order and a data attribute it uses to find the card again. Both
        // belong on the outermost element: without the spread the dock cannot see this panel, and without its style it cannot
        // size it.
        const { children: _ignoredChildren, style: dockStyle, ...dockProps } = props ?? {};
        const body = h(MemoryBody, Object.assign({}, props, { placement: side, chrome: 'bare', t }));
        // Both sibling cards reveal the switch glyph when the mark or the card is hovered, because a static brand mark looks
        // like decoration. Card hover is tracked on the wrapper; mark hover on the button.
        const [markHovered, setMarkHovered] = useState(false);
        const [cardHovered, setCardHovered] = useState(false);
        const showSwitch = markHovered || cardHovered;
        const dockTarget = side === 'right' ? 'left' : 'right';

        const toggle = () => {
          try {
            dock.toggleSide(CARD_ID);
          } catch {
            /* the dock may be going away */
          }
        };
        const label = side === 'right' ? t('card.moveLeft') : t('card.moveRight');

        return h(
          'div',
          Object.assign({}, dockProps, {
            className: side === 'right' ? 'loci-card-root is-right' : 'loci-card-root',
            style: Object.assign({}, dockStyle, { boxSizing: 'border-box', minWidth: 0 }),
            onMouseEnter: () => setCardHovered(true),
            onMouseLeave: () => {
              setCardHovered(false);
              setMarkHovered(false);
            },
          }),
          h('style', null, CSS),
          h(
            'div',
            { className: 'loci-card-head' },
            // The card's own mark, and the side switch in the same control: one affordance, uniform across cards.
            h(
              'button',
              {
                type: 'button',
                className: 'loci-card-side',
                title: label,
                'aria-label': label,
                'data-loci-position-toggle': '',
                onClick: (event) => {
                  event.stopPropagation();
                  toggle();
                },
                onMouseEnter: () => setMarkHovered(true),
                onMouseLeave: () => setMarkHovered(false),
                onFocus: () => setMarkHovered(true),
                onBlur: () => setMarkHovered(false),
              },
              showSwitch ? h(SwitchMark, { target: dockTarget }) : h(LociMark, { size: 14 }),
            ),
            h('span', { className: 'loci-card-title' }, t('card.title')),
            h(VersionLabel, { t, update: update.data, onCheck: check, checking }),
          ),
          body,
        );
      }

    // ---------------------------------------------------------------- panel

    function FeedTab({ t, onOpen }) {
      const { data, error, loading, reload } = useJson('/activity?limit=60', { intervalMs: 20_000 });
      // One row per entry, not per event: "added earlier, verified just now" is
      // one story. Events for the same id collapse into a chain of tags and the
      // row keeps the position of its newest event.
      const rows = [];
      const byId = new Map();
      for (const item of data?.items ?? []) {
        const seen = item.id === null ? undefined : byId.get(item.id);
        if (seen !== undefined) {
          if (!seen.chain.includes(item.action)) seen.chain.push(item.action);
          continue;
        }
        const row = { ...item, chain: [item.action] };
        rows.push(row);
        if (item.id !== null) byId.set(item.id, row);
      }
      // What the tags mean, in the place a person asks the question. All three are values the feed can actually send.
      // `disputed` used to be documented here and can never appear: a doubt is a `contest` audit event, and `contest` is not in
      // the feed's event set. The old note also defined it as "withheld from recall", which is the injection gate's own count —
      // a different mechanism that has nothing to do with a doubt.
      const legend = h(
        'div',
        { className: 'loci-legend' },
        h(
          'span',
          { className: 'loci-legend-item' },
          h('span', { className: 'loci-tag is-added' }, t('action.added')),
          h('span', null, t('legend.added')),
        ),
        h(
          'span',
          { className: 'loci-legend-item' },
          h('span', { className: 'loci-tag is-revised' }, t('action.revised')),
          h('span', null, t('legend.revised')),
        ),
        h(
          'span',
          { className: 'loci-legend-item' },
          h('span', { className: 'loci-tag is-pinned' }, t('action.pinned')),
          h('span', null, t('legend.pinned')),
        ),
      );

      return h(
        'div',
        null,
        h(
          'div',
          { className: 'loci-meta', style: { marginBottom: '8px', alignItems: 'center' } },
          h('span', { className: 'loci-muted' }, t('panel.feedHint')),
          h('span', { className: 'loci-grow' }),
          h('button', { type: 'button', className: 'loci-btn', onClick: reload }, t('panel.refresh')),
        ),
        legend,
        h(ErrorLine, { error, t }),
        loading && data === undefined ? h('div', { className: 'loci-muted' }, t('panel.loading')) : null,
        data !== undefined && rows.length === 0 ? h('div', { className: 'loci-muted' }, t('panel.empty')) : null,
        (() => {
          // Group first, then render: a day header is not a row, so it must not be one item in a map that assumes rows.
          const groups = [];
          for (const row of rows) {
            const key = dayKeyOf(row.ts);
            let group = groups[groups.length - 1];
            if (group === undefined || group.key !== key) {
              group = { key, label: dayLabelOf(row.ts, t), rows: [] };
              groups.push(group);
            }
            group.rows.push(row);
          }
          return groups.map((group) =>
            h(
              'div',
              { key: group.key, className: 'loci-day-group' },
              h('div', { className: 'loci-day' }, group.label),
              ...group.rows.map((item) => {
                const open = item.id === null ? undefined : () => onOpen(item.id);
                return h(
                  open === undefined ? 'div' : 'button',
                  {
                    key: `${item.ts}-${item.id ?? 'x'}`,
                    className: 'loci-row loci-feed-row',
                    type: open === undefined ? undefined : 'button',
                    onClick: open,
                    title: open === undefined ? undefined : t('panel.openHint'),
                  },
                  // The time is a rail, not prose: the same column in every row is what makes a log scannable.
                  h('span', { className: 'loci-feed-time' }, new Date(item.ts).toLocaleTimeString().slice(0, 5)),
                  h(
                    'div',
                    { className: 'loci-main' },
                    // 8.6.267 (round 322): a title-less event used to fall back to the "deleted" label for every action
                    // but maintained, so an imported or purged row read "deleted" beside its own "imported" / "purged"
                    // tag. The fallback now names the event's own action — the same label the tag beside it shows.
                    h('div', { className: 'loci-name' }, item.title ?? t(ACTION_KEY(item.action))),
                    h(
                      'div',
                      { className: 'loci-meta' },
                      item.chain.map((action, step) =>
                        h('span', { key: `${action}-${step}`, className: `loci-tag is-${action}` }, t(ACTION_KEY(action))),
                      ),
                      item.class ? h('span', { className: 'loci-row-class' }, item.class) : null,
                      item.scope ? h('span', null, item.scope) : null,
                      item.age === null || item.age === undefined
                        ? null
                        : h('span', { className: 'loci-row-mu', title: t('panel.ageHint') }, t('panel.age').replace('{n}', Number(item.age).toFixed(1))),
                      item.bytes === null || item.bytes === undefined
                        ? null
                        : h(
                            'span',
                            {
                              className: `loci-row-budget${item.budget?.over === 'hard' ? ' is-over-hard' : item.budget?.over === 'suggested' ? ' is-over-soft' : ''}`,
                              title: t('panel.bytesOfTip')
                                .replace('{suggested}', String(item.budget?.suggested ?? '—'))
                                .replace('{hard}', String(item.budget?.hard ?? '—')),
                            },
                            h(
                              'span',
                              { className: 'loci-row-budget-bar' },
                              h('span', {
                                className: 'loci-row-budget-fill',
                                style: budgetFillStyle(item.bytes, item.budget?.suggested, item.budget?.hard),
                              }),
                              h('span', {
                                className: 'loci-row-budget-mark',
                                style: { left: `${item.budget === null || item.budget === undefined ? 0 : Math.min(100, (item.budget.suggested / item.budget.hard) * 100).toFixed(1)}%` },
                              }),
                            ),
                            item.budget === null || item.budget === undefined
                              ? fmtBytes(item.bytes)
                              : t('panel.bytesTriple')
                                  .replace('{bytes}', String(item.bytes))
                                  .replace('{suggested}', String(item.budget.suggested))
                                  .replace('{hard}', String(item.budget.hard)),
                          ),
                      item.revision === null || item.revision === undefined
                        ? null
                        : h('span', null, t('panel.revision').replace('{n}', String(item.revision))),
                      item.detail
                        ? h('span', null, `${item.detail.closedCandidates} closed${item.detail.reindexed ? ' · reindexed' : ''}`)
                        : null,
                    ),
                  ),
                  open === undefined ? null : h('div', { className: 'loci-actions' }, h('span', { className: 'loci-chevron' }, '›')),
                );
              }),
            ),
          );
        })(),
      );
    }

    function Row({ item, t, onOpen, terms }) {
      return h(
        'div',
        { className: 'loci-row' },
        h('span', { className: 'loci-id' }, item.id.slice(0, 10)),
        h(
          'div',
          { className: 'loci-main' },
          h('div', { className: 'loci-name' }, highlightTerms(item.title, terms)),
          h(
            'div',
            { className: 'loci-meta' },
            // `kind` is a legacy field most payloads no longer carry; asking for it printed "kind.undefined" on every row.
            item.kind ? h('span', { className: 'loci-row-class' }, t(`kind.${item.kind}`)) : null,
            item.class ? h('span', { className: 'loci-row-class' }, item.class) : null,
            h('span', null, item.scope),
            h('span', null, fmtDate(item.validFrom)),
            item.pinned ? h('span', null, '★') : null,
            item.total !== undefined ? h('span', null, `${t('panel.total')}: ${item.total}`) : null,
          ),
          item.snippet ? h('div', { className: 'loci-snippet' }, highlightTerms(item.snippet, terms)) : null,
        ),
        h(
          'div',
          { className: 'loci-actions' },
          h(StatusPill, { status: item.status, t }),
          h('button', { type: 'button', className: 'loci-btn', onClick: () => onOpen(item.id) }, '→'),
        ),
      );
    }

    /**
     * Operator boundary operations (8.6.34): the single-entry algebra moves an operator reaches for while reading a
     * rule — relax / tighten (strength and exceptions) and retire — posted to the same human-authenticated endpoint
     * the CLI uses (`POST /api/loci/boundary-op`). Multi-entry moves (merge, split, synthesize, resolve) need ids from
     * several rows and stay in the CLI/API. The server is the single authority for the algebra rules: the form sends
     * the current strength and exceptions, and a refusal (no change, wrong direction, empty reason) is shown inline
     * instead of being swallowed. A new revision, or retirement, reloads the detail and tells the list to refresh.
     * The success line is reported to Detail (`onNotice`) rather than kept here: retiring sets archivedAt, which hides
     * this card on reload, and the operator should still see that the retire succeeded (8.6.35).
     */
    function BoundaryOps({ entry, t, onDone, onNotice }) {
      const [strength, setStrength] = useState(undefined);
      const [exceptionsText, setExceptionsText] = useState(undefined);
      const [reason, setReason] = useState('');
      const [busy, setBusy] = useState(undefined);
      const [failed, setFailed] = useState(undefined);
      const [confirmingRetire, setConfirmingRetire] = useState(false);
      const retireRef = useRef(null);
      const retireWidthRef = useRef(0);
      const cancelRetireRef = useRef(null);
      const retireConfirmPrev = useRef(false);
      const relaxRef = useRef(null);
      const tightenRef = useRef(null);
      // 8.6.41 (reviewer-r81 N4): a disabled button cannot keep focus, so focus is restored once a request settles.
      // pendingFocusRef remembers which op was in flight; outcomeRef its result. On failure focus goes back to the
      // acting button (the form is still editable and the reason is still there); on success the reason has been
      // cleared (Relax/Tighten disabled) or the card unmounts (Retire), and Detail moves focus to the result notice.
      const pendingFocusRef = useRef(undefined);
      const outcomeRef = useRef(undefined);
      // 8.6.41 (reviewer-r81 N5): the POST-response overrides bridge the gap until the reload lands. Remember the
      // revision they belong to so the effect below can drop them as soon as the entry prop reaches that revision;
      // from then on the form reads the server's entry, never a stale local copy.
      // 8.6.43 (reviewer-r85 F2): it is a floor, not an equality — a reload that already shows a LATER revision (an
      // edit landed in between) must win over the older POST values; and the effect also depends on the two override
      // values so that setting them when the entry prop is already at the announced revision clears them again.
      const heldRevisionRef = useRef(undefined);
      const LEVELS = ['hard', 'soft', 'advisory'];
      const currentStrength = LEVELS.includes(entry.strength) ? entry.strength : 'hard';
      const strengthValue = strength ?? currentStrength;
      const exceptionsValue = exceptionsText ?? (Array.isArray(entry.exceptions) ? entry.exceptions.join('\n') : '');
      // A boundary written before 8.6.36 (or through a direct Store.write) may hold one exception with an embedded line
      // break. The textarea cannot tell that apart from two separate exceptions, and submitting the untouched text would
      // silently split it (found by the 8.6.36 real-browser run). Until the operator edits the Exceptions field, the two
      // list-rewriting operations are blocked with this warning; Retire never sends exceptions and stays available (8.6.37).
      // Compare the layout the textarea shows, not the raw string: a whitespace-only edit (a trailing space, a
      // pressed Enter, a blank line) changes exceptionsText but not what submitting would send, so it must not count
      // as the operator's explicit decision to split a legacy multi-line exception (reviewer-r81 F2; 8.6.39).
      const layoutLines = (text) => String(text).replace(/\r\n?/g, '\n').split('\n').map((line) => line.trim()).filter((line) => line.length > 0);
      const storedLayout = Array.isArray(entry.exceptions) ? layoutLines(entry.exceptions.join('\n')) : [];
      const currentLayout = exceptionsText === undefined ? storedLayout : layoutLines(exceptionsText);
      const legacyMultiline =
        Array.isArray(entry.exceptions) &&
        entry.exceptions.some((item) => /[\r\n]/.test(String(item))) &&
        currentLayout.join('\n') === storedLayout.join('\n');
      const trimmedReason = reason.trim();
      const submit = async (op, body) => {
        setBusy(op);
        outcomeRef.current = undefined;
        pendingFocusRef.current = op;
        setFailed(undefined);
        onNotice?.(undefined);
        setConfirmingRetire(false);
        try {
          const result = await apiFetch('/boundary-op', {
            method: 'POST',
            body: JSON.stringify({ op, id: entry.id, reason: trimmedReason, ...body }),
          });
          const updated = result?.entry;
          const revision = updated?.revision;
          // 8.6.211 (round 264): the operation envelope carries the stored flags (8.6.209); name the quarantine in the
          // result line so an operator is not left with "relax ok" while the Boundary operations card disappears.
          const updatedFlags = Array.isArray(updated?.flags) ? updated.flags.filter((flag) => typeof flag === 'string' && flag.length > 0) : [];
          const quarantinedFlags = updatedFlags.filter((flag) => flag === 'instruction-like' || flag === 'index-echo');
          heldRevisionRef.current = typeof revision === 'number' ? revision : undefined;
          // Hold the server-confirmed values until /item lands: dropping the overrides here showed the old strength and
          // exceptions next to the new-revision notice while the reload was in flight (8.6.35).
          if (updated !== undefined && updated !== null) {
            setStrength(LEVELS.includes(updated.strength) ? updated.strength : undefined);
            setExceptionsText(Array.isArray(updated.exceptions) ? updated.exceptions.join('\n') : undefined);
          } else {
            setStrength(undefined);
            setExceptionsText(undefined);
          }
          setReason('');
          onNotice?.(`${op} ok${revision === undefined ? '' : ` · rev ${revision}`}${quarantinedFlags.length > 0 ? ` · withheld (${quarantinedFlags.join(', ')})` : ''}`);
          onDone?.();
          outcomeRef.current = 'ok';
        } catch (failure) {
          setFailed(String(failure?.message ?? failure));
          outcomeRef.current = 'failed';
        } finally {
          setBusy(undefined);
        }
      };
      const submitStrengthOp = (op) =>
        submit(op, {
          strength: strengthValue,
          exceptions: exceptionsValue.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0),
        });
      const locked = busy !== undefined;
      const noReason = trimmedReason.length === 0;
      // Focus follows the confirm step (8.6.36): opening it moves focus to Cancel — the safe choice, and the button that
      // now occupies the slot where Retire was clicked, so a physical double-click lands on Cancel instead of chaining
      // into the confirmation. Cancel returns focus to Retire. Refs stay null outside a real DOM (unit harness), so
      // every access is optional.
      useEffect(() => {
        if (confirmingRetire) cancelRetireRef.current?.focus?.();
        else if (retireConfirmPrev.current && !locked) retireRef.current?.focus?.();
        retireConfirmPrev.current = confirmingRetire;
      }, [confirmingRetire]);
      // 8.6.41 (N4): once busy is cleared the controls are enabled again. Only a failure returns focus to the acting
      // button; a success leaves focus to Detail's result notice (see the notice effect there). Refs are null outside
      // a real DOM, so every access is optional.
      useEffect(() => {
        if (busy !== undefined) return;
        const op = pendingFocusRef.current;
        const outcome = outcomeRef.current;
        if (op === undefined) return;
        pendingFocusRef.current = undefined;
        outcomeRef.current = undefined;
        if (outcome !== 'failed') return;
        if (op === 'relax') relaxRef.current?.focus?.();
        else if (op === 'tighten') tightenRef.current?.focus?.();
        else if (op === 'retire') retireRef.current?.focus?.();
      }, [busy]);
      // 8.6.41 (N5) / 8.6.43 (F2): drop the overrides once the reloaded entry reaches the revision the response
      // announced (or a later one). Listing the override values as dependencies makes the check run when they are
      // set, not only when entry.revision changes; run against the harness and reproduced with a reload landing rev 3
      // while the response announced rev 2 (before this fix the form stayed on the POST values forever).
      useEffect(() => {
        const held = heldRevisionRef.current;
        if (held === undefined) return;
        if (typeof entry.revision !== 'number' || entry.revision < held) return;
        heldRevisionRef.current = undefined;
        setStrength(undefined);
        setExceptionsText(undefined);
      }, [entry.revision, strength, exceptionsText]);
      return h(
        'div',
        { className: 'loci-boundary-ops', 'aria-busy': locked },
        h('div', { className: 'loci-section' }, t('panel.boundaryOps')),
        h('div', { className: 'loci-muted' }, t('panel.boundaryOpsHint')),
        legacyMultiline ? h('div', { className: 'loci-error', role: 'alert', 'data-loci-warning': 'legacy-multiline' }, t('panel.boundaryMultilineWarning')) : null,
        failed === undefined ? null : h('div', { className: 'loci-error', role: 'alert' }, failed),
        h(
          'div',
          { className: 'loci-boundary-form' },
          h(
            'label',
            { className: 'loci-boundary-field' },
            t('panel.boundaryStrength'),
            h(
              'select',
              {
                className: 'loci-boundary-strength',
                value: strengthValue,
                disabled: locked,
                onChange: (event) => setStrength(event.target.value),
              },
              ...LEVELS.map((level) => h('option', { key: level, value: level }, level)),
            ),
          ),
          h(
            'label',
            { className: 'loci-boundary-field' },
            t('panel.boundaryExceptions'),
            h('textarea', {
              className: 'loci-boundary-exceptions',
              rows: 2,
              value: exceptionsValue,
              disabled: locked,
              placeholder: t('panel.boundaryExceptionsHint'),
              onChange: (event) => setExceptionsText(event.target.value),
            }),
          ),
          h(
            'label',
            { className: 'loci-boundary-field' },
            t('panel.boundaryReason'),
            h('input', {
              className: 'loci-boundary-reason',
              type: 'text',
              value: reason,
              disabled: locked,
              placeholder: t('panel.boundaryReasonHint'),
              onChange: (event) => setReason(event.target.value),
            }),
          ),
        ),
        h(
          'div',
          { className: 'loci-actions' },
          h(
            'button',
            { type: 'button', ref: relaxRef, className: 'loci-btn', disabled: locked || noReason || legacyMultiline, onClick: () => submitStrengthOp('relax') },
            busy === 'relax' ? t('panel.boundaryWorking') : t('panel.boundaryRelax'),
          ),
          h(
            'button',
            { type: 'button', ref: tightenRef, className: 'loci-btn', disabled: locked || noReason || legacyMultiline, onClick: () => submitStrengthOp('tighten') },
            busy === 'tighten' ? t('panel.boundaryWorking') : t('panel.boundaryTighten'),
          ),
          confirmingRetire
            ? h(
                React.Fragment,
                null,
                // Cancel comes first so it occupies the slot the Retire button had: the second click of a double-click
                // hits Cancel, never the confirmation (reviewer-r78 N2; 8.6.36).
                h(
                  'button',
                  {
                    type: 'button',
                    ref: cancelRetireRef,
                    className: 'loci-btn',
                    // Cancel sits where Retire was clicked, and is never narrower than that opener: a physical
                    // double-click on the opener's centre or right side still lands on Cancel (reviewer-r81 F1; 8.6.39).
                    style: retireWidthRef.current > 0 ? { minWidth: Math.ceil(retireWidthRef.current) + 'px' } : undefined,
                    disabled: locked,
                    onClick: () => setConfirmingRetire(false),
                  },
                  t('panel.cancel'),
                ),
                h(
                  'button',
                  { type: 'button', className: 'loci-btn is-danger', disabled: locked || noReason, onClick: () => submit('retire', {}) },
                  busy === 'retire' ? t('panel.boundaryWorking') : t('panel.confirmRetire'),
                ),
              )
            : h(
                'button',
                {
                  type: 'button',
                  ref: retireRef,
                  className: 'loci-btn is-danger',
                  disabled: locked || noReason,
                  onClick: (event) => {
                    retireWidthRef.current = event?.currentTarget?.getBoundingClientRect?.().width ?? 0;
                    setConfirmingRetire(true);
                  },
                },
                t('panel.boundaryRetire'),
              ),
        ),
      );
    }

    function Detail({ id, t, onBack, onChange }) {
      const { data, error, loading, reload } = useJson(`/item?id=${encodeURIComponent(id)}&history=1`);
      const [opNotice, setOpNotice] = useState(undefined);
      // 8.6.269 (round 324): a refused header action (Pin / Unpin, Delete, Restore) used to be written to the console
      // only — the click looked like nothing happened. The store's answer is shown inline now, and cleared when the
      // next action starts (or succeeds).
      const [actionError, setActionError] = useState(undefined);
      const noticeRef = useRef(null);
      // `edges` is a sibling of `entry` in the API payload; fold it in so the detail view
      // can show declared relations without a second request.
      const entry = data?.entry === undefined ? undefined : { ...data.entry, edges: data.edges ?? [] };
      const act = async (path, body) => {
        // 8.6.41 (reviewer-r81 N5): a boundary result line describes the last boundary operation only. Header actions
        // (Pin/Unpin, Delete, Restore) start a different operation, so the old "relax ok · rev 2" must not linger.
        setOpNotice(undefined);
        setActionError(undefined);
        try {
          await apiFetch(path, { method: 'POST', body: JSON.stringify(body) });
          reload();
          onChange?.();
        } catch (failure) {
          setActionError(String(failure?.message ?? failure));
          window.console?.warn?.('loci: action failed', failure);
        }
      };
      // 8.6.41 (reviewer-r81 N4): every successful boundary operation (relax, tighten, retire) reports through
      // opNotice. After a success the acting buttons are disabled (the reason was cleared) or gone (retire hides the
      // card), so without this focus fell back to the page body. Move it to the status line instead; role=status
      // already announces it, and tabIndex -1 makes it a programmatic focus target without adding it to the tab order.
      useEffect(() => {
        if (typeof opNotice === 'string' && opNotice.length > 0) noticeRef.current?.focus?.();
      }, [opNotice]);
      return h(
        'div',
        null,
        h(
          'div',
          { className: 'loci-detail-head' },
          h('button', { type: 'button', className: 'loci-btn', onClick: onBack }, `← ${t('panel.back')}`),
          h('span', { className: 'loci-grow' }),
          entry
            ? h(
                'div',
                { className: 'loci-actions' },
                h(
                  'button',
                  { type: 'button', className: 'loci-btn', title: t('panel.pinHint'), onClick: () => act('/verify', { id, status: entry.pinned ? 'unpin' : 'pin' }) },
                  entry.pinned ? t('panel.unpin') : t('panel.pin'),
                ),
                entry.status === 'deleted'
                  ? h('button', { type: 'button', className: 'loci-btn', title: t('panel.restoreHint'), onClick: () => act('/delete', { id, mode: 'restore' }) }, t('panel.restore'))
                  : h(
                      'button',
                      {
                        type: 'button',
                        className: 'loci-btn is-danger',
                        onClick: () => {
                          if (window.confirm?.(t('panel.confirmDelete')) === false) return;
                          act('/delete', { id, mode: 'soft' });
                        },
                      },
                      t('panel.delete'),
                    ),
              )
            : null,
        ),
        h(ErrorLine, { error, t }),
        h(ErrorLine, { error: actionError, t }),
        loading && entry === undefined ? h('div', { className: 'loci-muted' }, t('panel.loading')) : null,
        entry
          ? h(
              'div',
              null,
              h('div', { className: 'loci-name', style: { fontSize: '16px', fontWeight: 600, lineHeight: '24px', whiteSpace: 'normal' } }, entry.title),
              // A summary strip, not a paragraph: the facts a reader checks before reading the entry — is it live, how big is it,
              // where did it come from — are chips on one line, and the body follows.
              h(
                'div',
                { className: 'loci-detail-summary' },
                h('span', { className: 'loci-id' }, `${entry.id}@${entry.revision}`),
                h(StatusPill, { status: entry.status, t }),
                h('span', { className: 'loci-detail-chip' }, entry.class),
                h('span', { className: 'loci-detail-chip' }, `${entry.scope}:${entry.scopeLabel}`),
                entry.budget === undefined || entry.budget === null
                  ? null
                  : h(
                      'span',
                      { className: 'loci-detail-budget', title: t('panel.sizeHint') },
                      h(
                        'span',
                        { className: 'loci-detail-budget-bar' },
                        h('span', {
                          className: 'loci-detail-budget-fill',
                          style: budgetFillStyle(entry.budget.bytes, entry.budget.suggested, entry.budget.hard),
                        }),
                        h('span', {
                          className: 'loci-detail-budget-mark',
                          style: { left: `${Math.min(100, ((entry.budget.suggested ?? 0) / Math.max(1, entry.budget.hard)) * 100).toFixed(1)}%` },
                        }),
                      ),
                      h('span', null, `${entry.budget.bytes ?? '—'} / ${entry.budget.suggested} / ${entry.budget.hard} B`),
                    ),
                entry.sourceSession === null || entry.sourceSession === undefined
                  ? null
                  : h(
                      'span',
                      { className: 'loci-detail-chip', title: t('panel.sessionHint') },
                      entry.sourceSessionTitle === null || entry.sourceSessionTitle === undefined
                        ? t('panel.sessionUntitled').replace('{id}', String(entry.sourceSession).slice(0, 12))
                        : entry.sourceSessionTitle,
                    ),
                h('span', { className: 'loci-detail-chip is-quiet' }, `${fmtDate(entry.validFrom)} → ${entry.validTo === null ? 'now' : fmtDate(entry.validTo)}`),
              ),
              // 8.6.211 (round 264): a withheld entry keeps its flags in Properties, but the state deserves a plain line:
              // the gate keeps it out of recall/search/injection and the Boundary operations card is hidden while held.
              (() => {
                const heldFlags = Array.isArray(entry.flags) ? entry.flags.filter((flag) => flag === 'instruction-like' || flag === 'index-echo') : [];
                if (heldFlags.length === 0) return null;
                return h(
                  'div',
                  { className: 'loci-quarantine-note', role: 'status', 'data-loci-quarantine': 'withheld', title: t('panel.quarantinedHint') },
                  `${t('panel.quarantined')} · ${heldFlags.join(', ')} · ${t('panel.withheldDetailNote')}`,
                );
              })(),
              // Operator boundary operations (8.6.34): single-entry algebra on a live rule — relax / tighten / retire.
              // Multi-entry moves (merge, split, synthesize, resolve) need several ids, so they stay in the CLI/API.
              // The result line lives in Detail so a retire (which archives the entry and hides the card) still reports
              // its outcome; it is cleared when the next operation starts (8.6.35).
              opNotice === undefined || entry.class !== 'boundary'
                ? null
                : h('div', { ref: noticeRef, tabIndex: -1, className: 'loci-muted loci-boundary-notice', role: 'status' }, opNotice),
              entry.class === 'boundary' && entry.status === 'active' && (entry.archivedAt === null || entry.archivedAt === undefined) &&
              !(Array.isArray(entry.flags) && (entry.flags.includes('instruction-like') || entry.flags.includes('index-echo')))
                ? h(BoundaryOps, { entry, t, onNotice: setOpNotice, onDone: () => { reload(); onChange?.(); } })
                : null,
              // Every scalar the API returned. `body` gets its own section, `edges` its own, and the title is already the
              // heading — everything else is listed, including fields this file has never heard of.
              (() => {
                // `evidence` has its own section; `body`, `edges`, `history` and the title are handled elsewhere. Everything else is
                // listed, including fields this file has never heard of — but an object that already has a real section is not a property.
                const skip = new Set(['body', 'edges', 'history', 'title', 'evidence', 'budget']);
                const rows = Object.entries(entry)
                  .filter(([key]) => !skip.has(key))
                  .filter(([, value]) => {
                    if (value === null || value === undefined || value === '') return false;
                    if (Array.isArray(value) && value.length === 0) return false;
                    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
                      return Object.keys(value).length > 0;
                    }
                    return true;
                  })
                  .map(([key, value]) => [key, fmtDetailValue(value, key)]);
                return h(
                  'div',
                  null,
                  h('div', { className: 'loci-section' }, t('panel.properties')),
                  h(
                    'dl',
                    { className: 'loci-kv' },
                    ...rows.flatMap(([key, value]) => [
                      h('dt', { key: key + '-k' }, key),
                      h('dd', { key: key + '-v' }, value),
                    ]),
                  ),
                );
              })(),
              h('div', { className: 'loci-section' }, t('panel.body')),
              h('pre', { className: 'loci-entry-body' }, entry.body),
              // A lesson's shape, and the relations that record a partial correction.
              // Both are read-only here: they come from the write that created the entry.
              ['pattern', 'fix', 'prevents', 'when'].some((key) => typeof entry[key === 'when' ? 'whenCondition' : key] === 'string')
                ? h(
                    'div',
                    null,
                    h('div', { className: 'loci-section' }, t('panel.lesson')),
                    h(
                      'dl',
                      { className: 'loci-kv' },
                      ...['pattern', 'fix', 'prevents', 'when'].flatMap((key) => {
                        const value = entry[key === 'when' ? 'whenCondition' : key];
                        return typeof value === 'string' && value.length > 0
                          ? [h('dt', { key: `${key}-k` }, t(`panel.lesson.${key}`)), h('dd', { key: `${key}-v` }, value)]
                          : [];
                      }),
                    ),
                  )
                : null,
              (entry.edges ?? []).some((edge) => edge.relation === 'conflicts' || edge.relation === 'extends')
                ? h(
                    'div',
                    null,
                    h('div', { className: 'loci-section' }, t('panel.relations')),
                    ...(entry.edges ?? [])
                      .filter((edge) => edge.relation === 'conflicts' || edge.relation === 'extends')
                      .map((edge) => {
                        const other = edge.src_id === entry.id ? edge.dst_id : edge.src_id;
                        return h(
                          'div',
                          { key: `${edge.relation}-${other}`, className: 'loci-meta' },
                          h('span', null, edge.relation),
                          h('code', { className: 'loci-id' }, other),
                        );
                      }),
                  )
                : null,
              entry.sourceRef
                ? h(
                    'div',
                    null,
                    h('div', { className: 'loci-section' }, t('panel.source')),
                    h(
                      'div',
                      { className: 'loci-meta' },
                      h('code', { className: 'loci-id' }, entry.sourceRef),
                    ),
                  )
                : null,
              entry.evidence?.quote
                ? h(
                    'div',
                    null,
                    h('div', { className: 'loci-section' }, t('panel.evidence')),
                    h('div', { className: 'loci-evidence' }, entry.evidence.quote),
                  )
                : null,
              h('div', { className: 'loci-section' }, t('panel.history')),
              h(
                'div',
                { className: 'loci-kv' },
                (data.history ?? []).map((revision) =>
                  h(
                    'div',
                    { key: revision.revision, style: { display: 'contents' } },
                    h('dt', null, `r${revision.revision}`),
                    h(
                      'dd',
                      null,
                      `${revision.status} · ${fmtDate(revision.validFrom)} → ${revision.validTo === null ? 'now' : fmtDate(revision.validTo)}${revision.supersededBy ? ` → ${revision.supersededBy}` : ''}`,
                    ),
                  ),
                ),
              ),
            )
          : null,
      );
    }

    /**
     * The index page: what would go into the prompt, and how much room it takes.
     *
     * The old version was a raw `<pre>` under a line of numbers. Two things were missing that a page needs before it can be read: a
     * denominator (bytes mean nothing without the ceiling they are measured against) and a reason for an empty body (mode `off`
     * renders nothing, which is a design decision, not a failure).
     */
    function IndexTab({ t, onOpen }) {
      const { data, error, loading, reload } = useJson('/preview');
      // The rendered section is what the model would see; the entries are what a person can recognise. Both are the same question from
      // two sides, so the page carries a switch rather than a second page.
      const [view, setView] = useState('text');
      // Only when the reader asks for it: firing two requests on mount made the page sit on "Loading" while the store answered the heavier
      // list query first, and the entries view is a second question anyway.
      // Round 251 (8.6.198): `/list` answers an empty query with `{items, total, …}` (search answers with `hits`). The
      // view used to read `.hits`, so it always showed "No entries are stored yet". It asks for `live=1` too: the
      // entries this page describes are the ones the index would name — not archived or quarantined rows.
      const listed = useJson('/list?limit=60&status=any&live=1', { enabled: view === 'entries' });
      const listedItems = Array.isArray(listed.data?.items) ? listed.data.items : [];
      const ceiling = data?.surface?.sectionMaxBytes ?? null;
      const mode = data?.surface?.recallMode ?? null;
      const used = Number(data?.bytes ?? 0);
      const ratio = ceiling !== null && ceiling > 0 ? Math.min(100, (used / ceiling) * 100) : 0;
      return h(
        'div',
        null,
        h('div', { className: 'loci-muted', style: { marginBottom: '8px' } }, t('panel.indexHint')),
        h(
          'div',
          { className: 'loci-gauge' },
          h(
            'div',
            { className: 'loci-gauge-head' },
            h('span', { className: 'loci-gauge-value' }, `${used} B`),
            ceiling === null ? null : h('span', { className: 'loci-gauge-limit' }, `/ ${ceiling} B`),
            h('span', { className: 'loci-grow' }),
            mode === null ? null : h('span', { className: 'loci-gauge-chip' }, `mode ${mode}`),
            h(
              'span',
              { className: 'loci-view-switch' },
              h(
                'button',
                {
                  type: 'button',
                  className: `loci-view-btn${view === 'text' ? ' is-on' : ''}`,
                  onClick: () => setView('text'),
                },
                t('panel.indexText'),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: `loci-view-btn${view === 'entries' ? ' is-on' : ''}`,
                  onClick: () => setView('entries'),
                },
                t('panel.indexEntries'),
              ),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'loci-btn',
                // 8.6.272 (round 327): the entries view reads its own endpoint (/list?limit=60&status=any&live=1); the
                // Refresh button only reloaded /preview, so the gauge moved while the listed rows stayed stale.
                onClick: () => {
                  reload();
                  if (view === 'entries') listed.reload();
                },
              },
              t('panel.refresh'),
            ),
          ),
          h(
            'div',
            { className: 'loci-gauge-track' },
            h('div', { className: 'loci-gauge-fill', style: { width: `${ratio.toFixed(1)}%` } }),
          ),
          h(
            'div',
            { className: 'loci-gauge-foot' },
            h('span', null, `${t('panel.listed')}: ${data?.listed ?? 0}`),
            h('span', null, `${t('panel.hidden')}: ${data?.hidden ?? 0}`),
            mode === 'off' ? h('span', null, t('panel.indexOff')) : null,
          ),
        ),
        h(ErrorLine, { error, t }),
        loading && data === undefined ? h('div', { className: 'loci-muted' }, t('panel.loading')) : null,
        view === 'entries'
          ? h(
              'div',
              null,
              h(ErrorLine, { error: listed.error, t }),
              listed.loading && listed.data === undefined ? h('div', { className: 'loci-muted' }, t('panel.loading')) : null,
              // 8.6.272 (round 327): "no entries" is a fact about a loaded, empty list — not about a list that has not
              // answered yet or whose request failed (listed.data is undefined in both cases).
              listed.data !== undefined && listedItems.length === 0
                ? h('div', { className: 'loci-empty-note' }, t('panel.indexNoEntries'))
                : null,
              listedItems.map((item) => h(Row, { key: item.id, t, item, onOpen })),
            )
          : data
            ? data.text.length === 0
              ? h('div', { className: 'loci-empty-note' }, mode === 'off' ? t('panel.indexOffBody') : t('panel.empty'))
              : h('pre', { className: 'loci-index-pre' }, data.text)
            : null,
      );
    }

    function SearchTab({ t, onOpen }) {
      const [draft, setDraft] = useState('');
      const [query, setQuery] = useState('');
      const [pages, setPages] = useState([]);
      const [error, setError] = useState(undefined);
      const [loading, setLoading] = useState(false);
      // 8.6.271 (round 326): a query's answer could belong to a query the reader already replaced. request() had no
      // generation guard and a new query never cleared the previous pages: two quick submits let the slower earlier
      // response overwrite the newer one's hits, and a failed new query left the previous query's rows (and its Load
      // more cursor) on screen under the error line. seqRef drops every answer but the newest request's; requestedRef
      // makes the effect run once per distinct query (and resets the list when the query is cleared).
      const seqRef = useRef(0);
      const requestedRef = useRef('');
      const request = async (cursor) => {
        const fresh = cursor === undefined;
        const seq = fresh ? ++seqRef.current : seqRef.current;
        setLoading(true);
        setError(undefined);
        if (fresh) setPages([]);
        try {
          const params = new URLSearchParams({ q: query, limit: '20', status: 'any' });
          if (cursor) params.set('cursor', cursor);
          const data = await apiFetch(`/list?${params.toString()}`);
          if (seqRef.current !== seq) return;
          setPages((previous) => (cursor ? [...previous, data] : [data]));
        } catch (failure) {
          if (seqRef.current !== seq) return;
          setError(String(failure?.message ?? failure));
        } finally {
          if (seqRef.current === seq) setLoading(false);
        }
      };
      useEffect(() => {
        if (query.length === 0) {
          requestedRef.current = '';
          setPages([]);
          setError(undefined);
          setLoading(false);
          return;
        }
        if (requestedRef.current === query) return;
        requestedRef.current = query;
        request(undefined);
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [query]);
      const hits = pages.flatMap((page) => page.hits ?? []);
      const last = pages.at(-1);
      const terms = query.toLowerCase().split(/\s+/).filter((term) => term.length > 1);
      return h(
        'div',
        null,
        h('div', { className: 'loci-muted', style: { marginBottom: '8px' } }, t('panel.searchHint')),
        h(
          'form',
          {
            onSubmit: (event) => {
              event.preventDefault();
              setQuery(draft.trim());
            },
            style: { marginBottom: '10px' },
          },
          h('input', {
            className: 'loci-input',
            value: draft,
            placeholder: t('panel.searchPlaceholder'),
            onChange: (event) => setDraft(event.target.value),
          }),
        ),
        h(ErrorLine, { error, t }),
        // Before the first query there is nothing to show, so the page shows what it can answer instead of a blank box.
        query.length === 0
          ? h(
              'div',
              { className: 'loci-empty-note' },
              h('div', null, t('panel.searchEmpty')),
              h(
                'div',
                { className: 'loci-suggest' },
                ...(t('panel.searchExamples') ?? '').split('|').filter((example) => example.trim().length > 0).map((example, index) =>
                  h(
                    'button',
                    { key: `example-${index}`, type: 'button', className: 'loci-suggest-chip', onClick: () => setDraft(example.trim()) },
                    example.trim(),
                  ),
                ),
              ),
            )
          : null,
        last ? h('div', { className: 'loci-meta loci-search-summary' }, t('panel.searchResults').replace('{n}', String(hits.length)).replace('{total}', String(last.total))) : null,
        hits.length === 0 && last !== undefined && !loading ? h('div', { className: 'loci-muted' }, t('panel.searchNone')) : null,
        ...(() => {
          // Grouped by class: a boundary and an episode answer different questions, and a mixed list makes the reader sort them.
          const order = ['boundary', 'procedure', 'episode'];
          const groups = [];
          for (const key of order) {
            const members = hits.filter((hit) => hit.class === key);
            // The class names are already the stored vocabulary (boundary / procedure / episode) and are printed raw everywhere else in
            // the panel; translating them here alone produced "class.boundary" on screen.
            if (members.length > 0) groups.push({ key, label: key, members });
          }
          const rest = hits.filter((hit) => !order.includes(hit.class));
          if (rest.length > 0) groups.push({ key: 'other', label: t('panel.searchOther'), members: rest });
          return groups.map((group) =>
            h(
              'div',
              { key: group.key, className: 'loci-search-group' },
              h('div', { className: 'loci-section' }, `${group.label} · ${group.members.length}`),
              ...group.members.map((hit) => h(Row, { key: hit.id, t, item: hit, onOpen, terms })),
            ),
          );
        })(),
        // 8.6.265 (round 320): the grouped view above replaced the flat list, but the old hits.map line stayed and
        // drew every hit a second time with the same React keys. Removed: one hit, one row.
        last?.hasMore
          ? h('button', { type: 'button', className: 'loci-btn', disabled: loading, onClick: () => request(last.cursor) }, t('panel.more'))
          : null,
      );
    }

    function ArchiveTab({ t, onOpen, onChanged }) {
      // What a person shelves, and what the store quarantined on its own. Neither is a queue waiting for a verdict:
      // one is a decision already made and reversible, the other is a small list of text that reads like an order.
      const archived = useJson('/archived');
      const [busy, setBusy] = useState(undefined);
      const [failed, setFailed] = useState(undefined);
      // Which row is asking "are you sure": a state change deserves one deliberate second click.
      const [confirming, setConfirming] = useState(undefined);
      // Which row is showing its quoted evidence in place: "why was this trusted" should be
      // answerable without leaving the list for the detail view.
      const [expanded, setExpanded] = useState(undefined);
      // 8.6.43 (reviewer-r85 F1): one opener node per acting row/verb, bound by a ref callback so it always points
      // at the button that is mounted NOW. The opener unmounts while its confirmation is showing and a fresh button
      // mounts on Cancel or after a settled failure; the old openerRef was assigned only in onClick, so it kept
      // pointing at the detached node and both focus returns were no-ops in a real DOM. confirmKeyRef remembers which
      // key was opened most recently ('<id>' for Restore, 'release:<id>' for Release).
      const openerRefs = useRef(new Map());
      const confirmKeyRef = useRef(undefined);
      const openerWidthRef = useRef(0);
      const cancelOpRef = useRef(null);
      const confirmPrev = useRef(undefined);
      // 8.6.41 (reviewer-r81 N4): where focus lands when a confirmed action settles. Buttons disabled while busy
      // cannot hold focus, and a successful Restore / Release removes the opener's row when the list reloads. So on
      // success focus moves to the tab root (tabIndex -1, it never unmounts), and on failure back to the opener,
      // which is still there and enabled again. settleFocusRef carries the outcome from act() to the effect below.
      const settleFocusRef = useRef(undefined);
      const rootRef = useRef(null);
      // Same safe-slot rule as BoundaryOps (8.6.36): the confirm step opens with focus on Cancel, which sits in the slot
      // the acted button occupied; Cancel returns focus to the fresh opener node that replaced it (8.6.43: looked up
      // in openerRefs by the key that was opened, not a stale ref captured before the swap).
      useEffect(() => {
        if (confirming !== undefined) cancelOpRef.current?.focus?.();
        else if (confirmPrev.current !== undefined && busy === undefined) openerRefs.current.get(confirmKeyRef.current)?.focus?.();
        confirmPrev.current = confirming;
      }, [confirming]);
      // 8.6.268 (round 323): GET /archived has been paged since 8.1.1 (offset, limit, hasMore) — the panel is the only
      // UI that lists what a person shelved, and it only ever read the first page. With more than one page, the block
      // header counted the rows loaded while the rest stayed invisible with no sign of a cut: exactly the silent
      // truncation the paging was meant to end. Extra pages are kept beside the first page (act() clears them when a
      // restore/release reloads the list, so a reload starts again from page one); each list shows the server's total
      // and a Load more button while more rows remain. One request pages both lists at the same offset.
      const [pages, setPages] = useState([]);
      const [busyMore, setBusyMore] = useState(false);
      const pageLimit = Number(archived.data?.limit) > 0 ? Number(archived.data.limit) : 50;
      const archivedEntries = [...(archived.data?.entries ?? archived.data?.items ?? []), ...pages.flatMap((page) => page.entries ?? page.items ?? [])];
      const archivedTotal = Number.isFinite(archived.data?.total) ? archived.data.total : archivedEntries.length;
      const quarantinedEntries = [...(archived.data?.quarantined?.entries ?? []), ...pages.flatMap((page) => page.quarantined?.entries ?? [])];
      const quarantinedTotal = Number.isFinite(archived.data?.quarantined?.total) ? archived.data.quarantined.total : quarantinedEntries.length;
      const loadMore = async () => {
        if (busyMore) return;
        setBusyMore(true);
        setFailed(undefined);
        try {
          const page = await apiFetch(`/archived?offset=${(1 + pages.length) * pageLimit}`);
          setPages([...pages, page]);
        } catch (failure) {
          setFailed(String(failure?.message ?? failure));
        } finally {
          setBusyMore(false);
        }
      };
      const act = async (path, body, id) => {
        setBusy(id);
        settleFocusRef.current = undefined;
        setFailed(undefined);
        try {
          await apiFetch(path, { method: 'POST', body: JSON.stringify(body) });
          settleFocusRef.current = 'ok';
          setPages([]);
          archived.reload();
          onChanged?.();
        } catch (failure) {
          // A swallowed click is worse than a visible error: the user cannot tell "it worked" from "nothing happened".
          settleFocusRef.current = 'failed';
          setFailed(`${body.id ?? 'bulk'}: ${String(failure?.message ?? failure)}`);
        } finally {
          setBusy(undefined);
        }
      };
      // 8.6.41 (N4) / 8.6.43 (F1): restore focus once busy is cleared and the buttons are enabled again. The opener
      // for this key is the node that mounted when the confirmation closed (the ref callback above refreshed the
      // map), so on failure focus really returns to the enabled button; the isConnected guard stays as a safety net
      // for hosts where the map could still hold a detached node. Refs are null outside a real DOM (all optional).
      useEffect(() => {
        if (busy !== undefined) return;
        const outcome = settleFocusRef.current;
        if (outcome === undefined) return;
        settleFocusRef.current = undefined;
        if (outcome === 'ok') rootRef.current?.focus?.();
        else if (outcome === 'failed') {
          const opener = openerRefs.current.get(confirmKeyRef.current);
          if (opener && opener.isConnected !== false) opener.focus?.();
        }
      }, [busy]);
      const row = (item, actions, confirmRow) => {
        const open = expanded === item.id;
        const quote = item.evidence?.quote;
        return h(
          React.Fragment,
          { key: item.id },
          h(
            'div',
            { className: 'loci-row loci-archive-row' },
            h(
              'span',
              { className: 'loci-archive-when' },
              item.archivedAt ? new Date(item.archivedAt).toLocaleDateString() : '—',
            ),
            h(
              'div',
              { className: 'loci-main' },
              h('div', { className: 'loci-name' }, item.title),
              h(
                'div',
                { className: 'loci-meta' },
                // Same guard as the feed row: an absent `kind` must not become the word "undefined".
                item.kind ? h('span', { className: 'loci-row-class' }, t(`kind.${item.kind}`)) : null,
                item.class ? h('span', { className: 'loci-row-class' }, item.class) : null,
                item.pinned ? h('span', null, '★') : null,
                item.scope ? h('span', null, item.scope) : null,
              ),
            ),
            h(
              'div',
              { className: 'loci-actions' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'loci-btn',
                  'aria-expanded': open,
                  onClick: () => setExpanded(open ? undefined : item.id),
                },
                t('panel.evidence'),
              ),
              ...actions,
              h('button', { type: 'button', className: 'loci-btn', onClick: () => onOpen?.(item.id) }, t('panel.open')),
            ),
          ),
          confirmRow ?? null,
          open
            ? h(
                'div',
                { className: 'loci-archive-evidence' },
                quote
                  ? h('div', { className: 'loci-evidence' }, quote)
                  : h('div', { className: 'loci-muted' }, t('panel.noEvidence')),
                item.sourceRef ? h('code', { className: 'loci-id' }, item.sourceRef) : null,
              )
            : null,
        );
      };
      const block = (title, empty, actions, entries, total, more) =>
        h(
          'div',
          null,
          h(
            'div',
            { className: 'loci-meta', style: { margin: '18px 0 8px', alignItems: 'center' } },
            h('div', { className: 'loci-section', style: { margin: 0 } }, `${title} (${total})`),
          ),
          entries.length
            ? entries.map((item) => { const acts = actions(item); return row(item, acts.inline, acts.confirm); })
            : h('div', { className: 'loci-muted' }, empty),
          more
            ? h('button', { type: 'button', className: 'loci-btn', disabled: busyMore, onClick: loadMore, style: { marginTop: '8px' } }, t('panel.more'))
            : null,
        );
      const archivedActions = (item) => {
        if (confirming !== item.id) {
          return {
            inline: [
              h(
                'button',
                {
                  key: 'u',
                  type: 'button',
                  className: 'loci-btn',
                  // 8.6.43 (F1): bind the current node under this row's key; unmount removes it, a remount (Cancel or
                  // a failed POST) puts the fresh button back so focus can be returned to it.
                  ref: (node) => {
                    if (node) openerRefs.current.set(item.id, node);
                    else openerRefs.current.delete(item.id);
                  },
                  disabled: busy !== undefined,
                  onClick: (event) => {
                    confirmKeyRef.current = item.id;
                    openerWidthRef.current = event?.currentTarget?.getBoundingClientRect?.().width ?? 0;
                    setConfirming(item.id);
                  },
                },
                t('panel.unarchive'),
              ),
            ],
            confirm: null,
          };
        }
        return {
          // Cancel stays in the action row, widened to the clicked opener's width so it fills the whole region the
          // opener occupied; the confirmation itself moves to its own row below (8.6.40). minWidth alone was not
          // enough: .loci-actions is right-anchored inside the row, so a second button in the same row pushed Cancel
          // left and left the enabled confirmation right under the opener's old hit area (found by the 8.6.39
          // real-browser run, which released the quarantine flag on a physical double-click at the opener's centre).
          inline: [
            h(
              'button',
              {
                key: 'no',
                type: 'button',
                ref: cancelOpRef,
                className: 'loci-btn',
                style: openerWidthRef.current > 0 ? { minWidth: Math.ceil(openerWidthRef.current) + 'px' } : undefined,
                onClick: () => setConfirming(undefined),
              },
              t('panel.cancel'),
            ),
          ],
          confirm: h(
            'div',
            { className: 'loci-actions loci-archive-confirm' },
            h(
              'button',
              {
                key: 'yes',
                type: 'button',
                className: 'loci-btn is-primary',
                disabled: busy !== undefined,
                onClick: () => {
                  setConfirming(undefined);
                  act('/archive', { id: item.id, archived: false, reason: 'restored from the archive tab' });
                },
              },
              t('panel.confirmRestore'),
            ),
          ),
        };
      };

      // The second half of this tab: what the safety gate withheld. The response's additive `quarantined` key feeds it.
      // These rows were never archived, so they have no Restore button; they have Release instead (8.6.16) — the one
      // human action that lifts the gate for a false positive. It takes two clicks, because releasing instruction-shaped
      // text into recall is a decision someone should make deliberately.
      const releaseActions = (item) => {
        if (confirming !== `release:${item.id}`) {
          return {
            inline: [
              h(
                'button',
                {
                  key: 'r',
                  type: 'button',
                  className: 'loci-btn',
                  // 8.6.43 (F1): same per-key binding as the Restore opener above.
                  ref: (node) => {
                    if (node) openerRefs.current.set('release:' + item.id, node);
                    else openerRefs.current.delete('release:' + item.id);
                  },
                  disabled: busy !== undefined,
                  onClick: (event) => {
                    confirmKeyRef.current = 'release:' + item.id;
                    openerWidthRef.current = event?.currentTarget?.getBoundingClientRect?.().width ?? 0;
                    setConfirming('release:' + item.id);
                  },
                },
                t('panel.releaseQuarantine'),
              ),
            ],
            confirm: null,
          };
        }
        return {
          // Same two-row confirmation as Restore above (8.6.40): Cancel alone in the row (opener-width), the
          // confirmation below it — never under the old hit area of the wide "Release from quarantine" button.
          inline: [
            h(
              'button',
              {
                key: 'no',
                type: 'button',
                ref: cancelOpRef,
                className: 'loci-btn',
                style: openerWidthRef.current > 0 ? { minWidth: Math.ceil(openerWidthRef.current) + 'px' } : undefined,
                onClick: () => setConfirming(undefined),
              },
              t('panel.cancel'),
            ),
          ],
          confirm: h(
            'div',
            { className: 'loci-actions loci-archive-confirm' },
            h(
              'button',
              {
                key: 'yes',
                type: 'button',
                className: 'loci-btn is-primary',
                disabled: busy !== undefined,
                onClick: () => {
                  setConfirming(undefined);
                  // The third argument is the busy key: while the request is in flight every action button is
                  // disabled, so a double click cannot send a second POST (the store is idempotent, but the tab
                  // should not rely on that to hide a duplicated click).
                  act('/release-quarantine', { id: item.id, reason: 'released from quarantine in the archive tab' }, `release:${item.id}`);
                },
              },
              t('panel.confirmReleaseQuarantine'),
            ),
          ),
        };
      };
      return h(
        'div',
        { ref: rootRef, tabIndex: -1, 'aria-busy': busy !== undefined },
        h(ErrorLine, { error: archived.error, t }),
        failed !== undefined ? h('div', { className: 'loci-error' }, `${t('panel.actionFailed')} ${failed}`) : null,
        h('div', { className: 'loci-muted' }, t('panel.archiveHint')),
        block(t('panel.archived'), t('panel.noArchived'), archivedActions, archivedEntries, archivedTotal, archivedEntries.length < archivedTotal),
        h('div', { className: 'loci-muted', style: { marginTop: '16px' } }, t('panel.quarantinedHint')),
        block(t('panel.quarantined'), t('panel.noDisputed'), releaseActions, quarantinedEntries, quarantinedTotal, quarantinedEntries.length < quarantinedTotal),
      );
    }
    /**
     * Lay a provenance tree out as a crown: the root (the user) at the base, branches fanning upward.
     *
     * This is a picture, not a list — the previous version was indented rows, which is a list with extra spaces. Angles are
     * allocated by leaf count so a branch with ten sessions gets ten times the arc of a branch with one, and the root sits at the
     * focus of the semicircle: the trunk is the user, and every other level grows out of it.
     *
     * Returns positions in SVG user units; the caller decides the canvas size.
     */
    function treeLayout(tree) {
      const nodes = Array.isArray(tree?.nodes) ? tree.nodes : [];
      if (nodes.length === 0) return null;
      const byId = new Map(nodes.map((node) => [node.id, node]));
      const children = new Map();
      for (const node of nodes) {
        // A node whose parent is missing is a root here, not a dropped branch.
        const parent = node.parentId !== null && byId.has(node.parentId) ? node.parentId : null;
        if (!children.has(parent)) children.set(parent, []);
        children.get(parent).push(node);
      }
      const allRoots = children.get(null) ?? [];
      if (allRoots.length === 0) return null;
      // The real root is the user. Anything else that claims to be a root is an orphan whose provenance row is missing, and it is
      // drawn hanging off the user with a dashed edge — one trunk, with the incomplete branch marked as incomplete.
      const realRoots = allRoots.filter((node) => node.kind === 'user');
      const roots = realRoots.length > 0 ? realRoots : allRoots.slice(0, 1);
      const orphans = allRoots.filter((node) => !roots.includes(node));

      // Level spacing. Smaller rings and a narrower fan make the crown taller than it is wide, which reads as a tree; at the old
      // spacing every node sat at almost the same height and the picture looked like a scatter plot.
      const RING = 96;
      const leaves = new Map();
      const countLeaves = (id, seen) => {
        if (leaves.has(id)) return leaves.get(id);
        if (seen.has(id)) return 1;
        seen.add(id);
        const kids = children.get(id) ?? [];
        const total = kids.length === 0 ? 1 : kids.reduce((sum, kid) => sum + countLeaves(kid.id, seen), 0);
        leaves.set(id, total);
        return total;
      };

      const points = [];
      const edges = [];
      // The semicircle above the root: from -179° to -1°, in screen coordinates (y grows down, so sine is negative upward).
      const sweep = Math.PI * 0.9;
      const start = -Math.PI / 2 - sweep / 2;
      const place = (node, depth, from, to, parent) => {
        const angle = (from + to) / 2;
        const radius = depth * RING + depth * depth * 5;
        const point = {
          id: node.id,
          node,
          depth,
          angle,
          x: Math.cos(angle) * radius,
          y: Math.sin(angle) * radius,
          // A node carries its count as text inside the ball now, so it has to be big enough to hold two digits without a halo of ink.
          radius: depth === 0 ? 12 : 6 + Math.min(6, Math.log2(1 + Number(node.total ?? 0)) * 2.4),
        };
        points.push(point);
        if (parent !== undefined) edges.push({ from: parent, to: point, weight: Number(node.total ?? 0) });
        const kids = children.get(node.id) ?? [];
        if (kids.length === 0) return;
        const total = kids.reduce((sum, kid) => sum + countLeaves(kid.id, new Set()), 0);
        let cursor = from;
        for (const kid of kids) {
          const span = ((to - from) * countLeaves(kid.id, new Set())) / Math.max(1, total);
          place(kid, depth + 1, cursor, cursor + span, point);
          cursor += span;
        }
      };

      // Each root gets its own slice of the fan; a synthetic "unattached" root sits beside the real one rather than on top of it.
      const totalLeaves = roots.reduce((sum, root) => sum + countLeaves(root.id, new Set()), 0);
      let cursor = start;
      for (const root of roots) {
        const span = (sweep * countLeaves(root.id, new Set())) / Math.max(1, totalLeaves);
        place(root, 0, cursor, cursor + span, undefined);
        cursor += span;
      }

      // Orphans hang off the real root, slightly apart, so their counts are visible without pretending the row exists.
      for (const orphan of orphans) {
        const anchor = points.find((point) => point.depth === 0) ?? points[0];
        const angle = anchor === undefined ? 0 : anchor.angle + Math.PI * 0.32;
        const radius = RING * 0.55;
        const point = {
          id: orphan.id,
          node: orphan,
          depth: 1,
          angle,
          x: Math.cos(angle) * radius,
          y: Math.sin(angle) * radius,
          radius: 3.2 + Math.min(5.5, Math.log2(1 + Number(orphan.total ?? 0)) * 2.1),
          orphan: true,
        };
        points.push(point);
        if (anchor !== undefined) edges.push({ from: anchor, to: point, weight: Number(orphan.total ?? 0), orphan: true });
      }

      // Measured from the drawn points, not from depth × step: the outer levels carry an extra spacing term, so a depth-only estimate
      // understates the crown and the fit then clips its top.
      const maxRadius = points.reduce((max, point) => Math.max(max, Math.hypot(point.x, point.y) + point.radius), 0);
      const maxAbsX = points.reduce((max, point) => Math.max(max, Math.abs(point.x) + point.radius + 46), 0);
      return { points, edges, maxRadius, halfWidth: Math.max(maxAbsX, 120), ringStep: RING };
    }

    /** Zoom bounds for the observation window. Below the floor the labels are unreadable; above the ceiling there is nothing new. */
    const MAP_SCALE_MIN = 0.35;
    const MAP_SCALE_MAX = 3;

    /**
     * How much detail the current zoom can carry.
     *
     * Semantic zoom, not a bigger picture: at low zoom the picture answers "what shape is this store" (levels and counts only); at
     * high zoom it answers "what is in this branch" (sessions named, individual memories drawn). This is the pattern the mature
     * tree/graph tools use — zoom changes the information, not the font size.
     */
    function mapDetail(scale) {
      if (scale < 0.6) return 0;
      if (scale < 1.2) return 1;
      return 2;
    }

    /** Zoom about a point, so the thing under the cursor stays under the cursor. */
    function mapZoom(camera, factor, atX, atY) {
      const scale = Math.min(MAP_SCALE_MAX, Math.max(MAP_SCALE_MIN, camera.scale * factor));
      const ratio = scale / camera.scale;
      return { scale, x: atX - (atX - camera.x) * ratio, y: atY - (atY - camera.y) * ratio };
    }

    /** The camera that frames the whole tree inside the window. */
    function mapFit(layout, width, height) {
      const spanX = Math.max(1, layout.halfWidth * 2 + 120);
      const spanY = Math.max(1, layout.maxRadius + 120);
      const scale = Math.min(MAP_SCALE_MAX, Math.min(width / spanX, height / spanY));
      return { scale, x: width / 2, y: height - 46 };
    }

    /** A drag that moved less than this is a click, not a pan. */
    const MAP_CLICK_SLOP = 5;

    /**
     * The memory space as a pannable, zoomable board seen through a fixed window.
     *
     * Six things make it a board rather than a picture, and each one was a complaint first:
     *
     * - the wheel zooms the board and **does not scroll the panel** behind it (a native non-passive listener, because React's
     *   synthetic wheel handler cannot prevent the page scroll);
     * - the cursor is a crosshair, so the point being aimed at is the centre of the cursor rather than a fingertip;
     * - `+ / − / ⌖` are icons, because a board has no room for words;
     * - a **minimap** keeps the reader oriented once the board is bigger than the window;
     * - detail appears as the board grows, and a node's memories are its *own* observations — the deepest node of the path holds
     *   them, which is why sessions now have branches;
     * - the hover card is opaque and readable, because a tooltip you cannot read is noise over the thing you were looking at.
     */
    /**
     * The same tree as indented rows: kind, name, count. No interaction, because the board is where interaction lives.
     */
    function treeRows(tree) {
      const nodes = Array.isArray(tree?.nodes) ? tree.nodes : [];
      if (nodes.length === 0) return [];
      const byId = new Map(nodes.map((node) => [node.id, node]));
      const children = new Map();
      for (const node of nodes) {
        const parent = node.parentId !== null && byId.has(node.parentId) ? node.parentId : '';
        if (!children.has(parent)) children.set(parent, []);
        children.get(parent).push(node);
      }
      const rows = [];
      const visit = (parent, depth, seen) => {
        for (const node of children.get(parent) ?? []) {
          if (seen.has(node.id)) continue;
          seen.add(node.id);
          const name = (node.label && node.label.length > 0 ? node.label : String(node.id)).replace(/:$/, '');
          rows.push(
            h(
              'div',
              { key: node.id, className: 'loci-tree-row', style: { paddingLeft: `${depth * 14}px` }, title: String(node.id) },
              h('span', { className: 'loci-tree-kind' }, node.kind),
              h('span', { className: 'loci-tree-name' }, name.length > 40 ? `${name.slice(0, 39)}…` : name),
              h('span', { className: 'loci-grow' }),
              h('span', { className: 'loci-tree-total' }, String(Number(node.total ?? 0))),
            ),
          );
          visit(node.id, depth + 1, seen);
        }
      };
      visit('', 0, new Set());
      return rows;
    }

/**
 * The clock axis, after the video-timeline pattern the user pointed at:
 *
 * - a **dense ruler**: one line per step, majors taller with a μ label, minors short — the tick density is chosen from the window width,
 *   so a narrow window gets finer ticks instead of four lonely labels;
 * - a **centred playhead** (the newest value sits at the right edge, the axis slides under it);
 * - **wheel pans, Alt+wheel zooms around the pointer**, both eased over ~260 ms rather than jumping;
 * - an **overview strip** under the axis: the whole clock, the bars, and a draggable window showing where the reader is — the missing
 *   "map" that made pan/zoom feel blind;
 * - after a few idle seconds the window glides back to the default span and the newest step.
 */
function MuTimeline({ rows, t }) {
  const all = Array.isArray(rows) ? rows : [];
  const total = all.length;
  const defaultSpan = Math.min(12, Math.max(1, total));
  const initial = { end: total, span: defaultSpan };
  const [view, setView] = useState(initial);
  const [linkedMu, setLinkedMu] = useState(null);
  useEffect(() => linkSubscribe(({ mu, source: origin }) => setLinkedMu(origin === 'tree' ? mu : null)), []);
  useEffect(() => {
    if (typeof setTimeout !== 'function') return undefined;
    if (linkedMu !== null) {
      clearTimeout(idleId.current);
      return undefined;
    }
    scheduleReset();
    return undefined;
    // scheduleReset is stable enough for this purpose: it reads refs, not render values.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [linkedMu]);
  // One persistent loop owns the motion. Wheel and drag only move the *target*; the loop follows it with a spring, so a burst of wheel
  // events or a fast drag reads as one damped glide instead of a series of restarted 260 ms tweens (that stutter was the complaint).
  const target = useRef({ ...initial });
  const shown = useRef({ ...initial });
  // A tween that can be re-aimed mid-flight: every wheel notch or drag move sets a new goal and restarts the clock from wherever the view
  // is at that moment. That is what makes a burst of input one continuous glide — the previous spring oscillated (it overshot and
  // rebounded, which read as a stutter).
  const from = useRef({ ...initial });
  const started = useRef(0);
  const running = useRef(false);
  const dragging = useRef(false);
  const detentDone = useRef(false);
  const host = useRef(null);
  const drag = useRef(null);
  const idleId = useRef(0);
  // Mirrors `linkedMu` for the reset timer: a hover is an interaction even though it does not move the window.
  const linkedRef = useRef(null);
  linkedRef.current = linkedMu;
  // The idle reset also waits while the pointer is anywhere on the axis panel, not only on a bar.
  const pointerOverRef = useRef(false);
  const durationRef = useRef(180);

  const clampView = (candidate) => {
    const span = Math.max(2, Math.min(total, candidate.span));
    return { end: Math.max(span, Math.min(total, candidate.end)), span };
  };

  const easeOut = (k) => 1 - Math.pow(1 - k, 3);

  const loop = (now) => {
    // Short by design: a wheel notch or a snap should read as a click, not as a spring.
    const duration = durationRef.current;
    const k = Math.min(1, (now - started.current) / duration);
    const eased = easeOut(k);
    shown.current = {
      end: from.current.end + (target.current.end - from.current.end) * eased,
      span: from.current.span + (target.current.span - from.current.span) * eased,
    };
    setView({ ...shown.current });
    if (k < 1) {
      requestAnimationFrame(loop);
      return;
    }
    running.current = false;
    // A soft detent: once the glide has arrived, pull the last fraction onto a whole step. The axis "clicks" into place instead of
    // resting between two memories.
    if (!dragging.current && !detentDone.current) {
      const goal = target.current;
      const nearest = Math.round(goal.end);
      const distance = Math.abs(nearest - goal.end);
      if (distance > 0.02 && distance < 0.3 && nearest >= goal.span && nearest <= total) {
        detentDone.current = true;
        aimAt({ end: nearest, span: goal.span });
      }
    }
  };

  const ensureLoop = () => {
    if (running.current) return;
    if (typeof requestAnimationFrame !== 'function') {
      shown.current = { ...target.current };
      setView({ ...target.current });
      return;
    }
    running.current = true;
    started.current = performance.now();
    requestAnimationFrame(loop);
  };

  // No easing while a pointer owns the window: set the state and let the next frame render it.
  const applyNow = (next) => {
    const goal = clampView(next);
    target.current = goal;
    from.current = { ...goal };
    shown.current = { ...goal };
    detentDone.current = true;
    setView({ ...goal });
  };

  const aimAt = (next) => {
    const goal = clampView(next);
    detentDone.current = false;
    // Re-aim from where the view actually is, so overlapping inputs blend instead of restarting from the previous start point.
    from.current = { ...shown.current };
    target.current = goal;
    ensureLoop();
  };

  const scheduleReset = () => {
    if (typeof setTimeout !== 'function') return;
    clearTimeout(idleId.current);
    // Standing still means "show me now": back to the default window, gliding to the newest clock value. While the pointer is on a bar the
    // user is *using* the axis, so the reset waits: otherwise it yanks the window out from under the link they are reading.
    idleId.current = setTimeout(() => {
      if (linkedRef.current !== null || pointerOverRef.current) {
        scheduleReset();
        return;
      }
      aimAt({ end: total, span: defaultSpan });
    }, 4200);
  };

  // The tree points at an event: bring that bar into the window. The bar is the marker, so no separate guide is drawn.
  useEffect(() => {
    if (linkedMu === null || total === 0) return;
    let best = -1;
    let distance = Infinity;
    for (let index = 0; index < all.length; index += 1) {
      const next = Math.abs(Number(all[index].mu) - linkedMu);
      if (next < distance) {
        distance = next;
        best = index;
      }
    }
    if (best < 0 || distance > 1.5) return;
    const current = shown.current;
    const start = current.end - current.span;
    if (best >= start + 0.5 && best <= current.end - 0.5) return;
    // Direct, not a glide: the reader asked "where is this", not "show me a transition".
    applyNow({ end: Math.max(current.span, Math.min(total, best + current.span / 2)), span: current.span });
    // applyNow/all are render-scope; the trigger is the moment and the trail length.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [linkedMu, total]);

  // React's wheel is passive, and this one must prevent the page from scrolling while the axis moves.
  useEffect(() => {
    const node = host.current;
    if (node === null || typeof node.addEventListener !== 'function' || typeof document === 'undefined') return undefined;
    const onWheel = (event) => {
      event.preventDefault();
      // Drags accumulate on the target, so two notches in quick succession are one continuous movement rather than two animations.
      if (event.altKey) {
        const rect = node.getBoundingClientRect();
        const fraction = Math.max(0, Math.min(1, (event.clientX - rect.left) / Math.max(1, rect.width)));
        const anchor = target.current.end - target.current.span + target.current.span * fraction;
        durationRef.current = 150;
        const span = Math.max(2, Math.min(total, event.deltaY > 0 ? target.current.span / 1.18 : target.current.span * 1.18));
        aimAt({ span, end: anchor + span * (1 - fraction) });
      } else {
        // One notch, one step: the detent is the step itself.
        durationRef.current = 150;
        const stepped = Math.round(target.current.end) + (event.deltaY > 0 ? 1 : -1);
        aimAt({ ...target.current, end: stepped });
      }
      scheduleReset();
    };
    node.addEventListener('wheel', onWheel, { passive: false });
    return () => node.removeEventListener('wheel', onWheel);
  });

  // While a grip is held the window is set from the pointer's own position on the strip, not from an accumulated delta: the handle sits
  // exactly under the cursor, with no easing lag ("don't compute a travel distance, just follow the mouse").
  const beginDrag = (event, mode) => {
    event.preventDefault?.();
    dragging.current = true;
    drag.current = { mode, x: event.clientX, view: { ...target.current } };
    const stepAt = (clientX) => {
      const node = host.current;
      if (node === null || typeof node.getBoundingClientRect !== 'function') return null;
      const rect = node.getBoundingClientRect();
      const user = ((clientX - rect.left) / Math.max(1, rect.width)) * width;
      return Math.max(0, Math.min(total, ((user - 12) / Math.max(1, width - 24)) * total));
    };
    const move = (next) => {
      if (drag.current === null) return;
      const started = drag.current;
      // One pixel of pointer travel is one pixel of overview strip, so a grip follows the cursor. Scaling by the span instead made a
      // few pixels of movement shrink the window by whole steps ("mouse barely moved, the left edge flew").
      if (started.mode === 'pan') {
        // CSS pixels on screen are not SVG user units: the strip is width units wide but ect.width pixels. Without this ratio the
        // pill travelled 1.67x the cursor. The grips already map through stepAt.
        const view = host.current;
        const rect = view !== null && typeof view.getBoundingClientRect === 'function' ? view.getBoundingClientRect() : null;
        const perPixel = (total / Math.max(1, width - 24)) * (width / Math.max(1, rect === null ? width : rect.width));
        const delta = (next.clientX - started.x) * perPixel;
        // The pill IS the window: dragging it right moves the window right (the chart underneath slides the other way, like a scrollbar thumb).
        applyNow({ ...started.view, end: started.view.end + delta });
        clearTimeout(idleId.current);
        return;
      }
      const step = stepAt(next.clientX);
      if (step === null) return;
      if (started.mode === 'right') {
        // The right grip IS the right edge: put that edge under the cursor and keep the left one where it was.
        applyNow({ span: step - (started.view.end - started.view.span), end: step });
      } else {
        // The left grip IS the left edge: keep the right one and let the span fall out of the distance.
        applyNow({ span: started.view.end - step, end: started.view.end });
      }
      // The pointer owns the target while it is down; the loop still supplies the damping.
      clearTimeout(idleId.current);
    };
    const up = () => {
      drag.current = null;
      dragging.current = false;
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', up);
      // The click: land on a whole step when the hand lets go. Short, so it reads as a detent rather than a correction.
      durationRef.current = 120;
      aimAt({ end: Math.round(target.current.end), span: Math.round(target.current.span) });
      scheduleReset();
    };
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', up);
  };

  if (total === 0) return h('div', { className: 'loci-trail-empty' }, t('panel.noTrail'));

  const span = Math.max(2, Math.min(total, view.span));
  const end = Math.max(span, Math.min(total, view.end));
  // Fractional start: everything below is positioned by `xFor`, which is what makes the pan continuous instead of steppy.
  const startIndex = Math.max(0, end - span);
  const first = Math.max(0, Math.floor(startIndex));
  const slice = all.slice(first, Math.min(total, Math.ceil(end)));
  // The bar the tree is pointing at. Only when it is really the same moment (±1.5 μ): a nearest neighbour from another hour would be a lie.
  const linkedIndex = (() => {
    if (linkedMu === null || all.length === 0) return -1;
    let best = -1;
    let distance = Infinity;
    for (let index = 0; index < all.length; index += 1) {
      const next = Math.abs(Number(all[index].mu) - linkedMu);
      if (next < distance) {
        distance = next;
        best = index;
      }
    }
    return distance <= 1.5 ? best : -1;
  })();
  const peak = Math.max(1, ...slice.map((row) => Number(row.add ?? 0) + Number(row.use ?? 0)));
  const width = 560;
  const height = 96;
  const padBottom = 44;
  // A clock strip, not a bar chart: the bars are marks under the ruler, so the plot is short.
  const plotH = 34;
  // A little empty scale on both sides: the axis fades at its edges, and without the extra room the oldest/newest bar sits inside the fade.
  const PAD = 0.6;
  const xFor = (index) => 12 + ((index - startIndex + PAD) / (span + PAD * 2)) * (width - 24);
  // One step in screen units, for the guide line that links the tree to a bar.
  const slotPx = (width - 24) / span;
  const granted = slice.reduce((sum, row) => sum + Number(row.add ?? 0), 0);
  const spent = slice.reduce((sum, row) => sum + Number(row.use ?? 0), 0);

  // Tick density: a major every 1/2/5/10 steps so a narrow window does not end up with four labels far apart.
  const majorStep = [1, 2, 5, 10, 20, 50].find((step) => slice.length / step <= 8) ?? 50;

  // The overview strip: the whole clock in one line, the window as a draggable box.
  const overviewH = 22;
  const overviewSlot = (width - 24) / Math.max(1, total);
  // Fractional: a floor() here quantised the slider to whole steps, so the pill jumped while the bars glided.
  const windowX = 12 + (startIndex / Math.max(1, total)) * (width - 24);
  const windowW = Math.max(6, (span / Math.max(1, total)) * (width - 24));

  return h(
    'div',
    { className: 'loci-trail-card' },
    h(
      'div',
      { className: 'loci-trail-head' },
      h(
        'span',
        { className: 'loci-trail-legend' },
        h('i', { className: 'loci-trail-dot is-add' }),
        t('panel.trailWritten'),
        h('i', { className: 'loci-trail-dot is-use' }),
        t('panel.trailUsed'),
      ),
      h('span', { className: 'loci-grow' }),
      h('span', { className: 'loci-trail-peak' }, t('panel.trailWindow').replace('{n}', String(Math.round(span))).replace('{of}', String(total))),
    ),
    h(
      'div',
      {
        className: 'loci-trail-host',
        ref: host,
        title: t('panel.trailHint'),
        onMouseEnter: () => {
          pointerOverRef.current = true;
          clearTimeout(idleId.current);
        },
        onMouseLeave: () => {
          pointerOverRef.current = false;
          linkEmit(null, 'timeline');
          scheduleReset();
        },
      },
      h(
        'svg',
        { className: 'loci-trail-svg', viewBox: `0 0 ${width} ${height}`, role: 'img', 'aria-label': 'memory clock timeline' },
        h(
          'defs',
          null,
          // theme-check:data-spectrum — see the used-bar rule.
          h(
            'linearGradient',
            { id: 'loci-used-grad', x1: '0', y1: '0', x2: '0', y2: '1' },
            h('stop', { offset: '0', stopColor: '#8b7cf0', stopOpacity: '0.95' }),
            h('stop', { offset: '1', stopColor: '#5b48b8', stopOpacity: '0.9' }),
          ),
          h(
            'linearGradient',
            { id: 'loci-window-grad', x1: '0', y1: '0', x2: '1', y2: '0' },
            h('stop', { offset: '0', stopColor: 'var(--pd-card-warn, var(--dsw-alias-state-warn-primary))', stopOpacity: '0.22' }),
            h('stop', { offset: '1', stopColor: 'var(--pd-card-success, var(--dsw-alias-state-success-primary))', stopOpacity: '0.22' }),
          ),
          h(
            'linearGradient',
            { id: 'loci-bar-add', x1: '0', y1: '0', x2: '0', y2: '1' },
            h('stop', { offset: '0', stopColor: 'var(--pd-card-warn, var(--dsw-alias-state-warn-primary))', stopOpacity: '0.95' }),
            h('stop', { offset: '1', stopColor: 'var(--pd-card-warn, var(--dsw-alias-state-warn-primary))', stopOpacity: '0.3' }),
          ),
          h(
            'linearGradient',
            { id: 'loci-bar-sweep', gradientUnits: 'userSpaceOnUse', x1: '12', y1: '0', x2: String(width - 12), y2: '0' },
            h('stop', { offset: '0', stopColor: 'var(--pd-card-warn, var(--dsw-alias-state-warn-primary))', stopOpacity: '0.9' }),
            h('stop', { offset: '0.55', stopColor: 'var(--pd-card-warn, var(--dsw-alias-state-warn-primary))', stopOpacity: '0.75' }),
            h('stop', { offset: '1', stopColor: 'var(--pd-card-success, var(--dsw-alias-state-success-primary))', stopOpacity: '0.85' }),
          ),
          h(
            'linearGradient',
            { id: 'loci-bar-use-legacy', x1: '0', y1: '0', x2: '0', y2: '1' },
            h('stop', { offset: '0', stopColor: 'var(--pd-card-success, var(--dsw-alias-state-success-primary))', stopOpacity: '0.95' }),
            h('stop', { offset: '1', stopColor: 'var(--pd-card-success, var(--dsw-alias-state-success-primary))', stopOpacity: '0.3' }),
          ),
        ),
        ...slice.map((row, index) => {
          const add = Number(row.add ?? 0);
          const use = Number(row.use ?? 0);
          const stepPx = (width - 24) / span;
          const barW = Math.max(1.4, Math.min(10, stepPx * 0.36));
          const x = xFor(first + index) + (stepPx - barW) / 2;
          const addH = add === 0 ? 0 : Math.max(1.2, (add / peak) * plotH);
          const useH = use === 0 ? 0 : Math.max(1.2, (use / peak) * plotH);
          return h(
            'g',
            {
              key: `trail-${index}`,
              className: `loci-trail-bar${linkedIndex === first + index ? ' is-linked' : linkedIndex >= 0 ? ' is-dimmed' : ''}`,
            },
            h('rect', { x: x.toFixed(1), y: (10 + plotH - addH).toFixed(1), width: barW.toFixed(1), height: addH.toFixed(1), rx: 2, fill: 'url(#loci-bar-sweep)' }),
            h('rect', { className: 'loci-trail-use', x: x.toFixed(1), y: (10 + plotH - addH - useH).toFixed(1), width: barW.toFixed(1), height: useH.toFixed(1), rx: 2 }),
            h('title', null, `μ ${Number(row.mu).toFixed(1)} · ${row.reason} · +${add} new · +${use} use`),
            // The hit target is LAST, so it is above the painted rects: painted children would otherwise swallow the pointer and leave
            // only the rounded corners exposed — the "small sliver near the edge" that made the link feel haunted. It covers the whole
            // stack (written + used), so the tree follows the bar wherever the pointer is on it.
            h('rect', {
              x: x.toFixed(1),
              y: (10 + plotH - Math.max(addH + useH, 1)).toFixed(1),
              width: barW.toFixed(1),
              height: Math.max(addH + useH, 1).toFixed(1),
              fill: 'transparent',
              pointerEvents: 'all',
              onMouseEnter: () => linkEmit(Number(row.mu), 'timeline'),
              onMouseLeave: () => linkEmit(null, 'timeline'),
            }),
          );
        }),
        // The ruler is drawn like a dial scale: an inset groove behind the ticks, a light lip on top of it, then two-tone ticks —
        // hairline minors and heavier majors. That is what makes it read as an instrument rather than a row of hairlines.

        // The ruler: a line at every step boundary, three shorter sub-ticks between them, and a μ label on majors.
        ...(() => {
          const marks = [];
          for (let index = Math.max(0, Math.ceil(startIndex)); index <= Math.min(total - 1, Math.floor(end)); index += 1) {
            const x = xFor(index);
            const major = index % majorStep === 0;
            marks.push(
              h('line', {
                key: `tick-${index}`,
                x1: x.toFixed(1),
                x2: x.toFixed(1),
                y1: 10 + plotH + 2,
                y2: (10 + plotH + (major ? 8 : 5)).toFixed(1),
                className: major ? 'loci-trail-tickmark is-major' : 'loci-trail-tickmark',
              }),
            );
            if (major) {
              marks.push(
                h(
                  'text',
                  { key: `label-${index}`, x: x.toFixed(1), y: 10 + plotH + 22, textAnchor: 'middle', className: 'loci-trail-tick' },
                  `${Number(all[index].mu).toFixed(0)} μ`,
                ),
              );
            }
            // The fine scale: eight divisions per step, like a dial or a ruler at a fixed zoom — every fourth one is a mid tick,
            // every eighth is the step tick above. Dense enough to read as a scale, still one line every few pixels.
            if (index < total - 1) {
              for (let part = 1; part < 8; part += 1) {
                const subX = xFor(index + part / 8);
                const mid = part === 4;
                marks.push(
                  h('line', {
                    key: `subtick-${index}-${part}`,
                    x1: subX.toFixed(1),
                    x2: subX.toFixed(1),
                    y1: 10 + plotH + 2,
                    y2: (10 + plotH + (mid ? 6 : 4)).toFixed(1),
                    className: mid ? 'loci-trail-subtick is-mid' : 'loci-trail-subtick',
                  }),
                );
              }
            }
          }
          return marks;
        })(),
        h('line', { x1: 12, x2: width - 12, y1: 10 + plotH + 2, y2: 10 + plotH + 2, className: 'loci-trail-axis' }),
        // The clock keeps moving: the newest end breathes, so "now" is visibly alive even when nothing is being written.
        end >= total - 0.5
          ? h('circle', {
              cx: (width - 12).toFixed(1),
              cy: (10 + plotH + 2).toFixed(1),
              r: 2.4,
              className: 'loci-trail-live',
            })
          : null,
        // Overview: a rounded rail, the whole clock as hairlines, and the window as a pale draggable pill.
        h('rect', { x: 12, y: 10 + plotH + 25, width: width - 24, height: 10, rx: 5, className: 'loci-trail-overview-rail' }),
        ...all.map((row, index) => {
          // Distance from the window's centre, normalised: 0 at the centre, 1 at the window edge, >1 outside.
          const centre = (windowX + windowW / 2);
          const half = Math.max(1, windowW / 2);
          const x = 12 + index * overviewSlot + overviewSlot / 2;
          const distance = Math.abs(x - centre) / half;
          // Under the glass: taller and stronger. Toward the rim: shorter and thinner, like a lens edge — until it is plain background.
          const lift = Math.max(0, 1 - distance);
          const height = 3 + lift * 8;
          // Four steps, expressed as classes: the value still follows the glass falloff, but React never writes element.style here.
          const bucket = Math.min(3, Math.max(0, Math.floor(lift * 4)));
          return h('line', {
            key: `mini-${index}`,
            x1: x.toFixed(1),
            x2: x.toFixed(1),
            y1: (10 + plotH + 30 - height / 2).toFixed(1),
            y2: (10 + plotH + 30 + height / 2).toFixed(1),
            className: `loci-trail-mini is-${bucket}`,
          });
        }),
        h('rect', {
          x: windowX.toFixed(1),
          y: 10 + plotH + 24,
          width: windowW.toFixed(1),
          height: 12,
          rx: 6,
          className: 'loci-trail-window',
          onPointerDown: (event) => beginDrag(event, 'pan'),
        }),
        h('rect', { x: (windowX + 2).toFixed(1), y: 10 + plotH + 27, width: 2.5, height: 6, rx: 1.25, className: 'loci-trail-grip is-left', onPointerDown: (event) => beginDrag(event, 'left') }),
        h('rect', { x: (windowX + windowW - 4.5).toFixed(1), y: 10 + plotH + 27, width: 2.5, height: 6, rx: 1.25, className: 'loci-trail-grip is-right', onPointerDown: (event) => beginDrag(event, 'right') }),
      ),
    ),
    h(
      'div',
      { className: 'loci-trail-caption' },
      t('panel.trailCaption')
        .replace('{from}', slice.length > 0 ? Number(slice[0].mu).toFixed(1) : '0')
        .replace('{to}', slice.length > 0 ? Number(slice[slice.length - 1].mu).toFixed(1) : '0')
        .replace('{add}', String(granted))
        .replace('{use}', String(spent)),
    ),
  );
}

    function MemoryMap({ tree, t, onOpen, muNow }) {
      // A node's moment: the youngest entry it contains. It is the only mapping the two views share honestly — the axis counts clock,
      // the tree counts provenance, and an entry's birth is the point both can name.
      const momentOf = (node) => {
        const entries = Array.isArray(node?.memories) ? node.memories : [];
        let youngest = null;
        for (const entry of entries) {
          const age = Number(entry?.age);
          if (Number.isFinite(age) && (youngest === null || age < youngest)) youngest = age;
        }
        return youngest === null || !Number.isFinite(Number(muNow)) ? null : Number(muNow) - youngest;
      };
      const [linkedMu, setLinkedMu] = useState(null);
      useEffect(() => linkSubscribe(({ mu, source: origin }) => setLinkedMu(origin === 'timeline' ? mu : null)), []);
      const layout = useMemo(() => treeLayout(tree), [tree]);
      // The window follows the drawing: full panel width, and only as tall as the crown needs. A fixed square was always wrong — it was
      // too tall for this crown (most of it below the fold) and too narrow once the crown widened.
      const width = 960;
      const crownHeight = layout === null ? 420 : layout.maxRadius + 150;
      const crownWidth = layout === null ? 960 : layout.halfWidth * 2 + 160;
      const height = Math.round(Math.min(760, Math.max(300, (width * crownHeight) / Math.max(1, crownWidth))));
      const fit = layout === null ? null : mapFit(layout, width, height);
      const [camera, setCamera] = useState(() => fit);
      // Set the moment the reader pans or zooms: after that, a refit would undo their view.
      const cameraTouched = useRef(false);
      const fitKey = layout === null ? 0 : layout.points.length;
      useEffect(() => {
        if (fit === null || cameraTouched.current) return;
        setCamera(fit);
        // Only when the drawing changes size, not on every render.
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [fitKey]);
      const [hover, setHover] = useState(null);
      // The node the clock axis is pointing at: nearest in clock time, not in the drawing, because the drawing is provenance.
      // The axis points at a *moment*. The closest thing that has one is an entry (memory-level); a node is the fallback when no single
      // entry is close enough. Both are reported so the drawing can light the exact leaf when there is one.
      const linkedHit =
        linkedMu === null || layout === null
          ? null
          : (() => {
              let leaf = null;
              let node = null;
              for (const point of layout.points) {
                const entries = Array.isArray(point.node.memories) ? point.node.memories : [];
                for (const entry of entries) {
                  const age = Number(entry?.age);
                  if (!Number.isFinite(age) || !Number.isFinite(Number(muNow))) continue;
                  const distance = Math.abs(Number(muNow) - age - linkedMu);
                  if (leaf === null || distance < leaf.distance) leaf = { pointId: point.id, entryId: entry.id, distance };
                }
                const moment = momentOf(point.node);
                if (moment === null) continue;
                const distance = Math.abs(moment - linkedMu);
                if (node === null || distance < node.distance) node = { id: point.id, distance };
              }
              if (leaf !== null && leaf.distance <= 1.5) return { id: leaf.pointId, entryId: leaf.entryId };
              if (node !== null && node.distance <= 1.5) return { id: node.id, entryId: null };
              return null;
            })();
      const linkedId = linkedHit?.id ?? null;
      const linkedEntryId = linkedHit?.entryId ?? null;
      // Pointing the tree at the axis is opt-in per surface: the card has no axis to talk to.
      const linkListenEnabled = true;
      const [selected, setSelected] = useState(null);
    // Fullscreen belongs to the screen, not to the page: requestFullscreen on this shell, ESC leaves it, and the board keeps working while
    // it is up. Clicking a memory there opens a pane over the board instead of navigating away from the expanded view.
    const shellRef = useRef(null);
    const [fullscreen, setFullscreen] = useState(false);
    const [peekId, setPeekId] = useState(null);
    // Where the pane should sit, in shell coordinates. Null keeps the CSS default (top-right) for a peek opened without a pointer.
    const [peekAt, setPeekAt] = useState(null);
    const [peek, setPeek] = useState(null);

    useEffect(() => {
      if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined;
      const onChange = () => setFullscreen(document.fullscreenElement === shellRef.current);
      document.addEventListener('fullscreenchange', onChange);
      return () => document.removeEventListener('fullscreenchange', onChange);
    }, []);

    useEffect(() => {
      if (peekId === null || typeof fetch !== 'function') {
        setPeek(null);
        return undefined;
      }
      let cancelled = false;
      fetch('/api/loci/item?id=' + encodeURIComponent(peekId), { credentials: 'same-origin' })
        .then((response) => (response.ok ? response.json() : null))
        .then((payload) => {
          if (!cancelled) setPeek(payload?.entry ?? null);
        })
        .catch(() => {
          if (!cancelled) setPeek(null);
        });
      return () => {
        cancelled = true;
      };
    }, [peekId]);

    // In fullscreen the pane is a floating aside; the click that dismisses it is any click that is neither inside it nor on the memory it
    // describes. Without this it could only be closed by its own ×, which is the wrong model for a transient glance.
    useEffect(() => {
      if (peekId === null || typeof document === 'undefined') return undefined;
      const onDown = (event) => {
        const target = event.target;
        if (target === null || typeof target.closest !== 'function') return;
        if (target.closest('.loci-peek') !== null) return;
        if (target.closest(`[data-memory-id="${peekId}"]`) !== null) return;
        setPeekId(null);
        setPeekAt(null);
      };
      document.addEventListener('pointerdown', onDown, true);
      return () => document.removeEventListener('pointerdown', onDown, true);
    }, [peekId]);
      const [dragging, setDragging] = useState(null);
      const hostRef = useRef(null);

      // A non-passive wheel listener: without `passive: false` Chromium ignores preventDefault and the stats page scrolls under the
      // pointer while the board is being zoomed. The synthetic handler below stays for the render tests, which have no DOM.
      useEffect(() => {
        const host = hostRef.current;
        if (host === null || host === undefined || typeof host.addEventListener !== 'function') return undefined;
        const onNativeWheel = (event) => {
          // Ctrl is the panel's zoom, not the board's: letting both run made one gesture do two things.
          if (event.ctrlKey === true) return;
          event.preventDefault();
          // Stop here: the root-delegated React handler would otherwise apply the same gesture a second time.
          event.stopPropagation();
          const rect = host.getBoundingClientRect();
          const px = ((event.clientX - rect.left) * width) / Math.max(1, rect.width);
          const py = ((event.clientY - rect.top) * height) / Math.max(1, rect.height);
          const factor = Math.exp(-event.deltaY * 0.0015);
          cameraTouched.current = true;
          setCamera((current) => mapZoom(current ?? fit, factor, px, py));
        };
        host.addEventListener('wheel', onNativeWheel, { passive: false });
        return () => host.removeEventListener('wheel', onNativeWheel);
      }, [fit]);

      if (layout === null || camera === null) return null;

      const detail = mapDetail(camera.scale);
      const selectedPoint = selected === null ? undefined : layout.points.find((point) => point.id === selected);
      const selectedNode = selectedPoint?.node;
      const memoryOf = (point) => (Array.isArray(point.node.memories) ? point.node.memories : []);

      const toBoard = (event) => {
        const rect = event?.currentTarget?.getBoundingClientRect?.() ?? { left: 0, top: 0, width, height };
        // Board units, for hit-testing against the drawing…
        const px = ((event?.clientX ?? 0) - rect.left) * (width / Math.max(1, rect.width));
        const py = ((event?.clientY ?? 0) - rect.top) * (height / Math.max(1, rect.height));
        // …and CSS pixels, for placing an HTML overlay inside the same box.
        const cx = (event?.clientX ?? 0) - rect.left;
        const cy = (event?.clientY ?? 0) - rect.top;
        return { px, py, cx, cy, boxW: rect.width ?? width, boxH: rect.height ?? height };
      };

      const onWheel = (event) => {
        if (event?.ctrlKey === true) return;
        event?.preventDefault?.();
        const { px, py } = toBoard(event);
        const factor = Math.exp(-(event?.deltaY ?? 0) * 0.0015);
        cameraTouched.current = true;
      setCamera((current) => mapZoom(current ?? camera, factor, px, py));
      };

      const onPointerDown = (event) => {
        if (event?.button !== undefined && event.button !== 0) return;
        const { px, py } = toBoard(event);
        cameraTouched.current = true;
      setDragging({ startX: px, startY: py, camX: camera.x, camY: camera.y, moved: 0 });
      };

      const onPointerMove = (event) => {
        if (dragging === null) return;
        const { px, py } = toBoard(event);
        const dx = px - dragging.startX;
        const dy = py - dragging.startY;
        if (Math.abs(dx) + Math.abs(dy) > MAP_CLICK_SLOP) dragging.moved = 1;
        setCamera({ ...camera, x: dragging.camX + dx, y: dragging.camY + dy });
      };

      const onPointerUp = () => setDragging(null);

      const leavesOf = (point) => {
        const memories = memoryOf(point);
        const count = memories.length;
        const spread = Math.min(0.62, 0.11 * Math.max(1, count));
        return memories.map((memory, index) => {
          const angle = point.angle + (count === 1 ? 0 : (index / (count - 1) - 0.5) * spread);
          const distance = point.radius + 22 + (index % 3) * 11;
          return { memory, x: point.x + Math.cos(angle) * distance, y: point.y + Math.sin(angle) * distance };
        });
      };

      // The full name, for the hover card: a card that repeats the canvas ellipsis tells the reader nothing new.
      const fullLabelOf = (point) => {
        const raw = typeof point.node.label === 'string' && point.node.label.length > 0 ? point.node.label : String(point.node.id);
        return raw.replace(/:$/, '');
      };
      // The canvas label, shortened only as far as the canvas requires. An agent is "dsh@0.2.2-rc.5" rather than "DeepSeek
      // Harness …": the product name is the same on every agent node, and the version is the part that differs.
      const labelOf = (point) => {
        const text = fullLabelOf(point);
        if (point.node.kind === 'session') {
          // A session is named by its title when one was recorded; otherwise by its id, shortened — never by a memory it holds.
          const bare = text.replace(/^session:/, '');
          const compact = /^[0-9a-f-]{8,}$/i.test(bare) ? bare.slice(0, 8) : bare;
          return `session · ${compact}`;
        }
        const compact = point.node.kind === 'agent' ? text.replace(/^DeepSeek Harness\s*/i, 'dsh@') : text;
        return compact.length > 28 ? `${compact.slice(0, 27)}…` : compact;
      };

      const totalOf = (point) => Number(point.node.total ?? 0);
      const showLabel = (point) => {
        if (detail === 0) return point.depth <= 2;
        if (detail === 1) return point.depth <= 4;
        return true;
      };

      // The minimap needs the board's extent in world units, and the window's footprint expressed in those same units.
      const extent = {
        minX: Math.min(...layout.points.map((point) => point.x - point.radius - 30)),
        maxX: Math.max(...layout.points.map((point) => point.x + point.radius + 30)),
        minY: Math.min(...layout.points.map((point) => point.y - point.radius - 30)),
        maxY: Math.max(...layout.points.map((point) => point.y + point.radius + 60)),
      };
      const miniW = 132;
      const miniH = 92;
      const miniScale = Math.min(miniW / Math.max(1, extent.maxX - extent.minX), miniH / Math.max(1, extent.maxY - extent.minY));
      const miniX = (x) => (x - extent.minX) * miniScale;
      const miniY = (y) => (y - extent.minY) * miniScale;
      const viewportWorld = {
        x: (0 - camera.x) / camera.scale,
        y: (0 - camera.y) / camera.scale,
        w: width / camera.scale,
        h: height / camera.scale,
      };

      // A linked node lights the same ancestor path a hover does: one gesture, one picture.
      const focusId = hover?.id ?? linkedId ?? selected ?? null;
      const byPointId = new Map(layout.points.map((point) => [point.id, point]));
      const focusChain = new Set();
      if (focusId !== null) {
        let cursor = byPointId.get(focusId) ?? null;
        let hops = 0;
        while (cursor !== undefined && cursor !== null && hops < 64) {
          focusChain.add(cursor.id);
          const parentId = cursor.node?.parentId ?? null;
          cursor = parentId === null ? null : byPointId.get(parentId) ?? null;
          hops += 1;
        }
      }
      const onPath = (id) => focusChain.has(id);
      return h(
        'div',
        {
          // One element is both the board and the fullscreen target. Declaring `ref`/`className` twice in one object silently kept the
          // later pair, which is why the button did nothing.
          ref: (node) => {
            shellRef.current = node;
            hostRef.current = node;
          },
          className: `loci-map-shell loci-map${dragging === null ? '' : ' is-dragging'}${fullscreen ? ' is-fullscreen' : ''}`,
          // The window's height follows the crown's aspect, so a wide shallow tree gets a wide shallow window instead of a square whose
          // lower half is always below the fold.
          style: { aspectRatio: `${width} / ${height}` },
          onWheel,
          onPointerDown,
          onPointerMove,
          onPointerUp,
          onPointerLeave: () => {
            setDragging(null);
            setHover(null);
          },
        },
        h(
          'svg',
          { className: 'loci-map-svg', viewBox: `0 0 ${width} ${height}`, role: 'img', 'aria-label': 'memory space' },
          h(
            'g',
            { transform: `translate(${camera.x} ${camera.y}) scale(${camera.scale})` },
            ...Array.from({ length: Math.max(1, Math.round(layout.maxRadius / (layout.ringStep ?? 96))) }, (_, index) =>
              h('circle', { key: `ring-${index}`, r: (index + 1) * (layout.ringStep ?? 96), fill: 'none', stroke: 'currentColor', strokeWidth: 0.6, opacity: 0.1 }),
            ),
            ...layout.edges.map((edge, index) => {
              const step = layout.ringStep ?? 96;
              const mx = Math.cos(edge.to.angle) * ((edge.from.depth + 0.55) * step);
              const my = Math.sin(edge.to.angle) * ((edge.from.depth + 0.55) * step);
              // Both ends on the chain: the path from the root to the hovered node, not the single edge touching it.
              const highlighted = focusChain.size > 0 && onPath(edge.to.id) && onPath(edge.from.id);
              const dimmed = focusChain.size > 0 && !highlighted;
              const d = `M ${edge.from.x.toFixed(1)} ${edge.from.y.toFixed(1)} Q ${mx.toFixed(1)} ${my.toFixed(1)} ${edge.to.x.toFixed(1)} ${edge.to.y.toFixed(1)}`;
              const width = Math.min(3.2, 1 + Math.log2(1 + edge.weight) * 0.6);
              // Flow: a wide, faint underlay gives the branch body; the core line rides on top; the active path carries a travelling dash.
              return h(
                'g',
                { key: `edge-${index}`, className: 'loci-map-branch' },
                h('path', {
                  d,
                  fill: 'none',
                  stroke: highlighted ? 'var(--pd-card-accent, var(--dsw-alias-brand-primary))' : 'currentColor',
                  strokeWidth: width + 5,
                  strokeLinecap: 'round',
                  opacity: highlighted ? 0.14 : dimmed ? 0.03 : 0.07,
                  className: 'loci-map-edge-under',
                }),
                h('path', {
                  d,
                  fill: 'none',
                  stroke: highlighted ? 'var(--pd-card-accent, var(--dsw-alias-brand-primary))' : 'currentColor',
                  strokeWidth: width,
                  strokeDasharray: edge.orphan === true ? '3 3' : undefined,
                  strokeLinecap: 'round',
                  opacity: highlighted ? 0.95 : dimmed ? 0.12 : edge.weight > 0 ? 0.55 : 0.28,
                  className: `loci-map-edge${highlighted ? ' is-on-path' : dimmed ? ' is-dim' : ''}`,
                }),
                highlighted
                  ? h('path', {
                      d,
                      fill: 'none',
                      stroke: 'var(--dsw-alias-bg-base)',
                      strokeWidth: Math.max(2, width * 0.7),
                      strokeLinecap: 'round',
                      strokeDasharray: '2 10',
                      className: 'loci-map-pulse',
                    })
                  : null,
              );
            }),
            ...layout.points.flatMap((point) => {
              // Draw always; fade with distance. A leaf that blinks out at a zoom threshold looks like the memory was lost.
                    const leafOpacity = Math.min(1, Math.max(0, (camera.scale - 0.35) / 0.85));
              if (leafOpacity <= 0.02) return [];
              if (memoryOf(point).length === 0) return [];
              if (selected !== null && selected !== point.id && totalOf(point) === 0) return [];
              return leavesOf(point).flatMap((leaf, index) => {
                // The path used to stop at the session node: the twig and the leaf the pointer was on stayed grey. Both join the lit path.
                const leafHot = hover?.kind === 'memory' && hover.memory?.id === leaf.memory.id;
                return [
                // The twig: a short curve from the node to each leaf. Without it the leaves read as noise near the node rather
                // than as the memories that hang off it.
                h('path', {
                  key: `twig-${point.id}-${index}`,
                  className: `loci-map-twig${leafHot ? ' is-hot' : ''}`,
                  d: (() => {
                    const mx = (point.x + leaf.x) / 2;
                    const my = (point.y + leaf.y) / 2;
                    // Bow the twig away from the straight line, so several leaves coming off one node stay distinguishable.
                    const bow = 0.16 * Math.hypot(leaf.x - point.x, leaf.y - point.y);
                    const nx = -(leaf.y - point.y);
                    const ny = leaf.x - point.x;
                    const len = Math.max(1, Math.hypot(nx, ny));
                    return `M ${point.x.toFixed(1)} ${point.y.toFixed(1)} Q ${(mx + (nx / len) * bow).toFixed(1)} ${(my + (ny / len) * bow).toFixed(1)} ${leaf.x.toFixed(1)} ${leaf.y.toFixed(1)}`;
                  })(),
                  fill: 'none',
                  stroke: 'currentColor',
                  strokeWidth: 0.7,
                  opacity: 0.45 * leafOpacity,
                }),
                h('circle', {
                  key: `leaf-${point.id}-${index}`,
                  'data-memory-id': leaf.memory.id,
                  cx: leaf.x.toFixed(1),
                  cy: leaf.y.toFixed(1),
                  r: (2.6 + Math.min(4.2, Math.log2(1 + Number(leaf.memory.bytes ?? 0) / 260) * 1.5)).toFixed(1),
                  opacity: leafOpacity.toFixed(2),
                  className: `loci-map-leaf is-${leaf.memory.class ?? 'episode'}${leaf.memory.budget?.over === 'hard' ? ' is-over' : ''}${leafHot ? ' is-hot' : ''}${linkedEntryId === leaf.memory.id ? ' is-linked' : ''}`,
                  onMouseEnter: (event) => {
                    const { px, py } = toBoard(event);
                    // The focus chain is built from nodes, and a leaf is not one: point it at the node it hangs off, so hovering a memory
                    // lights the whole provenance path rather than nothing. The hover card still describes the memory itself.
                    setHover({ kind: 'memory', memory: leaf.memory, ...toBoard(event), id: point.id });
                    // A memory has an exact moment (its birth); the node only has "youngest entry". Emit the memory's own.
                    const age = Number(leaf.memory.age);
                    if (linkListenEnabled && Number.isFinite(age) && Number.isFinite(Number(muNow))) {
                      linkEmit(Number(muNow) - age, 'tree');
                    }
                  },
                  onMouseLeave: () => { setHover(null); if (linkListenEnabled) linkEmit(null, 'tree'); },
                  onClick: (event) => {
                    event?.stopPropagation?.();
                    if (fullscreen) {
                      // Near the memory, clamped inside the shell: a pane pinned to the top-right is a long trip from a node in the
                      // bottom-right corner.
                      const shell = shellRef.current;
                      if (shell !== null && typeof shell.getBoundingClientRect === 'function' && event !== undefined && event !== null) {
                        const box = shell.getBoundingClientRect();
                        const paneW = Math.min(380, Math.max(260, box.width * 0.32));
                        const paneH = Math.min(340, Math.max(220, box.height * 0.42));
                        setPeekAt({
                          left: Math.max(12, Math.min(box.width - paneW - 12, event.clientX - box.left + 18)),
                          top: Math.max(52, Math.min(box.height - paneH - 12, event.clientY - box.top - 40)),
                        });
                      } else {
                        setPeekAt(null);
                      }
                      setPeekId(leaf.memory.id);
                    } else onOpen?.(leaf.memory.id);
                  },
                }),
              ];
              });
            }),
            ...layout.points.map((point) => {
              const active = selected === point.id || hover?.id === point.id;
              return h(
                'g',
                {
                  key: `node-${point.id}`,
                  // The selected node keeps a ring; hover only lifts. Selection is a state the reader left behind, hover is not.
                  className: `loci-map-node${selected === point.id ? ' is-selected' : ''}`,
                },
                // A halo under the node, hidden until selected: a ring drawn on top would cover the class colour that carries meaning.
                h('circle', {
                  cx: point.x.toFixed(1),
                  cy: point.y.toFixed(1),
                  r: (point.radius + 5).toFixed(1),
                  className: 'loci-map-halo',
                }),
                // Flow: a permanent soft glow in the node's colour, so the crown reads as lights rather than as circles drawn on paper.
                h('circle', {
                  cx: point.x.toFixed(1),
                  cy: point.y.toFixed(1),
                  r: (point.radius * 2.1).toFixed(1),
                  className: `loci-map-node-glow is-${point.node.kind ?? 'other'}`,
                }),
                h('circle', {
                  cx: point.x.toFixed(1),
                  cy: point.y.toFixed(1),
                  r: (point.radius + (active ? 2.6 : 0)).toFixed(1),
                  className: `loci-tree-node is-${point.node.kind ?? 'other'}${active ? ' is-active' : ''}${linkedId === point.id ? ' is-linked' : ''}`,
                  onMouseEnter: (event) => {
                    const { px, py } = toBoard(event);
                    setHover({ kind: 'node', point, ...toBoard(event), id: point.id });
                    if (linkListenEnabled) linkEmit(momentOf(point.node), 'tree');
                  },
                  onMouseLeave: () => {
                    setHover(null);
                    if (linkListenEnabled) linkEmit(null, 'tree');
                  },
                  onClick: (event) => {
                    event?.stopPropagation?.();
                    setSelected(selected === point.id ? null : point.id);
                  },
                }),
                totalOf(point) > 0
                  ? h(
                      'text',
                      {
                        x: point.x.toFixed(1),
                        y: (point.y + 3).toFixed(1),
                        textAnchor: 'middle',
                        // The fill says which colour the digits need: a pale node (session/revision) takes dark ink, a solid one takes the
                        // page colour. No stroke, no plate — the halo was the thing that looked pasted on.
                        className: `loci-node-count is-${point.node.kind ?? 'other'}`,
                      },
                      String(Math.min(999, totalOf(point))),
                    )
                  : null,
                showLabel(point)
                  ? (() => {
                      // A tag says what the node *is*; the title says which one. Mixing both into one line is what made the crown read as a
                      // paragraph: every line started with "session ·" and the eye had nothing to skip.
                      const kindTag =
                        point.node.kind === 'session'
                          ? (byPointId.get(point.node.parentId)?.node?.kind === 'session' ? 'sub-session' : 'session')
                          : point.node.kind;
                      const title = labelOf(point);
                      const lines = wrapLabel(title, 20, 2);
                      const baseY = point.y + (point.depth === 0 ? 20 : point.radius + 12);
                      const dim = focusChain.size > 0 && !onPath(point.id);
                      const lit = onPath(point.id);
                      return h(
                        'text',
                        {
                          x: point.x.toFixed(1),
                          y: baseY.toFixed(1),
                          textAnchor: 'middle',
                          className: `loci-map-label${lit ? ' is-on-path' : ''}${dim ? ' is-dim' : ''}`,
                        },
                        h('tspan', { x: point.x.toFixed(1), dy: 0, className: 'loci-map-tag' }, String(kindTag ?? '')),
                        ...lines.map((line, index) =>
                          h('tspan', { key: `line-${index}`, x: point.x.toFixed(1), dy: index === 0 ? 10 : 11 }, line),
                        ),
                      );
                    })()
                  : null,
              );
            }),
          ),
        ),
        // Minimap: the board is unbounded, so the reader needs a way to see where they are without hunting for the edge.
        h(
          'svg',
          {
            className: 'loci-minimap',
            viewBox: `0 0 ${miniW} ${miniH}`,
            'aria-hidden': true,
            onPointerDown: (event) => {
              const rect = event?.currentTarget?.getBoundingClientRect?.() ?? { left: 0, top: 0, width: miniW, height: miniH };
              const mx = ((event?.clientX ?? 0) - rect.left) * (miniW / Math.max(1, rect.width));
              const my = ((event?.clientY ?? 0) - rect.top) * (miniH / Math.max(1, rect.height));
              // Centre the board on the point that was clicked.
              const worldX = mx / miniScale + extent.minX;
              const worldY = my / miniScale + extent.minY;
              setCamera({ ...camera, x: width / 2 - worldX * camera.scale, y: height / 2 - worldY * camera.scale });
            },
          },
          ...layout.edges.map((edge, index) =>
            h('line', {
              key: `mini-edge-${index}`,
              x1: miniX(edge.from.x).toFixed(1),
              y1: miniY(edge.from.y).toFixed(1),
              x2: miniX(edge.to.x).toFixed(1),
              y2: miniY(edge.to.y).toFixed(1),
              stroke: 'currentColor',
              strokeWidth: 0.4,
              opacity: 0.35,
            }),
          ),
          ...layout.points.map((point) =>
            h('circle', {
              key: `mini-node-${point.id}`,
              cx: miniX(point.x).toFixed(1),
              cy: miniY(point.y).toFixed(1),
              r: Math.max(1.2, point.radius * 0.5),
              fill: 'currentColor',
              opacity: 0.5,
            }),
          ),
          h('rect', {
            className: 'loci-minimap-view',
            x: miniX(viewportWorld.x).toFixed(1),
            y: miniY(viewportWorld.y).toFixed(1),
            width: Math.max(4, viewportWorld.w * miniScale).toFixed(1),
            height: Math.max(4, viewportWorld.h * miniScale).toFixed(1),
          }),
        ),
        h(
          'div',
          { className: 'loci-map-controls' },
          h(
            'button',
            {
              type: 'button',
              className: 'loci-map-btn',
              title: t('panel.zoomIn'),
              'aria-label': t('panel.zoomIn'),
              onClick: () => setCamera((c) => mapZoom(c ?? camera, 1.35, width / 2, height / 2)),
            },
            h(
              'svg',
              { width: 14, height: 14, viewBox: '0 0 14 14', fill: 'none', 'aria-hidden': true },
              h('path', { d: 'M7 3v8M3 7h8', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round' }),
            ),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'loci-map-btn',
              title: t('panel.zoomOut'),
              'aria-label': t('panel.zoomOut'),
              onClick: () => setCamera((c) => mapZoom(c ?? camera, 1 / 1.35, width / 2, height / 2)),
            },
            h(
              'svg',
              { width: 14, height: 14, viewBox: '0 0 14 14', fill: 'none', 'aria-hidden': true },
              h('path', { d: 'M3 7h8', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round' }),
            ),
          ),
          // An icon, not the word "Fit": a board's controls should read at a glance.
          h(
            'button',
            { type: 'button', className: 'loci-map-btn', title: t('panel.fit'), 'aria-label': t('panel.fit'), onClick: () => setCamera(fit) },
            h(
              'svg',
              { width: 14, height: 14, viewBox: '0 0 12 12', fill: 'none', 'aria-hidden': true },
              h('path', { d: 'M1 4V1h3M11 4V1H8M1 8v3h3M11 8v3H8', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round' }),
              h('circle', { cx: 6, cy: 6, r: 1.6, fill: 'currentColor' }),
            ),
          ),
          h(
            'button',
            {
              type: 'button',
              className: `loci-map-btn${fullscreen ? ' is-active' : ''}`,
              title: fullscreen ? t('panel.leaveFullscreen') : t('panel.enterFullscreen'),
              'aria-label': fullscreen ? t('panel.leaveFullscreen') : t('panel.enterFullscreen'),
              onClick: () => {
                const shell = shellRef.current;
                if (shell === null) return;
                if (document.fullscreenElement === shell) {
                  // Flip the state first: the browser may leave the promise unresolved for a frame, and a label that trails the screen
                  // is exactly the "exit means enter" confusion.
                  setFullscreen(false);
                  document.exitFullscreen?.()?.then?.(() => setFullscreen(false))?.catch?.(() => {});
                  return;
                }
                setFullscreen(true);
                const result = shell.requestFullscreen?.();
                if (result !== undefined && typeof result.then === 'function') {
                  result.then(() => setFullscreen(true)).catch(() => setFullscreen(false));
                }
              },
            },
            h(
              'svg',
              { width: 14, height: 14, viewBox: '0 0 14 14', fill: 'none', 'aria-hidden': true },
              h('path', {
                d: fullscreen ? 'M2 5h3V2M12 5H9V2M2 9h3v3M12 9H9v3' : 'M5 2H2v3M9 2h3v3M5 12H2V9M9 12h3V9',
                stroke: 'currentColor',
                strokeWidth: 1.4,
                strokeLinecap: 'round',
                strokeLinejoin: 'round',
              }),
            ),
          ),
        ),
        // The fullscreen pane: the entry's own fields, read from the same item route the detail page uses, so nothing has to be
        // duplicated into the map.
        peekId === null
          ? null
          : h(
              'aside',
              {
                className: 'loci-peek',
                role: 'dialog',
                'aria-label': peek?.title ?? t('panel.entry'),
                style:
                  peekAt === null
                    ? undefined
                    : { left: `${peekAt.left.toFixed(0)}px`, top: `${peekAt.top.toFixed(0)}px`, right: 'auto' },
              },
              h(
                'div',
                { className: 'loci-peek-head' },
                h('span', { className: 'loci-peek-title' }, peek?.title ?? peekId),
                h(
                  'button',
                  { type: 'button', className: 'loci-map-btn', onClick: () => { setPeekId(null); setPeekAt(null); }, title: t('panel.close') },
                  '×',
                ),
              ),
              h(
                'div',
                { className: 'loci-peek-meta' },
                [peek?.class, peek?.region ?? (peek?.p !== undefined ? undefined : undefined), peek?.bytes !== undefined ? `${peek.bytes} B` : undefined]
                  .filter((part) => typeof part === 'string' && part.length > 0)
                  .join(' · '),
              ),
              h('div', { className: 'loci-peek-body' }, String(peek?.body ?? peek?.evidence ?? '')),
            ),
        hover === null
          ? null
          : h(
              'div',
              {
                className: 'loci-map-tip',
                style: (() => {
                  // Sized conservatively, then clamped so the card is always fully inside the window: a tooltip clipped by the box it
                  // describes is worse than no tooltip, because it looks like missing data.
                  const tipW = 268;
                  // Height follows the title: a long title wraps to at most three lines, and the card must stay inside the window.
                  const titleLength = String(hover.kind === 'memory' ? hover.memory.title : fullLabelOf(hover.point)).length;
                  const titleLines = Math.min(3, Math.max(1, Math.ceil(titleLength / 26)));
                  const tipH = 58 + titleLines * 17;
                  const boxW = hover.boxW ?? width;
                  const boxH = hover.boxH ?? height;
                  const x = hover.cx ?? hover.px;
                  const y = hover.cy ?? hover.py;
                  const flip = y + 14 + tipH > boxH - 6;
                  const top = flip ? y - tipH - 10 : y + 14;
                  return {
                    left: `${Math.max(6, Math.min(x + 14, boxW - tipW - 6))}px`,
                    top: `${Math.max(6, Math.min(top, boxH - tipH - 6))}px`,
                  };
                })(),
              },
              hover.kind === 'memory'
                ? [
                    h('div', { key: 'title', className: 'loci-map-tip-title' }, hover.memory.title),
                    hover.memory.budget === undefined
                      ? null
                      : h(
                          'div',
                          { key: 'size', className: 'loci-map-tip-meta' },
                          t('panel.leafSize')
                            .replace('{bytes}', String(hover.memory.budget.bytes ?? hover.memory.bytes ?? '—'))
                            .replace('{allowed}', String(hover.memory.budget.suggested ?? '—'))
                            .replace('{verdict}', hover.memory.budget.over === 'hard' ? t('panel.overHard') : hover.memory.budget.over === 'suggested' ? t('panel.overSoft') : ''),
                        ),
                    h('div', { key: 'meta', className: 'loci-map-tip-meta' }, t('panel.leafMeta')
                      .replace('{class}', hover.memory.class)
                      .replace('{region}', hover.memory.region)
                      .replace('{age}', hover.memory.age === null ? '—' : hover.memory.age.toFixed(1))
                      .replace('{used}', String(Number(hover.memory.injections ?? 0) + Number(hover.memory.reads ?? 0)))
                      .replace('{hit}', String(Number(hover.memory.hit ?? 0)))),
                    h('div', { key: 'id', className: 'loci-map-tip-id' }, hover.memory.id),
                  ]
                : [
                    h('div', { key: 'title', className: 'loci-map-tip-title' }, fullLabelOf(hover.point)),
                    h('div', { key: 'meta', className: 'loci-map-tip-meta' }, t('panel.nodeMeta')
                      .replace('{kind}', hover.point.node.kind ?? '')
                      .replace('{count}', String(totalOf(hover.point)))),
                    h('div', { key: 'id', className: 'loci-map-tip-id' }, String(hover.point.node.id)),
                  ],
            ),
        selectedNode === undefined || memoryOf(selectedPoint).length === 0
          ? null
          : h(
              'div',
              { className: 'loci-map-list' },
              h('div', { className: 'loci-map-list-head' }, `${labelOf(selectedPoint)} · ${memoryOf(selectedPoint).length}`),
              ...memoryOf(selectedPoint).map((memory) =>
                h(
                  'button',
                  { key: memory.id, type: 'button', className: 'loci-map-row', onClick: () => onOpen?.(memory.id) },
                  h('span', { className: `loci-map-chip is-${memory.class}` }, memory.class),
                  h('span', { className: 'loci-map-row-title' }, memory.title),
                  h('span', { className: 'loci-map-row-meta' }, `${memory.age === null ? '—' : memory.age.toFixed(1)}μ`),
                ),
              ),
            ),
      );
    }

    /**
     * The shape of the memory space: a bar per region plus how old the store is.
     *
     * The bars are proportional to the largest region, not to the total, so a store of three entries still reads as a shape rather
     * than as three invisible slivers — with the count printed beside each bar, the absolute numbers are never lost.
     */
    function spaceRows(shape, t) {
      if (shape === undefined) return [];
      const regions = ['entrance', 'digesting', 'habitat', 'compressing', 'forgotten'];
      const counts = regions.map((region) => Number(shape.regions?.[region] ?? 0));
      const largest = Math.max(1, ...counts);
      const rows = regions.map((region, index) =>
        h(
          'div',
          { key: region, className: 'loci-shape-row' },
          h('span', { className: 'loci-shape-label' }, t(`panel.region${region[0].toUpperCase()}${region.slice(1)}`)),
          h(
            'span',
            { className: 'loci-shape-bar' },
            h('span', { className: 'loci-shape-fill is-' + region, style: { width: (counts[index] / largest) * 100 + '%' } }),
          ),
          h('span', { className: 'loci-shape-count' }, String(counts[index])),
        ),
      );

      const ages = shape.ages;
      if (ages !== null && ages !== undefined) {
        rows.push(
          h(
            'div',
            { key: 'ages', className: 'loci-meta', style: { marginTop: '8px' } },
            t('panel.ages')
              .replace('{mean}', ages.mean.toFixed(1))
              .replace('{median}', ages.median.toFixed(1))
              .replace('{oldest}', ages.oldest.toFixed(1)),
          ),
        );
      }
      if (Number(shape.untracked ?? 0) > 0) {
        rows.push(
          h('div', { key: 'untracked', className: 'loci-meta' }, t('panel.untracked').replace('{n}', String(shape.untracked))),
        );
      }
      return rows;
    }

    function StatsTab({ t, onOpen }) {
      const [spaceView, setSpaceView] = useState('tree');
      const sessionId = useUiSessionId();
      const { data, error, loading, reload } = useJson(`/stats${sessionQuery(sessionId, '?')}`, { intervalMs: 15_000 });
      // The two pictures are read together and refreshed with the stats, so one interval covers both.
      const space = useJson('/space', { intervalMs: 15_000 });
      if (loading && data === undefined) return h('div', { className: 'loci-muted' }, t('panel.loading'));
      const cell = (label, value) => h('div', { className: 'loci-cell' }, h('span', { className: 'loci-label' }, label), h('b', null, value));
      const vs = data?.vector ?? {};
      return h(
        'div',
        null,
        h(ErrorLine, { error, t }),
        h('div', { className: 'loci-muted', style: { marginBottom: '8px' } }, t('panel.statsHint')),
        data
          ? h(
              'div',
              null,
              h(
                'div',
                { className: 'loci-grid' },
                cell('entries', data.heads ?? 0),
                cell('revisions', data.revisions ?? 0),
                cell('withheld', data.withheld ?? 0),
                cell('db', fmtBytes(data.dbBytes)),
                cell('index rev', data.indexRev ?? 0),
              ),
              h('div', { className: 'loci-section' }, t('panel.store')),
              h(
                'dl',
                { className: 'loci-kv' },
                h('dt', null, 'path'), h('dd', null, data.memoryRoot ?? '—'),
                h('dt', null, 'schema'), h('dd', null, `v${data.schemaVersion}`),
                h('dt', null, 'host'), h('dd', null, data.hostVersion ?? 'unknown'),
                h('dt', { title: t('panel.muClockHint') }, t('panel.muClock')),
                h('dd', { title: t('panel.muClockHint') }, `${(data.mu?.now ?? 0).toFixed(1)} μ`),
                h('dt', null, 'retirement'),
                h('dd', null, (data.mu?.retireAfter ?? 0) > 0 ? `after ${data.mu.retireAfter} μ` : 'off (threshold not calibrated)'),
                h('dt', null, 'vector'), h('dd', null, `${vs.mode ?? 'off'}${vs.healthy ? ' · healthy' : ''}${vs.lastError ? ` · ${vs.lastError}` : ''}`),
                h('dt', null, 'withheld'),
                h('dd', null, data.withheld > 0 ? `${data.withheld} · kept out of recall` : 'none'),
              ),
              // Where the entries sit, in the store's only clock.
              //
              // This is the panel's answer to "how old is my memory": four bands of distance from the
              // working set, never a date. Retirement is off until a threshold is calibrated, so the
              // growing cold band is the visible cost of that choice rather than a silent one.
              data.mu !== undefined
                ? h(
                    'div',
                    null,
                    h('div', { className: 'loci-section' }, t('panel.axis')),
                    // The picture first, the counts under it: a person reads the shape, then the numbers.
                    memoryAxis({
                      entries: data.mu.entries ?? [],
                      entranceDepth: data.mu.parameters?.entranceDepth,
                      t,
                    }),
                    h(
                      'div',
                      { className: 'loci-grid' },
                      // The regions of the signed axis, in order from the entrance to the forgotten end.
                      // These replaced the four distance bands when the axis was rebuilt: "fresh" stopped
                      // meaning anything once the entrance became a place rather than a small distance.
                      cell(t('panel.regionEntrance'), data.mu.regions?.entrance ?? 0),
                      cell(t('panel.regionDigesting'), data.mu.regions?.digesting ?? 0),
                      cell(t('panel.regionHabitat'), data.mu.regions?.habitat ?? 0),
                      cell(t('panel.regionCompressing'), data.mu.regions?.compressing ?? 0),
                      cell(t('panel.regionForgotten'), data.mu.regions?.forgotten ?? 0),
                    ),
                    h(
                      'div',
                      { className: 'loci-meta', style: { marginTop: '6px' } },
                      t('panel.axisHint'),
                    ),
                    // Where memory came from, and how it is spread across the space. Two pictures, same request.
                    space.data === undefined
                      ? null
                      : h(
                          'div',
                          null,
                          h(
                            'div',
                            { className: 'loci-section loci-section-row' },
                            t('panel.tree'),
                            h(
                              'span',
                              { className: 'loci-view-toggle' },
                              h(
                                'button',
                                {
                                  type: 'button',
                                  className: `loci-view-btn${spaceView === 'tree' ? ' is-on' : ''}`,
                                  onClick: () => setSpaceView('tree'),
                                },
                                t('panel.viewTree'),
                              ),
                              h(
                                'button',
                                {
                                  type: 'button',
                                  className: `loci-view-btn${spaceView === 'list' ? ' is-on' : ''}`,
                                  onClick: () => setSpaceView('list'),
                                },
                                t('panel.viewList'),
                              ),
                            ),
                          ),
                          h('div', { className: 'loci-meta' }, t('panel.treeHint')),
                          spaceView === 'tree'
                            ? h(MemoryMap, { tree: space.data.tree, t, onOpen, muNow: space.data.shape?.now ?? data?.mu?.now })
                            : h('div', { className: 'loci-tree' }, ...treeRows(space.data.tree)),
                          spaceView === 'tree' ? h('div', { className: 'loci-map-hint' }, t('panel.mapHint')) : null,
                          h('div', { className: 'loci-section' }, t('panel.shape')),
                          h('div', { className: 'loci-meta' }, t('panel.shapeHint')),
                          h('div', { className: 'loci-shape' }, ...spaceRows(space.data.shape, t)),
                        ),
                    (data.muTrail ?? []).length > 0
                      ? h(
                          'div',
                          { style: { marginTop: '10px' } },
                          h(MuTimeline, { rows: data.muTrail ?? [], t }),

                        )
                      : null,
                  )
                : null,
              h('div', { className: 'loci-section' }, t('panel.injections')),
              h(
                'div',
                { className: 'loci-meta', style: { marginBottom: '6px' } },
                t('panel.injectionsHint').replace('{mode}', String(data.surface?.recallMode ?? '—')),
              ),              (data.injections ?? []).slice(0, 20).map((row, index) =>
                h(
                  'div',
                  { key: `${row.ts}-${index}`, className: 'loci-injection-row' },
                  h('span', { className: 'loci-injection-time' }, new Date(row.ts).toLocaleTimeString().slice(0, 5)),
                  h(
                    'span',
                    { className: 'loci-injection-bar', title: `${row.sectionBytes} / ${data.surface?.sectionMaxBytes ?? '—'} bytes` },
                    h('span', {
                      className: 'loci-injection-fill',
                      style: {
                        width: `${data.surface?.sectionMaxBytes ? Math.min(100, (row.sectionBytes / data.surface.sectionMaxBytes) * 100).toFixed(1) : 0}%`,
                      },
                    }),
                  ),
                  h('span', { className: 'loci-injection-bytes' }, `${row.sectionBytes} B`),
                  h(
                    'span',
                    {
                      className: 'loci-injection-counts',
                      title: t('panel.injCountsTip'),
                    },
                    t('panel.injCounts')
                      .replace('{listed}', String(row.listed))
                      .replace('{hidden}', String(row.hidden)),
                  ),
                ),
              ),
              h('div', { className: 'loci-meta', style: { marginTop: '14px' } }, `${t('panel.version')} v${data.pluginVersion ?? '—'}`),
              // Which lines spend prompt bytes and are never opened. Sorted host-side,
              // so the first row is the most expensive and least used.
              (data.usage ?? []).some((row) => row.injections > 0 && row.reads === 0)
                ? h(
                    'div',
                    null,
                    h('div', { className: 'loci-section' }, t('panel.deadWeight')),
                    (data.usage ?? [])
                      .filter((row) => row.injections > 0 && row.reads === 0)
                      .slice(0, 8)
                      .map((row) =>
                        h(
                          'div',
                          { key: row.id, className: 'loci-row' },
                          h('span', { className: 'loci-id' }, row.id),
                          h(
                            'div',
                            { className: 'loci-main' },
                            h('div', { className: 'loci-name' }, row.title),
                            h('div', { className: 'loci-meta' }, `${row.injections}×${t('panel.injected')} · ${row.hit ?? 0}×${t('panel.hit')} · 0×${t('panel.opened')}`),
                          ),
                        ),
                      ),
                  )
                : null,
            )
          : null,
      );
    }

    /**
     * Where this conversation's memory is saved.
     *
     * The default cannot be guessed well: one workspace directory may hold several independent
     * repositories and every session opened there reports the same cwd, so "the directory" is
     * neither the project nor the conversation. The automatic rule therefore writes to the
     * project when the directory really is inside one and to the conversation otherwise — and
     * this control exists so a person can say otherwise for a single conversation.
     *
     * The choices come from the Host, not from a local list, so the panel cannot offer a mode
     * the resolver does not know.
     */

    function MemoryPanel({ t }) {
      const [tab, setTab] = useState(() => {
        // "N item(s) waiting for you in Review" in the card is a way in, not a remark.
        const wanted = requestedTab;
        requestedTab = undefined;
        return wanted ?? 'feed';
      });
      const [selected, setSelected] = useState(undefined);
      const [nonce, setNonce] = useState(0);
      // Ctrl+wheel zooms the whole panel, the way a browser zooms a page. It is a view preference, not data, so it lives here.
      // Restored from storage so the preference outlives a reload — and a DSH restart, since the Web client keeps localStorage.
      const [panelZoom, setPanelZoom] = useState(() => {
        try {
          const stored = Number(window.localStorage?.getItem('loci.panelZoom'));
          return Number.isFinite(stored) && stored >= 0.7 && stored <= 1.7 ? stored : 1;
        } catch {
          return 1;
        }
      });
      const zoomHost = useRef(null);
      useEffect(() => {
        const host = zoomHost.current;
        if (host === null || host === undefined || typeof host.addEventListener !== 'function') return undefined;
        const onZoomWheel = (event) => {
          if (event.ctrlKey !== true) return;
          event.preventDefault();
          event.stopPropagation();
          setPanelZoom((current) => {
            const next = current * Math.exp(-event.deltaY * 0.0018);
            const clamped = Math.min(1.7, Math.max(0.7, Math.round(next * 100) / 100));
            try {
              window.localStorage?.setItem('loci.panelZoom', String(clamped));
            } catch {
              // Storage can be unavailable; the zoom still works for this session.
            }
            return clamped;
          });
        };
        host.addEventListener('wheel', onZoomWheel, { passive: false });
        return () => host.removeEventListener('wheel', onZoomWheel);
      }, []);
      const tabs = useMemo(
        () => [
          { id: 'feed', label: t('panel.feed') },
          { id: 'index', label: t('panel.index') },
          { id: 'search', label: t('panel.search') },
          { id: 'archive', label: t('panel.archive') },
          { id: 'stats', label: t('panel.stats') },
        ],
        [t],
      );
      const changed = useCallback(() => setNonce((value) => value + 1), []);
      return h(
        'div',
        { className: 'loci-root', ref: zoomHost, style: { zoom: panelZoom } },
        h('style', null, CSS),
        h(
          'div',
          { className: 'loci-bar' },
          h('span', { className: 'loci-title' }, t('panel.title')),
          h('span', { className: 'loci-grow' }),
          selected === undefined ? h(Tabs, { value: tab, onChange: setTab, tabs }) : null,
        ),
        h(
          'div',
          { className: 'loci-body' },
          selected !== undefined
            ? h(Detail, { id: selected, t, onBack: () => setSelected(undefined), onChange: changed })
            : tab === 'feed'
              ? h(FeedTab, { t, onOpen: setSelected, key: `feed-${nonce}` })
              : tab === 'index'
                ? h(IndexTab, { t, key: `index-${nonce}` })
                : tab === 'search'
                  ? h(SearchTab, { t, onOpen: setSelected })
                  : tab === 'archive'
                    ? h(ArchiveTab, { t, onOpen: setSelected, onChanged: changed })
                    : h(StatsTab, { t, onOpen: setSelected }),
        ),
      );
    }

    /**
     * The one mark of this product: a quill.
     *
     * It lives here, in one place, because the sidebar menu and the footer card used to draw
     * two different symbols and a person sees both at once. The quill is the right one: a pen
     * is what this product is for. Geometry spans 4–21 of a 24 viewBox so it reads at the same
     * optical weight as the native menu icons beside it.
     *
     * @param options - `size` in pixels, `opacity` for the active/inactive state.
     * @returns the svg element.
     */
    function LociMark({ size, opacity = 1 }) {
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          'aria-hidden': true,
          style: { opacity, display: 'block', flex: '0 0 auto' },
        },
        h('path', {
          d: 'M20 4c0 9-6.5 15-16 16 0 0 .5-7 4.5-11S20 4 20 4Z',
          stroke: 'currentColor',
          strokeWidth: 1.7,
          strokeLinejoin: 'round',
        }),
        h('path', { d: 'M5 20 14 10', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }),
      );
    }

    function PanelIcon({ size, active }) {
      return h(LociMark, { size, opacity: active ? 1 : 0.72 });
    }

    function SettingsIcon({ size }) {
      return h(
        'svg',
        { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': true },
        h('path', { d: 'M5 7h14M5 12h14M5 17h9', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round' }),
      );
    }

    // --------------------------------------------------------------- settings

    function Field({ label, hint, children }) {
      return h(
        'div',
        { className: 'loci-field' },
        h('div', null, h('div', null, label), hint ? h('div', { className: 'loci-muted' }, hint) : null),
        h('div', null, children),
      );
    }

    function SettingsSection(props) {
      const t = props?.t ?? ((key) => key);
      const ctx = props?.ctx;
      const effective = useJson('/config');
      const stats = useJson('/stats');
      const [status, setStatus] = useState(undefined);
      const [forgetPhrase, setForgetPhrase] = useState('');
      const [forgetBusy, setForgetBusy] = useState(false);
      const [forgetResult, setForgetResult] = useState(undefined);
      const [dangerOpen, setDangerOpen] = useState(false);
      const forms = ctx?.get?.('configForms');
      const form = forms?.get?.(ENTRY_ID);
      const [snapshot, setSnapshot] = useState(() => form?.getSnapshot?.() ?? { status: 'unavailable', value: undefined, writable: false });
      useEffect(() => {
        if (!form?.subscribe) return undefined;
        setSnapshot(form.getSnapshot());
        return form.subscribe(() => setSnapshot(form.getSnapshot()));
      }, [form]);
      const values = { ...(effective.data?.config ?? {}), ...(snapshot?.value ?? {}) };
      const write = async (field, value) => {
        if (!form?.set) return;
        setStatus('saving');
        try {
          const ok = await form.set(field, value);
          setStatus(ok ? 'saved' : 'rejected');
        } catch {
          setStatus('failed');
        }
        setTimeout(() => setStatus(undefined), 2500);
      };
      const writable = Boolean(form?.set);

      // Layout mirrors the host's settings language (see dsh-panel-dock 1.3.0): page heading + lead, one card per
      // group of durable preferences, a subdued danger zone that opens on demand, and read-only diagnostics last.
      // Colours come from host tokens with fallbacks so light/dark themes come for free.
      // No literal colours here: theme-tokens.test.mjs requires every colour to come from a theme token.
      const primary = 'var(--pd-card-fg, var(--dsw-alias-label-primary))';
      const secondary = 'var(--pd-card-muted, var(--dsw-alias-label-secondary))';
      const line = 'var(--pd-card-border, var(--dsw-alias-border-l1))';
      const surface = 'var(--pd-card-bg, var(--dsw-alias-bg-layer-1))';
      const fieldBg = 'var(--dsw-alias-bg-base, var(--pd-card-bg))';
      const dangerColor = 'var(--pd-card-danger, var(--dsw-alias-state-error-primary))';
      const controlStyle = {
        border: '1px solid ' + line,
        borderRadius: '8px',
        background: fieldBg,
        color: primary,
        font: 'inherit',
        fontSize: '12.5px',
        lineHeight: '18px',
        padding: '5px 9px',
        boxSizing: 'border-box',
        cursor: writable ? 'pointer' : 'not-allowed',
        opacity: writable ? 1 : 0.55,
      };
      const select = (field, options, current) =>
        h(
          'select',
          {
            value: String(current),
            disabled: !writable,
            'data-loci-setting': field,
            style: Object.assign({}, controlStyle, { minWidth: '170px', maxWidth: '240px' }),
            onChange: (event) => write(field, event.target.value),
          },
          options.map((option) => h('option', { key: option.value, value: option.value }, option.label)),
        );
      const row = (label, hint, control, last) =>
        h(
          'div',
          {
            className: 'loci-field',
            style: {
              display: 'flex',
              alignItems: 'flex-start',
              justifyContent: 'space-between',
              gap: '16px',
              padding: '11px 0',
              borderBottom: last ? 0 : '1px solid ' + line,
            },
          },
          h(
            'div',
            { style: { flex: '1 1 auto', minWidth: 0 } },
            h('div', { style: { fontSize: '13px', fontWeight: 500, lineHeight: '20px', color: primary } }, label),
            hint ? h('div', { style: { fontSize: '12px', lineHeight: 1.55, color: secondary, marginTop: '2px' } }, hint) : null,
          ),
          h('div', { style: { flex: '0 0 auto', display: 'flex', alignItems: 'center', gap: '6px', paddingTop: '1px' } }, control),
        );
      const group = (title, children) =>
        h(
          'section',
          { style: { display: 'flex', flexDirection: 'column', minWidth: 0 } },
          h(
            'div',
            { role: 'heading', 'aria-level': 3, style: { fontSize: '13px', fontWeight: 600, lineHeight: '20px', color: primary, marginBottom: '8px' } },
            title,
          ),
          h('div', { style: { border: '1px solid ' + line, borderRadius: '12px', padding: '2px 14px', background: surface } }, children),
        );

      const statusText =
        status === 'saving'
          ? t('settings.saving')
          : status === 'saved'
            ? t('settings.savedShort')
            : status === 'rejected'
              ? t('settings.rejected')
              : status === 'failed'
                ? t('settings.failed')
                : null;

      // The host schema allows five defaultScope values (config.js ENUMS): auto, session, workspace, project, global;
      // the default is auto ("the project if this directory is inside one, otherwise this conversation"). The old
      // list only offered workspace/project/global, so a live default of auto was silently displayed as the first
      // option, workspace. List every allowed value, default to auto, and keep any unrecognised stored value visible
      // instead of pretending it is the first option. Opening the page never writes the value back.
      const scopeOptions = [
        { value: 'auto', label: t('settings.scopeAuto') },
        { value: 'session', label: t('settings.scopeSession') },
        { value: 'workspace', label: t('settings.scopeWorkspace') },
        { value: 'project', label: t('settings.scopeProject') },
        { value: 'global', label: t('settings.scopeGlobal') },
      ];
      const currentScope = typeof values.defaultScope === 'string' && values.defaultScope.length > 0 ? values.defaultScope : 'auto';
      if (!scopeOptions.some((option) => option.value === currentScope)) {
        scopeOptions.push({ value: currentScope, label: t('settings.scopeUnknown').replace('{value}', currentScope) });
      }

      const recallRows = [
        row(
          t('settings.budget'),
          t('settings.budgetHint'),
          [
            h('input', {
              key: 'value',
              type: 'number',
              min: 1024,
              max: 16384,
              step: 256,
              value: values.sectionMaxBytes ?? 3584,
              disabled: !writable,
              'data-loci-setting': 'sectionMaxBytes',
              style: Object.assign({}, controlStyle, { width: '108px', textAlign: 'right', cursor: writable ? 'text' : 'not-allowed' }),
              onChange: (event) => write('sectionMaxBytes', Number(event.target.value)),
            }),
            h('span', { key: 'unit', style: { fontSize: '12px', color: secondary } }, t('settings.budgetUnit')),
          ],
        ),
        row(
          t('settings.scope'),
          t('settings.scopeHint'),
          select('defaultScope', scopeOptions, currentScope),
          true,
        ),
      ];
      const safetyRows = [
        row(
          t('settings.maintenance'),
          t('settings.maintenanceHint'),
          select(
            'maintenanceMode',
            [
              { value: 'sweep', label: t('settings.maintenanceSweep') },
              { value: 'off', label: t('settings.maintenanceOff') },
            ],
            values.maintenanceMode ?? 'sweep',
          ),
          false,
        ),
        row(
          t('settings.secret'),
          t('settings.secretHint'),
          select(
            'secretPolicy',
            [
              { value: 'redact', label: t('settings.secretRedact') },
              { value: 'reject', label: t('settings.secretReject') },
            ],
            values.secretPolicy ?? 'redact',
          ),
          false,
        ),
        row(
          t('settings.vector'),
          t('settings.vectorHint'),
          select(
            'vectorMode',
            [
              { value: 'off', label: t('settings.vectorOff') },
              { value: 'http', label: t('settings.vectorHttp') },
            ],
            values.vectorMode ?? 'off',
          ),
          true,
        ),
      ];

      const danger = h(
        'section',
        { 'data-loci-settings-danger': dangerOpen ? 'open' : 'closed', style: { display: 'flex', flexDirection: 'column', minWidth: 0 } },
        h('div', { role: 'heading', 'aria-level': 3, style: { fontSize: '13px', fontWeight: 600, lineHeight: '20px', color: dangerColor, marginBottom: '8px' } }, t('settings.danger')),
        h(
          'div',
          { style: { border: '1px solid ' + line, borderRadius: '12px', padding: '10px 14px', background: surface } },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '16px' } },
            h('div', { style: { flex: '1 1 auto', minWidth: 0, fontSize: '12px', lineHeight: 1.55, color: secondary } }, t('settings.dangerHint')),
            h(
              'button',
              {
                type: 'button',
                className: 'loci-btn is-quiet',
                'data-loci-settings-danger-toggle': '',
                'aria-expanded': dangerOpen,
                style: { flex: '0 0 auto', fontSize: '12px', whiteSpace: 'nowrap' },
                onClick: () => setDangerOpen((open) => !open),
              },
              dangerOpen ? t('settings.dangerToggleHide') : t('settings.dangerToggle'),
            ),
          ),
          dangerOpen
            ? h(
                'div',
                { style: { marginTop: '10px', paddingTop: '10px', borderTop: '1px solid ' + line, display: 'flex', flexDirection: 'column', gap: '10px' } },
                h('div', { style: { fontSize: '12px', lineHeight: 1.55, color: dangerColor } }, t('settings.dangerWarning')),
                h(
                  'div',
                  { style: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' } },
                  h('input', {
                    className: 'loci-input',
                    value: forgetPhrase,
                    placeholder: t('settings.dangerPhrase'),
                    'aria-label': t('settings.dangerPhrase'),
                    'data-loci-settings-danger-phrase': '',
                    onChange: (event) => setForgetPhrase(event.target.value),
                    style: { maxWidth: '260px', flex: '1 1 160px' },
                  }),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'loci-btn is-danger',
                      'data-loci-settings-forget': '',
                      disabled: forgetPhrase.trim().length === 0 || forgetBusy,
                      onClick: async () => {
                        setForgetBusy(true);
                        setForgetResult(undefined);
                        try {
                          const answer = await apiFetch('/forget-all', {
                            method: 'POST',
                            body: JSON.stringify({ confirm: forgetPhrase.trim(), mode: 'soft' }),
                          });
                          setForgetResult(t('settings.dangerDone').replace('{n}', String(answer.count ?? 0)));
                          setForgetPhrase('');
                        } catch (failure) {
                          setForgetResult(`${t('panel.actionFailed')}: ${String(failure?.message ?? failure)}`);
                        } finally {
                          setForgetBusy(false);
                        }
                      },
                    },
                    forgetBusy ? t('settings.dangerBusy') : t('settings.dangerRun'),
                  ),
                ),
              )
            : null,
          forgetResult !== undefined ? h('div', { role: 'status', style: { fontSize: '12px', color: secondary, marginTop: '8px' } }, forgetResult) : null,
        ),
      );

      const d = stats.data;
      const schemaText = d?.schemaVersion !== undefined && d?.schemaVersion !== null ? `v${d.schemaVersion}` : '—';
      const storeText = d?.memoryRoot ? String(d.memoryRoot) : effective.data?.config?.home ? String(effective.data.config.home) : 'DSH_HOME/memory/loci';
      const diagStatus = stats.error
        ? t('settings.diagUnavailable')
        : d
          ? t('settings.diagReady') + (d.pluginVersion ? ` · v${d.pluginVersion}` : '')
          : t('settings.diagLoading');
      const diagnostics = h(
        'div',
        { className: 'loci-settings-diagnostics' },
        h('div', { style: { fontSize: '12px', lineHeight: 1.55, color: secondary, padding: '10px 0 4px' } }, t('settings.diagnosticsHint')),
        h(
          'dl',
          { className: 'loci-kv', style: { margin: 0, paddingBottom: '10px' } },
          h('dt', null, t('settings.diagStore')),
          h('dd', { style: { wordBreak: 'break-all' } }, storeText),
          h('dt', null, t('settings.diagSchema')),
          h('dd', null, schemaText),
          h('dt', null, t('settings.diagStatus')),
          h('dd', null, diagStatus),
        ),
      );

      return h(
        'div',
        { className: 'loci-root', style: { height: 'auto' } },
        h('style', null, CSS),
        h(
          'div',
          {
            'data-loci-settings': '',
            style: {
              display: 'flex',
              flexDirection: 'column',
              gap: '16px',
              padding: '4px 0 12px',
              width: '100%',
              maxWidth: '720px',
              boxSizing: 'border-box',
              color: primary,
            },
          },
          h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
            h('div', { role: 'heading', 'aria-level': 2, style: { fontSize: '18px', fontWeight: 600, lineHeight: '26px', letterSpacing: '-0.01em', color: primary } }, t('settings.title')),
            // One lead paragraph only: settings.intro is kept as a legacy key for older hosts/tests but no longer
            // rendered beside settings.lead (two near-identical sentences read as duplication).
            h('div', { style: { fontSize: '12.5px', lineHeight: 1.6, color: secondary } }, t('settings.lead')),
          ),
          statusText
            ? h(
                'div',
                {
                  role: 'status',
                  'data-loci-settings-status': status,
                  style: {
                    alignSelf: 'flex-start',
                    fontSize: '12px',
                    lineHeight: '18px',
                    padding: '2px 9px',
                    borderRadius: '999px',
                    border: '1px solid ' + line,
                    color: status === 'rejected' || status === 'failed' ? dangerColor : secondary,
                  },
                },
                statusText,
              )
            : null,
          writable
            ? null
            : h(
                'div',
                {
                  role: 'status',
                  'data-loci-settings-unavailable': '',
                  style: { border: '1px solid ' + line, borderRadius: '10px', padding: '9px 11px', fontSize: '12px', lineHeight: 1.55, color: secondary, background: surface },
                },
                t('settings.unavailable'),
              ),
          h(ErrorLine, { error: effective.error, t }),
          group(t('settings.section.recall'), recallRows),
          group(t('settings.section.safety'), safetyRows),
          danger,
          group(t('settings.section.diagnostics'), diagnostics),
        ),
      );
    }

    function apply(ctx) {
      // Optional service: older Hosts may not expose `uiSession`; the card then falls back to the Host's
      // active-conversation read set instead of refusing to load.
      try {
        const uiSession = typeof ctx.get === 'function' ? ctx.get('uiSession') : ctx.uiSession;
        uiSessionSource = uiSession?.current ?? null;
      } catch {
        uiSessionSource = null;
      }
      // The settings page follows the host language (zh/en); every other surface stays English. The zh dictionary is
      // EN with settings.* overrides, so a zh host never hits a raw key on the English-only pages.
      const ZH = Object.assign({}, EN, ZH_SETTINGS);
      ctx.effect(() => ctx.locale.register(NS, { en: EN, zh: ZH }), 'dsh-loci: locale dictionaries');
      const bind = ctx.locale.bind(NS);
      const t = tOf(bind);
      fallbackT = t;

      // The sidebar mirror: a card beside Settings, always visible while the sidebar is.
      // panel-dock owns sidebar cards once it is loaded. The slot below stays registered as the fallback for a host without
      // the dock, and MemoryCard returns null when the dock is present, so exactly one of the two draws.
      //
      // The dock publishes a global rather than a Cordis service, so this polls. Two things made a one-shot registration wrong in a live
      // window (a fresh page load hid both):
      //   1. the dock can be replaced or reloaded (HMR, disable/enable), and a registration belongs to the old instance;
      //   2. an effect teardown (HMR) disposing the id after the new instance defined it removes the *new* registration, because the
      //      disposer is keyed by id and cannot tell generations apart.
      // So: keep watching while alive, re-define when the dock instance changes, and only dispose when this generation is still the owner.
      ctx.effect(() => {
        const generation = (dockGeneration += 1);
        let disposed = false;
        let timer = 0;
        const ensure = () => {
          if (disposed) return;
          const dock = typeof window === 'undefined' ? null : window.__dshPanelDock;
          if (!dock || typeof dock.define !== 'function') {
            timer = pollTimer(ensure, 250);
            return;
          }
          const lost = typeof dock.has === 'function' ? dock.has(CARD_ID) === false : false;
          if (dockRegistration.dock === dock && dockRegistration.generation === generation && !lost) {
            // Same dock, our registration is current: keep watching for a replacement, but slowly.
            timer = pollTimer(ensure, 2000);
            return;
          }
          if (dockRegistration.dock === dock && lost) {
            // The dock is still here but its registry no longer lists us (a dock reload can clear it). Re-define; the disposer is
            // identity-guarded in 0.6.7, so this cannot delete somebody else's record.
            dockRegistration = { dock: null, generation: 0, dispose: null };
          }
          try {
            const dispose = dock.define({
              id: CARD_ID,
              title: t('card.title'),
              order: 10,
              side: 'left',
              // Measured, not guessed. panel-dock scanned this card at 240/260/280 against real data, and again with
              // four-digit counts: 240 truncates the header's `updated YYYY-MM-DD HH:MM`, 260 holds it and holds
              // `1234 live · 3 kinds · 12 opened` on one line. 260 also sits under the left stack's own 264, so the sidebar
              // never clips the card. Above 280 the left stack cannot show the difference — the container cuts it first.
              minWidth: 260,
              // panel-dock 0.7.x draws the rectangle when this is true (default false: the dock must not repaint somebody else's card).
              // Until it ships, our own .loci-card-body surface is what the user sees; the handover rule below makes the switch automatic.
              frame: true,
              component: (props) => h(DockedCard, Object.assign({}, props, { t })),
            });
            dockRegistration = { dock, generation, dispose };
          } catch (error) {
            console.error('dsh-loci: dock registration failed', error);
          }
          timer = pollTimer(ensure, 2000);
        };
        ensure();
        // define/dispose/setSide: if our id disappears, put it back now rather than on the next two-second tick.
        const dockNow = typeof window === 'undefined' ? null : window.__dshPanelDock;
        const unsubscribe =
          dockNow && typeof dockNow.subscribe === 'function'
            ? dockNow.subscribe(() => {
                if (disposed) return;
                if (typeof dockNow.has === 'function' && dockNow.has(CARD_ID) === false) {
                  clearTimeout(timer);
                  ensure();
                }
              })
            : null;
        return () => {
          if (unsubscribe) {
            try {
              unsubscribe();
            } catch {
              /* the dock may already be gone */
            }
          }
          disposed = true;
          if (timer) clearTimeout(timer);
          if (dockRegistration.generation !== generation) return;
          const dispose = dockRegistration.dispose;
          dockRegistration = { dock: null, generation: 0, dispose: null };
          if (dispose) {
            try {
              dispose();
            } catch {
              /* the dock may already be gone */
            }
          }
        };
      }, 'dsh-loci: sidebar card');

      ctx.slots.inject('sidebar.footer.action', () =>
        ctx.slots.register(
          {
            name: 'sidebar.footer.action',
            id: 'loci-card',
            order: 10,
            label: () => t('card.title'),
            locale: NS,
            inject: () => ({ t, openPanel: ctx.layout ? () => ctx.layout.selectPanel(PANEL_ID) : undefined }),
          },
          MemoryCard,
        ),
      );
      ctx.slots.inject('settings.section', () =>
        ctx.slots.register(
          {
            name: 'settings.section',
            id: NS,
            order: 25,
            label: () => t('settings.title'),
            locale: NS,
            inject: () => ({ t, ctx }),
          },
          SettingsSection,
        ),
      );
      ctx.slots.inject('settings.section.icon', () =>
        ctx.slots.register({ name: 'settings.section.icon', id: NS, locale: NS }, SettingsIcon),
      );
      ctx.slots.inject('sidebar.panellist', () =>
        ctx.slots.register(
          {
            name: 'sidebar.panellist',
            id: PANEL_ID,
            order: 20,
            label: () => t('panel.title'),
            locale: NS,
          },
          PanelIcon,
        ),
      );
      ctx.slots.inject('main', () =>
        ctx.slots.register({ name: 'main', key: PANEL_ID, locale: NS, inject: () => ({ t }) }, MemoryPanel),
      );
    }

    return { inject: ['slots', 'locale', 'layout'], apply };
  },
});
