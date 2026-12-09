import test from 'node:test';
import assert from 'node:assert/strict';
import {
  fitCompoundAndAncestorCompounds,
  growAllStateContainersToContents,
  normalizeContainerAutoExpansion,
} from '../editorGeometry.js';

const compound = (id, { parentId, collapsed = false, x = 0, y = 0, width = 210, height = 80, expandedSize } = {}) => ({
  id, type: 'compound', ...(parentId ? { parentId } : {}),
  position: { x, y }, width, height, style: { width, height },
  data: {
    label: id, isCollapsed: collapsed,
    ...(expandedSize ? { expandedContainerSize: expandedSize } : {}),
  },
});
const skill = (id, parentId, { x = 0, y = 0 } = {}) => ({
  id, parentId, type: 'custom', position: { x, y },
  width: 120, height: 60, style: { width: 120, height: 60 }, data: { label: id },
});
const size = (node) => [node.width, node.height, node.style.width, node.style.height];

test('moving a collapsed compound preserves exact visible dimensions during fitting', () => {
  const collapsed = compound('collapsed', {
    collapsed: true, x: 400, y: 200, width: 260, height: 114,
    expandedSize: { width: 320, height: 230 },
  });
  const children = [skill('one', 'collapsed', { x: 450, y: 320 })];
  const moved = { ...collapsed, position: { x: 510, y: 360 } };
  const result = fitCompoundAndAncestorCompounds([moved, ...children], moved.id);
  const fitted = result[0];
  assert.deepEqual(fitted.position, moved.position);
  assert.deepEqual(size(fitted), size(moved), 'a drag must not resize the collapsed wrapper');
  assert.ok(fitted.data.expandedContainerSize.width > 320, 'hidden content can grow the next expanded width');
  assert.ok(fitted.data.expandedContainerSize.height > 230, 'hidden content can grow the next expanded height');
  assert.deepEqual(result[1], children[0], 'hidden child positions are not packed or moved');
});

test('generic bottom-up fit preserves collapsed nested compound dimensions', () => {
  const parent = compound('parent', { width: 650, height: 450 });
  const collapsed = compound('collapsed', {
    parentId: 'parent', collapsed: true, x: 110, y: 120, width: 232, height: 112,
    expandedSize: { width: 320, height: 220 },
  });
  const nodes = [parent, collapsed, skill('hidden', 'collapsed', { x: 600, y: 300 })];
  const fitted = growAllStateContainersToContents(nodes);
  assert.deepEqual(size(fitted[1]), size(collapsed));
  assert.deepEqual(fitted[1].position, collapsed.position);
  assert.deepEqual(fitted[2], nodes[2]);
  assert.equal(fitted[0].width, 650, 'parent must fit the collapsed footprint, not its hidden child');
});

test('a collapsed wrapper cannot ask React Flow to grow its parent as it is dragged', () => {
  const parent = compound('parent', { width: 400, height: 300 });
  const collapsed = {
    ...compound('collapsed', { parentId: 'parent', collapsed: true }),
    expandParent: true,
  };
  const open = { ...compound('open', { parentId: 'parent', width: 320, height: 240 }), expandParent: false };
  const ordinary = { ...skill('skill', 'parent'), expandParent: false };
  const parallel = {
    id: 'parallel', parentId: 'parent', type: 'parallel',
    position: { x: 0, y: 0 }, data: { isCollapsed: true }, expandParent: false,
  };
  const normalized = normalizeContainerAutoExpansion([parent, collapsed, open, ordinary, parallel]);
  assert.equal(normalized[1].expandParent, false);
  assert.equal(normalized[2].expandParent, true, 'expanded compounds keep the established policy');
  assert.equal(normalized[3].expandParent, true, 'ordinary skills still grow parents when dragged');
  assert.equal(normalized[4].expandParent, true, 'Parallel expansion rules are unchanged by this Compound fix');
  assert.equal(normalizeContainerAutoExpansion(normalized), normalized, 'normalization is idempotent');
});

test('explicit content fitting continues to grow expanded compounds', () => {
  const parent = compound('expanded', { width: 320, height: 220 });
  const children = [skill('child', 'expanded', { x: 500, y: 310 })];
  const [fitted] = fitCompoundAndAncestorCompounds([parent, ...children], parent.id);
  assert.ok(fitted.width > parent.width);
  assert.ok(fitted.height > parent.height);
});
