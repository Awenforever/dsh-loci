/**
 * Shared semantic-version ordering for the update hint, the host doctor range check and the
 * companion pin (8.6.128).
 *
 * Why this exists as its own module: `update.js` and `panel-dock.js` each had a small version
 * comparator, and they disagreed with each other and with semver §11 on prereleases:
 *   - update.compareVersions('1.0.0-rc.10', '1.0.0-rc.2') was positive, claiming rc.2 is newer;
 *     beta.2 vs beta.11 was reversed the same way (plain string comparison of prerelease text);
 *   - '1.0.0-2' vs '1.0.0-10a' was ordered as text, though numeric identifiers rank below
 *     alphanumeric ones;
 *   - build metadata was not stripped from prereleases: '1.0.0-rc.1+build.9' vs '1.0.0-rc.1'
 *     answered "b is newer" instead of equal;
 *   - a leading `v` was parsed by parseInt('v1') || 0, so 'v2.0.0' vs '1.9.9' claimed 1.9.9 is
 *     newer and 'v1.2.3' vs '1.2.3' claimed they differ;
 *   - panel-dock's regex stopped after x.y.z, so '1.0.62-rc.1' compared equal to '1.0.62' and
 *     needsInstall('1.0.62-rc.1') was false — an older prerelease was never replaced by the pin.
 *
 * Precedence rules implemented (SemVer 2.0.0 §11): major / minor / patch numerically; a version
 * without a prerelease ranks above the same core with one; prerelease identifiers are compared
 * left to right, numeric identifiers numerically, numeric < non-numeric, alphanumeric in ASCII
 * order, and a shorter list ranks lower when all its identifiers equal the prefix of the longer.
 * Build metadata (`+...`) never affects precedence. A leading `v` / `V` and surrounding whitespace
 * are accepted; core numbers may have leading zeros (lenient, as the old comparators were).
 */
const SEMVER = /^[vV]?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

/**
 * @param value - candidate version text.
 * @returns `{ cores: [major, minor, patch], pre: string[] }` or null when unparseable.
 */
function parse(value) {
  if (typeof value !== 'string') return null;
  const match = SEMVER.exec(value.trim());
  if (match === null) return null;
  const pre = match[4] === undefined ? [] : match[4].split('.');
  if (pre.some((id) => id.length === 0)) return null;
  return { cores: [Number(match[1]), Number(match[2]), Number(match[3])], pre };
}

/**
 * Compare two versions.
 * @param a - first version.
 * @param b - second version.
 * @returns -1 when a < b, 0 when equal precedence, 1 when a > b, or null when either side is unparseable.
 */
export function compareSemver(a, b) {
  const left = parse(a);
  const right = parse(b);
  if (left === null || right === null) return null;
  for (let i = 0; i < 3; i += 1) {
    if (left.cores[i] !== right.cores[i]) return left.cores[i] < right.cores[i] ? -1 : 1;
  }
  if (left.pre.length === 0 && right.pre.length === 0) return 0;
  if (left.pre.length === 0) return 1; // release > prerelease
  if (right.pre.length === 0) return -1;
  const count = Math.max(left.pre.length, right.pre.length);
  for (let i = 0; i < count; i += 1) {
    if (i >= left.pre.length) return -1; // shorter list ranks lower than its own prefix + more
    if (i >= right.pre.length) return 1;
    const x = left.pre[i];
    const y = right.pre[i];
    if (x === y) continue;
    const xNumeric = /^\d+$/.test(x);
    const yNumeric = /^\d+$/.test(y);
    if (xNumeric && yNumeric) {
      const xb = BigInt(x);
      const yb = BigInt(y);
      if (xb !== yb) return xb < yb ? -1 : 1;
      continue; // '01' and '1' are numerically equal
    }
    if (xNumeric !== yNumeric) return xNumeric ? -1 : 1; // numeric identifiers rank below alphanumeric ones
    return x < y ? -1 : 1;
  }
  return 0;
}
