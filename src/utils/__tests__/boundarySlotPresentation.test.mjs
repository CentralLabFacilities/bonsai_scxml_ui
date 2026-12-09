import test from 'node:test';
import assert from 'node:assert/strict';
import { collectInheritedSlotUsages } from '../editorGraph.js';
import { getStateSlotEntries, getStateSlotDisplayRows } from '../slotVisuals.js';
import { getContainerExitDisplayLabel, getContainerExitEvents } from '../containerState.js';
import { rebuildBoundaryTransitions } from '../boundaryTransitions.js';

const skill = (id, slots = {}) => ({
  id, type: 'custom', data: {
    label: id, fullSkillName: `example.${id}`,
    inSlots: (slots.read || []).map(([key, path, type = 'String']) => ({
      key, type, inherited: { xpath: path }, path,
    })),
    outSlots: (slots.write || []).map(([key, path, type = 'String']) => ({
      key, type, inherited: { xpath: path }, path,
    })),
  },
});

test('same inherited XPath used by several child states exposes one read port, retaining all users', () => {
  const child = [
    skill('Speak', { read: [['Language', '/language']] }),
    skill('Listen', { read: [['CurrentLanguage', '/language']] }),
    skill('Recognize', { read: [['Language', '/language']] }),
  ];
  const usages = collectInheritedSlotUsages(child, [{ xpath: '/language' }]);
  assert.equal(usages.length, 1);
  assert.equal(usages[0].access, 'read');
  assert.equal(usages[0].path, 'language');
  assert.deepEqual(usages[0].skillAccesses.map((entry) => [entry.skillName, entry.key]), [
    ['example.Speak', 'Language'], ['example.Listen', 'CurrentLanguage'], ['example.Recognize', 'Language'],
  ]);
  const rows = getStateSlotDisplayRows({ inheritedSlots: usages }, 'submachine');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].handles.length, 1);
  assert.equal(rows[0].handles[0].handleId, 'slot-submachine-read-0');
});

test('read and write of one child XPath share a visual row without merging directional handles', () => {
  const child = [
    skill('Listen', { read: [['Language', '/language']] }),
    skill('SetLanguage', { write: [['Output', '/language']] }),
    skill('Other', { read: [['Room', '/room']] }),
  ];
  const usages = collectInheritedSlotUsages(child, [
    { xpath: '/language' }, { xpath: '/room' }, { xpath: '/not-used' },
  ]);
  assert.equal(usages.length, 4); // language read/write; room read; unresolved requirement
  const rows = getStateSlotDisplayRows({ inheritedSlots: usages }, 'submachine');
  assert.equal(rows.length, 2);
  const language = rows.find((row) => row.path === 'language');
  assert.equal(language.access, 'read-write');
  assert.deepEqual(language.handles.map((h) => [h.access, h.handleId]), [
    ['read', 'slot-submachine-read-0'],
    ['write', 'slot-submachine-write-1'],
  ]);
  // The actual slot-edge projector still sees both unique handles.
  assert.equal(getStateSlotEntries({ inheritedSlots: usages }, 'submachine').length, 3);
});

test('two keys in one skill and nested consumers retain independent source references', () => {
  const child = [skill('One', { read: [['First', '/language'], ['Second', '/language']] }), {
    id: 'nested', type: 'submachine', data: { label: 'Nested', inheritedSlots: [{
      key: 'NestedKey', path: '/language', access: 'read', type: 'String', subMachinePath: ['Inner'],
      skillAccesses: [{ skillNodeId: 'deep-1', skillName: 'DeepSkill', key: 'DeepKey', subMachinePath: ['Inner'] }],
    }] },
  }];
  const [usage] = collectInheritedSlotUsages(child, [{ xpath: '/language' }]);
  assert.equal(usage.skillAccesses.length, 3);
  assert.deepEqual(usage.skillAccesses.map((item) => item.key), ['First', 'Second', 'DeepKey']);
  assert.deepEqual(usage.skillAccesses.at(-1).subMachinePath, ['Nested', 'Inner']);
});

test('nested local slots not declared inherited by this document stay hidden from parent', () => {
  const child = [skill('One', { read: [['Local', '/local']] })];
  const usages = collectInheritedSlotUsages(child, [{ xpath: '/language' }]);
  assert.deepEqual(usages.map((usage) => usage.path), ['language']);
  assert.equal(usages[0].access, null);
});

test('boundary exit label resolves target rather than historic event text', () => {
  const event = { id: 'exit-compound-success', name: 'Wait.success', rawEvent: 'Wait.success', target: 'next' };
  const getNode = (id) => id === 'next' ? { data: { label: 'NextSkill#1' } } : null;
  assert.equal(getContainerExitDisplayLabel(event, getNode), 'NextSkill#1');
  assert.equal(getContainerExitDisplayLabel({ ...event, target: 'missing' }, getNode), 'missing');
  assert.equal(event.rawEvent, 'Wait.success');
});

test('two child transitions to same external target create one target-labelled boundary port', () => {
  const nodes = [
    { id: 'group', type: 'compound', data: { label: 'Group', events: [] }, position: { x: 0, y: 0 } },
    { id: 'a', type: 'custom', parentId: 'group', data: { label: 'A', events: [] }, position: { x: 0, y: 0 } },
    { id: 'b', type: 'custom', parentId: 'group', data: { label: 'B', events: [] }, position: { x: 0, y: 120 } },
    { id: 'target', type: 'custom', data: { label: 'FinalSkill', events: [] }, position: { x: 500, y: 0 } },
  ];
  const edges = [
    { id: 'edge-a', source: 'a', sourceHandle: 'success', target: 'target', data: {} },
    { id: 'edge-b', source: 'b', sourceHandle: 'error', target: 'target', data: {} },
  ];
  const rebuilt = rebuildBoundaryTransitions(nodes, edges);
  const events = getContainerExitEvents(rebuilt.nodes.find((node) => node.id === 'group').data, 'compound');
  assert.equal(events.length, 1);
  assert.equal(events[0].name, 'FinalSkill');
  assert.equal(events[0].target, 'target');
  assert.deepEqual(events[0].transitionMembers.map((member) => member.edgeId), ['edge-a', 'edge-b']);
  assert.equal(getContainerExitDisplayLabel(events[0], (id) => rebuilt.nodes.find((node) => node.id === id)), 'FinalSkill');
});

test('direct parallel port uses destination label but retains its raw triggering event', () => {
  const nodes = [
    { id: 'parallel', type: 'parallel', data: { label: 'Parallel', events: [] }, position: { x: 0, y: 0 } },
    { id: 'target', type: 'custom', data: { label: 'Done', events: [] }, position: { x: 500, y: 0 } },
  ];
  const edges = [{ id: 'direct', source: 'parallel', sourceHandle: 'robot.finished', target: 'target', data: {} }];
  const rebuilt = rebuildBoundaryTransitions(nodes, edges);
  const [port] = getContainerExitEvents(rebuilt.nodes[0].data, 'parallel');
  assert.equal(port.name, 'Done');
  assert.equal(port.rawEvent, 'robot.finished');
});

test('incompatible types on same inherited XPath cannot arbitrarily choose a connectable type', () => {
  const child = [
    skill('One', { read: [['Language', '/language', 'String']] }),
    skill('Two', { read: [['Language', '/language', 'Integer']] }),
  ];
  const [usage] = collectInheritedSlotUsages(child, [{ xpath: '/language' }]);
  assert.equal(usage.type, 'Unknown');
  assert.equal(usage.typeConflict, true);
  assert.equal(usage.skillAccesses.length, 2);
});

test('parallel boundary is a display anchor; logical source and event stay on the inner skill', () => {
  const nodes = [
    { id: 'parallel', type: 'parallel', data: { label: 'Parallel', events: [] }, position: { x: 0, y: 0 } },
    { id: 'lane', type: 'parallelLane', parentId: 'parallel', data: { label: 'Lane_1', events: [] }, position: { x: 0, y: 0 } },
    { id: 'wrapper', type: 'compound', parentId: 'lane', data: { label: 'Lane_1', autoParallelLaneCompound: true, events: [] }, position: { x: 0, y: 0 } },
    { id: 'wait', type: 'custom', parentId: 'wrapper', data: { label: 'Wait', fullSkillName: 'example.Wait#1', events: [] }, position: { x: 0, y: 0 } },
    { id: 'end', type: 'custom', data: { label: 'End', events: [] }, position: { x: 600, y: 0 } },
  ];
  const rebuilt = rebuildBoundaryTransitions(nodes, [{
    id: 'wait-success', source: 'wait', sourceHandle: 'success', target: 'end', data: {},
  }]);
  const semantic = rebuilt.edges.find((edge) => edge.id === 'wait-success');
  assert.equal(semantic.source, 'lane');
  assert.equal(semantic.data.boundaryOriginalSource, 'wait');
  assert.equal(semantic.data.boundaryOriginalSourceHandle, 'success');
  const laneEvent = rebuilt.nodes.find((node) => node.id === 'lane').data.events.find((event) => event.target === 'end');
  assert.equal(laneEvent.name, 'End');
  assert.equal(laneEvent.rawEvent, 'Wait.success');
  assert.equal(laneEvent.sourceNodeId, 'wait');
  assert.equal(laneEvent.transitionHandleId, 'success');
  assert.ok(!rebuilt.nodes.find((node) => node.id === 'wrapper').data.events.some((event) => event.target === 'end'));
});
