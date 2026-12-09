import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  canonicalConnectionNodeId,
  canMuteNodeConnections,
  edgeTouchesMutedConnection,
  expandMutedConnectionNodeIds,
  readMutedConnectionIds,
  writeMutedConnectionIds,
} from '../editorConnectionVisibility.js';
import { projectContainerTransitionGroups } from '../transitionVisualOwnership.js';

const skill = { id: 'skill-a', type: 'custom', data: {} };
const skillReference = { id: 'skill-a-ref', type: 'custom', data: { cloneOfNodeId: 'skill-a', isSkillClone: true } };
const slot = { id: 'slot-language', type: 'slot', data: { path: '/language' } };
const slotReference = { id: 'slot-reference', type: 'slot', data: { cloneOfNodeId: 'slot-language', isSlotClone: true } };

test('visibility actions are offered for skills and slots, but not container structures', () => {
  assert.equal(canMuteNodeConnections(skill), true);
  assert.equal(canMuteNodeConnections(slot), true);
  assert.equal(canMuteNodeConnections(skillReference), true);
  assert.equal(canMuteNodeConnections(slotReference), true);
  assert.equal(canMuteNodeConnections({ id: 'sm', type: 'submachine' }), false);
  assert.equal(canMuteNodeConnections({ id: 'compound', type: 'compound' }), false);
  assert.equal(canMuteNodeConnections({ id: 'lane', type: 'parallelLane' }), false);
});

test('clones inherit the same visibility as their canonical semantic node', () => {
  assert.equal(canonicalConnectionNodeId(skillReference), 'skill-a');
  assert.equal(canonicalConnectionNodeId(slotReference), 'slot-language');
  assert.deepEqual(expandMutedConnectionNodeIds(new Set(['skill-a', 'slot-language']),
    [skill, skillReference, slot, slotReference]),
  new Set(['skill-a', 'skill-a-ref', 'slot-language', 'slot-reference']));
});

test('all skill/slot connection directions are hidden without mutating semantic edges', () => {
  const edges = [
    { id: 'transition-in', source: 'other', target: 'skill-a' },
    { id: 'transition-out', source: 'skill-a', target: 'other' },
    { id: 'slot-write', source: 'skill-a', target: 'slot-language', data: { skillNodeId: 'skill-a' } },
    { id: 'slot-read', source: 'slot-language', target: 'other' },
  ];
  const hidden = new Set(['skill-a']);
  assert.equal(edges.filter((edge) => !edgeTouchesMutedConnection(edge, hidden)).length, 1);
  assert.deepEqual(edges.map((edge) => edge.id), ['transition-in', 'transition-out', 'slot-write', 'slot-read']);
  assert.equal(edgeTouchesMutedConnection(edges[3], new Set(['slot-language'])), true);
});

test('collapsed slot edges preserve hidden original skill and canonical slot ownership', () => {
  const edge = {
    source: 'compound', target: 'slot-reference',
    data: { skillNodeId: 'skill-a', canonicalSlotNodeId: 'slot-language', collapsedSlotOriginalSource: 'skill-a' },
  };
  assert.equal(edgeTouchesMutedConnection(edge, new Set(['skill-a'])), true);
  assert.equal(edgeTouchesMutedConnection(edge, new Set(['slot-language'])), true);
});

test('boundary exit helpers hide when an original skill is muted', () => {
  const edge = { source: 'compound', target: 'end', data: { boundaryOriginalSources: [
    { sourceId: 'skill-a' }, { sourceId: 'skill-b' },
  ] } };
  assert.equal(edgeTouchesMutedConnection(edge, new Set(['skill-a'])), true);
  assert.equal(edgeTouchesMutedConnection(edge, new Set(['irrelevant'])), false);
});

test('a filtered grouped exit retains only visible semantic members', () => {
  const hidden = new Set(['skill-a']);
  const canonical = [
    { id: 'a-to-end', source: 'skill-a', target: 'end' },
    { id: 'b-to-end', source: 'skill-b', target: 'end' },
  ];
  const visibleMembers = canonical.filter((edge) => !edgeTouchesMutedConnection(edge, hidden));
  assert.deepEqual(visibleMembers.map((edge) => edge.id), ['b-to-end']);
  const group = { source: 'compound', target: 'end', data: { editorGroupMemberEdgeIds: visibleMembers.map((edge) => edge.id) } };
  const mutedSemanticIds = new Set(['a-to-end']);
  assert.equal(edgeTouchesMutedConnection(group, hidden, mutedSemanticIds), false);
  assert.equal(edgeTouchesMutedConnection({ ...group, data: { editorGroupMemberEdgeIds: ['a-to-end', 'b-to-end'] } }, hidden, mutedSemanticIds), true);
});

test('runtime and imported visual projections inherit canonical edge suppression', () => {
  const semanticIds = new Set(['hidden-transition']);
  const hidden = new Set(['skill-a']);
  assert.equal(edgeTouchesMutedConnection({ source: 'compound', target: 'end', data: { projectionOfEdgeId: 'hidden-transition' } }, hidden, semanticIds), true);
  assert.equal(edgeTouchesMutedConnection({ source: 'compound', target: 'end', data: { boundarySemanticEdgeId: 'hidden-transition' } }, hidden, semanticIds), true);
  assert.equal(edgeTouchesMutedConnection({ source: 'compound', target: 'end' }, hidden, semanticIds), false);
});

test('malformed legacy boundary sources cannot break the visibility projection', () => {
  assert.equal(edgeTouchesMutedConnection({ source: 'a', target: 'b', data: { boundaryOriginalSources: { sourceId: 'a' }, editorGroupMemberEdgeIds: 'something' } }, new Set(['x'])), false);
});

test('document-scoped preferences survive reload and can be restored', () => {
  const contents = new Map();
  const originalStorage = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: (key) => contents.get(key) || null,
    setItem: (key, value) => contents.set(key, value),
    removeItem: (key) => contents.delete(key),
  };
  try {
    writeMutedConnectionIds('workflow-a', ['skill-a', 'slot-language']);
    writeMutedConnectionIds('workflow-b', ['skill-b']);
    assert.deepEqual(readMutedConnectionIds('workflow-a'), ['skill-a', 'slot-language']);
    assert.deepEqual(readMutedConnectionIds('workflow-b'), ['skill-b']);
    writeMutedConnectionIds('workflow-a', []);
    assert.deepEqual(readMutedConnectionIds('workflow-a'), []);
    assert.deepEqual(readMutedConnectionIds('workflow-b'), ['skill-b']);
  } finally {
    if (originalStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = originalStorage;
  }
});


test('grouped outgoing boundary retains the visible member and target label', () => {
  const nodeById = new Map([
    { id: 'group', type: 'compound', data: { label: 'Group' } },
    { id: 'skill-a', type: 'custom', data: { label: 'A' } },
    { id: 'skill-b', type: 'custom', data: { label: 'B' } },
    { id: 'end', type: 'custom', data: { label: 'EndSkill' } },
  ].map((node) => [node.id, node]));
  const members = [
    { id: 'a', source: 'group', target: 'end', sourceHandle: 'exit-a', data: { boundaryOriginalSource: 'skill-a' } },
    { id: 'b', source: 'group', target: 'end', sourceHandle: 'exit-b', data: { boundaryOriginalSource: 'skill-b' } },
  ];
  const remaining = members.filter((edge) => !edgeTouchesMutedConnection(edge, new Set(['skill-a'])));
  const grouped = projectContainerTransitionGroups(remaining, nodeById);
  assert.equal(grouped.length, 1);
  assert.equal(grouped[0].label, 'EndSkill');
  assert.deepEqual(grouped[0].data.editorGroupMemberEdgeIds, ['b']);
});
