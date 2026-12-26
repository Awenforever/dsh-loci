/**
 * The one numeric-input rule for options, config fields and stored counts (8.6.136).
 *
 * A numeric input is a number — used as received, so NaN / ±Infinity stay visible to the caller — or a non-blank
 * string that `Number()` can read (`'200'`, `' 200 '`, `'1e3'`, `'0x10'`, `'Infinity'`). Everything else — booleans,
 * arrays, objects, null / undefined, blank or whitespace-only strings — is not a number and gives `NaN`.
 *
 * This helper deliberately does not decide about finiteness, sign, range or fallback. Each surface keeps its own
 * policy on top: `cfg()` returns the field default when the result is not finite; budget and μ map a non-finite value
 * to `null`; `search()` turns NaN into the default 10 and clamps / floors the rest (Infinity → 50); the activity feed
 * maps a non-finite `since` to 0; the host tools' `int()` rejects anything that is not a safe integer.
 *
 * It exists so the rule lives in one place. Before 8.6.136 the same expression was copied into `config.js`,
 * `budget.js` (twice: `numeric()` and the inline `bytes` check), `store/mu.js`, `store/search.js` and
 * `store/activity.js`, and each fix in 8.6.131–8.6.135 had to locate and patch every copy. Family history: 8.6.125
 * budget bytes and band edges; 8.6.131 `cfg()` numeric fields; 8.6.132 budget parameters; 8.6.133 μ clock options;
 * 8.6.134 `search()` page size; 8.6.135 activity `since` and event timestamps.
 *
 * @param value - the input as received.
 * @returns {number} the number as given, `Number(non-blank string)`, or `NaN` for anything else.
 */
export function numericInput(value) {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && value.trim() !== '') return Number(value);
  return NaN;
}
