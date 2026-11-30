// Engine helpers for live workouts (Task 7B; design §6.5, §6.7, §6.8, O6, R3):
// buildAddedItem() and countUnfinishedSets(). Pure; no Firebase or DOM.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildAddedItem, countUnfinishedSets, buildPerformanceSummary, validateSnapshotItems, ValidationError
} from "../../public/modules/fitnessPlanner/fitnessPlanner.engine.js";

const bench = (overrides = {}) => ({
  id: "ex-bench", schemaVersion: 1, name: "Bench press", trackingType: "WEIGHT_AND_REPS", laterality: "BILATERAL",
  equipment: ["barbell"], notes: "Arch", isArchived: false, ...overrides
});
const lunge = (overrides = {}) => bench({
  id: "ex-lunge", name: "Lunge", trackingType: "REPS_ONLY", laterality: "UNILATERAL", equipment: [], notes: "", ...overrides
});

const prescribed = (overrides = {}) => ({
  occurrenceId: "occaaaaaaaa1", order: 0, exerciseId: "ex-bench", exerciseName: "Bench press",
  trackingType: "WEIGHT_AND_REPS", laterality: "BILATERAL", source: "PRESCRIBED",
  targetSets: 3, repMin: 8, repMax: 12, targetWeight: 60, restSeconds: 90, notes: "", ...overrides
});
const items = () => ({
  occaaaaaaaa1: prescribed(),
  occbbbbbbbb2: prescribed({ occurrenceId: "occbbbbbbbb2", order: 4, exerciseId: "ex-row", exerciseName: "Row" })
});

const ids = (...values) => { const queue = [...values]; return () => queue.shift(); };

const set = (overrides = {}) => ({
  schemaVersion: 1, occurrenceId: "occaaaaaaaa1", exerciseId: "ex-bench", setNumber: 1, side: null,
  trackingType: "WEIGHT_AND_REPS", reps: 10, weight: 60, weightUnit: "KG",
  loggedAt: new Date(Date.UTC(2026, 9, 14, 9)), correctedAt: null, ...overrides
});
const lungeItem = (overrides = {}) => prescribed({
  occurrenceId: "occlunge0001", exerciseId: "ex-lunge", exerciseName: "Lunge", trackingType: "REPS_ONLY",
  laterality: "UNILATERAL", targetWeight: null, targetSets: 2, ...overrides
});
const lungeSet = (overrides = {}) => set({
  occurrenceId: "occlunge0001", exerciseId: "ex-lunge", trackingType: "REPS_ONLY", weight: null, weightUnit: null,
  side: "LEFT", ...overrides
});

const deepFreeze = value => {
  if (value && typeof value === "object" && !(value instanceof Date)) {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
};

/* ---------- buildAddedItem ---------- */

describe("engine: buildAddedItem", () => {
  it("builds the ADDED snapshot item from the exercise, appended after the highest order", () => {
    const item = buildAddedItem(bench(), items(), ids("occnewitem01"));
    assert.deepEqual(item, {
      occurrenceId: "occnewitem01", order: 5, exerciseId: "ex-bench", exerciseName: "Bench press",
      trackingType: "WEIGHT_AND_REPS", laterality: "BILATERAL", source: "ADDED",
      targetSets: null, repMin: null, repMax: null, targetWeight: null, restSeconds: null, notes: ""
    });
    assert.doesNotThrow(() => validateSnapshotItems({ ...items(), [item.occurrenceId]: item }));
  });

  it("starts at order 0 in an empty workout and snapshots unilateral, reps-only exercises", () => {
    const item = buildAddedItem(lunge(), {}, ids("occnewitem01"));
    assert.equal(item.order, 0);
    assert.equal(item.trackingType, "REPS_ONLY");
    assert.equal(item.laterality, "UNILATERAL");
    assert.equal(item.exerciseName, "Lunge");
  });

  it("is deterministic for a given random source and regenerates only on a collision", () => {
    assert.equal(buildAddedItem(bench(), items(), ids("occnewitem01")).occurrenceId,
      buildAddedItem(bench(), items(), ids("occnewitem01")).occurrenceId);
    const item = buildAddedItem(bench(), items(), ids("occaaaaaaaa1", "occbbbbbbbb2", "occfresh0001"));
    assert.equal(item.occurrenceId, "occfresh0001");
  });

  it("gives up after repeated collisions instead of looping", () => {
    assert.throws(() => buildAddedItem(bench(), items(), () => "occaaaaaaaa1"),
      error => error instanceof ValidationError && error.field === "randomId");
  });

  it("rejects an invalid random ID", () => {
    assert.throws(() => buildAddedItem(bench(), items(), () => "NOT-VALID"), ValidationError);
    assert.throws(() => buildAddedItem(bench(), items(), "occnewitem01"), ValidationError);
  });

  it("allows the same exercise again when its definition still matches (a second occurrence)", () => {
    const item = buildAddedItem(bench(), items(), ids("occnewitem01"));
    assert.equal(item.exerciseId, "ex-bench");
    assert.notEqual(item.occurrenceId, "occaaaaaaaa1");
  });

  it("refuses an exercise whose tracking type or laterality changed since it was snapshotted (R3)", () => {
    for (const changed of [bench({ trackingType: "REPS_ONLY" }), bench({ laterality: "UNILATERAL" })]) {
      assert.throws(() => buildAddedItem(changed, items(), ids("occnewitem01")),
        error => error instanceof ValidationError && error.field === "exercise" && /different tracking type or laterality/.test(error.message));
    }
  });

  it("the refused case is exactly the one buildPerformanceSummary would reject at completion", () => {
    const mismatched = {
      ...items(),
      occnewitem01: { ...prescribed({ occurrenceId: "occnewitem01", order: 5, source: "ADDED", laterality: "UNILATERAL",
        targetSets: null, repMin: null, repMax: null, targetWeight: null }) }
    };
    assert.throws(() => buildPerformanceSummary(mismatched, [set()]), ValidationError);
  });

  it("refuses an archived exercise (O6)", () => {
    assert.throws(() => buildAddedItem(bench({ isArchived: true }), items(), ids("occnewitem01")),
      error => error instanceof ValidationError && error.field === "exercise.isArchived");
  });

  it("refuses invalid exercises and items without repairing them", () => {
    assert.throws(() => buildAddedItem(bench({ id: undefined }), items(), ids("occnewitem01")), ValidationError);
    assert.throws(() => buildAddedItem(bench({ name: "  " }), items(), ids("occnewitem01")), ValidationError);
    assert.throws(() => buildAddedItem(bench({ schemaVersion: 2 }), items(), ids("occnewitem01")), ValidationError);
    assert.throws(() => buildAddedItem(null, items(), ids("occnewitem01")), ValidationError);
    assert.throws(() => buildAddedItem(bench(), null, ids("occnewitem01")), ValidationError);
    assert.throws(() => buildAddedItem(bench(), { wrongkey0001: prescribed() }, ids("occnewitem01")), ValidationError);
  });

  it("does not mutate its inputs", () => {
    const exercise = deepFreeze(bench());
    const current = deepFreeze(items());
    assert.doesNotThrow(() => buildAddedItem(exercise, current, ids("occnewitem01")));
  });
});

/* ---------- countUnfinishedSets ---------- */

describe("engine: countUnfinishedSets", () => {
  it("bilateral: targetSets − logged sets", () => {
    assert.deepEqual(countUnfinishedSets(prescribed(), []), { logged: 0, unfinished: 3, bySide: null });
    assert.deepEqual(countUnfinishedSets(prescribed(), [set(), set({ setNumber: 4 })]),
      { logged: 2, unfinished: 1, bySide: null }, "gaps in numbering do not matter");
  });

  it("never goes below zero when more sets than prescribed are logged", () => {
    const sets = [1, 2, 3, 4, 5].map(setNumber => set({ setNumber }));
    assert.deepEqual(countUnfinishedSets(prescribed(), sets), { logged: 5, unfinished: 0, bySide: null });
  });

  it("unilateral: each side is counted independently", () => {
    const result = countUnfinishedSets(lungeItem(), [
      lungeSet(), lungeSet({ setNumber: 2 }), lungeSet({ setNumber: 3 }), lungeSet({ side: "RIGHT" })
    ]);
    assert.deepEqual(result, {
      logged: 4, unfinished: 1,
      bySide: { LEFT: { logged: 3, unfinished: 0 }, RIGHT: { logged: 1, unfinished: 1 } }
    }, "an extra left set does not make up for a missing right set");
  });

  it("unilateral with nothing logged", () => {
    assert.deepEqual(countUnfinishedSets(lungeItem(), []), {
      logged: 0, unfinished: 4, bySide: { LEFT: { logged: 0, unfinished: 2 }, RIGHT: { logged: 0, unfinished: 2 } }
    });
  });

  it("ignores sets of other occurrences", () => {
    const other = set({ occurrenceId: "occbbbbbbbb2", exerciseId: "ex-row" });
    assert.deepEqual(countUnfinishedSets(prescribed(), [other, set()]), { logged: 1, unfinished: 2, bySide: null });
  });

  it("ADDED items have no prescription: null, after validating their sets", () => {
    const added = prescribed({ source: "ADDED", targetSets: null, repMin: null, repMax: null, targetWeight: null });
    assert.equal(countUnfinishedSets(added, [set()]), null);
    assert.throws(() => countUnfinishedSets(added, [set({ reps: -1 })]), ValidationError);
  });

  it("rejects missing targets and malformed items", () => {
    assert.throws(() => countUnfinishedSets(prescribed({ targetSets: null }), []), ValidationError);
    assert.throws(() => countUnfinishedSets(prescribed({ targetSets: 0 }), []), ValidationError);
    assert.throws(() => countUnfinishedSets(prescribed({ targetSets: 2.5 }), []), ValidationError);
    assert.throws(() => countUnfinishedSets(prescribed({ occurrenceId: "bad" }), []), ValidationError);
    assert.throws(() => countUnfinishedSets(null, []), ValidationError);
  });

  it("rejects malformed sets, sets that do not match the item, and duplicates", () => {
    assert.throws(() => countUnfinishedSets(prescribed(), null), ValidationError);
    assert.throws(() => countUnfinishedSets(prescribed(), ["x"]), ValidationError);
    assert.throws(() => countUnfinishedSets(prescribed(), [set({ reps: 2.5 })]), ValidationError);
    assert.throws(() => countUnfinishedSets(prescribed(), [set({ side: "LEFT" })]), ValidationError, "side on a bilateral item");
    assert.throws(() => countUnfinishedSets(lungeItem(), [lungeSet({ side: null })]), ValidationError, "no side on a unilateral item");
    assert.throws(() => countUnfinishedSets(prescribed(), [set({ exerciseId: "ex-other" })]), ValidationError);
    assert.throws(() => countUnfinishedSets(prescribed(), [set(), set()]),
      error => error instanceof ValidationError && /Duplicate set/.test(error.message));
  });

  it("does not mutate its inputs", () => {
    const item = deepFreeze(lungeItem());
    const sets = deepFreeze([lungeSet(), lungeSet({ side: "RIGHT" })]);
    assert.doesNotThrow(() => countUnfinishedSets(item, sets));
  });
});
