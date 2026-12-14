/**
 * Which Harness version are we actually running on?
 *
 * `engines.dsh` is a range; a range is a promise nobody tested. This module resolves
 * the *installed* host package at activation time and records it, so the panel and
 * `doctor` can say "running on 0.2.2-rc.3" instead of leaving the user to guess
 * which point release the plugin met. It is best-effort by design: a plugin that
 * refuses to boot because it cannot read someone else's package.json is worse than
 * one that says "unknown".
 *
 * @module dsh-loci/host-version
 */
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const CANDIDATE_PATHS = [
  // The Host normally resolves as a peer dependency of the profile.
  '@deepseek-ai/dsh/package.json',
  // Desktop bundles keep it one level down.
  'dsh/package.json',
];

/**
 * Read `version` out of one manifest path, or `undefined` if it is not one.
 * @param file - absolute path to a package.json.
 * @returns `{version, path}` when the file names a version.
 */
function readVersion(file) {
  try {
    const manifest = JSON.parse(readFileSync(file, 'utf8'));
    if (typeof manifest?.version === 'string' && manifest.version.length > 0) {
      return { version: manifest.version, path: file };
    }
  } catch {
    /* not a readable manifest */
  }
  return undefined;
}

/**
 * Resolve the installed host version.
 *
 * Four sources, cheapest first. The desktop one exists because the packaged app
 * runs the plugin inside Electron, where neither `DSH_INSTALL_DIR` nor module
 * resolution reaches the host package: the Desktop's Host is unpacked under
 * `resources/app.asar/dsh`, which the Electron runtime can read but `require.resolve`
 * cannot see from a profile directory. Before this fallback the desktop reported
 * "host: not recorded yet" forever while the plugin was demonstrably working
 * (2026-12-14, DSH 0.3.0-rc.1 desktop).
 *
 * @param from - module URL to resolve relative to (defaults to this module).
 * @param environment - process-like environment; injectable so a test can drive
 *   `DSH_INSTALL_DIR` and `process.resourcesPath` without touching the real ones.
 * @returns `{version, path}` when found, `undefined` otherwise.
 */
export function detectHostVersion(from = import.meta.url, environment = process.env) {
  // The Host sets this to its own package directory, and the plugin runs inside the
  // Host process, where reading an `app.asar/...` path works.
  const installDir = environment.DSH_INSTALL_DIR;
  if (typeof installDir === 'string' && installDir.length > 0) {
    const found = readVersion(join(installDir, 'package.json'));
    if (found !== undefined) return found;
  }

  // Electron's packaged layout: `<resources>/app.asar/dsh/package.json`. Read only
  // when the runtime actually exposes `resourcesPath`, so a web/npm host is unaffected.
  const resourcesPath = environment.DSH_RESOURCES_PATH ?? globalThis.process?.resourcesPath;
  if (typeof resourcesPath === 'string' && resourcesPath.length > 0) {
    for (const relative of ['app.asar/dsh/package.json', 'app/dsh/package.json']) {
      const found = readVersion(join(resourcesPath, relative));
      if (found !== undefined) return found;
    }
  }

  let require;
  try {
    require = createRequire(from);
  } catch {
    return undefined;
  }
  for (const candidate of CANDIDATE_PATHS) {
    try {
      const resolved = require.resolve(candidate);
      const manifest = JSON.parse(readFileSync(resolved, 'utf8'));
      if (typeof manifest?.version === 'string' && manifest.version.length > 0) {
        return { version: manifest.version, path: resolved };
      }
    } catch {
      /* try the next candidate */
    }
  }
  // Last resort: a sibling directory named `dsh` next to a cordis install.
  try {
    const resolved = require.resolve('@deepseek-ai/cordis/package.json');
    const sibling = join(dirname(dirname(resolved)), 'dsh', 'package.json');
    const manifest = JSON.parse(readFileSync(sibling, 'utf8'));
    if (typeof manifest?.version === 'string') return { version: manifest.version, path: sibling };
  } catch {
    /* nothing else to try */
  }
  return undefined;
}

/**
 * Read the minor lines this package's own `engines.dsh` admits.
 *
 * A literal list here would drift from the manifest the installer actually enforces:
 * it said `0.2` while the manifest already admitted `0.3`, so every 0.3 host was
 * labelled "other-line" in the activation log. The range is read coarsely — the
 * `>=` / `<` bounds name the first and one-past-last line — which is all this
 * support message needs.
 *
 * @returns lines as `["0.2", "0.3"]`.
 */
function supportedHostLines() {
  const fallback = ['0.2', '0.3'];
  try {
    const manifest = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
    const range = String(manifest?.engines?.dsh ?? '');
    let lower = [0, 0];
    let upper = [99, 99];
    let sawBound = false;
    for (const hit of range.matchAll(/([<>]=?)\s*(\d+)\.(\d+)/g)) {
      const line = [Number(hit[2]), Number(hit[3])];
      if (hit[1].startsWith('>')) {
        if (line[0] > lower[0] || (line[0] === lower[0] && line[1] > lower[1])) lower = line;
        sawBound = true;
      } else {
        if (line[0] < upper[0] || (line[0] === upper[0] && line[1] < upper[1])) upper = line;
        sawBound = true;
      }
    }
    if (!sawBound) return fallback;
    const lines = [];
    for (let major = lower[0]; major <= upper[0]; major += 1) {
      const from = major === lower[0] ? lower[1] : 0;
      const until = major === upper[0] ? upper[1] : 99;
      for (let minor = from; minor < until; minor += 1) lines.push(`${major}.${minor}`);
    }
    return lines.length > 0 ? lines : fallback;
  } catch {
    return fallback;
  }
}

/**
 * Compare a version against the `engines.dsh` range in one coarse way: does the
 * major/minor line match what this build declares it supports?
 *
 * Deliberately not a semver implementation — the plugin has no dependency on one.
 * It answers the only question that matters for a support message: "is this an
 * untested point release inside our declared range, or a different line entirely?"
 *
 * @param version - the detected host version.
 * @returns 'same-line' | 'other-line' | 'unknown'.
 */
export function hostLineOf(version) {
  const match = /^(\d+)\.(\d+)\./.exec(String(version ?? ''));
  if (match === null) return 'unknown';
  return supportedHostLines().includes(`${match[1]}.${match[2]}`) ? 'same-line' : 'other-line';
}
