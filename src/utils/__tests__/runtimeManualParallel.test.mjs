import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import {
  classifyConfirmedParallelExit,
  consumePendingManualEventsForDispatch,
  runtimeParallelKeysForState,
  commonParallelKeysForEmittedSkillEvent,
  prunePendingManualEventsForParallelExit,
  prunePendingManualEventsForStateExit,
  possibleRuntimeSourcesForSkillEvent,
  runtimeParallelKeysForExplicitContainerExit,
} from '../runtimeParallelContexts.js';
import { appendRuntimeEvent, emptyRuntimeTimeline } from '../runtimeEventFrames.js';

const folder = dirname(fileURLToPath(import.meta.url));
const node = (id, type, parentId = null) => ({ id, type, parentId });
function fixture() {
  const parallel = node('P', 'parallel');
  const laneA = node('A', 'parallelLane', 'P');
  const laneB = node('B', 'parallelLane', 'P');
  const skillA = node('a', 'custom', 'A');
  const skillB = node('b', 'custom', 'B');
  const outside = node('x', 'custom');
  const context = {
    suffix: '',
    parent: null,
    wrapper: null,
    document: { tab: { id: 'workflow' }, byId: new Map([parallel, laneA, laneB, skillA, skillB, outside].map((n) => [n.id, n])) },
  };
  return {
    states: new Map([
      ['SkillA#A', [{ context, group: { id: 'a' } }]],
      ['SkillB#B', [{ context, group: { id: 'b' } }]],
      ['Outside', [{ context, group: { id: 'x' } }]],
    ]),
    containerStates: new Map([['P', [{ context, group: { id: 'P' } }]]]),
  };
}
const message = (type, sequence, details, rest = {}) => ({
  type, sequence, details, timestamp: new Date(1790000000000 + sequence * 1000).toISOString(), ...rest,
});

test('confirmed exit from either lane cancels all skills in the same Parallel, not outside skills', () => {
  const model = fixture();
  const exit = classifyConfirmedParallelExit(model,
    { source: 'package.SkillA#A', target: 'package.Outside' },
    ['package.SkillA#A', 'package.SkillB#B', 'package.Outside'],
  );
  assert.deepEqual(exit.exitedParallelKeys, ['workflow::P']);
  assert.deepEqual(exit.cancelledStates, ['package.SkillA#A', 'package.SkillB#B']);
  assert.deepEqual(runtimeParallelKeysForState(model, 'package.SkillB#B'), exit.exitedParallelKeys);
  assert.deepEqual(runtimeParallelKeysForState(model, 'package.Outside'), []);
});

test('internal lane transitions, ambiguous endpoints and unknown targets cannot cancel a Parallel', () => {
  const model = fixture();
  for (const transition of [
    { source: 'SkillA#A', target: 'SkillB#B' },
    { source: 'SkillA#A', target: 'NotInModel' },
    { source: 'UnknownSource', target: 'Outside' },
  ]) {
    assert.deepEqual(classifyConfirmedParallelExit(model, transition, ['SkillA#A', 'SkillB#B']),
      { exitedParallelKeys: [], cancelledStates: [] });
  }
  // A state name with multiple owners is not sufficient for attribution.
  model.states.set('SkillB#B', [...model.states.get('SkillB#B'), ...model.states.get('SkillB#B')]);
  assert.deepEqual(runtimeParallelKeysForState(model, 'SkillB#B'), []);
});

test('same-class simultaneous skill sends remain lane-ambiguous but share a proven Parallel owner', () => {
  const model = fixture();
  model.states.set('Wait#A', model.states.get('SkillA#A'));
  model.states.set('Wait#B', model.states.get('SkillB#B'));
  assert.deepEqual(commonParallelKeysForEmittedSkillEvent(model, 'Wait.success',
    ['pkg.Wait#A', 'pkg.Wait#B']), ['workflow::P']);
  // If a third possible emitter is outside the Parallel, attribution is unsafe.
  model.states.set('Wait#Outside', model.states.get('Outside'));
  assert.deepEqual(commonParallelKeysForEmittedSkillEvent(model, 'Wait.success',
    ['pkg.Wait#A', 'pkg.Wait#B', 'pkg.Wait#Outside']), []);
  assert.deepEqual(commonParallelKeysForEmittedSkillEvent(model, 'arbitrary', ['pkg.Wait#A']), []);
});

test('remove only the exited Parallel pending events; keep unrelated and unresolved events', () => {
  const model = fixture();
  const keys = runtimeParallelKeysForState(model, 'SkillA#A');
  const pending = [
    { name: 'SkillA.success', sourceState: 'SkillA#A', parallelKeys: keys },
    { name: 'SkillB.success', sourceState: 'SkillB#B', parallelKeys: [] }, // recorded before child model was available
    { name: 'Outside.success', sourceState: 'Outside', parallelKeys: [] },
    { name: 'Unknown.success', sourceState: '', parallelKeys: [] },
  ];
  const after = prunePendingManualEventsForParallelExit(pending, keys, (state) => runtimeParallelKeysForState(model, state));
  assert.deepEqual(after.map((entry) => entry.name), ['Outside.success', 'Unknown.success']);
  assert.equal(prunePendingManualEventsForParallelExit(pending, [], () => []), pending);
});

test('explicit state exits prune stale Ready completions without requiring a resolved transition', () => {
  const events = [
    { name: 'SkillA.success', sourceState: 'SkillA#A', possibleSourceStates: ['SkillA#A'] },
    { name: 'SkillB.success', sourceState: 'SkillB#B', possibleSourceStates: ['SkillB#B'] },
    { name: 'Outside.success', sourceState: 'Outside', possibleSourceStates: ['Outside'] },
  ];
  const afterA = prunePendingManualEventsForStateExit(events, 'SkillA#A', ['SkillB#B', 'Outside']);
  assert.deepEqual(afterA.map((event) => event.name), ['SkillB.success', 'Outside.success']);
  const afterB = prunePendingManualEventsForStateExit(afterA, 'SkillB#B', ['Outside']);
  assert.deepEqual(afterB.map((event) => event.name), ['Outside.success']);
});

test('ambiguous sends expire only after every possible emitter exits', () => {
  assert.deepEqual(possibleRuntimeSourcesForSkillEvent('Wait.success',
    ['pkg.Wait#A', 'pkg.Wait#B', 'pkg.Outside']), ['pkg.Wait#A', 'pkg.Wait#B']);
  const pending = [{ name: 'Wait.success', sourceState: '', parallelKeys: [],
    possibleSourceStates: ['pkg.Wait#A', 'pkg.Wait#B'] }];
  const afterFirst = prunePendingManualEventsForStateExit(pending, 'pkg.Wait#A', ['pkg.Wait#B']);
  assert.deepEqual(afterFirst, pending);
  assert.deepEqual(prunePendingManualEventsForStateExit(afterFirst, 'pkg.Wait#B', []), []);
});

test('re-resolved candidate owners remove cancelled parallel events but preserve outside candidates', () => {
  const model = fixture();
  model.states.set('Wait#A', model.states.get('SkillA#A'));
  model.states.set('Wait#B', model.states.get('SkillB#B'));
  const keys = runtimeParallelKeysForState(model, 'SkillA#A');
  const pending = [
    { name: 'Wait.success', sourceState: '', parallelKeys: [], possibleSourceStates: ['Wait#A', 'Wait#B'] },
    { name: 'Unknown.success', sourceState: '', parallelKeys: [], possibleSourceStates: [] },
  ];
  assert.deepEqual(prunePendingManualEventsForParallelExit(pending, keys,
    (state) => runtimeParallelKeysForState(model, state)), [pending[1]]);
  model.states.set('Wait#Outside', model.states.get('Outside'));
  const shared = [{ name: 'Wait.success', sourceState: '', parallelKeys: [],
    possibleSourceStates: ['Wait#A', 'Wait#Outside'] }];
  assert.deepEqual(prunePendingManualEventsForParallelExit(shared, keys,
    (state) => runtimeParallelKeysForState(model, state)), shared);
});

test('only an actual Parallel container exit can cancel all its lanes', () => {
  const model = fixture();
  model.containerStates.set('A', [{ context: model.containerStates.get('P')[0].context, group: { id: 'A' } }]);
  assert.deepEqual(runtimeParallelKeysForExplicitContainerExit(model, 'pkg.P'), ['workflow::P']);
  assert.deepEqual(runtimeParallelKeysForExplicitContainerExit(model, 'pkg.A'), []);
  assert.deepEqual(runtimeParallelKeysForExplicitContainerExit(model, 'SkillA#A'), []);
  assert.deepEqual(runtimeParallelKeysForExplicitContainerExit(model, 'Missing'), []);
});

test('Run uses ordered WebSocket state records for sends and handles explicit container exits', () => {
  const source = readFileSync(resolve(folder, '../../components/overlays/RuntimeCommander.jsx'), 'utf8');
  const stateSeen = source.indexOf('observedRuntimeStatesRef.current.add(String(payload.state))');
  const sendObserved = source.indexOf('const observed = hasObservedRuntimeStatesRef.current');
  assert.ok(stateSeen > 0 && sendObserved > stateSeen, 'state entries must be tracked before pending-send attribution');
  assert.ok(source.includes('prunePendingManualEventsForStateExit('));
  assert.ok(source.includes('runtimeParallelKeysForContainerExit?.(String(payload.state))'));
  assert.ok(source.includes('explicitParallelCancelledStates'), 'container exit must clear historical ready rings');
  assert.ok(source.includes('send-ignored-exited-source'), 'late emitted events must not recreate a known exited source');
});

test('live runtime reducer removes cancelled sibling ready rings and active states on confirmed exit', () => {
  let state = emptyRuntimeTimeline();
  for (const item of [
    message('started', 1, {}),
    message('state_entered', 2, { state: 'SkillA#A' }),
    message('state_entered', 3, { state: 'SkillB#B' }),
    message('state_entered', 4, { state: 'Outside' }),
    message('send', 5, { event: 'SkillA.success', sourceState: 'SkillA#A' }, { manualMode: true }),
    message('send', 6, { event: 'SkillB.success', sourceState: 'SkillB#B' }, { manualMode: true }),
  ]) state = appendRuntimeEvent(state, item);
  assert.deepEqual(new Set(state.manualReadyStates), new Set(['SkillA#A', 'SkillB#B']));
  state = appendRuntimeEvent(state, message('transition', 7,
    { source: 'SkillA#A', target: 'Outside', event: 'SkillA.success' },
    { cancelledParallelStates: ['SkillA#A', 'SkillB#B'] }));
  assert.deepEqual(state.manualReadyStates, []);
  assert.deepEqual(state.activeStates, ['Outside']);
  assert.deepEqual(state.frames.at(-1).activeStates, ['Outside']);
  // Delayed explicit exits do not remove the unrelated state or recreate readiness.
  state = appendRuntimeEvent(state, message('state_exited', 8, { state: 'SkillB#B' }));
  assert.deepEqual(state.activeStates, ['Outside']);
});

test('manual mode is resent after pre-start preparation, before the start HTTP request', () => {
  // Structural guard for the real control path; Java HTTP behavior still needs a live test.
  const source = readFileSync(resolve(folder, '../../components/overlays/RuntimeCommander.jsx'), 'utf8');
  const begin = source.indexOf('const execute = async (action, enabled) =>');
  const startBranch = source.indexOf('if (action === "start") {', source.indexOf('const body =', begin));
  const baseline = source.indexOf('await onBeforeRuntimeStart?.();', startBranch);
  const mode = source.indexOf('body: JSON.stringify(!manualModeRef.current)', baseline);
  const send = source.indexOf('await requestWebCommander(action,', mode);
  assert.ok(begin >= 0 && startBranch > begin && baseline > startBranch && mode > baseline && send > mode);
  assert.ok(source.includes('if (ownerRef.current !== owner || operation.controller.signal.aborted || runClosedRef.current) return;', mode));
  assert.equal(source.includes('method: "POST", body: "true", signal: operation.controller.signal', startBranch), false,
    'failed-Load override must not silently force Auto before Start');
});


test('HTTP acknowledgement for A must not consume a newly emitted same-name event from B', () => {
  // Reproduction: Skill A emitted SlotIO.success and the user clicked Send.
  // While fire_event was in flight A exited, B entered and emitted the same
  // event (sequence 2128). HTTP acknowledgement for A then arrived.
  const fromA = { name: 'SlotIO.success', sourceState: 'slots.SlotIO#A#src_test' };
  const dispatched = [fromA]; // captured synchronously BEFORE the HTTP await
  const afterAExit = prunePendingManualEventsForStateExit([fromA], fromA.sourceState, []);
  const fromB = { name: 'SlotIO.success', sourceState: 'slots.SlotIO#B#src_test' };
  const current = [...afterAExit, fromB];
  assert.deepEqual(consumePendingManualEventsForDispatch(current, dispatched), [fromB]);
  // A duplicate send observation for B must not be removed by A's response.
  assert.equal(current[0], fromB);
});

test('manual dispatch consumes the previously Ready occurrences but not later ones', () => {
  const a = { name: 'Wait.success', sourceState: 'Wait#A' };
  const b = { name: 'Wait.success', sourceState: 'Wait#B' };
  const other = { name: 'Other.success', sourceState: 'Other' };
  const initial = [a, b, other];
  const captured = initial.filter((item) => item.name === 'Wait.success');
  const next = { name: 'Wait.success', sourceState: 'Wait#C' };
  assert.deepEqual(consumePendingManualEventsForDispatch([...initial, next], captured), [other, next]);
  assert.equal(consumePendingManualEventsForDispatch(initial, []), initial);
  // A manually typed event that wasn't Ready must not clear a future Ready.
  assert.deepEqual(consumePendingManualEventsForDispatch([next], []), [next]);
});

test('Run captures pending send occurrences before HTTP and consumes by identity afterward', () => {
  const source = readFileSync(resolve(folder, '../../components/overlays/RuntimeCommander.jsx'), 'utf8');
  const execute = source.indexOf('const execute = async (action, enabled) =>');
  const capture = source.indexOf('const dispatchedReady = action === "fire_event"', execute);
  const request = source.indexOf('await requestWebCommander(action,', capture);
  const acknowledge = source.indexOf('if (action === "fire_event") {', request);
  const consume = source.indexOf('consumePendingManualEventsForDispatch(', acknowledge);
  assert.ok(execute >= 0 && capture > execute && request > capture && acknowledge > request && consume > acknowledge);
  const autoCapture = source.indexOf('const dispatched = pendingSkillEventsRef.current.filter', capture);
  const autoRequest = source.indexOf('await requestWebCommander("fire_event",', autoCapture);
  assert.ok(autoCapture > capture && autoRequest > autoCapture && autoRequest < request);
  assert.equal(source.includes('pendingSkillEventsRef.current.filter((entry) => entry.name !== body)'), false);
});

test('Ready event appears in the Send field, stays orange while pending, and never overwrites typed input', async () => {
  const { resolveManualEventInput } = await import('../runtimeLiveValues.js');
  const pending = resolveManualEventInput('', false, 'SlotIO.success', 'Wait.success');
  assert.deepEqual(pending, { displayValue: 'SlotIO.success', selectedEventName: 'SlotIO.success' });
  assert.equal(new Set(['SlotIO.success']).has(pending.selectedEventName), true);
  const typed = resolveManualEventInput('custom.event', true, 'SlotIO.success', 'Wait.success');
  assert.deepEqual(typed, { displayValue: 'custom.event', selectedEventName: 'custom.event' });
  const cleared = resolveManualEventInput('', true, 'SlotIO.success', 'Wait.success');
  assert.deepEqual(cleared, { displayValue: '', selectedEventName: '' });
  const fallback = resolveManualEventInput('', false, '', 'Wait.success');
  assert.deepEqual(fallback, { displayValue: '', selectedEventName: 'Wait.success' });
  const next = resolveManualEventInput('', false, 'SlotIO.success', 'Wait.success');
  assert.equal(next.displayValue, 'SlotIO.success', 'after old event dispatched, next Ready occurrence is shown');
});

test('Run UI does not duplicate Ready text in header and styles the actual observed Send field', () => {
  const source = readFileSync(resolve(folder, '../../components/overlays/RuntimeCommander.jsx'), 'utf8');
  const css = readFileSync(resolve(folder, '../../App.css'), 'utf8');
  assert.ok(!source.includes('runtime-commander-last-sent'));
  assert.ok(source.includes('value={displayedEventName}'));
  assert.ok(source.includes('className={eventFieldReady ? "runtime-commander-event-ready" : ""}'));
  assert.ok(css.includes('.ui-input.runtime-commander-event-ready'));
  assert.ok(source.includes('readyDefault = laneReady?.name || observedReady[0]?.name'));
});

test('Start is enabled on observed initialized state without an artificial post-Stop cooldown', async () => {
  const { runtimeControlAvailability } = await import('../runtimeControlAvailability.js');
  const base = { loadedCurrent: true, loadSucceeded: true, eventConnection: 'connected', httpConnected: true };
  assert.equal(runtimeControlAvailability({ ...base, status: 'STOPPED' }).canStart, false);
  assert.equal(runtimeControlAvailability({ ...base, status: 'RUNNING' }).canStart, false);
  assert.equal(runtimeControlAvailability({ ...base, status: 'INITIALIZED' }).canStart, true);
  assert.equal(runtimeControlAvailability({ ...base, status: 'INITIALIZED_BUT_WARNINGS' }).canStart, true);
  assert.equal(runtimeControlAvailability({ ...base, status: 'INITIALIZED', busy: true }).canStart, false);
  assert.equal(runtimeControlAvailability({ ...base, status: 'INITIALIZED', replayActive: true }).canStart, false);
  assert.equal(runtimeControlAvailability({ ...base, status: 'INITIALIZED', statusStale: true }).canStart, false);
  const source = readFileSync(resolve(folder, '../../components/overlays/RuntimeCommander.jsx'), 'utf8');
  assert.ok(!source.includes('stopCooldown'));
  assert.ok(source.includes('afterStop ? 400 : 2000'));
  assert.ok(source.includes('const statusOnly = stopReadyPendingRef.current ||'));
});
