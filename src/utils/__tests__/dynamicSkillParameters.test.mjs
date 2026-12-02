import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getConfiguredSkillParameters,
  importedManualParameterStatus,
  reconcileRefreshedSkillParameters,
  removedSkillInterfaceKeys,
} from '../skillDefinitionRefresh.js';

test('manual parameters persist when API does not request them and become unused', () => {
  const configured = [
    { key: 'threshold', expr: '0.5', type: 'Double', manual: false },
    { key: '#person', expr: "'Alice'", type: '', manual: true, unused: null },
  ];
  const requested = [{ key: 'threshold', type: 'Double', required: true }];
  const next = reconcileRefreshedSkillParameters(configured, requested);
  assert.deepEqual(next.map(({ key, manual, unused }) => ({ key, manual, unused })), [
    { key: 'threshold', manual: false, unused: false },
    { key: '#person', manual: true, unused: true },
  ]);
  assert.equal(next[1].expr, "'Alice'");
});

test('dynamic manual key stays in manual section after API requests it', () => {
  const initial = [{ key: '#person', manual: true, expr: "'Alice'", type: '' }];
  const requested = [{ key: '#person', type: 'String', description: 'Person', required: true }];
  const [next] = reconcileRefreshedSkillParameters(initial, requested);
  assert.equal(next.manual, true);
  assert.equal(next.unused, false);
  assert.equal(next.expr, "'Alice'");
  assert.equal(next.type, 'String');
  assert.equal(next.description, 'Person');
});

test('dynamic-only key is reconstructed on import from base and configured definitions', () => {
  const base = [{ key: '#_INTENT' }];
  const configured = [{ key: '#_INTENT' }, { key: '#person' }];
  assert.deepEqual(importedManualParameterStatus('#person', base, configured, true), { manual: true, unused: false });
  assert.deepEqual(importedManualParameterStatus('#missing', base, configured, true), { manual: true, unused: true });
  assert.deepEqual(importedManualParameterStatus('#missing', base, configured, false), { manual: true, unused: null });
  assert.deepEqual(importedManualParameterStatus('#person', null, [], false), { manual: false, unused: null });
  assert.deepEqual(importedManualParameterStatus('#_INTENT', base, configured, true), { manual: false, unused: null });
});

test('manual keys are sent to POST with an empty value; ordinary empty params remain omitted', () => {
  assert.deepEqual(getConfiguredSkillParameters([
    { key: '#person', manual: true, expr: '' },
    { key: 'defaulted', manual: false, expr: '' },
    { key: 'normal', expr: '42' },
  ]), { '#person': '', normal: '42' });
});

test('only interfaces gone from successful inspection are removed', () => {
  assert.deepEqual([...removedSkillInterfaceKeys([
    { key: 'person', type: 'String' },
    { key: 'location', type: 'String' },
    { key: 'obsolete', definitionMissing: true },
  ], [{ key: 'location', type: 'String' }])], ['person']);
  assert.deepEqual([...removedSkillInterfaceKeys([
    { id: 'success' }, { id: 'error.person' }, { id: 'error.location' },
    { id: 'fatal' }, { id: '*' },
  ], [{ event: 'success' }, { event: 'error.location' }])], ['error.person']);
  assert.equal(removedSkillInterfaceKeys([{ key: 'person' }], null).size, 0,
    'missing or failed inspection must never authorize cleanup');
});

test('refresh does not duplicate a key returned twice and does not lose its value', () => {
  const next = reconcileRefreshedSkillParameters(
    [{ key: '#person', manual: true, expr: 'A' }],
    [{ key: '#person', type: 'String' }, { key: '#person', type: 'String' }],
  );
  assert.equal(next.length, 1);
  assert.equal(next[0].expr, 'A');
});
