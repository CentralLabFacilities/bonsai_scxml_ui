import test from 'node:test';
import assert from 'node:assert/strict';
import { appendRuntimeEvent, emptyRuntimeTimeline, invalidateRuntimeTimeline } from '../runtimeEventFrames.js';
import { runCanvasMayHighlight, isConfirmedStopped, isStaleRunStopEvent, selectRunFrameAfterEvent } from '../runtimeRunLifecycle.js';

const event = (type, sequence, details = {}) => ({
  type, sequence, details, timestamp: new Date(1780000000000 + (sequence || 20) * 1000).toISOString(),
});
const run = () => [
  event('started', 1),
  event('state_entered', 2, { state: 'A1' }),
  event('state_entered', 3, { state: 'B1' }),
  event('transition', 4, { source: 'A1', target: 'A2', event: 'A.success' }),
  event('state_exited', 5, { state: 'A1' }),
  event('state_entered', 6, { state: 'A2' }),
  event('transition', 7, { source: 'B1', target: 'B2', event: 'B.success' }),
  event('state_exited', 8, { state: 'B1' }),
  event('state_entered', 9, { state: 'B2' }),
].reduce((state, item) => appendRuntimeEvent(state, item), emptyRuntimeTimeline());

test('two parallel lanes preserve independently confirmed active skill snapshots', () => {
  const t = run();
  assert.deepEqual(t.frames.find(f => f.sequence === 3).activeStates, ['A1', 'B1']);
  assert.deepEqual(t.frames.find(f => f.sequence === 6).activeStates, ['B1', 'A2']);
  assert.deepEqual(new Set(t.activeStates), new Set(['A2', 'B2']));
  assert.equal(t.frames.find(f => f.sequence === 4).transition.source, 'A1');
  assert.equal(t.frames.find(f => f.sequence === 7).transition.source, 'B1');
});

test('Stop request alone does not mutate the reducer or parallel highlights', () => {
  const t = run();
  assert.equal(t.stopConfirmed, false);
  assert.deepEqual(new Set(t.activeStates), new Set(['A2', 'B2']));
  assert.equal(runCanvasMayHighlight({windowOpen:true,hasFrame:true,watching:true,started:true,confirmedStopped:t.stopConfirmed}), true);
});

test('confirmed STOPPED synthesizes exactly one empty Stop snapshot', () => {
  const t = appendRuntimeEvent(run(), {type:'status',details:{value:'STOPPED'},timestamp:'2026-11-26T08:00:00Z'});
  assert.equal(t.status, 'STOPPED');
  assert.equal(t.stopConfirmed, true);
  assert.deepEqual(t.activeStates, []);
  assert.equal(t.frames.at(-1).kind, 'stop');
  assert.equal(t.frames.at(-1).statusDerived, true);
  assert.deepEqual(t.frames.at(-1).activeStates, []);
  assert.deepEqual(t.frames.at(-1).transitions, []);
  assert.equal(t.frames.filter(f => f.kind === 'stop').length, 1);
  assert.deepEqual(new Set(t.frames.find(f=>f.sequence===6).activeStates),new Set(['B1','A2']));
});

test('recorded Stop upgrades synthetic without changing frame identity or duplicating it', () => {
  let t = appendRuntimeEvent(run(), {type:'status',details:{value:'STOPPED'}});
  const historicalId=t.frames[3].id;
  t = appendRuntimeEvent(t, event('stopped', 12));
  assert.equal(t.frames.filter(f => f.kind === 'stop').length, 1);
  assert.equal(t.frames.at(-1).id, 'run:stopped');
  assert.equal(t.frames.at(-1).statusDerived, false);
  assert.equal(t.frames[3].id, historicalId);
  const refreshed = appendRuntimeEvent(t, {type:'status',details:{value:'STOPPED'}});
  assert.equal(refreshed,t,'later status refresh does not downgrade the recorded stop');
});

test('Stop selects terminal only from Live and preserves existing history selection', () => {
  const prior = run();
  const next = appendRuntimeEvent(prior,event('stopped',12));
  const live = selectRunFrameAfterEvent({...prior,index:prior.frames.length-1,watching:true},next,true);
  assert.equal(live.watching,false);
  assert.equal(next.frames[live.index].kind,'stop');
  const earlier={...prior,index:2,watching:false};
  const history=selectRunFrameAfterEvent(earlier,next,true);
  assert.equal(history.watching,false);
  assert.equal(next.frames[history.index].id,prior.frames[2].id);
});

test('history restores after Stop while Live remains disabled', () => {
  const t=appendRuntimeEvent(run(),event('stopped',12));
  assert.equal(runCanvasMayHighlight({windowOpen:true,hasFrame:true,watching:true,started:false,confirmedStopped:t.stopConfirmed}),false);
  assert.equal(runCanvasMayHighlight({windowOpen:true,hasFrame:true,watching:false,started:false,confirmedStopped:t.stopConfirmed}),true);
  assert.equal(runCanvasMayHighlight({windowOpen:false,hasFrame:true,watching:false,started:true,confirmedStopped:t.stopConfirmed}),false);
});

test('valid earlier event can reconcile into history without reviving stopped Live', () => {
  let t=run();
  t=appendRuntimeEvent(t,{type:'status',details:{value:'STOPPED'}});
  t=appendRuntimeEvent(t,event('stopped',13));
  t=appendRuntimeEvent(t,event('parameter',11,{name:'x',value:'1'}));
  assert.ok(t.eventHistory.some(e=>e.sequence===11));
  assert.equal(t.status,'STOPPED');
  assert.deepEqual(t.activeStates,[]);
  assert.equal(t.frames.filter(f=>f.id==='run:stopped').length,1);
});

test('unproven or post-stop events cannot revive active skills', () => {
  const stopped=appendRuntimeEvent(run(),event('stopped',12));
  for(const e of [event('state_entered',14,{state:'old'}),{type:'state_entered',details:{state:'unknown'}}]) {
    assert.equal(appendRuntimeEvent(stopped,e),stopped);
  }
});

test('WebSocket gap preserves last confirmed states but marks uncertainty', () => {
  const t=invalidateRuntimeTimeline(run());
  assert.deepEqual(new Set(t.activeStates),new Set(['A2','B2']));
  assert.equal(t.partiallyUnknown,true);
});

test('Stop requires confirmed engine status, not a fixed Start delay', () => {
  assert.equal(isConfirmedStopped('STOPPED'), true);
  assert.equal(isConfirmedStopped('RUNNING'), false);
});

test('new Run starts with a fresh history and independent lane state', () => {
  const newRun=appendRuntimeEvent(emptyRuntimeTimeline(),event('started',30));
  assert.equal(newRun.stopConfirmed,false);
  assert.equal(newRun.frames.length,0);
  assert.deepEqual(newRun.activeStates,[]);
});


test('completion alone does not clear parallel skills before STOPPED', () => {
  let t=run();
  t=appendRuntimeEvent(t,event('completed',10,{outcome:'success'}));
  assert.deepEqual(new Set(t.activeStates),new Set(['A2','B2']));
  assert.equal(t.status,'RUNNING');
  assert.equal(t.stopConfirmed,false);
  t=appendRuntimeEvent(t,event('stopped',11));
  assert.deepEqual(t.activeStates,[]);
});


test('nonterminal status updates do not silently end parallel highlighting', () => {
  const t=run();
  for (const status of ['COMPLETED','FAILED','INITIALIZED']) {
    const next=appendRuntimeEvent(t,event('status',10,{value:status}));
    assert.equal(next.status,'RUNNING');
    assert.deepEqual(new Set(next.activeStates),new Set(['A2','B2']));
  }
});

test('delayed Stop events from earlier Run cannot terminate the newer invocation', () => {
  assert.equal(isStaleRunStopEvent({ type: 'stopped', sequence: 123 }, 125), true);
  assert.equal(isStaleRunStopEvent({ type: 'status', sequence: 124, details: { value: 'STOPPED' } }, 125), true);
  assert.equal(isStaleRunStopEvent({ type: 'stopped', sequence: 126 }, 125), false);
  assert.equal(isStaleRunStopEvent({ type: 'stopped', sequence: 126 }, null), false);
  assert.equal(isStaleRunStopEvent({ type: 'stopped' }, 125), false);
});
