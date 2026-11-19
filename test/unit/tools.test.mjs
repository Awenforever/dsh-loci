import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULTS } from '../../src/host/config.js';
import { createTools } from '../../src/host/tools/tools.js';
import { openTestStore, workspaceFields } from '../helpers.mjs';

/** Build the tools against a real store. */
function tools(t) {
  const harness = openTestStore(t);
  const defs = createTools({
    store: harness.store,
    config: (key) => DEFAULTS[key],
    log: undefined,
    capture: { lastUserSeq: () => undefined, verifyQuote: () => false },
  });
  const byName = new Map(defs.map((definition) => [definition.name, definition]));
  const exec = {
    agent: { session: { id: 'session-tools', header: { cwd: harness.home } } },
    signal: { aborted: false },
  };
  const call = async (name, args) => byName.get(name).execute(args, exec);
  return { ...harness, defs, byName, call };
}

/** The text a tool result renders to. */
function text(def, args, value) {
  return def.output.render(args, value).map((block) => block.text).join('\n');
}

test('every tool declares a legal parameter schema', (t) => {
  const { defs } = tools(t);
  for (const definition of defs) {
    const required = definition.parameters.required ?? [];
    const properties = Object.keys(definition.parameters.properties ?? {});
    for (const name of required) assert.ok(properties.includes(name), `${definition.name}.${name} is required but undeclared`);
    assert.equal(definition.parameters.type, 'object', `${definition.name} must take an object`);
    assert.equal(typeof definition.description, 'string');
    assert.ok(definition.description.length > 40, `${definition.name} needs a real description`);
  }
});




test('a missing id is explained, not just "not found"', (t) => {
  const { byName } = tools(t);
  const rendered = text(byName.get('loci_get'), { id: 'm_01ABC' }, { entry: undefined });
  assert.match(rendered, /No memory with that id/);
  assert.match(rendered, /loci_recall/);
});



