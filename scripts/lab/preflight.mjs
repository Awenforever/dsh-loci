#!/usr/bin/env node
/**
 * Pre-restart checks for the dsh-loci profile wiring.
 *
 * The point is to catch, before a restart, anything that would make activation fail *after* it — because a failed activation
 * shows up as "the plugin is listed but nothing happens", which is exactly the state this is meant to leave behind.
 *
 * Checks are listed in the order a load would hit them:
 *   1. the dependency spec points where we think
 *   2. the resolved package is the build in this checkout
 *   3. the package declares a host patch and a client half
 *   4. the profile patch enables the entry and does not disable it
 *   5. no other layer overrides it
 *   6. the module actually imports from the path the host will use
 *   7. apply() actually runs against a throwaway home
 *   8. the real store is at the schema this build expects
 */
import { existsSync, readFileSync, readdirSync, realpathSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const profile = join(process.env.USERPROFILE, '.dsh', 'profiles', 'desktop');
const repo = 'E:/__VIVE__/Documents/deepseek-harness/default-workspace/dsh-loci';

let failures = 0;
const pass = (label, detail) => console.log(`  PASS  ${label}${detail ? ` — ${detail}` : ''}`);
const fail = (label, detail) => {
  failures += 1;
  console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ''}`);
};
const warn = (label, detail) => console.log(`  WARN  ${label}${detail ? ` — ${detail}` : ''}`);

// 1. Dependency spec.
const profilePkg = JSON.parse(readFileSync(join(profile, 'package.json'), 'utf8'));
const spec = profilePkg.dependencies?.['dsh-loci'];
if (typeof spec === 'string' && spec.startsWith('link:')) {
  const target = spec.slice(5).replace(/\\/g, '/');
  if (target.toLowerCase() === repo.toLowerCase()) pass('dependency spec', spec);
  else fail('dependency spec', `points at ${target}, expected ${repo}`);
} else {
  fail('dependency spec', String(spec));
}

// 2. Resolved package.
//
// The expected version is the checkout's own manifest, not a literal. This check
// used to pin "8.0.0" and therefore failed on every release by construction; a
// number repeated in two places is the defect, not the report.
const expectedVersion = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')).version;
const installed = join(profile, 'node_modules', 'dsh-loci');
if (!existsSync(installed)) {
  fail('installed package', `${installed} does not exist`);
} else {
  let real = null;
  try {
    real = realpathSync(installed).replace(/\\/g, '/');
  } catch {
    /* leave null */
  }
  const pkgPath = join(installed, 'package.json');
  if (!existsSync(pkgPath)) {
    fail('installed package', 'no package.json through the link');
  } else {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    if (pkg.version === expectedVersion) pass('installed version', `${pkg.version} via ${real ?? 'link'}`);
    else fail('installed version', `${pkg.version}, expected ${expectedVersion}`);
    if (real !== null && real.toLowerCase() !== repo.toLowerCase()) {
      warn('resolved path', `${real} differs from the checkout ${repo}`);
    }
  }
}

// 3. The package's own declarations.
{
  const pkgPath = join(installed, 'package.json');
  if (existsSync(pkgPath)) {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    if (pkg.dsh?.bundle?.patch) {
      const patchPath = join(installed, pkg.dsh.bundle.patch);
      if (existsSync(patchPath)) pass('host patch declared', pkg.dsh.bundle.patch);
      else fail('host patch declared', `${patchPath} missing`);
    } else {
      fail('host patch declared', 'package.json has no dsh.bundle.patch');
    }
    if (pkg.dsh?.client) {
      const clientEntry = join(installed, 'client.js');
      if (existsSync(clientEntry)) pass('client half', `platform ${pkg.dsh.client.platform}, client.js present`);
      else warn('client half', 'dsh.client declared but client.js missing');
    }
  }
}

// 4. The profile patch entry.
{
  const patchPath = join(profile, 'cordis.patch.yml');
  const text = readFileSync(patchPath, 'utf8');
  const block = [];
  const lines = text.split('\n');
  const at = lines.findIndex((l) => l.trim() === '- id: dsh-loci');
  if (at < 0) {
    fail('profile entry', 'no "- id: dsh-loci" entry; the bundle layer would supply it, but the disable override history says otherwise');
  } else {
    for (let i = at; i < lines.length; i += 1) {
      if (i > at && lines[i].trim().startsWith('- ')) break;
      block.push(lines[i].trim());
    }
    const joined = block.join(' ');
    if (/disabled:\s*true/.test(joined)) fail('profile entry', 'still disabled');
    else if (/name:\s*dsh-loci/.test(joined)) pass('profile entry', block.join(' | '));
    else fail('profile entry', 'entry has no name');
  }
}

// 5. Other layers.
{
  const globalPatch = join(process.env.USERPROFILE, '.dsh', 'cordis.patch.yml');
  if (existsSync(globalPatch)) {
    const text = readFileSync(globalPatch, 'utf8');
    if (/dsh-loci/.test(text)) warn('global layer mentions dsh-loci', 'check it does not disable the entry');
    else pass('global layer', 'no dsh-loci override');
  } else {
    pass('global layer', 'no global patch file');
  }
}

// 6. The module must import from the path the host resolves.
{
  const entry = join(installed, 'src', 'host', 'index.js');
  if (!existsSync(entry)) {
    fail('module import', `${entry} missing`);
  } else {
    try {
      const mod = await import(`file:///${entry.replace(/\\/g, '/')}`);
      const exports = Object.keys(mod);
      if (typeof mod.apply === 'function') pass('module import', `apply + ${exports.length} exports`);
      else fail('module import', 'no apply export');
    } catch (error) {
      fail('module import', String(error?.message ?? error).slice(0, 120));
    }
  }
}

// 7. apply() against a throwaway home, so a broken activation shows up now and not after the restart.
//
// The contract is not "returns a disposer": apply() returns a handle carrying { store, dispose }. And `inject` must not be
// invoked — its callback needs services (llm, connection, commands) that no honest stub can provide, so the test that guards
// this deliberately stops at the call.
{
  const scratch = mkdtempSync(join(tmpdir(), 'loci-preflight-'));
  let handle = null;
  try {
    const mod = await import(`file:///${join(installed, 'src', 'host', 'index.js').replace(/\\/g, '/')}`);
    const registered = [];
    const ctx = {
      effect(factory) {
        const disposer = factory();
        return () => disposer?.();
      },
      systemPrompt: { section: () => () => {} },
      tools: {
        register(tool) {
          registered.push(tool.name);
          return () => {};
        },
      },
      on: () => () => {},
      inject: () => () => {},
      get: () => undefined,
    };
    handle = mod.apply(ctx, { home: scratch });
    if (handle && typeof handle.dispose === 'function') {
      pass('apply() returns a handle', handle.store === undefined ? 'store missing' : 'with store + dispose');
    } else {
      fail('apply() handle', 'no dispose');
    }

    const names = registered.filter((n) => n.startsWith('loci_'));
    const expected = ['loci_get', 'loci_graduate', 'loci_recall', 'loci_record', 'loci_revise'];
    const missing = expected.filter((n) => !names.includes(n));
    const extra = names.filter((n) => !expected.includes(n));
    if (missing.length === 0 && extra.length === 0) pass('apply() registers the documented tools', names.slice().sort().join(', '));
    else fail('apply() tools', `missing ${missing.join(',') || 'none'} · unexpected ${extra.join(',') || 'none'}`);
  } catch (error) {
    fail('apply()', String(error?.message ?? error).slice(0, 160));
  } finally {
    try {
      handle?.dispose?.();
    } catch (error) {
      fail('apply() dispose', String(error?.message ?? error).slice(0, 120));
    }
    // SQLite may still hold the file briefly after close; retry rather than reporting a false failure.
    try {
      rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 });
      pass('scratch home cleaned');
    } catch (error) {
      warn('scratch home', `left behind: ${scratch}`);
    }
  }
}

// 8. The real store's schema.
{
  const dbPath = join(process.env.USERPROFILE, '.dsh', 'memory', 'loci', 'memory.db');
  if (!existsSync(dbPath)) {
    warn('real store', 'absent; it will be created on first activation');
  } else {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(dbPath, { readOnly: false });
    const version = db.prepare('PRAGMA user_version').get().user_version;
    const rows = db.prepare('SELECT COUNT(*) AS n FROM memory').get().n;
    db.close();
    if (Number(version) === 20) pass('real store schema', `v${version} · ${rows} rows`);
    else fail('real store schema', `v${version}, build expects 20`);
  }
}

// 9. Backups to roll back to.
{
  const dir = profile;
  const names = ['cordis.patch.yml', 'package.json']
    .map((f) => checkBackup(dir, f))
    .filter(Boolean);
  if (names.length === 2) pass('backups', names.join(', '));
  else warn('backups', `found ${names.length}/2`);
}

function checkBackup(dir, file) {
  try {
    const hit = readdirSync(dir).find((n) => n.startsWith(`${file}.bak-phase2-`));
    return hit ?? null;
  } catch {
    return null;
  }
}

console.log(`\n  ${failures === 0 ? 'READY to restart' : `${failures} check(s) failed`}`);
process.exit(failures === 0 ? 0 : 1);
