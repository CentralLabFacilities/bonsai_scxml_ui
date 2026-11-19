import assert from "node:assert/strict";
import test from "node:test";
import { withoutDeletedSkillDeclarations } from "../slotDeletion.js";

const skill = (id, key = "Write", path = "/value", extra = {}) => ({
  id,
  type: "custom",
  data: {
    fullSkillName: id,
    inSlots: [],
    outSlots: [{ key, path }],
    ...extra,
  },
});
const declaration = (state, key = "Write", path = "/value", inherited = false) => ({
  state,
  key,
  path,
  slotKind: inherited ? "inheritSlot" : "slot",
  inherited: inherited ? { state, xpath: path } : null,
});

test("deleting a skill removes imported normal and inherited declarations", () => {
  const a = skill("exercise.Writer#1");
  const b = skill("exercise.Writer#2", "Read", "/other");
  const entries = [
    declaration(a.id),
    declaration(a.id, "Write", "/inherited", true),
    declaration(b.id, "Read", "/other"),
  ];
  assert.deepEqual(withoutDeletedSkillDeclarations(entries, [a, b], new Set([a.id])), [entries[2]]);
});

test("removing a compound and all children also removes their declarations", () => {
  const compound = { id: "Group", type: "compound", data: { label: "Group" } };
  const child = { ...skill("Writer"), parentId: "Group" };
  assert.deepEqual(
    withoutDeletedSkillDeclarations([declaration("Writer")], [compound, child], ["Group", "Writer"]),
    [],
  );
});

test("removing a visual skill reference must not remove the original mapping", () => {
  const original = skill("Writer");
  const alias = { ...skill("Writer-copy"), data: { isSkillClone: true, cloneOfNodeId: original.id } };
  const entries = [declaration("Writer")];
  assert.equal(withoutDeletedSkillDeclarations(entries, [original, alias], [alias.id]), entries);
});

test("a base-name declaration survives until the last skill instance is removed", () => {
  const a = skill("Writer#one");
  const b = skill("Writer#two");
  const entries = [declaration("Writer")];
  assert.equal(withoutDeletedSkillDeclarations(entries, [a, b], [a.id]), entries);
  assert.deepEqual(withoutDeletedSkillDeclarations(entries, [a, b], [a.id, b.id]), []);
});

test("a wildcard and an independent declaration are preserved", () => {
  const a = skill("Writer");
  const entries = [declaration("*"), declaration("Other"), declaration("Writer")];
  assert.deepEqual(withoutDeletedSkillDeclarations(entries, [a], [a.id]), entries.slice(0, 2));
});

test("orphaned inherited mapping using an external owner is removed by key and path", () => {
  const a = skill("Writer");
  const entries = [declaration("ParentMachine", "Write", "/value", true)];
  assert.deepEqual(withoutDeletedSkillDeclarations(entries, [a], [a.id]), []);
});

test("inherited mapping is preserved if a surviving skill or owner still needs it", () => {
  const a = skill("Writer");
  const b = skill("Reader", "Write");
  const parent = { id: "ParentMachine", type: "compound", data: { label: "ParentMachine" } };
  const entries = [declaration("ParentMachine", "Write", "/value", true)];
  assert.equal(withoutDeletedSkillDeclarations(entries, [a, b], [a.id]), entries);
  assert.equal(withoutDeletedSkillDeclarations(entries, [a, parent], [a.id]), entries);
});

test("only matching inherited request key and path is removed", () => {
  const a = skill("Writer");
  const entries = [declaration("External", "Read", "/value", true), declaration("External", "Write", "/other", true)];
  assert.equal(withoutDeletedSkillDeclarations(entries, [a], [a.id]), entries);
});
