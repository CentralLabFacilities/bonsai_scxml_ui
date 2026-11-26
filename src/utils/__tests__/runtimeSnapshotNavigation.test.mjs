import test from 'node:test';
import assert from 'node:assert/strict';
import { historicalSnapshotCameraNodeIds, historicalCameraNodesVisible, historicalCameraNodesMeasured, inspectedSubMachineSourceMatches, isRuntimeHistoryDebugEnabled, runtimeSubMachineFocusOffsetY, traceRuntimeHistory } from '../runtimeSnapshotNavigation.js';

const skill = (tabId, nodeId) => ({ tabId, nodeId });
const child = skill('sub-sm', 'wait-child');
const resolve = (state) => ({
  'Wait#Sub': child,
  'End#Sub': skill('sub-sm', 'end-child'),
  'Wait': skill('root', 'wait-root'),
  'Done': skill('root', 'done-root'),
})[state] || null;

test('historical entry in sub-SM focuses the resolved child, not same-named root skill', () => {
  assert.deepEqual(historicalSnapshotCameraNodeIds(child, {kind:'state', state:'Wait#Sub'}, null, resolve), ['wait-child']);
});
test('transition snapshot in child focuses both endpoints belonging to child document', () => {
  assert.deepEqual(historicalSnapshotCameraNodeIds(child,
    {kind:'transition', transition:{source:'Wait#Sub', target:'End#Sub'}}, null, resolve),
  ['wait-child', 'end-child']);
});
test('transition leaving child does not focus the unrelated parent endpoint', () => {
  assert.deepEqual(historicalSnapshotCameraNodeIds(child,
    {kind:'transition', transition:{source:'Wait#Sub', target:'Done'}}, null, resolve),
  ['wait-child']);
});
test('target-only child transition focuses its resolved target', () => {
  assert.deepEqual(historicalSnapshotCameraNodeIds(skill('sub-sm','end-child'),
    {kind:'transition', transition:{source:'Wait',target:'End#Sub'}}, null, resolve),
  ['end-child']);
});
test('selected parallel lane wins over a different lane transition event', () => {
  assert.deepEqual(historicalSnapshotCameraNodeIds(child,
    {kind:'transition', transition:{source:'Wait',target:'Done'}},
    {parallelKey:'parallel-1',laneId:'lane-A'}, resolve), ['wait-child']);
});
test('Overview focuses the selected parallel rather than a recorded transition', () => {
  assert.deepEqual(historicalSnapshotCameraNodeIds(skill('root','parallel-1'),
    {kind:'transition',transition:{source:'Wait#Sub',target:'Done'}},
    {parallelKey:'parallel-1'}, resolve), ['parallel-1']);
});
test('new history entry does not inherit endpoints from an earlier transition', () => {
  assert.deepEqual(historicalSnapshotCameraNodeIds(child,
    {kind:'state',state:'Wait#Sub', transition:{source:'Wait',target:'Done'}}, null, resolve), ['wait-child']);
});
test('ambiguous or unresolved owner never borrows another tab', () => {
  assert.deepEqual(historicalSnapshotCameraNodeIds({tabId:'sub-sm',nodeId:null},
    {kind:'transition',transition:{source:'Wait',target:'Done'}}, null, resolve), []);
  assert.deepEqual(historicalSnapshotCameraNodeIds(null,{kind:'state'},null,resolve),[]);
});
test('parent incoming transition into a sub-SM receives the same downward correction as child focus', () => {
  const visible = new Map([
    ['previous-skill', {id:'previous-skill', type:'custom'}],
    ['sub-wrapper', {id:'sub-wrapper', type:'submachine', data:{src:'child.xml'}}],
  ]);
  assert.equal(runtimeSubMachineFocusOffsetY(['previous-skill', 'sub-wrapper'], visible, false), 76);
  assert.equal(runtimeSubMachineFocusOffsetY(['sub-wrapper'], visible, false), 76);
  // An ordinary transition or skill in the root keeps its original viewport.
  assert.equal(runtimeSubMachineFocusOffsetY(['previous-skill'], visible, false), 0);
});
test('historical wrapper focus and child focus apply the correction only once', () => {
  const visible = new Map([
    ['sub-wrapper', {id:'sub-wrapper', type:'submachine'}],
    ['child-skill', {id:'child-skill', type:'custom'}],
    ['parallel', {id:'parallel', type:'parallel'}],
  ]);
  assert.equal(runtimeSubMachineFocusOffsetY(['sub-wrapper'], visible, false), 76);
  assert.equal(runtimeSubMachineFocusOffsetY(['child-skill'], visible, true), 76);
  assert.equal(runtimeSubMachineFocusOffsetY(['sub-wrapper'], visible, true), 76);
  assert.equal(runtimeSubMachineFocusOffsetY(['parallel'], visible, false), 0);
  assert.equal(runtimeSubMachineFocusOffsetY(['missing'], visible, false), 0);
});

test('camera waits until all requested nodes are visible and expanded', () => {
  assert.equal(historicalCameraNodesVisible(['wait-child'],[{id:'wait-child',hidden:true}]),false);
  assert.equal(historicalCameraNodesVisible(['wait-child'],[{id:'wait-child',hidden:false}]),true);
  assert.equal(historicalCameraNodesVisible(['wait-child','end-child'],[{id:'wait-child'}]),false);
  assert.equal(historicalCameraNodesVisible(['wait-child','end-child'],[{id:'wait-child'},{id:'end-child'}]),true);
  assert.equal(historicalCameraNodesVisible([],[]),false);
});

test('inspected child with verified parent/source provenance can resolve without includeMapping', () => {
  const root={id:'root',filePath:'/robot/root.scxml'};
  const child={id:'child',parentTabId:'root',sourcePath:'${SM_PATH}/child.scxml',
    filePath:'/resolved/child.scxml',
    diskSource:{src:'${SM_PATH}/child.scxml',currentFilePath:'/robot/root.scxml'}};
  assert.equal(inspectedSubMachineSourceMatches('${SM_PATH}/child.scxml',root,child),true);
  assert.equal(inspectedSubMachineSourceMatches('${SM_PATH}/other.scxml',root,child),false);
  assert.equal(inspectedSubMachineSourceMatches('${SM_PATH}/child.scxml',{...root,id:'different'},child),false);
  assert.equal(inspectedSubMachineSourceMatches('${SM_PATH}/child.scxml',root,{...child,diskSource:null}),false);
  assert.equal(inspectedSubMachineSourceMatches('${SM_PATH}/child.scxml',root,{...child,filePath:''}),false);
  assert.equal(inspectedSubMachineSourceMatches('${SM_PATH}/child.scxml',root,{...child,diskSource:{...child.diskSource,currentFilePath:'/wrong/root.scxml'}}),false);
});

test('a ready saved viewport is insufficient until the child target is measured', () => {
  const nodes = new Map([
    ['wait-child',{measured:{width:0,height:40}}],
    ['end-child',{measured:{width:110,height:45}}],
  ]);
  assert.equal(historicalCameraNodesMeasured(['wait-child'], nodes),false);
  assert.equal(historicalCameraNodesMeasured(['wait-child','end-child'],nodes),false);
  nodes.set('wait-child',{measured:{width:120,height:50}});
  assert.equal(historicalCameraNodesMeasured(['wait-child','end-child'],nodes),true);
  assert.equal(historicalCameraNodesMeasured(['missing'],nodes),false);
  assert.equal(historicalCameraNodesMeasured([],nodes),false);
});

test('historical navigation diagnostics are opt-in, de-duplicated and bounded', () => {
  const previousWindow = globalThis.window;
  const previousInfo = console.info;
  const values = new Map();
  globalThis.window = {
    localStorage: { getItem: (key) => values.get(key) || null },
  };
  console.info = () => {};
  try {
    assert.equal(isRuntimeHistoryDebugEnabled(), false);
    traceRuntimeHistory('test.disabled', { token: 1 });
    assert.equal(globalThis.window.__BONSAI_HISTORY_TRACE__, undefined);
    values.set('bonsai:historyDebug', '1');
    assert.equal(isRuntimeHistoryDebugEnabled(), true);
    traceRuntimeHistory('test.seek', { token: 1, reason: 'awaiting measurement' });
    traceRuntimeHistory('test.seek', { token: 1, reason: 'awaiting measurement' });
    assert.equal(JSON.parse(globalThis.window.__BONSAI_HISTORY_TRACE__.json()).length, 1);
    traceRuntimeHistory('test.seek', { token: 2, reason: 'awaiting measurement' });
    assert.equal(JSON.parse(globalThis.window.__BONSAI_HISTORY_TRACE__.json()).length, 2);
    for (let i = 0; i < 415; i += 1) traceRuntimeHistory('test.race', { token: i });
    assert.equal(JSON.parse(globalThis.window.__BONSAI_HISTORY_TRACE__.json()).length, 400);
    globalThis.window.__BONSAI_HISTORY_TRACE__.clear();
    assert.deepEqual(JSON.parse(globalThis.window.__BONSAI_HISTORY_TRACE__.json()), []);
  } finally {
    console.info = previousInfo;
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});

// Build the real source-qualified resolver in an isolated harness: React hooks
// are irrelevant to this pure context projection, and source archives do not
// ship a frontend package.json/dependencies.
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { sameRuntimeDocumentIgnoringPositions } from '../runtimeDocumentCompatibility.js';

const resolverSource = readFileSync(new URL('../../hooks/editor/useLiveExecution.js', import.meta.url), 'utf8');
const resolverSegment = resolverSource.slice(
  resolverSource.indexOf('const EMPTY = [];'),
  resolverSource.indexOf('function projectEntry('),
).replace(/\bexport function /g, 'function ');
const modelHarness = {
  isEditorCloneNode: () => false,
  getSharedScxmlStateKey: (node) => node.id,
  getExportFullSkillName: (node) => node.data?.fullSkillName,
  sameRuntimeDocumentIgnoringPositions,
  inspectedSubMachineSourceMatches,
  isRuntimeHistoryDebugEnabled: () => false,
  traceRuntimeHistory: () => {},
  getActiveParallelViews: () => [],
};
runInNewContext(`${resolverSegment}\nthis.resolveLocation = resolveRuntimeSnapshotLocation; this.hasChildState = hasObservedChildRuntimeState`, modelHarness);

const makeHistoryFixture = () => {
  const parent = {id:'root', filePath:'/robot/Workflow_1.xml', nodes:[
    {id:'sub-wrapper',type:'submachine',data:{fullSkillName:'src_test',src:'${ROBOCUP}/tests/src_test.xml'}},
  ]};
  const childTab = {id:'child', parentTabId:'root', sourcePath:'${ROBOCUP}/tests/src_test.xml',
    diskSource:{src:'${ROBOCUP}/tests/src_test.xml',currentFilePath:'/robot/Workflow_1.xml'},
    filePath:'/robot/tests/src_test.xml', nodes:[
      {id:'skill-A',type:'custom',data:{fullSkillName:'slots.SlotIO#A'}},
    ]};
  const baseline = {nodes:[{id:'skill-A',nodeType:'custom',parentId:null,fullSkillName:'slots.SlotIO#A',
    x:12,y:25,editorWidth:220,editorHeight:80,editorPositions:[{x:10,y:20,instanceId:'a'}]}],
    slotDefinitions:[{xpath:'/test',inherited:false,typeName:'String',positions:[{x:40,y:50,instanceId:'slot'}]}],
    edges:[{id:'edge1',source:'skill-A',target:'skill-A',condition:''}]};
  childTab.savedFingerprint = JSON.stringify(baseline);
  return {parent,childTab,baseline,frame:{kind:'state',state:'slots.SlotIO#A#src_test'}};
};

test('real runtime resolver opens a missing child, then resolves its skill after visual-only changes', () => {
  const {parent,childTab,baseline,frame} = makeHistoryFixture();
  const absent = modelHarness.resolveLocation(parent,[parent],frame);
  assert.equal(absent?.openWrapper?.src, '${ROBOCUP}/tests/src_test.xml');
  const visual = structuredClone(baseline);
  visual.nodes[0].x = 102;
  visual.nodes[0].editorHeight = 150;
  visual.nodes[0].editorPositions[0].x = -10;
  visual.slotDefinitions[0].positions[0].x = 100;
  childTab.fingerprint = JSON.stringify(visual);
  assert.equal(sameRuntimeDocumentIgnoringPositions(childTab.savedFingerprint,childTab.fingerprint),true);
  const result = modelHarness.resolveLocation(parent,[parent,childTab],frame);
  assert.equal(result?.tabId, 'child');
  assert.equal(result?.nodeId, 'skill-A');
});

test('context validation still rejects changed transition or inherited XPath semantics', () => {
  const {parent,childTab,baseline,frame} = makeHistoryFixture();
  const semantic = structuredClone(baseline);
  semantic.edges[0].condition = 'isReady';
  childTab.fingerprint = JSON.stringify(semantic);
  assert.equal(sameRuntimeDocumentIgnoringPositions(childTab.savedFingerprint,childTab.fingerprint),false);
  assert.equal(modelHarness.resolveLocation(parent,[parent,childTab],frame)?.openWrapper?.src,
    '${ROBOCUP}/tests/src_test.xml');
  semantic.edges[0].condition = '';
  semantic.slotDefinitions[0].xpath = '/another';
  childTab.fingerprint = JSON.stringify(semantic);
  assert.equal(sameRuntimeDocumentIgnoringPositions(childTab.savedFingerprint,childTab.fingerprint),false);
});

test('a matching child file from a different invocation parent cannot be used for history', () => {
  const {parent,childTab,frame} = makeHistoryFixture();
  childTab.parentTabId = 'other-root';
  assert.equal(modelHarness.resolveLocation(parent,[parent,childTab],frame)?.openWrapper?.src,
    '${ROBOCUP}/tests/src_test.xml');
});


test('wrapper snapshot and parent-to-sub-SM transition remain in parent even after the child tab is open', () => {
  const {parent, childTab, baseline} = makeHistoryFixture();
  parent.nodes.push({id:'wait-parent', type:'custom', data:{fullSkillName:'Wait2#1'}});
  childTab.fingerprint = JSON.stringify(baseline);
  for (const tabs of [[parent], [parent, childTab]]) {
    const wrapper = modelHarness.resolveLocation(parent, tabs, {kind:'state', state:'src_test'});
    assert.equal(wrapper?.tabId, 'root');
    assert.equal(wrapper?.nodeId, 'sub-wrapper');
    const incoming = modelHarness.resolveLocation(parent, tabs, {
      kind:'transition', transition:{source:'Wait2#1',target:'src_test',event:'Wait2.success'},
    });
    assert.equal(incoming?.tabId, 'root');
    assert.equal(incoming?.nodeId, 'sub-wrapper');
    const parentSource = modelHarness.resolveLocation(parent, tabs, {state:'Wait2#1'});
    assert.equal(parentSource?.nodeId, 'wait-parent');
    const endpoint = modelHarness.resolveLocation(parent, tabs, {state:'src_test'});
    assert.equal(endpoint?.nodeId, 'sub-wrapper');
    assert.deepEqual(historicalSnapshotCameraNodeIds(incoming,
      {kind:'transition',transition:{source:'Wait2#1',target:'src_test'}}, null,
      (state) => modelHarness.resolveLocation(parent, tabs, {state})),
    ['wait-parent','sub-wrapper']);
  }
});

test('only the first child state enters the child document, not the wrapper snapshot', () => {
  const {parent, childTab, baseline, frame} = makeHistoryFixture();
  childTab.fingerprint = JSON.stringify(baseline);
  assert.equal(modelHarness.resolveLocation(parent, [parent,childTab], frame)?.tabId, 'child');
  assert.equal(modelHarness.resolveLocation(parent, [parent,childTab], frame)?.nodeId, 'skill-A');
  const suffix = '#src_test';
  assert.equal(modelHarness.hasChildState(suffix, ['src_test'], ['src_test'], []), false);
  assert.equal(modelHarness.hasChildState(suffix, ['src_test'], [], []), false);
  assert.equal(modelHarness.hasChildState(suffix, ['src_test','slots.SlotIO#A#src_test'], [], []), true);
  assert.equal(modelHarness.hasChildState(suffix, ['src_test'], ['slots.SlotIO#A#src_test'], []), true);
  assert.equal(modelHarness.hasChildState(suffix, ['src_test'], ['slots.SlotIO#A#src_test'], ['slots.SlotIO#A#src_test']), false);
  assert.equal(modelHarness.hasChildState(suffix, ['src_test'], ['slots.SlotIO#A#other'], []), false);
});

test('Run lane selection changes only through a manual lane click, not timeline seeks', () => {
  const commander = readFileSync(new URL('../../components/overlays/RuntimeCommander.jsx', import.meta.url), 'utf8');
  const start = commander.indexOf('  const seekHistorySnapshot = (index) => {');
  const stop = commander.indexOf('  const historyLaneIndices = parallelFocus', start);
  assert.ok(start >= 0 && stop > start, 'expected timeline seek owner');
  const seek = commander.slice(start, stop);
  const selected = { parallelKey:'parent:parallel', laneId:'lane_1' };
  const calls = [];
  const scope = { onRuntimeSeek:(i) => calls.push(i), parallelFocus:selected };
  runInNewContext(`${seek}\nthis.performSeek = seekHistorySnapshot`, scope);
  scope.performSeek(3);
  scope.performSeek(6);
  assert.deepEqual(calls, [3, 6]);
  assert.equal(scope.parallelFocus, selected);
  assert.ok(!seek.includes('setParallelFocus'));
  const historySync = commander.indexOf('  const next = historyLaneForIndex(');
  assert.equal(historySync, -1, 'no background effect should auto-select a history lane');
  assert.match(commander, /onClick=\{\(\) => selectParallelFocus\(selected \? null : \{ parallelKey: view\.key, laneId: lane\.id \}/);
});


test('nested sub-SM wrapper transition remains in its immediate parent document', () => {
  const root = {id:'root',filePath:'/robot/root.xml',nodes:[
    {id:'middle-wrapper',type:'submachine',data:{fullSkillName:'middle',src:'middle.xml'}},
  ]};
  const middle = {id:'middle',parentTabId:'root',sourcePath:'middle.xml',
    filePath:'/robot/middle.xml',diskSource:{src:'middle.xml',currentFilePath:'/robot/root.xml'},
    nodes:[
      {id:'previous',type:'custom',data:{fullSkillName:'Wait#1'}},
      {id:'inner-wrapper',type:'submachine',data:{fullSkillName:'inner',src:'inner.xml'}},
    ],
    savedFingerprint:JSON.stringify({nodes:[]}),
  };
  const inner = {id:'inner',parentTabId:'middle',sourcePath:'inner.xml',
    filePath:'/robot/inner.xml',diskSource:{src:'inner.xml',currentFilePath:'/robot/middle.xml'},
    nodes:[{id:'inner-skill',type:'custom',data:{fullSkillName:'slots.SlotIO#A'}}],
    savedFingerprint:JSON.stringify({nodes:[]}),
  };
  const tabs=[root,middle,inner];
  const entering = modelHarness.resolveLocation(root,tabs,{kind:'transition',
    transition:{source:'Wait#1#middle',target:'inner#middle'}});
  assert.equal(entering?.tabId,'middle');
  assert.equal(entering?.nodeId,'inner-wrapper');
  const wrapper = modelHarness.resolveLocation(root,tabs,{kind:'state',state:'inner#middle'});
  assert.equal(wrapper?.tabId,'middle');
  assert.equal(wrapper?.nodeId,'inner-wrapper');
  const firstSkill = modelHarness.resolveLocation(root,tabs,{kind:'state',state:'slots.SlotIO#A#inner#middle'});
  assert.equal(firstSkill?.tabId,'inner');
  assert.equal(firstSkill?.nodeId,'inner-skill');
});
