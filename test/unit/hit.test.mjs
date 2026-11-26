import assert from "node:assert/strict";
import { test } from "node:test";
import { openTestStore } from "../helpers.mjs";

test("a recall hit counts once per entry and never as a read", (t) => {
  const { store, scopes } = openTestStore(t);
  const written = store.write({
    scope: "workspace",
    scopeKey: scopes.workspace,
    scopeLabel: scopes.labels.workspace,
    class: "episode",
    trustSource: "user",
    title: "命中的计数",
    body: "正文。",
  });
  const id = written.entry.id;
  store.recordRecall({
    sessionId: "usage-hit-test",
    scopeKey: scopes.workspace,
    query: "命中的计数",
    total: 1,
    returned: 1,
    tookMs: 1,
    channels: ["lexical"],
    hits: [id, id],
  });
  let row = store.usageReport({ scopeKeys: [scopes.workspace] }).find((entry) => entry.id === id);
  assert.equal(row.hit, 1, "the same entry returned twice in one recall is one hit");
  assert.equal(row.reads, 0, "a hit must not be counted as a full read");
  store.recordRecall({ sessionId: "usage-hit-test", scopeKey: scopes.workspace, query: "again", total: 1, returned: 1, tookMs: 1, channels: ["lexical"], hits: [id] });
  row = store.usageReport({ scopeKeys: [scopes.workspace] }).find((entry) => entry.id === id);
  assert.equal(row.hit, 2);
});
