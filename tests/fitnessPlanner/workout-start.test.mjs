// Workout start, resume, the ACTIVE-workout guard, and the read-only live view
// (Task 7A; design §6.7, §7, §9.2–§9.4, §15; R2; Task 8 boundary). Runs in Node
// with module-harness.mjs (fake service validated by the real engine, minimal
// DOM). "Today" is fixed with node:test's Date mock.
import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import {
  MODULE_DIR, setUp, mountModule, navigateAway, createFakeService, exercise, routine, routineItem,
  plannedSession, workoutSession, workoutSet, settle, click, submit, isShown
} from "./module-harness.mjs";
import { ValidationError } from "../../public/modules/fitnessPlanner/fitnessPlanner.engine.js";

const controller = await import(new URL("fitnessPlanner.js", MODULE_DIR));
// Loaded after the harness hooks, so its Firestore import is stubbed.
const { FitnessServiceError, ServiceErrorCode } = await import(new URL("fitnessPlanner.service.js", MODULE_DIR));

beforeEach(() => {
  mock.timers.reset();
  mock.timers.enable({ apis: ["Date"], now: new Date(2026, 9, 14, 10, 0) }); // Wed; week of Mon 12 Oct
});
afterEach(() => mock.timers.reset());

/* ---------- Helpers ---------- */

const q = (root, selector) => root.querySelector(selector);
const hook = (root, name) => q(root, `[data-fp-${name}]`);
const action = (root, name) => q(root, `[data-fp-action="${name}"]`);
const sessionRow = (root, id) => q(hook(root, "week-days"), `[data-fp-planned-id="${id}"]`);
const sessionAction = (root, id, name) => q(sessionRow(root, id), `[data-fp-action="${name}"]`);
const weekNotice = root => hook(root, "week-notice-text").textContent;
const workoutNotice = root => hook(root, "workout-notice-text").textContent;
const liveItems = root => hook(root, "live-items").querySelectorAll("[data-fp-occurrence-id]");
const calls = (svc, op) => svc.workoutCalls.filter(call => call.op === op);
const liveActions = root => hook(root, "live").querySelectorAll("[data-fp-action]").map(b => b.dataset.fpAction);

async function open(svc) {
  setUp({ service: svc });
  const root = mountModule();
  await controller.init();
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

const squat = () => exercise({ id: "ex-squat", name: "Split squat", trackingType: "REPS_ONLY", laterality: "UNILATERAL", equipment: [] });
const legs = () => routine({
  id: "rt-legs", name: "Legs",
  items: [routineItem({ occurrenceId: "occlegs00001", exerciseId: "ex-squat", targetWeight: null, notes: "" })]
});
const oldSplit = () => routine({ id: "rt-old", name: "Old split", isArchived: true, items: [] });

const MON = "2026-10-12";
const PID = `${MON}_slotaaaaaaa1`;
const WID = `p_${PID}`;

function service(options = {}) {
  return createFakeService([exercise(), squat()], { routines: [routine(), legs(), oldSplit()], ...options });
}

const startedPlanned = () => plannedSession({ status: "STARTED", workoutSessionId: WID });
const activeUnplanned = (overrides = {}) => workoutSession({
  id: "unplanned-a", plannedSessionId: null, origin: "UNPLANNED", routineId: null, routineName: null, items: {},
  localDate: "2026-10-13", startedAt: new Date(2026, 9, 13, 18, 0), ...overrides
});

async function openUnplannedForm(root) {
  await press(action(root, "open-unplanned"));
}

/* ---------- Planned start and resume ---------- */

describe("workout: planned start", () => {
  it("Start creates the workout, opens the live view, hides the plan, and reloads the week", async () => {
    const svc = service({ planned: [plannedSession()] });
    const root = await open(svc);
    assert.equal(isShown(hook(root, "live")), false);

    await press(sessionAction(root, PID, "start-session"));

    const [call] = calls(svc, "startPlanned");
    assert.equal(call.id, PID);
    assert.ok(call.now instanceof Date);
    assert.equal(svc.plannedStore.get(PID).status, "STARTED");
    assert.equal(isShown(hook(root, "live")), true);
    assert.equal(isShown(hook(root, "planning")), false, "the plan is hidden while the workout is open");
    assert.equal(isShown(hook(root, "workout-start")), false);
    assert.equal(hook(root, "live-title").textContent, "\"Upper body A\" workout");
    assert.equal(hook(root, "live-meta").textContent, "In progress · Planned · Started Wed 14 Oct");
    assert.equal(workoutNotice(root), "\"Upper body A\" on Mon 12 Oct started.");
    assert.equal(isShown(hook(root, "live-warning")), false);

    const [item] = liveItems(root);
    assert.equal(q(item, ".fp-live-item-name").textContent, "Bench press");
    assert.equal(q(item, "[data-fp-targets]").textContent, "Target: 3 × 8–12 · 60 kg · rest 90 s");
    assert.equal(q(item, "[data-fp-set-count]").textContent, "No sets logged");

    // The week was reloaded; closing the view shows the session as STARTED with Resume.
    await press(action(root, "close-workout"));
    assert.equal(isShown(hook(root, "planning")), true);
    assert.ok(sessionAction(root, PID, "resume-session"));
    assert.equal(sessionAction(root, PID, "start-session"), null);
  });

  it("Resume on a STARTED session opens its workout without writing", async () => {
    const svc = service({ planned: [startedPlanned()], workouts: [workoutSession()] });
    const root = await open(svc);
    assert.equal(sessionAction(root, PID, "move-session"), null, "STARTED has no planning actions");

    await press(sessionAction(root, PID, "resume-session"));
    assert.equal(calls(svc, "startPlanned").length, 1);
    assert.equal(svc.workoutWrites.length, 0);
    assert.equal(isShown(hook(root, "live")), true);
    assert.equal(hook(root, "live-title").textContent, "\"Upper body A\" workout");
    assert.equal(isShown(hook(root, "workout-notice")), false);
  });

  it("Start on a session already started elsewhere resumes it and says so", async () => {
    const svc = service({ planned: [plannedSession()], workouts: [workoutSession()] });
    const root = await open(svc);
    await press(sessionAction(root, PID, "start-session"));
    assert.equal(svc.workoutWrites.length, 0);
    assert.equal(workoutNotice(root), "\"Upper body A\" on Mon 12 Oct had already been started. It has been resumed.");
    assert.equal(isShown(hook(root, "live-warning")), false);
  });

  it("a second click while a start is in flight is ignored, and other session actions are disabled", async () => {
    const svc = service({ planned: [plannedSession(), plannedSession({ id: "other-manual", origin: "MANUAL", templateSlotId: null, weekStart: null, localDate: "2026-10-13" })] });
    const root = await open(svc);
    svc.workoutHold.start = true;
    click(sessionAction(root, PID, "start-session"));
    await settle();
    assert.equal(sessionAction(root, PID, "start-session").disabled, true);
    assert.equal(sessionAction(root, "other-manual", "start-session").disabled, true);
    assert.equal(sessionAction(root, "other-manual", "move-session").disabled, true);

    click(sessionAction(root, PID, "start-session"));
    click(sessionAction(root, "other-manual", "start-session"));
    await settle();
    assert.equal(calls(svc, "startPlanned").length, 1);

    svc.workoutHeld.start.splice(0).forEach(d => d.resolve());
    await settle();
    assert.equal(calls(svc, "startPlanned").length, 1);
    assert.equal(svc.workoutWrites.length, 1);
    assert.equal(isShown(hook(root, "live")), true);
  });

  for (const status of ["SKIPPED", "CANCELLED"]) {
    it(`refuses a session that became ${status} elsewhere, reloads the week, and opens nothing`, async () => {
      const svc = service({ planned: [plannedSession()] });
      const root = await open(svc);
      svc.plannedStore.set(PID, { ...svc.plannedStore.get(PID), status });

      await press(sessionAction(root, PID, "start-session"));
      assert.equal(weekNotice(root), "\"Upper body A\" on Mon 12 Oct can no longer be started. Its status has changed; the week has been reloaded.");
      assert.equal(isShown(hook(root, "live")), false);
      assert.equal(svc.workoutWrites.length, 0);
      assert.equal(sessionAction(root, PID, "start-session"), null, "the reloaded row has no Start");
    });
  }

  it("refuses to resume a session completed elsewhere", async () => {
    const svc = service({ planned: [startedPlanned()], workouts: [workoutSession()] });
    const root = await open(svc);
    svc.plannedStore.set(PID, { ...svc.plannedStore.get(PID), status: "COMPLETED" });
    await press(sessionAction(root, PID, "resume-session"));
    assert.match(weekNotice(root), /can no longer be resumed/);
    assert.equal(isShown(hook(root, "live")), false);
  });

  it("reports missing, unreadable, and offline-unavailable sessions without opening anything", async () => {
    const cases = [
      [new FitnessServiceError(ServiceErrorCode.NOT_FOUND, "x"), "The planned session no longer exists."],
      [new FitnessServiceError(ServiceErrorCode.INVALID_DOCUMENT, "x"), "The stored planned session could not be read."],
      [firestoreError("unavailable"), "You appear to be offline, and this data is not available on this device yet."]
    ];
    for (const [error, message] of cases) {
      const svc = service({ planned: [plannedSession()] });
      const root = await open(svc);
      svc.workoutFail.start = error;
      await quietly(() => press(sessionAction(root, PID, "start-session")));
      assert.equal(weekNotice(root), `"Upper body A" on Mon 12 Oct could not be started. ${message}`);
      assert.equal(isShown(hook(root, "live")), false);
      assert.equal(sessionAction(root, PID, "start-session").disabled, false, "buttons are enabled again");
    }
  });

  it("R2: warns when a new start could not be confirmed with the server", async () => {
    const svc = service({ planned: [plannedSession()] });
    svc.serverConfirmed = false;
    const root = await open(svc);
    await press(sessionAction(root, PID, "start-session"));
    assert.equal(isShown(hook(root, "live-warning")), true);
    assert.equal(hook(root, "live-warning").textContent, controller.UNCONFIRMED_START_WARNING);
    assert.match(controller.UNCONFIRMED_START_WARNING, /may be overwritten/);
  });

  it("R2: no warning when resuming, even without server confirmation (nothing is written)", async () => {
    const svc = service({ planned: [startedPlanned()], workouts: [workoutSession()] });
    svc.serverConfirmed = false;
    const root = await open(svc);
    await press(sessionAction(root, PID, "resume-session"));
    assert.equal(isShown(hook(root, "live-warning")), false);
  });

  it("a start whose write is rejected is reported, reverted, and the week reloaded", async () => {
    const svc = service({ planned: [plannedSession()], autoAck: false });
    const root = await open(svc);
    await press(sessionAction(root, PID, "start-session"));
    assert.equal(workoutNotice(root), "\"Upper body A\" on Mon 12 Oct started. Saved on this device, syncing…");

    await quietly(async () => {
      svc.workoutWrites[0].reject(firestoreError("permission-denied"));
      await settle();
    });
    assert.equal(workoutNotice(root), "\"Upper body A\" on Mon 12 Oct was not started. Permission denied. Try signing in again.");
    assert.equal(hook(root, "workout-notice").classList.contains("fp-notice-error"), true);
    assert.equal(svc.plannedStore.get(PID).status, "PLANNED");
    svc.emitWorkout(WID);
    await settle();
    assert.equal(hook(root, "live-problem-text").textContent.startsWith("This workout does not exist"), true);
    await press(action(root, "close-workout"));
    assert.ok(sessionAction(root, PID, "start-session"), "the reloaded week shows it PLANNED again");
  });

  it("terminal sessions have no Start or Resume", async () => {
    const svc = service({
      planned: ["COMPLETED", "ABANDONED"].map((status, i) => plannedSession({
        id: `term${i}`, origin: "MANUAL", templateSlotId: null, weekStart: null, status, workoutSessionId: `p_term${i}`
      }))
    });
    const root = await open(svc);
    for (const id of ["term0", "term1"]) {
      assert.deepEqual(sessionRow(root, id).querySelectorAll("[data-fp-action]"), [], id);
    }
  });
});

/* ---------- Unplanned start and the ACTIVE guard ---------- */

describe("workout: unplanned start", () => {
  it("offers an empty workout and active routines only", async () => {
    const svc = service();
    const root = await open(svc);
    await openUnplannedForm(root);
    assert.equal(isShown(hook(root, "unplanned-form")), true);
    assert.equal(isShown(hook(root, "workout-start")), false);
    const options = hook(root, "unplanned-routine").querySelectorAll("option").map(o => [o.value, o.textContent]);
    assert.deepEqual(options, [["", "Empty workout"], ["rt-legs", "Legs"], ["rt-upper", "Upper body A"]]);
    assert.equal(hook(root, "unplanned-submit").disabled, false);
    assert.deepEqual(calls(svc, "listActive").length, 1);
  });

  it("starts from a routine snapshot and opens it; no planned session is created", async () => {
    const svc = service();
    const root = await open(svc);
    await openUnplannedForm(root);
    hook(root, "unplanned-routine").value = "rt-legs";
    submit(hook(root, "unplanned-form"));
    await settle();

    const [call] = calls(svc, "startUnplanned");
    assert.equal(call.routineId, "rt-legs");
    assert.ok(call.now instanceof Date);
    assert.equal(calls(svc, "listActive").length, 2, "the guard is re-checked on submit");
    assert.equal(svc.plannedCalls.filter(c => c.op === "create").length, 0);
    assert.equal(isShown(hook(root, "unplanned-form")), false);
    assert.equal(isShown(hook(root, "live")), true);
    assert.equal(hook(root, "live-title").textContent, "\"Legs\" workout");
    assert.equal(hook(root, "live-meta").textContent, "In progress · Unplanned · Started Wed 14 Oct");
    assert.equal(workoutNotice(root), "Unplanned \"Legs\" workout started.");
    const [item] = liveItems(root);
    assert.equal(q(item, ".fp-live-item-name").textContent, "Split squat");
    assert.match(item.textContent, /Reps only · each side/);
    assert.equal(q(item, "[data-fp-targets]").textContent, "Target: 3 × 8–12 · rest 90 s");
  });

  it("starts an empty workout", async () => {
    const svc = service();
    const root = await open(svc);
    await openUnplannedForm(root);
    submit(hook(root, "unplanned-form"));
    await settle();
    assert.equal(calls(svc, "startUnplanned")[0].routineId, null);
    assert.equal(svc.routineCalls.filter(c => c.op === "get").length, 0, "no routine read for an empty workout");
    assert.equal(hook(root, "live-title").textContent, "Unplanned workout");
    assert.equal(isShown(hook(root, "live-empty")), true);
    assert.equal(workoutNotice(root), "Empty unplanned workout started.");
  });

  it("refuses a routine archived since the form opened, and does not start", async () => {
    const svc = service();
    const root = await open(svc);
    await openUnplannedForm(root);
    hook(root, "unplanned-routine").value = "rt-upper";
    svc.routineStore.set("rt-upper", { ...svc.routineStore.get("rt-upper"), isArchived: true });
    submit(hook(root, "unplanned-form"));
    await settle();
    assert.equal(calls(svc, "startUnplanned").length, 0);
    assert.equal(hook(root, "unplanned-error").textContent,
      "The workout was not started. The routine \"Upper body A\" is archived, so it cannot be used.");
    assert.equal(isShown(hook(root, "unplanned-form")), true);
    assert.equal(hook(root, "unplanned-submit").disabled, false);
  });

  it("refuses an archived routine chosen locally, without reads", async () => {
    const svc = service();
    const root = await open(svc);
    await openUnplannedForm(root);
    const select = hook(root, "unplanned-routine");
    const option = select.querySelectorAll("option")[1];
    option.value = "rt-old"; // tampered option
    select.value = "rt-old";
    const before = calls(svc, "listActive").length;
    submit(hook(root, "unplanned-form"));
    await settle();
    assert.equal(hook(root, "unplanned-error").textContent, "Choose an active routine or an empty workout.");
    assert.equal(calls(svc, "listActive").length, before);
    assert.equal(calls(svc, "startUnplanned").length, 0);
  });

  it("a failed start is reported once and never retried", async () => {
    const svc = service();
    const root = await open(svc);
    await openUnplannedForm(root);
    svc.workoutFail.unplanned = firestoreError("resource-exhausted");
    await quietly(async () => { submit(hook(root, "unplanned-form")); await settle(); });
    assert.equal(calls(svc, "startUnplanned").length, 1);
    assert.equal(hook(root, "unplanned-error").textContent, "The workout was not started. Too many requests. Try again shortly.");
    assert.equal(isShown(hook(root, "live")), false);
  });

  it("double submission starts one workout; Back is disabled meanwhile", async () => {
    const svc = service();
    const root = await open(svc);
    await openUnplannedForm(root);
    svc.workoutHold.unplanned = true;
    submit(hook(root, "unplanned-form"));
    await settle();
    submit(hook(root, "unplanned-form"));
    await settle();
    assert.equal(hook(root, "unplanned-submit").disabled, true);
    assert.equal(hook(root, "unplanned-back").disabled, true);
    click(action(root, "close-unplanned"));
    assert.equal(isShown(hook(root, "unplanned-form")), true, "cannot close while starting");
    svc.workoutHeld.unplanned.splice(0).forEach(d => d.resolve());
    await settle();
    assert.equal(calls(svc, "startUnplanned").length, 1);
    assert.equal(svc.workoutStore.size, 1);
  });

  it("a rejected start write is reported", async () => {
    const svc = service({ autoAck: false });
    const root = await open(svc);
    await openUnplannedForm(root);
    submit(hook(root, "unplanned-form"));
    await settle();
    assert.equal(workoutNotice(root), "Empty unplanned workout started. Saved on this device, syncing…");
    await quietly(async () => { svc.workoutWrites[0].reject(firestoreError("permission-denied")); await settle(); });
    assert.equal(workoutNotice(root), "Empty unplanned workout was not started. Permission denied. Try signing in again.");
  });

  it("only an empty workout can be started when routines fail to load", async () => {
    const svc = service();
    const root = await open(svc);
    svc.routineFail.list = firestoreError("unavailable");
    await quietly(() => openUnplannedForm(root));
    assert.match(hook(root, "unplanned-error").textContent, /only an empty workout can be started/);
  });
});

describe("workout: ACTIVE guard (§9.3 step 1)", () => {
  it("names the workout in progress, disables Start, and Open opens it", async () => {
    const svc = service({ workouts: [activeUnplanned()] });
    const root = await open(svc);
    await openUnplannedForm(root);

    assert.equal(isShown(hook(root, "unplanned-blocking")), true);
    const [row] = hook(root, "unplanned-blocking-list").querySelectorAll("[data-fp-workout-id]");
    assert.equal(row.dataset.fpWorkoutId, "unplanned-a");
    assert.equal(q(row, "span").textContent, "Unplanned workout, started Tue 13 Oct");
    assert.equal(hook(root, "unplanned-submit").disabled, true);

    await press(q(row, "[data-fp-action=\"open-workout\"]"));
    assert.equal(isShown(hook(root, "unplanned-form")), false);
    assert.equal(isShown(hook(root, "live")), true);
    assert.equal(hook(root, "live-title").textContent, "Unplanned workout");
    assert.deepEqual(svc.listening("session").map(s => s.id), ["unplanned-a"]);
    assert.equal(calls(svc, "startUnplanned").length, 0);
  });

  it("a submit that gets past the disabled button is refused by a fresh check", async () => {
    const svc = service();
    const root = await open(svc);
    await openUnplannedForm(root);
    svc.workoutStore.set("unplanned-a", activeUnplanned()); // started on another device meanwhile
    submit(hook(root, "unplanned-form"));
    await settle();
    assert.equal(calls(svc, "startUnplanned").length, 0);
    assert.equal(hook(root, "unplanned-error").textContent, "The workout was not started. Another workout is in progress.");
    assert.equal(isShown(hook(root, "unplanned-blocking")), true);
  });

  it("a planned workout in progress also blocks an unplanned start", async () => {
    const svc = service({ planned: [startedPlanned()], workouts: [workoutSession()] });
    const root = await open(svc);
    await openUnplannedForm(root);
    const [row] = hook(root, "unplanned-blocking-list").querySelectorAll("[data-fp-workout-id]");
    assert.equal(q(row, "span").textContent, "\"Upper body A\" workout, started Mon 12 Oct");
  });

  it("refuses when workouts in progress cannot be checked", async () => {
    const svc = service();
    const root = await open(svc);
    await openUnplannedForm(root);
    svc.workoutFail.active = firestoreError("unavailable");
    await quietly(async () => { submit(hook(root, "unplanned-form")); await settle(); });
    assert.equal(calls(svc, "startUnplanned").length, 0);
    assert.equal(hook(root, "unplanned-error").textContent,
      "The workout was not started. Workouts in progress could not be checked. You appear to be offline, and this data is not available on this device yet.");
  });

  it("unreadable ACTIVE records are reported but do not block", async () => {
    const svc = service({ invalidWorkouts: [{ id: "bad-w", invalid: true, reason: "items: bad" }] });
    const root = await open(svc);
    await openUnplannedForm(root);
    assert.equal(isShown(hook(root, "unplanned-blocking")), false);
    assert.match(hook(root, "unplanned-unreadable").textContent, /1 workout record marked as in progress could not be read/);
    assert.equal(hook(root, "unplanned-submit").disabled, false);
  });

  it("does not block planned starts", async () => {
    const svc = service({ planned: [plannedSession()], workouts: [activeUnplanned()] });
    const root = await open(svc);
    await press(sessionAction(root, PID, "start-session"));
    assert.equal(calls(svc, "listActive").length, 0);
    assert.equal(svc.plannedStore.get(PID).status, "STARTED");
    assert.equal(isShown(hook(root, "live")), true);
  });

  it("Open accepts only a workout listed as blocking", async () => {
    const svc = service({ workouts: [activeUnplanned()] });
    const root = await open(svc);
    await openUnplannedForm(root);
    const button = q(hook(root, "unplanned-blocking-list"), "[data-fp-action=\"open-workout\"]");
    button.dataset.fpId = "someone-else";
    await press(button);
    assert.equal(isShown(hook(root, "live")), false);
    assert.equal(svc.listening("session").length, 0);
  });
});

/* ---------- Live view ---------- */

describe("workout: live view", () => {
  async function resumed(options = {}) {
    const svc = service({ planned: [startedPlanned()], workouts: [workoutSession()], ...options });
    const root = await open(svc);
    await press(sessionAction(root, PID, "resume-session"));
    return { svc, root };
  }

  it("subscribes to the workout and its sets once each, and renders logged sets in order", async () => {
    const { svc, root } = await resumed({
      sets: { [WID]: [workoutSet({ setNumber: 2, reps: 8 }), workoutSet()] }
    });
    assert.deepEqual(svc.listening("session").map(s => s.id), [WID]);
    assert.deepEqual(svc.listening("sets").map(s => s.id), [WID]);
    const [item] = liveItems(root);
    assert.equal(q(item, "[data-fp-set-count]").textContent, "2 sets logged");
    assert.deepEqual(item.querySelectorAll("[data-fp-set-text]").map(node => node.textContent),
      ["Set 1 · 10 reps × 60 kg", "Set 2 · 8 reps × 60 kg"]);
    assert.deepEqual(item.querySelectorAll("[data-fp-set-state]").map(node => node.textContent), ["Saved", "Saved"]);
    // Task 7C: an ACTIVE workout offers Finish and Abandon (each opens a confirmation first).
    assert.deepEqual(liveActions(root).filter(name => /complete|abandon|finish/.test(name)),
      ["open-complete", "open-abandon", "confirm-finish", "close-finish"]);
    assert.equal(isShown(hook(root, "live-finish")), true);
    assert.equal(isShown(hook(root, "finish-panel")), false, "nothing happens before an explicit choice");
  });

  it("shows pending and cache-only states without claiming they are confirmed", async () => {
    const { svc, root } = await resumed({ sets: { [WID]: [workoutSet()] } });
    assert.equal(isShown(hook(root, "live-sync")), false);

    svc.emitSets(WID, { pendingIds: new Set(["occaaaaaaaa1_1_B"]) });
    await settle();
    assert.equal(hook(root, "live-sync").textContent, "Saved on this device, syncing…");
    assert.equal(q(root, "[data-fp-set-id=\"occaaaaaaaa1_1_B\"] [data-fp-set-state]").textContent, "Saved on this device, syncing…");

    svc.emitSets(WID, {});
    svc.emitWorkout(WID, { fromCache: true });
    await settle();
    assert.equal(hook(root, "live-sync").textContent,
      "Showing data saved on this device. Changes from other devices may not be included yet.");

    svc.emitWorkout(WID, { hasPendingWrites: true, fromCache: true });
    await settle();
    assert.equal(hook(root, "live-sync").textContent, "Saved on this device, syncing…");
  });

  it("session === null from the cache: not available on this device, not an empty workout", async () => {
    const svc = service({ planned: [startedPlanned()] }); // workout not on this device
    svc.holdEmit = true;
    const root = await open(svc);
    await press(sessionAction(root, PID, "resume-session"));
    assert.equal(isShown(hook(root, "live-loading")), true);

    svc.emitWorkout(WID, { session: null, fromCache: true });
    await settle();
    assert.equal(isShown(hook(root, "live-loading")), false);
    assert.match(hook(root, "live-problem-text").textContent, /^This workout is not available on this device yet\./);
    assert.equal(isShown(hook(root, "live-empty")), false, "never shown as an empty workout");
    assert.equal(isShown(hook(root, "live-items")), false);
    assert.equal(hook(root, "live-title").textContent, "Workout");
    assert.equal(isShown(hook(root, "live-retry")), true);
  });

  it("session === null from the server: the workout does not exist", async () => {
    const svc = service({ planned: [startedPlanned()] });
    const root = await open(svc);
    await press(sessionAction(root, PID, "resume-session"));
    assert.equal(hook(root, "live-problem-text").textContent, "This workout does not exist on the server. Nothing has been changed.");
    assert.equal(isShown(hook(root, "live-empty")), false);
  });

  it("an invalid workout document is reported with its reason and not rendered", async () => {
    const svc = service({ planned: [startedPlanned()], invalidWorkouts: [{ id: WID, invalid: true, reason: "status: Invalid status." }] });
    const root = await open(svc);
    await press(sessionAction(root, PID, "resume-session"));
    assert.equal(hook(root, "live-problem-text").textContent,
      "This workout could not be read (status: Invalid status.). It has not been changed.");
    assert.equal(liveItems(root).length, 0);
  });

  it("invalid set documents and sets of unknown items are reported, not rendered", async () => {
    const { svc, root } = await resumed();
    svc.emitSets(WID, {
      docs: [workoutSet(), workoutSet({ occurrenceId: "occzzzzzzzz9" })],
      invalid: [{ id: "broken_1_B", invalid: true, reason: "reps: bad" }]
    });
    await settle();
    assert.equal(hook(root, "live-invalid-summary").textContent, "2 set records could not be shown. They have not been changed.");
    assert.deepEqual(hook(root, "live-invalid-list").querySelectorAll("li").map(li => li.textContent),
      ["broken_1_B: reps: bad", "occzzzzzzzz9_1_B: not part of an exercise in this workout"]);
    assert.equal(root.querySelectorAll("[data-fp-set-id]").length, 1);
  });

  it("a workout finished elsewhere is shown as no longer changeable", async () => {
    const { svc, root } = await resumed();
    svc.emitWorkout(WID, { session: { ...workoutSession(), status: "ABANDONED", abandonedAt: new Date(2026, 9, 14, 9) } });
    await settle();
    assert.equal(hook(root, "live-state").textContent, "This workout is abandoned. It can no longer be changed here.");
    assert.match(hook(root, "live-meta").textContent, /^Abandoned/);
  });

  it("a subscription error is shown; Retry re-subscribes after releasing the old listeners", async () => {
    const { svc, root } = await resumed();
    await quietly(async () => { svc.failSubscription("session", WID, firestoreError("permission-denied")); await settle(); });
    assert.equal(hook(root, "live-problem-text").textContent, "The workout could not be loaded. Permission denied. Try signing in again.");

    const before = svc.subscriptions.slice();
    await press(action(root, "reload-workout"));
    assert.ok(before.every(sub => sub.unsubscribed && sub.unsubscribeCalls === 1));
    assert.equal(svc.listening("session", WID).length, 1);
    assert.equal(svc.listening("sets", WID).length, 1);
    assert.equal(isShown(hook(root, "live-problem")), false);
  });

  it("a subscribe call that throws is shown as an error", async () => {
    const svc = service({ planned: [startedPlanned()], workouts: [workoutSession()] });
    const root = await open(svc);
    svc.workoutFail.subscribe = new ValidationError("workoutSessionId", "bad id");
    await quietly(() => press(sessionAction(root, PID, "resume-session")));
    assert.equal(hook(root, "live-problem-text").textContent, "The workout could not be loaded. bad id");
  });

  it("closing releases both subscriptions once, ignores late snapshots, and changes nothing", async () => {
    const { svc, root } = await resumed();
    const subs = svc.subscriptions.slice();
    const writesBefore = svc.workoutWrites.length + svc.plannedWrites.length;

    await press(action(root, "close-workout"));
    assert.equal(subs.length, 2);
    assert.ok(subs.every(sub => sub.unsubscribeCalls === 1));
    assert.equal(isShown(hook(root, "live")), false);
    assert.equal(isShown(hook(root, "planning")), true);
    assert.equal(isShown(hook(root, "workout-start")), true);
    assert.equal(svc.workoutStore.get(WID).status, "ACTIVE");
    assert.equal(svc.workoutWrites.length + svc.plannedWrites.length, writesBefore);

    // A snapshot already in flight when the view closed must not re-render it.
    subs[0].onNext({ session: workoutSession({ routineName: "Late" }), hasPendingWrites: false, fromCache: false });
    await settle();
    assert.equal(isShown(hook(root, "live")), false);

    // Navigating away later does not call the released unsubscribes again.
    navigateAway();
    await controller.init();
    assert.ok(subs.every(sub => sub.unsubscribeCalls === 1));
  });

  it("navigating away releases the subscriptions (lazily on the next snapshot, or on re-entry)", async () => {
    const { svc } = await resumed();
    const subs = svc.subscriptions.slice();
    navigateAway();
    svc.emitWorkout(WID);
    await settle();
    assert.ok(subs.every(sub => sub.unsubscribeCalls === 1), "the next snapshot disposes the context");

    const second = await resumed();
    const subs2 = second.svc.subscriptions.slice();
    mountModule();
    await controller.init(); // re-entry disposes the previous context
    assert.ok(subs2.every(sub => sub.unsubscribeCalls === 1));
  });

  it("opening another workout releases the first view's subscriptions", async () => {
    const svc = service({ workouts: [activeUnplanned()] });
    const root = await open(svc);
    await openUnplannedForm(root);
    await press(q(hook(root, "unplanned-blocking-list"), "[data-fp-action=\"open-workout\"]"));
    const first = svc.subscriptions.slice();
    await press(action(root, "reload-workout"));
    assert.ok(first.every(sub => sub.unsubscribeCalls === 1));
    assert.equal(svc.listening("session").length, 1);
  });
});

/* ---------- Safety ---------- */

describe("workout: safety", () => {
  it("renders routine, exercise, and note text as text, never as markup", async () => {
    const hostile = "<img src=x onerror=alert(1)>";
    const items = { occaaaaaaaa1: { ...plannedSession().items.occaaaaaaaa1, exerciseName: hostile, notes: "<b>n</b>" } };
    const svc = service({
      planned: [plannedSession({ status: "STARTED", workoutSessionId: WID, routineName: hostile })],
      workouts: [workoutSession({ routineName: hostile, items })]
    });
    const root = await open(svc);
    await press(sessionAction(root, PID, "resume-session"));
    assert.equal(hook(root, "live-title").textContent, `"${hostile}" workout`);
    const [item] = liveItems(root);
    assert.equal(q(item, ".fp-live-item-name").textContent, hostile);
    assert.match(item.textContent, /<b>n<\/b>/);
    assert.equal(root.querySelectorAll("img").length, 0);
  });

  it("the module never calls Firestore directly", async () => {
    const svc = service({ planned: [plannedSession()] });
    const root = await open(svc);
    await press(sessionAction(root, PID, "start-session"));
    const { harness } = await import("./module-harness.mjs");
    assert.deepEqual(harness.firestoreCalls, []);
    assert.ok(root);
  });
});

/* ---------- Pure helpers ---------- */

describe("workout: helpers", () => {
  it("describeSet covers bilateral, unilateral, and reps-only sets", () => {
    assert.equal(controller.describeSet({ side: null, reps: 10, weight: 60 }), "10 reps × 60 kg");
    assert.equal(controller.describeSet({ side: "LEFT", reps: 1, weight: null }), "Left: 1 rep");
    assert.equal(controller.describeSet({ side: "RIGHT", reps: 0, weight: 0 }), "Right: 0 reps × 0 kg");
  });

  it("liveItems orders items by prescription order and sets by number, then side", () => {
    const session = workoutSession({
      items: {
        occbbbbbbbb2: { ...plannedSession().items.occaaaaaaaa1, occurrenceId: "occbbbbbbbb2", order: 0 },
        occaaaaaaaa1: { ...plannedSession().items.occaaaaaaaa1, order: 1 }
      }
    });
    const sets = [
      { occurrenceId: "occbbbbbbbb2", setNumber: 2, side: "RIGHT" },
      { occurrenceId: "occbbbbbbbb2", setNumber: 2, side: "LEFT" },
      { occurrenceId: "occbbbbbbbb2", setNumber: 1, side: "RIGHT" }
    ];
    const result = controller.liveItems(session, sets);
    assert.deepEqual(result.map(r => r.item.occurrenceId), ["occbbbbbbbb2", "occaaaaaaaa1"]);
    assert.deepEqual(result[0].sets.map(s => `${s.setNumber}${s.side[0]}`), ["1R", "2L", "2R"]);
  });

  it("workoutLabel names routine, unplanned, and planned workouts", () => {
    assert.equal(controller.workoutLabel(workoutSession()), "\"Upper body A\" workout, started Mon 12 Oct");
    assert.equal(controller.workoutLabel(activeUnplanned()), "Unplanned workout, started Tue 13 Oct");
  });
});
