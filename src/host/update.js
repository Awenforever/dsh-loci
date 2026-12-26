/**
 * Version and update checking, behind the small `v1.0.0` badge.
 *
 * Three rules, learned from the plugins already in this ecosystem:
 * 1. **No network unless the user asks.** The badge renders the installed
 *    version immediately; a registry lookup happens only when the card is opened
 *    or the user presses "check for updates", and the answer is cached for six
 *    hours.
 * 2. **A failed check is not an error state.** Offline, a proxy, a private
 *    registry — all report "unknown", never a warning in the card.
 * 3. **Nothing auto-installs.** The endpoint reports that a newer version
 *    exists; upgrading stays a human decision made through the plugin manager.
 * @module dsh-loci/update
 */

import { compareSemver } from './semver.js';

/** How long one registry answer is trusted. */
const CACHE_MS = 6 * 60 * 60 * 1000;

/**
 * A registry call must not hang the panel. Eight seconds is long enough for a
 * slow international route and short enough that the card never looks stuck.
 */
const TIMEOUT_MS = 8000;

/**
 * The registry is a setting, not a constant: users behind a slow or blocked route
 * point it at a mirror (for example https://registry.npmmirror.com). The value
 * comes from the plugin's own config row, never from a project file.
 */
export const DEFAULT_REGISTRY = 'https://registry.npmjs.org';

/**
 * Compare two semver strings for the update hint and the doctor's host-range check.
 *
 * 8.6.128: ordering now uses the shared `compareSemver` (SemVer 2.0.0 §11): prerelease numeric
 * identifiers compare numerically (rc.10 > rc.2, beta.11 > beta.2), numeric identifiers rank below
 * alphanumeric ones, build metadata is ignored, a leading `v` is accepted, and an unparseable version
 * compares equal (no update, neither newer) instead of being coerced to 0.0.0. The sign convention is
 * unchanged: positive means `b` is newer than `a`.
 * @param a - installed version.
 * @param b - candidate version.
 * @returns positive when `b` is newer, negative when `a` is newer, 0 when equal or either is unparseable.
 */
export function compareVersions(a, b) {
  const order = compareSemver(a, b);
  return order === null || order === 0 ? 0 : -order;
}

/**
 * Cached registry lookup.
 */
export class UpdateChecker {
  /**
   * @param options - `currentVersion`, `fetchImpl`, `log`, `now`, `registry`.
   */
  constructor(options) {
    this.currentVersion = options.currentVersion ?? '0.0.0';
    // `null` means "never touch the network" and must not fall back to the global.
    this.fetchImpl = options.fetchImpl === null ? null : (options.fetchImpl ?? globalThis.fetch);
    this.log = options.log;
    this.now = options.now ?? (() => Date.now());
    this.registry =
      typeof options.registry === 'string' && options.registry.length > 0
        ? options.registry.replace(/\/+$/, '')
        : DEFAULT_REGISTRY;
    this.cached = null;
    this.cachedAt = 0;
    this.inFlight = null;
    this.lastError = null;
    this.unpublished = false;
  }

  /** The installed version, with no I/O. */
  installed() {
    return { version: this.currentVersion, checkedAt: null, latestVersion: null, updateAvailable: false, status: 'idle' };
  }

  /**
   * The last answer, without any I/O — the default for a panel that must never
   * surprise the user with a network call.
   * @returns the cached answer, or the installed-only shape when none exists.
   */
  cachedOrInstalled() {
    return this.cached ?? this.installed();
  }

  /**
   * The current answer, refreshing at most once per cache window.
   * @param options - `force` bypasses the cache.
   * @returns `{version, latestVersion, updateAvailable, checkedAt, status, error?}`.
   */
  async check(options = {}) {
    const now = this.now();
    if (options.force !== true && this.cached !== null && now - this.cachedAt < CACHE_MS) return this.cached;
    if (this.inFlight !== null) return this.inFlight;
    this.inFlight = this.#fetchLatest()
      .then((latestVersion) => {
        const updateAvailable = latestVersion !== null && compareVersions(this.currentVersion, latestVersion) > 0;
        this.cached = {
          version: this.currentVersion,
          latestVersion,
          updateAvailable,
          checkedAt: this.now(),
          status: latestVersion === null ? (this.unpublished === true ? 'unpublished' : 'unavailable') : 'ok',
          ...(this.lastError === null ? {} : { error: this.lastError }),
        };
        this.cachedAt = this.now();
        return this.cached;
      })
      .finally(() => {
        this.inFlight = null;
      });
    return this.inFlight;
  }

  /** One registry GET, with a timeout and no thrown errors. */
  async #fetchLatest() {
    // 8.6.129: `unpublished` is a fact about THIS answer only. It used to be latched: after one 404,
    // a later HTTP 500, timeout or unparseable body kept the old flag and the status stayed
    // "unpublished" although the registry now answered (an error). Start every attempt as "not known
    // to be unpublished"; only a 404 in this attempt sets it again.
    this.unpublished = false;
    if (typeof this.fetchImpl !== 'function') {
      this.lastError = 'no fetch implementation';
      return null;
    }
    try {
      const response = await this.fetchImpl(`${this.registry}/dsh-loci/latest`, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (response.status === 404) {
        // Not on the registry (yet): a fact to show, not a network failure.
        this.unpublished = true;
        this.lastError = 'not published';
        return null;
      }
      if (!response.ok) {
        this.lastError = `registry HTTP ${response.status}`;
        return null;
      }
      const payload = await response.json();
      const version = typeof payload?.version === 'string' ? payload.version : null;
      this.unpublished = false;
      if (version === null) {
        this.lastError = 'registry answer has no version';
        return null;
      }
      this.lastError = null;
      return version;
    } catch (error) {
      this.lastError = String(error?.message ?? error).slice(0, 120);
      this.log?.debug?.(`loci: update check failed: ${this.lastError}`);
      return null;
    }
  }
}
