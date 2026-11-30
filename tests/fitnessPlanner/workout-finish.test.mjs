// Workout completion and abandonment (Task 7C; design §7.2, §9.3, §15; R1).
// Runs in Node with module-harness.mjs. The fake service mirrors the real
// completeWorkout/abandonWorkout (engine transition and summary, R1 planned-
// session fallback, one "batch" reverted together on rejection) and does not
// emit: tests deliver snapshots themselves.
import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import {
  MODULE_DIR, setUp, mountModule, createFakeService, exercise, routine, plannedSession, workoutSession, workoutSet,
  settle, click, submit, isShown
} from "./module-harness.mjs";

const controller = await import(new URL("fitnessPlanner.js", MODULE_DIR));
const { FitnessServiceError, ServiceErrorCode } = await import(new URL("fitnessPlanner.service.js", MODULE_DIR));

const NOW = new Date(2026, 9, 14, 10, 0);
beforeEach(() => {
  mock.timers.reset();
  mock.timers.enable({ apis: ["Date"], now: NOW });
});
afterEach(() => mock.timers.reset());

/* ---------- Fixtures ---------- */

const PID = "2026-10-12_slotaaaaaaa1";
const WID = `p_${PID}`;
const BENCH = "occaaaaaaaa1";
const LUNGE = "occlunge0001";
const BENCH2 = "occbench0002";
const ROW = "occaddedrow1";

const benchItem = (overrides = {}) => ({ ...plannedSession().items[BENCH], ...overrides });
const items = () => ({
  [BENCH]: benchItem(),
  [LUNGE]: {
    occurrenceId: LUNGE, order: 1, exerciseId: "ex-lunge", exerciseName: "Lunge", trackingType: "REPS_ONLY",
    laterality: "UNILATERAL", source: "PRESCRIBED", targetSets: 2, repMin: 10, repMax: 10, targetWeight: null,
    restSeconds: null, notes: ""
  },
  [BENCH2]: benchItem({ occurrenceId: BENCH2, order: 2, targetSets: 2 }),
  [ROW]: {
    occurrenceId: ROW, order: 3, exerciseId: "ex-row", exerciseName: "Row", trackingType: "WEIGHT_AND_REPS",
    laterality: "BILATERAL", source: "ADDED", targetSets: null, repMin: null, repMax: null, targetWeight: null,
    restSeconds: null, notes: ""
  }
});
const lungeSet = (overrides = {}) => workoutSet({
  occurrenceId: LUNGE, exerciseId: "ex-lunge", trackingType: "REPS_ONLY", weight: null, weightUnit: null, side: "LEFT", ...overrides
});
const someSets = () => [
  workoutSet(), workoutSet({ setNumber: 2, reps: 9 }),
  lungeSet(), lungeSet({ setNumber: 2 }), lungeSet({ side: "RIGHT" }),
  workoutSet({ occurrenceId: ROW, exerciseId: "ex-row", weight: 40 })
];
const startedPlanned = () => plannedSession({ status: "STARTED", workoutSessionId: WID });

function service({ sets = someSets(), planned = [startedPlanned()], autoAck = false, ...options } = {}) {
  return createFakeService([exercise()], {
    routines: [routine()],
    planned,
    workouts: [workoutSession({ items: items() })],
    sets: { [WID]: sets },
    autoAck,
    ...options
  });
}

/* ---------- Helpers ---------- */

const q = (root, selector) => root.querySelector(selector);
const hook = (root, name) => q(root, `[data-fp-${name}]`);
const calls = (svc, op) => svc.workoutCalls.filter(call => call.op === op);
const summaryLines = root => hook(root, "finish-summary").querySelectorAll("li").map(li => li.textContent);
const warnings = (root, kind) => hook(root, "finish-warnings").querySelectorAll(`[data-fp-finish-warning="${kind}"]`).map(li => li.textContent);
const notice = root => hook(root, "workout-notice-text").textContent;

/** Opens the module with the workout resumed from the week view. */
async function open(svc) {
  setUp({ service: svc });
  const root = mountModule();
  await controller.init();
  await settle();
  click(q(root, `[data-fp-planned-id="${PID}"] [data-fp-action="resume-session"]`));
  await settle();
  return root;
}

async function press(node) {
  click(node);
  await settle();
}

async function quietly(fn) {
  const original = console.error;
  console.error = () => {};
  try { return await fn(); } finally { console.error = original; }
}

const firestoreError = code => Object.assign(new Error(code), { code });

const deepFreeze = value => {
  if (value && typeof value === "object" && !(value instanceof Date)) {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
};

/* ---------- Completion summary ---------- */

describe("finish: completion summary", () => {
  it("shows logged and unfinished sets per exercise: bilateral, unilateral by side, empty, and added", async () => {
    const svc = service();
    const root = await open(svc);
    await press(hook(root, "complete-open"));
    assert.equal(isShown(hook(root, "finish-panel")), true);
    assert.equal(hook(root, "finish-title").textContent, "Complete \"Upper body A\" workout?");
    assert.deepEqual(summaryLines(root), [
      "Bench press: 2 of 3 sets logged · 1 unfinished",
      "Lunge: left 2 of 2, right 1 of 2 sets logged · 1 unfinished",
      "Bench press: no sets logged · 2 unfinished",
      "Row (added): 1 set logged"
    ]);
    assert.ok(q(hook(root, "finish-summary"), `[data-fp-summary-occurrence="${ROW}"]`).classList.contains("fp-finish-added"));
    assert.equal(hook(root, "finish-overall").textContent, "6 sets logged. 4 sets of the prescription are unfinished.");
    assert.deepEqual(warnings(root, "blocking"), []);
    assert.equal(hook(root, "finish-confirm").disabled, false);
    assert.equal(hook(root, "finish-confirm").textContent, "Complete workout");
    assert.equal(calls(svc, "complete").length, 0, "nothing happens before confirmation");
  });

  it("all prescribed sets done", async () => {
    const sets = [1, 2, 3].map(setNumber => workoutSet({ setNumber }));
    const svc = service({ sets, workouts: [workoutSession({ items: { [BENCH]: benchItem() } })] });
    const root = await open(svc);
    await press(hook(root, "complete-open"));
    assert.deepEqual(summaryLines(root), ["Bench press: 3 of 3 sets logged · complete"]);
    assert.equal(hook(root, "finish-overall").textContent, "3 sets logged. All prescribed sets are done.");
  });

  it("zero logged sets: a warning, but completion stays allowed", async () => {
    const root = await open(service({ sets: [] }));
    await press(hook(root, "complete-open"));
    assert.deepEqual(warnings(root, "warning"), ["No sets have been logged. Completing records a workout with no sets."]);
    assert.equal(hook(root, "finish-confirm").disabled, false);
  });

  it("sets pending sync are included with an explicit warning; cache-only data is flagged", async () => {
    const svc = service();
    const root = await open(svc);
    svc.emitSets(WID, { pendingIds: new Set([`${BENCH}_2_B`]), fromCache: true });
    await settle();
    await press(hook(root, "complete-open"));
    const [pending, cache] = warnings(root, "warning");
    assert.match(pending, /^1 set is saved on this device but not yet on the server\. They are included/);
    assert.match(pending, /Until then they exist only on this device\.$/);
    assert.match(cache, /^This view shows data saved on this device\./);
    assert.equal(hook(root, "finish-confirm").disabled, false);
  });

  it("blocks while a set is saving, and after a failed set write until it is retried or discarded", async () => {
    const svc = service({ sets: [] });
    const root = await open(svc);
    const form = q(root, `[data-fp-entry="${BENCH}:B"]`);
    q(form, "[data-fp-entry-field=\"reps\"]").value = "10";
    q(form, "[data-fp-entry-field=\"weight\"]").value = "60";
    submit(form);
    await settle();
    await press(hook(root, "complete-open"));
    assert.deepEqual(warnings(root, "blocking"), ["A set change is still saving. Wait until it shows as saved."]);
    assert.equal(hook(root, "finish-confirm").disabled, true);
    await press(hook(root, "finish-confirm"));
    assert.equal(calls(svc, "complete").length, 0, "a click on the disabled button does nothing");

    await quietly(async () => { svc.workoutWrites[0].reject(firestoreError("permission-denied")); await settle(); });
    assert.match(warnings(root, "blocking")[0], /^A set change failed\. Retry or discard it first/);
    click(q(root, "[data-fp-action=\"discard-set\"]"));
    await settle();
    assert.deepEqual(warnings(root, "blocking"), []);
    assert.equal(hook(root, "finish-confirm").disabled, false);
  });

  it("blocks when set records cannot be read; abandoning stays possible", async () => {
    const svc = service();
    const root = await open(svc);
    svc.emitSets(WID, { invalid: [{ id: "broken_1_B", invalid: true, reason: "reps: bad" }] });
    await settle();
    await press(hook(root, "complete-open"));
    assert.match(warnings(root, "blocking")[0], /could not be read or do not match this workout/);
    assert.equal(hook(root, "finish-confirm").disabled, true);
    await press(hook(root, "finish-cancel"));
    await press(hook(root, "abandon-open"));
    assert.equal(hook(root, "finish-confirm").disabled, false);
  });

  it("warns about values typed but not logged and about an unsaved correction", async () => {
    const root = await open(service());
    const reps = q(root, `[data-fp-entry="${BENCH2}:B"] [data-fp-entry-field="reps"]`);
    reps.value = "8";
    reps.dispatchEvent({ type: "input" });
    click(q(root, `[data-fp-set-id="${BENCH}_1_B"] [data-fp-action="edit-set"]`));
    await settle();
    await press(hook(root, "complete-open"));
    const texts = warnings(root, "warning");
    assert.ok(texts.includes("Values typed but not logged are not included. Log them first if you did those sets."));
    assert.ok(texts.includes("The correction you are editing is not saved and is not included."));
    assert.ok(q(root, "[data-fp-edit-form]"), "the open editor is not discarded");
    assert.equal(hook(root, "finish-confirm").disabled, false);
  });

  it("buildCompletionSummary uses the engine counts and does not mutate its inputs", () => {
    const session = deepFreeze(workoutSession({ items: items() }));
    const sets = deepFreeze(someSets());
    const summary = controller.buildCompletionSummary(session, sets);
    assert.equal(summary.error, null);
    assert.equal(summary.loggedSets, 6);
    assert.equal(summary.unfinishedSets, 4);
    const byOccurrence = Object.fromEntries(summary.entries.map(entry => [entry.item.occurrenceId, entry.counts]));
    assert.deepEqual(byOccurrence[LUNGE].bySide, { LEFT: { logged: 2, unfinished: 0 }, RIGHT: { logged: 1, unfinished: 1 } });
    assert.equal(byOccurrence[ROW], null, "ADDED items are never unfinished");
    assert.deepEqual(byOccurrence[BENCH2], { logged: 0, unfinished: 2, bySide: null });
  });

  it("buildCompletionSummary reports sets that do not match their item instead of throwing", () => {
    const session = workoutSession({ items: items() });
    const summary = controller.buildCompletionSummary(session, [workoutSet({ side: "LEFT" })]);
    assert.match(summary.error, /side/);
  });
});

/* ---------- Completion lifecycle ---------- */

describe("finish: completing", () => {
  it("completes once, keeps the view open and frozen meanwhile, then shows the result and reloads the week", async () => {
    const svc = service();
    const root = await open(svc);
    await press(hook(root, "complete-open"));
    svc.workoutHold.finish = true;
    click(hook(root, "finish-confirm"));
    await settle();
    assert.equal(hook(root, "finish-confirm").textContent, "Completing…");
    assert.equal(hook(root, "finish-confirm").disabled, true);
    assert.equal(hook(root, "finish-cancel").disabled, true);
    assert.equal(hook(root, "live-close").disabled, true);
    assert.equal(root.querySelectorAll("[data-fp-set-form]").length, 0, "no set entry while completing");
    click(hook(root, "finish-confirm"));
    click(q(root, "[data-fp-action=\"close-workout\"]"));
    await settle();
    assert.equal(isShown(hook(root, "live")), true, "the workout stays visible");
    assert.equal(notice(root), "", "no success before the service has completed it");

    svc.workoutHeld.finish.splice(0).forEach(d => d.resolve());
    await settle();
    assert.equal(calls(svc, "complete").length, 1);
    assert.ok(calls(svc, "complete")[0].now instanceof Date);
    assert.equal(isShown(hook(root, "finish-panel")), false);
    assert.equal(notice(root), "\"Upper body A\" workout completed. Saved on this device, syncing…");
    assert.equal(isShown(hook(root, "live-outcome")), false, "planned session updated normally");
    assert.equal(svc.workoutStore.get(WID).status, "COMPLETED");
    assert.equal(svc.plannedStore.get(PID).status, "COMPLETED");

    svc.emitWorkout(WID);
    await settle();
    assert.match(hook(root, "live-state").textContent, /^This workout is completed\./);
    assert.equal(isShown(hook(root, "live-finish")), false, "no finish or abandon once completed");
    assert.equal(root.querySelectorAll("[data-fp-set-form]").length, 0);

    svc.workoutWrites[0].resolve();
    await settle();
    assert.equal(notice(root), "\"Upper body A\" workout completed.");
    await press(q(root, "[data-fp-action=\"close-workout\"]"));
    assert.equal(q(root, `[data-fp-planned-id="${PID}"] [data-fp-badge="status"]`).textContent, "Completed");
  });

  it("a refused completion shows the error, changes nothing, and can be retried", async () => {
    const svc = service();
    const root = await open(svc);
    await press(hook(root, "complete-open"));
    svc.workoutFail.finish = firestoreError("unavailable");
    await quietly(() => press(hook(root, "finish-confirm")));
    assert.equal(hook(root, "finish-error").textContent,
      "\"Upper body A\" workout was not completed. You appear to be offline, and this data is not available on this device yet. Nothing was changed.");
    assert.equal(isShown(hook(root, "finish-panel")), true);
    assert.equal(hook(root, "finish-confirm").disabled, false);
    assert.equal(notice(root), "");
    assert.equal(svc.workoutStore.get(WID).status, "ACTIVE");

    svc.workoutFail.finish = null;
    await press(hook(root, "finish-confirm"));
    assert.equal(calls(svc, "complete").length, 2);
    assert.equal(svc.workoutStore.get(WID).status, "COMPLETED");
  });

  it("a workout finished elsewhere is reported as no longer in progress", async () => {
    const svc = service();
    const root = await open(svc);
    await press(hook(root, "complete-open"));
    svc.workoutStore.set(WID, { ...svc.workoutStore.get(WID), status: "ABANDONED", abandonedAt: NOW });
    await press(hook(root, "finish-confirm"));
    assert.match(hook(root, "finish-error").textContent, /was not completed\. The workout is no longer in progress\. Nothing was changed\.$/);
  });

  it("a rejected completion batch is reported, reverted, and can be completed again", async () => {
    const svc = service();
    const root = await open(svc);
    await press(hook(root, "complete-open"));
    await press(hook(root, "finish-confirm"));
    await quietly(async () => { svc.workoutWrites[0].reject(firestoreError("permission-denied")); await settle(); });
    assert.equal(notice(root),
      "\"Upper body A\" workout was not completed. Permission denied. Try signing in again. It is still in progress; you can try again.");
    assert.equal(hook(root, "workout-notice").classList.contains("fp-notice-error"), true);
    assert.equal(svc.workoutStore.get(WID).status, "ACTIVE");
    assert.equal(svc.plannedStore.get(PID).status, "STARTED");
    svc.emitWorkout(WID);
    await settle();
    assert.equal(isShown(hook(root, "live-finish")), true);
    await press(hook(root, "complete-open"));
    assert.equal(isShown(hook(root, "finish-panel")), true);
  });

  it("a genuine workout failure is not mistaken for the planned-session fallback", async () => {
    const svc = service();
    const root = await open(svc);
    await press(hook(root, "complete-open"));
    svc.workoutFail.finish = new FitnessServiceError(ServiceErrorCode.INVALID_DOCUMENT, "sets");
    await quietly(() => press(hook(root, "finish-confirm")));
    assert.match(hook(root, "finish-error").textContent, /was not completed\. The stored workout data could not be read\./);
    assert.equal(isShown(hook(root, "live-outcome")), false);
    assert.equal(svc.workoutStore.get(WID).status, "ACTIVE");
  });
});

/* ---------- R1: planned-session fallback ---------- */

describe("finish: planned session not updated (R1)", () => {
  const cases = [
    ["missing", { planned: [] }, "its planned session no longer exists"],
    ["invalid", { planned: [], invalidPlanned: [{ id: PID, invalid: true, reason: "status: Invalid." }] }, "its planned session could not be read"],
    ["no longer STARTED", { planned: [plannedSession({ status: "COMPLETED", workoutSessionId: WID })] }, "its planned session is now completed"]
  ];
  for (const kind of ["complete", "abandon"]) {
    for (const [label, options, why] of cases) {
      it(`${kind}: planned session ${label} → the workout is ${kind}d and the planned session is left as is`, async () => {
        // The linked session may be missing, so the workout is resumed from another STARTED row that points to it.
        const svc = service(options);
        svc.plannedStore.set("resume-row", { ...startedPlanned(), id: "resume-row", origin: "MANUAL", templateSlotId: null, weekStart: null });
        const before = structuredClone(svc.plannedStore.get(PID) ?? null);
        setUp({ service: svc });
        const root = mountModule();
        await controller.init();
        await settle();
        await press(q(root, "[data-fp-planned-id=\"resume-row\"] [data-fp-action=\"resume-session\"]"));
        assert.equal(hook(root, "live-title").textContent, "\"Upper body A\" workout");

        await press(hook(root, `${kind}-open`));
        await press(hook(root, "finish-confirm"));
        const done = kind === "complete" ? "completed" : "abandoned";
        assert.equal(svc.workoutStore.get(WID).status, kind === "complete" ? "COMPLETED" : "ABANDONED");
        assert.deepEqual(svc.plannedStore.get(PID) ?? null, before, "the linked planned session is not written or repaired");
        assert.equal(isShown(hook(root, "live-outcome")), true);
        assert.equal(hook(root, "live-outcome").getAttribute("role"), "alert");
        assert.equal(hook(root, "live-outcome").textContent,
          `The workout was ${done}, but ${why}, so the planned session was not updated. It was left unchanged.`);
        assert.equal(notice(root), `"Upper body A" workout ${done}. Saved on this device, syncing…`);
      });
    }
  }

  it("plannedOutcomeText is null when the planned session was updated or there is none", () => {
    assert.equal(controller.plannedOutcomeText("complete", { plannedSessionUpdated: true }), null);
    assert.equal(controller.plannedOutcomeText("complete", { plannedSessionUpdated: null }), null);
    assert.equal(controller.plannedOutcomeText("abandon", { plannedSessionUpdated: false, plannedSessionIssue: { reason: "NOT_STARTED", status: "SKIPPED" } }),
      "The workout was abandoned, but its planned session is now skipped, so the planned session was not updated. It was left unchanged.");
  });
});

/* ---------- Abandonment ---------- */

describe("finish: abandoning", () => {
  it("requires an explicit confirmation that names the workout; Keep workout changes nothing", async () => {
    const svc = service();
    const root = await open(svc);
    await press(hook(root, "abandon-open"));
    assert.equal(hook(root, "finish-title").textContent, "Abandon \"Upper body A\" workout, started Mon 12 Oct?");
    assert.match(hook(root, "finish-text").textContent, /^Abandoning ends this workout without completing it\. Its 6 logged sets are kept/);
    assert.match(hook(root, "finish-text").textContent, /planned session is marked Abandoned and cannot be restarted/);
    assert.equal(hook(root, "finish-confirm").textContent, "Abandon workout");
    assert.equal(calls(svc, "abandon").length, 0);
    await press(hook(root, "finish-cancel"));
    assert.equal(isShown(hook(root, "finish-panel")), false);
    assert.equal(calls(svc, "abandon").length, 0);
    assert.equal(svc.workoutStore.get(WID).status, "ACTIVE");
  });

  it("abandons once, keeps every set, and reloads the week", async () => {
    const svc = service();
    const root = await open(svc);
    await press(hook(root, "abandon-open"));
    svc.workoutHold.finish = true;
    click(hook(root, "finish-confirm"));
    click(hook(root, "finish-confirm"));
    await settle();
    assert.equal(hook(root, "finish-confirm").textContent, "Abandoning…");
    svc.workoutHeld.finish.splice(0).forEach(d => d.resolve());
    await settle();
    assert.equal(calls(svc, "abandon").length, 1);
    assert.equal(svc.workoutStore.get(WID).status, "ABANDONED");
    assert.equal(svc.plannedStore.get(PID).status, "ABANDONED");
    assert.equal(svc.setStore.get(WID).length, 6, "sets are kept");
    assert.equal(calls(svc, "deleteSet").length, 0);
    assert.equal(notice(root), "\"Upper body A\" workout abandoned. Saved on this device, syncing…");

    svc.emitWorkout(WID);
    await settle();
    assert.equal(isShown(hook(root, "live-finish")), false);
    svc.workoutWrites[0].resolve();
    await settle();
    await press(q(root, "[data-fp-action=\"close-workout\"]"));
    assert.equal(q(root, `[data-fp-planned-id="${PID}"] [data-fp-badge="status"]`).textContent, "Abandoned");
  });

  it("a refused abandonment changes nothing and can be retried; a rejected one is reported", async () => {
    const svc = service();
    const root = await open(svc);
    await press(hook(root, "abandon-open"));
    svc.workoutFail.finish = firestoreError("permission-denied");
    await quietly(() => press(hook(root, "finish-confirm")));
    assert.match(hook(root, "finish-error").textContent, /was not abandoned\. Permission denied\. Try signing in again\. Nothing was changed\.$/);
    assert.equal(svc.workoutStore.get(WID).status, "ACTIVE");

    svc.workoutFail.finish = null;
    await press(hook(root, "finish-confirm"));
    await quietly(async () => { svc.workoutWrites[0].reject(firestoreError("permission-denied")); await settle(); });
    assert.match(notice(root), /was not abandoned\. Permission denied\. Try signing in again\. It is still in progress/);
    assert.equal(svc.workoutStore.get(WID).status, "ACTIVE");
    assert.equal(svc.plannedStore.get(PID).status, "STARTED");
  });
});

/* ---------- Finished workouts are read-only ---------- */

describe("finish: terminal workouts", () => {
  for (const status of ["COMPLETED", "ABANDONED"]) {
    it(`a ${status} workout offers no finish or abandon, and the actions are ignored`, async () => {
      const svc = service();
      const root = await open(svc);
      const terminal = status === "COMPLETED"
        ? { status, completedAt: NOW, completedExerciseIds: [], performanceSummary: {} }
        : { status, abandonedAt: NOW };
      svc.emitWorkout(WID, { session: { ...svc.workoutStore.get(WID), ...terminal } });
      await settle();
      assert.equal(isShown(hook(root, "live-finish")), false);
      await press(hook(root, "complete-open"));
      await press(hook(root, "abandon-open"));
      assert.equal(isShown(hook(root, "finish-panel")), false);
      assert.equal(calls(svc, "complete").length + calls(svc, "abandon").length, 0);
    });
  }

  it("a confirmation left open hides when the workout is finished elsewhere", async () => {
    const svc = service();
    const root = await open(svc);
    await press(hook(root, "complete-open"));
    svc.emitWorkout(WID, { session: { ...svc.workoutStore.get(WID), status: "ABANDONED", abandonedAt: NOW } });
    await settle();
    assert.equal(isShown(hook(root, "finish-panel")), false);
    await press(hook(root, "finish-confirm"));
    assert.equal(calls(svc, "complete").length, 0);
  });
});
