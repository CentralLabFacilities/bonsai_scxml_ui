import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

// Execute the actual refresh callback rather than a reimplementation. The
// source-only patch environment has no React/Tauri packages installed.
const source = readFileSync(new URL("../useExternalWorkflowChanges.js", import.meta.url), "utf8");
const start = source.indexOf("const refreshSubMachineInterfaces = useCallback(");
const end = source.indexOf("const reconcileParents = useCallback(", start);
assert.ok(start >= 0 && end > start, "external-interface refresh callback must exist");
const callbackSource = source.slice(start, end);

const makeHarness = () => {
  const childNodes = [{ id: "skill-A", type: "skill", data: {
    inSlots: [{ key: "Read", path: "/test/A" }], outSlots: [{ key: "Write", path: "/test/B" }],
  } }];
  const parentNodes = [{ id: "sub-child", type: "submachine", data: { src: "child.scxml", inheritedSlots: [] } }];
  const child = { id: "child", filePath: "/child.scxml", documentGeneration: 3,
    nodes: childNodes, slotEdges: [{ id: "read" }, { id: "write" }] };
  const parent = { id: "parent", filePath: "/parent.scxml", documentGeneration: 2,
    nodes: parentNodes, slotEdges: [{ id: "inherited-read" }] };
  const tabs = new Map([[child.id, child], [parent.id, parent]]);
  let activeId = "child";
  const rebuilds = [];
  let hydrate = async (nodes) => nodes.map((node) => ({
    ...node,
    data: { ...node.data, inheritedSlots: [{ access: "read", path: "/test/A" }] },
  }));
  const ctx = {
    hydrateSubMachineInheritedSlots: (...args) => hydrate(...args),
    getTabSnapshot: (id) => tabs.get(id ?? activeId),
    updateTab(id, updater) {
      const current = tabs.get(id);
      const patch = updater(current);
      if (patch) Object.assign(current, patch);
    },
    checkSlotConnection(nodes) {
      rebuilds.push({ activeId, nodeIds: nodes.map((node) => node.id) });
      // Model the destructive part of the actual active-graph projection.
      tabs.get(activeId).slotEdges = nodes.flatMap((node) => [
        ...(node.data.inSlots || []), ...(node.data.outSlots || []),
        ...(node.data.inheritedSlots || []),
      ]);
    },
  };
  const sandbox = {
    useCallback: (callback) => callback,
    latest: { current: ctx },
    sameDocument: (current, snapshot) => current?.id === snapshot?.id &&
      current.documentGeneration === snapshot.documentGeneration && current.filePath === snapshot.filePath,
    slotDebug: () => {},
    console,
  };
  runInNewContext(`${callbackSource}\nthis.refresh = refreshSubMachineInterfaces`, sandbox);
  return {
    ctx, child, parent, rebuilds, refresh: sandbox.refresh,
    setActive: (id) => { activeId = id; },
    setHydrate: (fn) => { hydrate = fn; },
  };
};

test("background parent interface refresh cannot erase the active child's 2 slot edges", async () => {
  const h = makeHarness();
  const snapshot = { ...h.parent, nodes: h.parent.nodes };
  await h.refresh(snapshot, snapshot.nodes);
  assert.equal(h.rebuilds.length, 0);
  assert.deepEqual(h.child.slotEdges.map((edge) => edge.id), ["read", "write"]);
  assert.equal(h.parent.nodes[0].data.inheritedSlots.length, 1,
    "background parent still receives its refreshed interface");
});

test("foreground interface refresh still updates the active document's slot projection", async () => {
  const h = makeHarness();
  h.setActive("parent");
  const snapshot = { ...h.parent, nodes: h.parent.nodes };
  await h.refresh(snapshot, snapshot.nodes);
  assert.equal(h.rebuilds.length, 1);
  assert.deepEqual(h.rebuilds[0].nodeIds, ["sub-child"]);
  assert.equal(h.parent.slotEdges.length, 1);
  assert.deepEqual(h.child.slotEdges.map((edge) => edge.id), ["read", "write"]);
});

test("switching tabs during async hydration cannot write an inactive document into the new active graph", async () => {
  const h = makeHarness();
  h.setActive("parent");
  let complete;
  h.setHydrate(() => new Promise((resolve) => { complete = resolve; }));
  const snapshot = { ...h.parent, nodes: h.parent.nodes };
  const pending = h.refresh(snapshot, snapshot.nodes);
  h.setActive("child");
  complete(snapshot.nodes.map((node) => ({...node, data: {...node.data, inheritedSlots: [{access:"read",path:"/test/A"}]}})));
  await pending;
  assert.equal(h.rebuilds.length, 0);
  assert.deepEqual(h.child.slotEdges.map((edge) => edge.id), ["read", "write"]);
});

test("outdated generation cannot replace tab nodes or slot edges", async () => {
  const h = makeHarness();
  h.setActive("parent");
  const snapshot = { ...h.parent, nodes: h.parent.nodes };
  h.parent.documentGeneration = 4;
  await h.refresh(snapshot, snapshot.nodes);
  assert.equal(h.rebuilds.length, 0);
  assert.deepEqual(h.parent.nodes, snapshot.nodes);
});
