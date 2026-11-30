// Workout-related behaviour of the real fitnessPlanner.service.js (Task 7-0;
// design §6.7, §6.8, §7, §9.3). The Firestore CDN module is replaced by the
// in-memory fake in firestore-fake.mjs, so these tests check the service's
// reads, decisions, and write boundaries, not Firestore itself.
import { registerHooks } from "node:module";
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";

const CDN_FIRESTORE = "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
const FAKE_URL = new URL("./firestore-fake.mjs", import.meta.url).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === CDN_FIRESTORE) return { url: FAKE_URL, shortCircuit: true };
    return nextResolve(specifier, context);
  }
});

const { fake, Timestamp, SERVER_TIMESTAMP } = await import(FAKE_URL);
const { createFitnessService, FitnessServiceError, ServiceErrorCode } =
  await import(new URL("../../public/modules/fitnessPlanner/fitnessPlanner.service.js", import.meta.url));
const { ValidationError, buildSnapshotItems } =
  await import(new URL("../../public/modules/fitnessPlanner/fitnessPlanner.engine.js", import.meta.url));

/* ---------- Fixtures ---------- */

const UID = "user-a";
const base = `users/${UID}`;
const plannedPath = id => `${base}/fitnessPlannedSessions/${id}`;
const workoutPath = id => `${base}/fitnessWorkoutSessions/${id}`;
const PID = "2026-10-12_slotaaaaaaa1";
const WID = `p_${PID}`;
const NOW = new Date(2026, 9, 14, 23, 30); // local Wed 14 Oct, late evening

const benchItem = {
  occurrenceId: "occaaaaaaaa1", order: 0, exerciseId: "ex-bench", exerciseName: "Bench press",
  trackingType: "WEIGHT_AND_REPS", laterality: "BILATERAL", source: "PRESCRIBED",
  targetSets: 3, repMin: 8, repMax: 12, targetWeight: 60, restSeconds: 90, notes: ""
};

/** Stored form: Dates become Timestamps, `id` is not a field. */
function stored(domain) {
  const convert = value => {
    if (value instanceof Date) return Timestamp.fromDate(value);
    if (Array.isArray(value)) return value.map(convert);
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, convert(v)]));
    }
    return value;
  };
  const { id, ...fields } = domain;
  return convert(fields);
}

function planned(overrides = {}) {
  return {
    schemaVersion: 1, origin: "TEMPLATE", templateSlotId: "slotaaaaaaa1", weekStart: "2026-10-12",
    localDate: "2026-10-12", originalLocalDate: "2026-10-12", routineId: "rt-upper", routineName: "Upper body A",
    items: { occaaaaaaaa1: benchItem }, status: "PLANNED", workoutSessionId: null,
    createdAt: new Date(Date.UTC(2026, 9, 1)), ...overrides
  };
}

function workout(overrides = {}) {
  return {
    schemaVersion: 1, origin: "PLANNED", plannedSessionId: PID, routineId: "rt-upper", routineName: "Upper body A",
    localDate: "2026-10-12", status: "ACTIVE", startedAt: new Date(Date.UTC(2026, 9, 12, 8)),
    completedAt: null, abandonedAt: null, items: { occaaaaaaaa1: benchItem }, ...overrides
  };
}

const completedWorkout = () => workout({
  status: "COMPLETED",
  completedAt: new Date(Date.UTC(2026, 9, 12, 9)),
  completedExerciseIds: ["ex-bench"],
  performanceSummary: {
    "ex-bench": {
      exerciseId: "ex-bench", exerciseName: "Bench press", trackingType: "WEIGHT_AND_REPS", laterality: "BILATERAL",
      weightUnit: "KG",
      occurrences: [{
        occurrenceId: "occaaaaaaaa1", source: "PRESCRIBED",
        prescribed: { targetSets: 3, repMin: 8, repMax: 12, targetWeight: 60 },
        sets: [{ setNumber: 1, side: null, reps: 10, weight: 60 }]
      }]
    }
  }
});

const benchExercise = {
  schemaVersion: 1, name: "Bench press", trackingType: "WEIGHT_AND_REPS", laterality: "BILATERAL",
  equipment: [], notes: "", isArchived: false
};
const routineDoc = (overrides = {}) => ({
  schemaVersion: 1, name: "Upper body A", isArchived: false,
  items: [{ occurrenceId: "occaaaaaaaa1", exerciseId: "ex-bench", order: 0, targetSets: 3, repMin: 8, repMax: 12,
    targetWeight: 60, restSeconds: 90, notes: "" }],
  ...overrides
});

function seedPlanned(doc, options) { fake.seed(plannedPath(PID), stored(doc), options); }
function seedWorkout(doc, options, id = WID) { fake.seed(workoutPath(id), stored(doc), options); }

let service;
beforeEach(() => {
  fake.reset();
  service = createFitnessService({ db: { name: "db" }, uid: UID });
});

/* ---------- Planned start (§9.3) ---------- */

describe("service: startPlannedWorkout", () => {
  it("creates workout p_<id> and marks the planned session STARTED in one batch", async () => {
    seedPlanned(planned());
    const result = await service.startPlannedWorkout(PID, NOW);

    assert.equal(result.workoutSessionId, WID);
    assert.equal(result.resumed, false);
    assert.equal(result.serverConfirmed, true);
    await result.write;

    assert.equal(fake.log.length, 2);
    assert.deepEqual(new Set(fake.log.map(entry => entry.batch)), new Set([1]), "both writes in one batch");

    const [workoutWrite, plannedWrite] = fake.log;
    assert.equal(workoutWrite.op, "set");
    assert.equal(workoutWrite.path, workoutPath(WID));
    const data = workoutWrite.data;
    assert.equal(data.origin, "PLANNED");
    assert.equal(data.plannedSessionId, PID);
    assert.equal(data.status, "ACTIVE");
    assert.equal(data.localDate, "2026-10-14", "the local day the workout started, not the planned date");
    assert.ok(data.startedAt instanceof Timestamp);
    assert.equal(data.startedAt.toDate().getTime(), NOW.getTime());
    assert.equal(data.completedAt, null);
    assert.equal(data.abandonedAt, null);
    assert.deepEqual(data.items, { occaaaaaaaa1: benchItem }, "the planned snapshot is copied");
    assert.equal("performanceSummary" in data, false);
    assert.equal("id" in data, false);

    assert.equal(plannedWrite.op, "update");
    assert.equal(plannedWrite.path, plannedPath(PID));
    assert.deepEqual(Object.keys(plannedWrite.data).sort(), ["status", "updatedAt", "workoutSessionId"],
      "only the lifecycle fields of the planned session are written");
    assert.equal(plannedWrite.data.status, "STARTED");
    assert.equal(plannedWrite.data.workoutSessionId, WID);
    assert.equal(plannedWrite.data.updatedAt, SERVER_TIMESTAMP);

    const plannedAfter = fake.server.get(plannedPath(PID));
    assert.equal(plannedAfter.localDate, "2026-10-12", "dates and snapshot are untouched");
    assert.deepEqual(plannedAfter.items, { occaaaaaaaa1: benchItem });
  });

  it("resumes a STARTED planned session without writing", async () => {
    seedPlanned(planned({ status: "STARTED", workoutSessionId: WID }));
    seedWorkout(workout());
    const result = await service.startPlannedWorkout(PID, NOW);
    assert.deepEqual(result, { workoutSessionId: WID, resumed: true, serverConfirmed: true, write: null });
    assert.equal(fake.log.length, 0);
  });

  it("resumes when workout p_<id> already exists although the planned session still reads PLANNED", async () => {
    seedPlanned(planned());
    seedWorkout(workout());
    const result = await service.startPlannedWorkout(PID, NOW);
    assert.deepEqual(result, { workoutSessionId: WID, resumed: true, serverConfirmed: true, write: null });
    assert.equal(fake.log.length, 0, "neither the workout nor the planned session is written");
  });

  it("starting twice yields the same workout ID and one batch", async () => {
    seedPlanned(planned());
    const first = await service.startPlannedWorkout(PID, NOW);
    const second = await service.startPlannedWorkout(PID, new Date(NOW.getTime() + 1000));
    assert.equal(second.workoutSessionId, first.workoutSessionId);
    assert.equal(second.resumed, true);
    assert.equal(fake.log.length, 2);
  });

  for (const status of ["SKIPPED", "CANCELLED"]) {
    it(`refuses a ${status} planned session and writes nothing`, async () => {
      seedPlanned(planned({ status }));
      await assert.rejects(service.startPlannedWorkout(PID, NOW),
        error => error instanceof ValidationError && error.field === "status");
      assert.equal(fake.log.length, 0);
    });
  }

  for (const status of ["COMPLETED", "ABANDONED"]) {
    it(`refuses a ${status} planned session and writes nothing`, async () => {
      seedPlanned(planned({ status, workoutSessionId: WID }));
      await assert.rejects(service.startPlannedWorkout(PID, NOW),
        error => error instanceof ValidationError && error.field === "status");
      assert.equal(fake.log.length, 0);
    });
  }

  it("rejects NOT_FOUND for a missing planned session", async () => {
    await assert.rejects(service.startPlannedWorkout(PID, NOW),
      error => error instanceof FitnessServiceError && error.code === ServiceErrorCode.NOT_FOUND);
    assert.equal(fake.log.length, 0);
  });

  it("rejects INVALID_DOCUMENT for an invalid planned session and never rewrites it", async () => {
    // D2 race result: SKIPPED but carrying a workoutSessionId.
    seedPlanned(planned({ status: "SKIPPED", workoutSessionId: WID }));
    const before = fake.server.get(plannedPath(PID));
    await assert.rejects(service.startPlannedWorkout(PID, NOW),
      error => error instanceof FitnessServiceError && error.code === ServiceErrorCode.INVALID_DOCUMENT);
    assert.equal(fake.log.length, 0);
    assert.deepEqual(fake.server.get(plannedPath(PID)), before);
  });

  it("refuses an invalid `now` before reading", async () => {
    await assert.rejects(service.startPlannedWorkout(PID, new Date(NaN)), ValidationError);
    await assert.rejects(service.startPlannedWorkout(PID, "2026-10-14"), ValidationError);
  });

  it("refuses an invalid planned-session ID", async () => {
    await assert.rejects(service.startPlannedWorkout("a/b", NOW), ValidationError);
  });
});

/* ---------- Offline and stale caches (§9.3, deviation 1, R2) ---------- */

describe("service: startPlannedWorkout offline", () => {
  it("starts from a cached planned session; serverConfirmed is false and the batch is queued", async () => {
    seedPlanned(planned());
    fake.goOffline();
    const result = await service.startPlannedWorkout(PID, NOW);
    assert.equal(result.resumed, false);
    assert.equal(result.serverConfirmed, false);
    assert.equal(fake.log.length, 2);
    assert.equal(fake.cache.get(workoutPath(WID)).status, "ACTIVE", "applied locally");
    assert.equal(fake.server.has(workoutPath(WID)), false, "not yet on the server");

    let acknowledged = false;
    result.write.then(() => { acknowledged = true; });
    await Promise.resolve();
    assert.equal(acknowledged, false, "write stays pending while offline");
    fake.goOnline();
    await result.write;
    assert.equal(fake.server.get(workoutPath(WID)).status, "ACTIVE");
    assert.equal(fake.server.get(plannedPath(PID)).status, "STARTED");
  });

  it("rejects `unavailable` when the planned session was never cached, writing nothing", async () => {
    seedPlanned(planned(), { cache: false });
    fake.goOffline();
    await assert.rejects(service.startPlannedWorkout(PID, NOW), error => error.code === "unavailable");
    assert.equal(fake.log.length, 0);
  });

  it("resumes from the cache offline; serverConfirmed is false", async () => {
    seedPlanned(planned());
    seedWorkout(workout());
    fake.goOffline();
    const result = await service.startPlannedWorkout(PID, NOW);
    assert.deepEqual(result, { workoutSessionId: WID, resumed: true, serverConfirmed: false, write: null });
  });

  it("online, the server state wins over a stale cache (STARTED elsewhere → resume)", async () => {
    seedPlanned(planned({ status: "STARTED", workoutSessionId: WID }), { cache: false });
    fake.cache.set(plannedPath(PID), stored(planned())); // stale: still PLANNED locally
    seedWorkout(workout(), { cache: false });
    const result = await service.startPlannedWorkout(PID, NOW);
    assert.deepEqual(result, { workoutSessionId: WID, resumed: true, serverConfirmed: true, write: null });
    assert.equal(fake.log.length, 0);
  });

  it("accepted limitation (§9.3, R2): a stale offline start overwrites a workout completed elsewhere on sync", async () => {
    // Server: started and completed on another device. This device cached only the PLANNED session.
    seedPlanned(planned({ status: "COMPLETED", workoutSessionId: WID }), { cache: false });
    fake.cache.set(plannedPath(PID), stored(planned()));
    seedWorkout(completedWorkout(), { cache: false });

    fake.goOffline();
    const result = await service.startPlannedWorkout(PID, NOW);
    assert.equal(result.resumed, false);
    assert.equal(result.serverConfirmed, false, "the UI must warn (R2)");

    fake.goOnline();
    await result.write;
    const after = fake.server.get(workoutPath(WID));
    assert.equal(after.status, "ACTIVE");
    assert.equal(after.completedAt, null);
    assert.equal("performanceSummary" in after, false, "the full set replaces the completed record");
    assert.equal(fake.server.get(plannedPath(PID)).status, "STARTED");
  });
});

/* ---------- Unplanned start (§9.3) ---------- */

describe("service: startUnplannedWorkout", () => {
  beforeEach(() => {
    fake.seed(`${base}/fitnessExercises/ex-bench`, stored(benchExercise));
    fake.seed(`${base}/fitnessRoutines/rt-upper`, stored(routineDoc()));
  });

  it("snapshots the routine into a new auto-ID workout with one setDoc", async () => {
    const result = await service.startUnplannedWorkout({ routineId: "rt-upper", now: NOW });
    assert.equal(result.resumed, false);
    assert.match(result.workoutSessionId, /^auto\d{4}$/);
    await result.write;

    assert.equal(fake.log.length, 1);
    const [write] = fake.log;
    assert.equal(write.op, "set");
    assert.equal(write.batch, null);
    assert.equal(write.path, workoutPath(result.workoutSessionId));
    assert.equal(write.data.origin, "UNPLANNED");
    assert.equal(write.data.plannedSessionId, null);
    assert.equal(write.data.routineId, "rt-upper");
    assert.equal(write.data.routineName, "Upper body A");
    assert.equal(write.data.status, "ACTIVE");
    assert.equal(write.data.localDate, "2026-10-14");
    const expected = buildSnapshotItems({ id: "rt-upper", ...routineDoc() }, { "ex-bench": { id: "ex-bench", ...benchExercise } });
    assert.deepEqual(write.data.items, expected);
    assert.equal(fake.log.some(entry => entry.path.includes("fitnessPlannedSessions")), false,
      "no planned session is created");
  });

  it("starts an empty workout without reading routines", async () => {
    const result = await service.startUnplannedWorkout({ now: NOW });
    const [write] = fake.log;
    assert.equal(fake.log.length, 1);
    assert.equal(write.path, workoutPath(result.workoutSessionId));
    assert.equal(write.data.routineId, null);
    assert.equal(write.data.routineName, null);
    assert.deepEqual(write.data.items, {});
  });

  it("each call creates a new workout (not idempotent; the caller must not retry)", async () => {
    const a = await service.startUnplannedWorkout({ now: NOW });
    const b = await service.startUnplannedWorkout({ now: NOW });
    assert.notEqual(a.workoutSessionId, b.workoutSessionId);
  });

  it("rejects NOT_FOUND for a missing routine and writes nothing", async () => {
    await assert.rejects(service.startUnplannedWorkout({ routineId: "rt-gone", now: NOW }),
      error => error instanceof FitnessServiceError && error.code === ServiceErrorCode.NOT_FOUND);
    assert.equal(fake.log.length, 0);
  });

  it("rejects a routine that references a missing exercise and writes nothing", async () => {
    fake.seed(`${base}/fitnessRoutines/rt-broken`, stored(routineDoc({
      items: [{ ...routineDoc().items[0], exerciseId: "ex-gone" }]
    })));
    await assert.rejects(service.startUnplannedWorkout({ routineId: "rt-broken", now: NOW }), ValidationError);
    assert.equal(fake.log.length, 0);
  });

  it("refuses an invalid `now`", async () => {
    await assert.rejects(service.startUnplannedWorkout({ now: null }), ValidationError);
    assert.equal(fake.log.length, 0);
  });
});

/* ---------- Active sessions (§9.4) ---------- */

describe("service: listActiveWorkoutSessions", () => {
  it("returns ACTIVE workouts only, with invalid records separated", async () => {
    seedWorkout(workout());
    seedWorkout(completedWorkout(), undefined, "p_done");
    seedWorkout(workout({ origin: "UNPLANNED", plannedSessionId: null, routineId: null, routineName: null, items: {} }),
      undefined, "unplanned1");
    fake.seed(workoutPath("broken"), { schemaVersion: 1, status: "ACTIVE" });

    const { docs, invalid } = await service.listActiveWorkoutSessions();
    assert.deepEqual(docs.map(d => d.id).sort(), [WID, "unplanned1"]);
    assert.ok(docs.every(d => d.startedAt instanceof Date));
    assert.deepEqual(invalid.map(record => record.id), ["broken"]);
  });
});

/* ---------- ACTIVE-state guards on workout writes (§6.7, §6.8) ---------- */

describe("service: workout write guards", () => {
  const set = (overrides = {}) => ({
    schemaVersion: 1, occurrenceId: "occaaaaaaaa1", exerciseId: "ex-bench", setNumber: 1, side: null,
    trackingType: "WEIGHT_AND_REPS", reps: 10, weight: 60, weightUnit: "KG", loggedAt: NOW, correctedAt: null,
    ...overrides
  });
  const added = {
    occurrenceId: "occadded0001", order: 1, exerciseId: "ex-row", exerciseName: "Row",
    trackingType: "WEIGHT_AND_REPS", laterality: "BILATERAL", source: "ADDED",
    targetSets: null, repMin: null, repMax: null, targetWeight: null, restSeconds: null, notes: ""
  };
  const active = () => ({ id: WID, ...workout() });

  for (const status of ["COMPLETED", "ABANDONED"]) {
    it(`saveSet, deleteSet, and addWorkoutItem refuse a ${status} workout without writing`, () => {
      const session = status === "COMPLETED"
        ? { id: WID, ...completedWorkout() }
        : { id: WID, ...workout({ status, abandonedAt: NOW }) };
      const isInvalidState = error => error instanceof FitnessServiceError && error.code === ServiceErrorCode.INVALID_STATE;
      assert.throws(() => service.saveSet(session, set()), isInvalidState);
      assert.throws(() => service.deleteSet(session, { occurrenceId: "occaaaaaaaa1", setNumber: 1, side: null }), isInvalidState);
      assert.throws(() => service.addWorkoutItem(session, added), isInvalidState);
      assert.equal(fake.log.length, 0);
    });
  }

  it("saveSet writes a full set on its deterministic ID; a retry overwrites the same document", async () => {
    const first = service.saveSet(active(), set());
    const retry = service.saveSet(active(), set());
    await Promise.all([first.write, retry.write]);
    assert.equal(first.setId, "occaaaaaaaa1_1_B");
    assert.equal(retry.setId, first.setId);
    assert.deepEqual(fake.log.map(entry => [entry.op, entry.path]), [
      ["set", `${workoutPath(WID)}/sets/occaaaaaaaa1_1_B`],
      ["set", `${workoutPath(WID)}/sets/occaaaaaaaa1_1_B`]
    ]);
  });

  it("saveSet refuses a set for an item that is not in the workout", () => {
    assert.throws(() => service.saveSet(active(), set({ occurrenceId: "occzzzzzzzz9" })), ValidationError);
    assert.equal(fake.log.length, 0);
  });

  it("deleteSet deletes by deterministic ID", async () => {
    const result = service.deleteSet(active(), { occurrenceId: "occaaaaaaaa1", setNumber: 2, side: null });
    await result.write;
    assert.deepEqual(fake.log.map(entry => [entry.op, entry.path]), [["delete", `${workoutPath(WID)}/sets/occaaaaaaaa1_2_B`]]);
  });

  it("addWorkoutItem writes one field path and refuses PRESCRIBED or existing items", async () => {
    assert.throws(() => service.addWorkoutItem(active(), { ...benchItem, occurrenceId: "occnewnew001", order: 5 }), ValidationError);
    assert.throws(() => service.addWorkoutItem(active(), { ...added, occurrenceId: "occaaaaaaaa1" }), ValidationError);
    assert.equal(fake.log.length, 0);

    seedWorkout(workout());
    const result = service.addWorkoutItem(active(), added);
    await result.write;
    assert.equal(fake.log.length, 1);
    assert.deepEqual(Object.keys(fake.log[0].data).sort(), ["items.occadded0001", "updatedAt"]);
    assert.deepEqual(fake.server.get(workoutPath(WID)).items.occaaaaaaaa1, benchItem, "existing items are kept");
  });
});

/* ---------- Completion and abandonment (§9.3; Task 7C; R1) ---------- */

describe("service: completeWorkout and abandonWorkout", () => {
  const SETS = `${workoutPath(WID)}/sets`;
  const set = (overrides = {}) => ({
    schemaVersion: 1, occurrenceId: "occaaaaaaaa1", exerciseId: "ex-bench", setNumber: 1, side: null,
    trackingType: "WEIGHT_AND_REPS", reps: 10, weight: 60, weightUnit: "KG",
    loggedAt: new Date(Date.UTC(2026, 9, 12, 8, 5)), correctedAt: null, ...overrides
  });
  const seedSet = (overrides = {}) => {
    const value = set(overrides);
    fake.seed(`${SETS}/${value.occurrenceId}_${value.setNumber}_B`, stored(value));
  };
  const startedPlanned = () => planned({ status: "STARTED", workoutSessionId: WID });
  const writesTo = path => fake.log.filter(entry => entry.path === path);

  it("completes in one batch: workout COMPLETED with summary, planned session COMPLETED", async () => {
    seedPlanned(startedPlanned());
    seedWorkout(workout());
    seedSet();
    const result = await service.completeWorkout(WID, NOW);
    await result.write;

    assert.equal(result.plannedSessionUpdated, true);
    assert.equal(result.plannedSessionIssue, null);
    assert.equal(fake.log.length, 2);
    assert.deepEqual(new Set(fake.log.map(entry => entry.batch)), new Set([1]));
    const [workoutWrite] = writesTo(workoutPath(WID));
    assert.equal(workoutWrite.op, "update");
    assert.deepEqual(Object.keys(workoutWrite.data).sort(),
      ["completedAt", "completedExerciseIds", "performanceSummary", "status", "updatedAt"]);
    assert.equal(workoutWrite.data.status, "COMPLETED");
    assert.equal(workoutWrite.data.completedAt.toDate().getTime(), NOW.getTime());
    assert.deepEqual(workoutWrite.data.completedExerciseIds, ["ex-bench"]);
    assert.deepEqual(workoutWrite.data.performanceSummary["ex-bench"].occurrences[0].sets,
      [{ setNumber: 1, side: null, reps: 10, weight: 60 }]);
    const [plannedWrite] = writesTo(plannedPath(PID));
    assert.deepEqual(Object.keys(plannedWrite.data).sort(), ["status", "updatedAt"]);
    assert.equal(plannedWrite.data.status, "COMPLETED");
    assert.equal(fake.server.get(plannedPath(PID)).status, "COMPLETED");
  });

  it("completes a workout with zero sets (empty summary)", async () => {
    seedPlanned(startedPlanned());
    seedWorkout(workout());
    const result = await service.completeWorkout(WID, NOW);
    assert.deepEqual(result.session.performanceSummary, {});
    assert.deepEqual(writesTo(workoutPath(WID))[0].data.completedExerciseIds, []);
  });

  it("an unplanned workout touches no planned session", async () => {
    seedWorkout(workout({ origin: "UNPLANNED", plannedSessionId: null }), undefined, "unplanned1");
    const result = await service.completeWorkout("unplanned1", NOW);
    assert.equal(result.plannedSessionUpdated, null);
    assert.equal(result.plannedSessionIssue, null);
    assert.equal(fake.log.length, 1);
  });

  it("includes set writes still pending on this device (offline) and queues the batch after them", async () => {
    seedPlanned(startedPlanned());
    seedWorkout(workout());
    fake.goOffline();
    const session = { id: WID, ...workout() };
    const saved = service.saveSet(session, set({ setNumber: 2, reps: 12 }));
    const result = await service.completeWorkout(WID, NOW);
    assert.deepEqual(result.session.performanceSummary["ex-bench"].occurrences[0].sets.map(s => s.setNumber), [2]);
    assert.deepEqual(fake.log.map(entry => entry.op), ["set", "update", "update"], "set first, then the batch");
    fake.goOnline();
    await Promise.all([saved.write, result.write]);
    assert.equal(fake.server.get(workoutPath(WID)).status, "COMPLETED");
  });

  /* R1: the workout is finished on its own; the planned session is not written or repaired. */
  const r1Cases = [
    ["missing", null, { reason: "MISSING" }],
    ["invalid (SKIPPED with a workoutSessionId, the D2 race)", planned({ status: "SKIPPED", workoutSessionId: WID }), { reason: "INVALID" }],
    ["no longer STARTED (COMPLETED elsewhere)", planned({ status: "COMPLETED", workoutSessionId: WID }), { reason: "NOT_STARTED", status: "COMPLETED" }],
    ["no longer STARTED (PLANNED)", planned(), { reason: "NOT_STARTED", status: "PLANNED" }]
  ];
  for (const op of ["completeWorkout", "abandonWorkout"]) {
    for (const [label, plannedDoc, issue] of r1Cases) {
      it(`R1 ${op}: planned session ${label} → workout finished, planned session untouched`, async () => {
        if (plannedDoc) seedPlanned(plannedDoc);
        seedWorkout(workout());
        seedSet();
        const before = fake.server.get(plannedPath(PID));
        const result = await service[op](WID, NOW);
        await result.write;

        assert.equal(result.plannedSessionUpdated, false);
        assert.equal(result.plannedSessionIssue.plannedSessionId, PID);
        assert.equal(result.plannedSessionIssue.reason, issue.reason);
        if (issue.status) assert.equal(result.plannedSessionIssue.status, issue.status);
        if (issue.reason === "INVALID") assert.match(result.plannedSessionIssue.detail, /workoutSessionId/);
        assert.equal(writesTo(plannedPath(PID)).length, 0, "nothing is written to the planned session");
        assert.deepEqual(fake.server.get(plannedPath(PID)), before, "the planned session is byte-for-byte unchanged");
        assert.equal(fake.log.length, 1);
        assert.equal(fake.server.get(workoutPath(WID)).status, op === "completeWorkout" ? "COMPLETED" : "ABANDONED");
      });
    }
  }

  it("a failed planned-session read is a failure, not a fallback (offline, never cached)", async () => {
    seedPlanned(startedPlanned(), { cache: false });
    seedWorkout(workout());
    fake.goOffline();
    for (const op of ["completeWorkout", "abandonWorkout"]) {
      await assert.rejects(service[op](WID, NOW), error => error.code === "unavailable", op);
    }
    assert.equal(fake.log.length, 0);
  });

  it("genuine workout problems still reject and write nothing", async () => {
    await assert.rejects(service.completeWorkout(WID, NOW),
      error => error instanceof FitnessServiceError && error.code === ServiceErrorCode.NOT_FOUND);
    seedWorkout(completedWorkout());
    await assert.rejects(service.completeWorkout(WID, NOW), ValidationError, "already completed");
    await assert.rejects(service.abandonWorkout(WID, NOW), ValidationError, "completed cannot be abandoned");
    seedWorkout(workout());
    fake.seed(`${SETS}/broken_1_B`, { schemaVersion: 1, reps: "x" });
    await assert.rejects(service.completeWorkout(WID, NOW),
      error => error instanceof FitnessServiceError && error.code === ServiceErrorCode.INVALID_DOCUMENT);
    await assert.rejects(service.completeWorkout(WID, new Date(NaN)), ValidationError);
    assert.equal(fake.log.length, 0);
  });

  it("abandons in one batch without deleting the workout or its sets", async () => {
    seedPlanned(startedPlanned());
    seedWorkout(workout());
    seedSet();
    const result = await service.abandonWorkout(WID, NOW);
    await result.write;
    assert.equal(result.plannedSessionUpdated, true);
    assert.equal(fake.log.length, 2);
    assert.ok(fake.log.every(entry => entry.op === "update"), "no deletes");
    const workoutWrite = writesTo(workoutPath(WID))[0];
    assert.deepEqual(Object.keys(workoutWrite.data).sort(), ["abandonedAt", "status", "updatedAt"]);
    assert.equal(fake.server.get(plannedPath(PID)).status, "ABANDONED");
    assert.ok(fake.server.get(`${SETS}/occaaaaaaaa1_1_B`), "sets are kept");
    await assert.rejects(service.abandonWorkout(WID, NOW), ValidationError, "already abandoned");
  });
});
