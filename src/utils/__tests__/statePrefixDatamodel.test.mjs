import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { serializeEditorValueForScxml } from '../valueTypes.js';

// Exercise the exact export helper without importing the Tauri bridge and its
// unavailable desktop dependencies into this standalone Node regression suite.
const source = readFileSync(new URL('../scxmlRustExport.js', import.meta.url), 'utf8');
const begin = source.indexOf('export const buildRustDataModelEntries =');
const end = source.indexOf('export const buildRustStateParameters =', begin);
assert.ok(begin >= 0 && end > begin, 'datamodel export function must exist');
const definition = source.slice(begin, end).replace(/^export /, '');
const buildRustDataModelEntries = new Function(
  'serializeEditorValueForScxml',
  `${definition}\nreturn buildRustDataModelEntries;`,
)(serializeEditorValueForScxml);

const DEFAULT = { id: '#_STATE_PREFIX', expression: "'de.unibi.citec.clf.bonsai.skills.'" };

test('exporting an empty root datamodel inserts the required skill prefix', () => {
  assert.deepEqual(buildRustDataModelEntries([]), [DEFAULT]);
  assert.deepEqual(buildRustDataModelEntries(null), [DEFAULT]);
});

test('missing prefix is prepended once without losing or modifying other entries', () => {
  const input = [{ id: 'count', expr: '0' }, { id: 'language', expr: "'de'" }];
  assert.deepEqual(buildRustDataModelEntries(input), [
    DEFAULT,
    { id: 'count', expression: '0' },
    { id: 'language', expression: "'de'" },
  ]);
  assert.equal(input.length, 2, 'normalization must not mutate editor state');
});

test('pre-existing custom prefix is preserved exactly and never duplicated', () => {
  const input = [
    { id: 'count', expr: '0' },
    { id: '#_STATE_PREFIX', expr: "'different.skills.'" },
  ];
  const entries = buildRustDataModelEntries(input);
  assert.equal(entries.filter((entry) => entry.id === '#_STATE_PREFIX').length, 1);
  assert.equal(entries[1].expression, "'different.skills.'");
  assert.equal(entries[0].id, 'count');
});
