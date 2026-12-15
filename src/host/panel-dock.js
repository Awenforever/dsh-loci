/**
 * dsh-panel-dock is an optional companion: it owns panel geometry, but loci works
 * without it, so every touch point lives here.
 *
 *  - the pinned, immutable spec the discovery dialog offers;
 *  - the never-downgrade rule: a newer installed copy is never replaced by the pin;
 *  - where the profile's node_modules is, so the installed copy can be read.
 */
import { readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PANEL_DOCK_ID = 'dsh-panel-dock';
/** Pinned to an exact release the companion contract was verified against. */
export const PANEL_DOCK_VERSION = '1.0.62';
/** The single install target: the client sends no spec of its own. */
export const PANEL_DOCK_SPEC = `${PANEL_DOCK_ID}@${PANEL_DOCK_VERSION}`;

/**
 * @param value - version text, optionally v-prefixed.
 * @returns `[major, minor, patch]` or null when unparseable.
 */
function parseVersion(value) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(value ?? '').trim());
  if (match === null) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/**
 * @param a - first version.
 * @param b - second version.
 * @returns -1 / 0 / 1 for a < b / equal / a > b, or null when unparseable.
 */
export function compareVersions(a, b) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (left === null || right === null) return null;
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] < right[index] ? -1 : 1;
  }
  return 0;
}

/**
 * Install only when nothing is installed, or what is installed is older than the pin.
 * A newer copy is kept (never downgrade), and an unreadable version is repaired.
 * @param installedVersion - the installed version, or null when unreadable.
 * @param target - the pinned version.
 * @returns whether to call the installer.
 */
export function needsInstall(installedVersion, target = PANEL_DOCK_VERSION) {
  if (installedVersion === null || installedVersion === undefined || installedVersion === '') return true;
  const order = compareVersions(installedVersion, target);
  if (order === null) return true;
  return order < 0;
}

/**
 * Version of dsh-panel-dock installed in a modules directory, or null.
 * @param modulesDir - the profile's node_modules directory.
 * @returns the version string, or null when absent / unreadable.
 */
export function readInstalledVersion(modulesDir) {
  if (typeof modulesDir !== 'string' || modulesDir.length === 0) return null;
  try {
    const manifest = JSON.parse(readFileSync(join(modulesDir, PANEL_DOCK_ID, 'package.json'), 'utf8'));
    return typeof manifest.version === 'string' ? manifest.version : null;
  } catch {
    return null;
  }
}

/**
 * Where the running profile keeps its node_modules.
 *
 * The Host exports `DSH_PROFILE_DIR` to plugins; when it is absent (older Host, a test)
 * fall back to this package's own parent when it sits in a node_modules directory.
 * @param env - environment mapping (tests pass a fake one).
 * @param moduleUrl - this module's URL, for the parent fallback.
 * @returns the modules directory, or undefined when it cannot be determined.
 */
export function panelDockModulesDir(env = process.env, moduleUrl = import.meta.url) {
  const profileDir = env?.DSH_PROFILE_DIR;
  if (typeof profileDir === 'string' && profileDir.trim().length > 0) {
    return join(resolve(profileDir.trim()), 'node_modules');
  }
  try {
    const packageRoot = resolve(dirname(fileURLToPath(moduleUrl)), '..', '..');
    const parent = dirname(packageRoot);
    if (basename(parent) === 'node_modules') return parent;
  } catch {
    /* no usable location */
  }
  return undefined;
}
