// Live set logging, correction, removal, and adding exercises (Task 7B; design
// §6.5–§6.8, §9.2, O6, R3). Runs in Node with module-harness.mjs. The fake
// service applies writes to its stores but never emits them: each test
// delivers the local snapshot itself (emitSets / emitWorkout), so "written",
// "observed locally", "pending sync", and "synced" are tested separately.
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

const benchItem = (overrides = {}) => ({ ...plannedSession().items[BENCH], ...overrides });
const items = () => ({
  [BENCH]: benchItem(),
  [LUNGE]: {
    occurrenceId: LUNGE, order: 1, exerciseId: "ex-lunge", exerciseName: "Lunge", trackingType: "REPS_ONLY",
    laterality: "UNILATERAL", source: "PRESCRIBED", targetSets: 2, repMin: 10, repMax: 10, targetWeight: null,
    restSeconds: null, notes: ""
  },
  [BENCH2]: benchItem({ occurrenceId: BENCH2, order: 2, targetSets: 2, targetWeight: 50, notes: "Back-off sets" })
});
const lungeSet = (overrides = {}) => workoutSet({
  occurrenceId: LUNGE, exerciseId: "ex-lunge", trackingType: "REPS_ONLY", weight: null, weightUnit: null, side: "LEFT",
  reps: 10, ...overrides
});

const lunge = () => exercise({ id: "ex-lunge", name: "Lunge", trackingType: "REPS_ONLY", laterality: "UNILATERAL", equipment: [] });
const row = () => exercise({ id: "ex-row", name: "Row", equipment: [] });
const oldPress = () => exercise({ id: "ex-old", name: "Old press", isArchived: true });

function service({ sets = [], autoAck = false, ...options } = {}) {
  return createFakeService([exercise(), lunge(), row(), oldPress()], {
    routines: [routine()],
    planned: [plannedSession({ status: "STARTED", workoutSessionId: WID })],
    workouts: [workoutSession({ items: items() })],
    sets: { [WID]: sets },
    autoAck,
    ...options
  });
}

/* ---------- Helpers ---------- */

const q = (root, selector) => root.querySelector(selector);
const hook = (root, name) => q(root, `[data-fp-${name}]`);
const entry = (root, occurrenceId, side = null) =>
  q(root, `[data-fp-entry="${occurrenceId}:${side === "LEFT" ? "L" : side === "RIGHT" ? "R" : "B"}"]`);
const field = (form, name) => q(form, `[data-fp-entry-field="${name}"]`);
const title = form => q(form, ".fp-entry-title").textContent;
const button = form => q(form, "button[type=\"submit\"]");
const statusText = form => q(form, "[data-fp-entry-status]")?.textContent ?? "";
const setRow = (root, id) => q(root, `[data-fp-set-id="${id}"]`);
const setText = (root, id) => q(setRow(root, id), "[data-fp-set-text]").textContent;
const setState = (root, id) => q(setRow(root, id), "[data-fp-set-state]").textContent;
const rowAction = (root, id, name) => q(setRow(root, id), `[data-fp-action="${name}"]`);
const calls = (svc, op) => svc.workoutCalls.filter(call => call.op === op);
const writes = (svc, kind) => svc.workoutWrites.filter(entry => entry.kind === kind);

function type(input, value) {
  input.value = value;
  input.dispatchEvent({ type: "input" });
}

async function open(svc) {
  setUp({ service: svc });
  const root = mountModule();
  await controller.init();
  await settle();
  click(q(root, `[data-fp-planned-id="${PID}"] [data-fp-action="resume-session"]`));
  await settle();
  return root;
}

/** Logs one set through the entry form (values typed, then Log set). */
async function log(root, occurrenceId, { reps, weight, side = null } = {}) {
  const form = entry(root, occurrenceId, side);
  if (reps !== undefined) type(field(form, "reps"), reps);
  if (weight !== undefined) type(field(form, "weight"), weight);
  submit(form);
  await settle();
}

/** Delivers the local sets snapshot from the store, with `pending` set IDs marked as pending writes. */
async function snapshot(svc, pending = [], extra = {}) {
  svc.emitSets(WID, { pendingIds: new Set(pending), ...extra });
  await settle();
}

async function quietly(fn) {
  const original = console.error;
  console.error = () => {};
  try { return await fn(); } finally { console.error = original; }
}

const firestoreError = code => Object.assign(new Error(code), { code });

/* ---------- Set creation ---------- */

describe("sets: logging a new set", () => {
  it("weighted, bilateral: saves set 1 on its deterministic ID with kg and the entry time", async () => {
    const svc = service();
    const root = await open(svc);
    const form = entry(root, BENCH);
    assert.equal(title(form), "Set 1");
    assert.equal(field(form, "reps").getAttribute("inputmode"), "numeric");
    assert.equal(field(form, "weight").getAttribute("inputmode"), "decimal");
    assert.equal(field(form, "reps").getAttribute("placeholder"), "8–12");
    assert.equal(field(form, "weight").getAttribute("placeholder"), "60");

    await log(root, BENCH, { reps: "10", weight: "62,5" });
    const [call] = calls(svc, "saveSet");
    assert.equal(call.sessionStatus, "ACTIVE");
    assert.deepEqual(call.set, {
      schemaVersion: 1, occurrenceId: BENCH, exerciseId: "ex-bench", setNumber: 1, side: null,
      trackingType: "WEIGHT_AND_REPS", reps: 10, weight: 62.5, weightUnit: "KG", loggedAt: NOW, correctedAt: null
    });
    assert.deepEqual(writes(svc, "saveSet").map(w => w.id), [`${BENCH}_1_B`]);
  });

  it("reps-only, unilateral: Left and Right share set 1 with distinct IDs and no weight", async () => {
    const svc = service();
    const root = await open(svc);
    assert.equal(field(entry(root, LUNGE, "LEFT"), "weight"), null, "no weight input for reps-only");
    assert.equal(title(entry(root, LUNGE, "LEFT")), "Left · set 1");
    assert.equal(title(entry(root, LUNGE, "RIGHT")), "Right · set 1");
    assert.equal(entry(root, LUNGE), null, "no bilateral entry for a unilateral item");

    await log(root, LUNGE, { side: "LEFT", reps: "10" });
    await log(root, LUNGE, { side: "RIGHT", reps: "9" });
    const sets = calls(svc, "saveSet").map(c => c.set);
    assert.deepEqual(sets.map(s => [s.setNumber, s.side, s.reps, s.weight, s.weightUnit]),
      [[1, "LEFT", 10, null, null], [1, "RIGHT", 9, null, null]]);
    assert.deepEqual(writes(svc, "saveSet").map(w => w.id), [`${LUNGE}_1_L`, `${LUNGE}_1_R`]);
  });

  it("the next number is max + 1, keeping gaps, independently per side", async () => {
    const svc = service({
      sets: [workoutSet(), workoutSet({ setNumber: 4 }), lungeSet({ setNumber: 3 })]
    });
    const root = await open(svc);
    assert.equal(title(entry(root, BENCH)), "Set 5");
    assert.equal(title(entry(root, LUNGE, "LEFT")), "Left · set 4");
    assert.equal(title(entry(root, LUNGE, "RIGHT")), "Right · set 1");
    await log(root, BENCH, { reps: "8", weight: "60" });
    assert.equal(calls(svc, "saveSet")[0].set.setNumber, 5);
  });

  it("repeated occurrences of an exercise are numbered independently", async () => {
    const svc = service({ sets: [workoutSet(), workoutSet({ setNumber: 2 }), workoutSet({ setNumber: 3 })] });
    const root = await open(svc);
    assert.equal(title(entry(root, BENCH)), "Set 4");
    assert.equal(title(entry(root, BENCH2)), "Set 1");
    await log(root, BENCH2, { reps: "12", weight: "50" });
    assert.deepEqual(writes(svc, "saveSet").map(w => w.id), [`${BENCH2}_1_B`]);
  });

  it("numbers are not reused while an earlier write of the same entry is open", async () => {
    const svc = service();
    const root = await open(svc);
    await log(root, BENCH, { reps: "10", weight: "60" });
    await snapshot(svc, [`${BENCH}_1_B`]); // observed, not yet acknowledged
    assert.equal(title(entry(root, BENCH)), "Set 2");
    await log(root, BENCH, { reps: "9", weight: "60" });
    assert.deepEqual(writes(svc, "saveSet").map(w => w.id), [`${BENCH}_1_B`, `${BENCH}_2_B`]);
  });

  it("uses the latest session snapshot (an item that arrived later can be logged)", async () => {
    const svc = service();
    const root = await open(svc);
    const added = { ...benchItem({ occurrenceId: "occlate00001", order: 9, exerciseId: "ex-row", exerciseName: "Row" }),
      source: "ADDED", targetSets: null, repMin: null, repMax: null, targetWeight: null };
    const stored = svc.workoutStore.get(WID);
    svc.workoutStore.set(WID, { ...stored, items: { ...stored.items, occlate00001: added } });
    svc.emitWorkout(WID);
    await settle();
    assert.equal(field(entry(root, "occlate00001"), "reps").getAttribute("placeholder"), "reps");
    await log(root, "occlate00001", { reps: "10", weight: "40" });
    assert.equal(calls(svc, "saveSet").length, 1);
  });

  it("refuses invalid values locally, keeps them, and sends nothing", async () => {
    const svc = service();
    const root = await open(svc);
    await log(root, BENCH, { reps: "ten", weight: "60" });
    assert.equal(statusText(entry(root, BENCH)), "Enter the reps as a whole number (0 or more).");
    assert.equal(field(entry(root, BENCH), "reps").value, "ten");
    assert.equal(field(entry(root, BENCH), "reps").getAttribute("aria-invalid"), "true");
    await log(root, BENCH, { reps: "10", weight: "" });
    assert.equal(statusText(entry(root, BENCH)), "Enter the weight in kg (0 or more).");
    await log(root, BENCH, { reps: "10", weight: "-5" });
    await log(root, BENCH, { reps: "2.5", weight: "60" });
    assert.equal(calls(svc, "saveSet").length, 0);
  });

  it("a refusal by the service is shown and nothing is tracked", async () => {
    const svc = service();
    const root = await open(svc);
    svc.saveSet = () => { throw new FitnessServiceError(ServiceErrorCode.INVALID_STATE, "not active"); };
    await quietly(() => log(root, BENCH, { reps: "10", weight: "60" }));
    assert.equal(statusText(entry(root, BENCH)), "The set was not saved. The workout is no longer in progress.");
    assert.equal(button(entry(root, BENCH)).textContent, "Log set 1");
    assert.equal(field(entry(root, BENCH), "reps").value, "10");
  });
});

/* ---------- Prefill ---------- */

describe("sets: entry defaults", () => {
  it("prefills from the latest set of the same exercise and side, marked as prefilled, never saved", async () => {
    const svc = service({
      sets: [
        workoutSet({ setNumber: 1, reps: 10, weight: 60, loggedAt: new Date(2026, 9, 14, 9, 0) }),
        workoutSet({ setNumber: 2, reps: 8, weight: 65, loggedAt: new Date(2026, 9, 14, 9, 5) }),
        lungeSet({ reps: 12 })
      ]
    });
    const root = await open(svc);
    const benchForm = entry(root, BENCH);
    assert.equal(field(benchForm, "reps").value, "8");
    assert.equal(field(benchForm, "weight").value, "65");
    assert.ok(field(benchForm, "reps").classList.contains("fp-prefilled"));
    assert.ok(q(benchForm, "[data-fp-prefill-note]"));
    assert.equal(field(entry(root, BENCH2), "reps").value, "8", "same exercise, other occurrence");
    assert.equal(field(entry(root, LUNGE, "LEFT"), "reps").value, "12");
    assert.equal(field(entry(root, LUNGE, "RIGHT"), "reps").value, "", "no right-side set yet");
    assert.equal(field(entry(root, LUNGE, "RIGHT"), "reps").classList.contains("fp-prefilled"), false);
    assert.equal(calls(svc, "saveSet").length, 0, "prefill is never saved without Log set");
  });

  it("typing removes the prefilled marking for that field only, and the value survives re-renders", async () => {
    const svc = service({ sets: [workoutSet({ reps: 8, weight: 65 })] });
    const root = await open(svc);
    type(field(entry(root, BENCH), "reps"), "9");
    assert.equal(field(entry(root, BENCH), "reps").classList.contains("fp-prefilled"), false);
    assert.ok(field(entry(root, BENCH), "weight").classList.contains("fp-prefilled"));
    await snapshot(svc); // a re-render driven by the subscription
    assert.equal(field(entry(root, BENCH), "reps").value, "9");
    assert.equal(field(entry(root, BENCH), "reps").classList.contains("fp-prefilled"), false);
    type(field(entry(root, BENCH), "weight"), "70");
    assert.equal(q(entry(root, BENCH), "[data-fp-prefill-note]").classList.contains("hidden"), true);
  });

  it("keeps focus on the field being typed in across a snapshot re-render", async () => {
    const svc = service();
    const root = await open(svc);
    const input = field(entry(root, BENCH), "reps");
    input.focus();
    type(input, "1");
    await snapshot(svc);
    assert.notEqual(field(entry(root, BENCH), "reps"), input, "the node was rebuilt");
    assert.equal(document.activeElement, field(entry(root, BENCH), "reps"));
  });
});

/* ---------- Snapshot-driven write states (§9.2) ---------- */

describe("sets: write states", () => {
  it("Saving until observed locally, then pending sync, then Saved; the entry clears only when observed", async () => {
    const svc = service();
    const root = await open(svc);
    await log(root, BENCH, { reps: "10", weight: "60" });

    let form = entry(root, BENCH);
    assert.equal(button(form).textContent, "Saving set 1…");
    assert.equal(button(form).disabled, true);
    assert.equal(field(form, "reps").disabled, true);
    assert.equal(field(form, "reps").value, "10", "not cleared before the snapshot shows the set");
    assert.equal(statusText(form), "Saving…");
    assert.equal(setRow(root, `${BENCH}_1_B`), null);

    await snapshot(svc, [`${BENCH}_1_B`]);
    form = entry(root, BENCH);
    assert.equal(setState(root, `${BENCH}_1_B`), "Saved on this device, syncing…");
    assert.equal(title(form), "Set 2");
    assert.equal(button(form).textContent, "Log set 2");
    assert.ok(field(form, "reps").classList.contains("fp-prefilled"), "cleared, then prefilled from the new set");
    assert.equal(hook(root, "live-sync").textContent, "Saved on this device, syncing…");

    svc.workoutWrites[0].resolve();
    await settle();
    assert.equal(setState(root, `${BENCH}_1_B`), "Saved on this device, syncing…",
      "acknowledgement alone does not change what the snapshot says");
    await snapshot(svc, []);
    assert.equal(setState(root, `${BENCH}_1_B`), "Saved");
    assert.equal(isShown(hook(root, "live-sync")), false);
  });

  it("a write that resolves before the snapshot arrives does not clear the entry or claim Saved", async () => {
    const svc = service({ autoAck: true });
    const root = await open(svc);
    await log(root, BENCH, { reps: "10", weight: "60" });
    await settle();
    const form = entry(root, BENCH);
    assert.equal(button(form).textContent, "Saving set 1…");
    assert.equal(field(form, "reps").value, "10");
    assert.equal(setRow(root, `${BENCH}_1_B`), null, "no Saved row before the snapshot");

    await snapshot(svc, []);
    assert.equal(setState(root, `${BENCH}_1_B`), "Saved");
    assert.equal(title(entry(root, BENCH)), "Set 2");
  });

  it("cache-only data is labelled as such and pending is never shown as Saved", async () => {
    const svc = service({ sets: [workoutSet(), workoutSet({ setNumber: 2 })] });
    const root = await open(svc);
    await snapshot(svc, [`${BENCH}_2_B`], { fromCache: true });
    assert.equal(setState(root, `${BENCH}_1_B`), "Saved");
    assert.equal(setState(root, `${BENCH}_2_B`), "Saved on this device, syncing…");
    assert.equal(hook(root, "live-sync").textContent, "Saved on this device, syncing…");
    await snapshot(svc, [], { fromCache: true });
    assert.equal(hook(root, "live-sync").textContent,
      "Showing data saved on this device. Changes from other devices may not be included yet.");
  });

  it("a write rejected before it was observed keeps the values; Retry re-sends the same ID and loggedAt", async () => {
    const svc = service();
    const root = await open(svc);
    await log(root, BENCH, { reps: "10", weight: "60" });
    const firstLoggedAt = calls(svc, "saveSet")[0].set.loggedAt;
    await quietly(async () => { svc.workoutWrites[0].reject(firestoreError("permission-denied")); await settle(); });

    let form = entry(root, BENCH);
    assert.equal(button(form).textContent, "Retry set 1");
    assert.equal(button(form).disabled, false);
    assert.equal(field(form, "reps").value, "10");
    assert.equal(field(form, "weight").value, "60");
    assert.match(statusText(form), /^Set 1 was not saved\. Permission denied\. Try signing in again\./);
    assert.equal(calls(svc, "saveSet").length, 1, "never retried automatically");

    mock.timers.tick(60_000);
    type(field(form, "reps"), "11");
    submit(form);
    await settle();
    const retry = calls(svc, "saveSet")[1].set;
    assert.equal(retry.setNumber, 1);
    assert.equal(retry.reps, 11, "the values as corrected by the user");
    assert.equal(retry.loggedAt.getTime(), firstLoggedAt.getTime(), "the first entry's time is kept");
    assert.deepEqual(writes(svc, "saveSet").map(w => w.id), [`${BENCH}_1_B`, `${BENCH}_1_B`]);
    form = entry(root, BENCH);
    assert.equal(button(form).textContent, "Saving set 1…");
  });

  it("a write rejected after it was observed brings the values back for Retry", async () => {
    const svc = service();
    const root = await open(svc);
    await log(root, BENCH, { reps: "10", weight: "60" });
    await snapshot(svc, [`${BENCH}_1_B`]);
    assert.equal(title(entry(root, BENCH)), "Set 2");

    await quietly(async () => { svc.workoutWrites[0].reject(firestoreError("permission-denied")); await settle(); });
    await snapshot(svc, []); // Firestore reverted the set
    assert.equal(setRow(root, `${BENCH}_1_B`), null);
    const form = entry(root, BENCH);
    assert.equal(button(form).textContent, "Retry set 1");
    assert.equal(field(form, "reps").value, "10");
    assert.equal(field(form, "reps").classList.contains("fp-prefilled"), false);
  });

  it("Discard drops a failed set and frees its number; nothing is sent", async () => {
    const svc = service();
    const root = await open(svc);
    await log(root, BENCH, { reps: "10", weight: "60" });
    await quietly(async () => { svc.workoutWrites[0].reject(firestoreError("unavailable")); await settle(); });
    click(q(entry(root, BENCH), "[data-fp-action=\"discard-set\"]"));
    await settle();
    const form = entry(root, BENCH);
    assert.equal(button(form).textContent, "Log set 1");
    assert.equal(field(form, "reps").value, "");
    assert.equal(calls(svc, "saveSet").length, 1);
  });

  it("a second submit while a set is saving is ignored", async () => {
    const svc = service();
    const root = await open(svc);
    await log(root, BENCH, { reps: "10", weight: "60" });
    submit(entry(root, BENCH));
    submit(entry(root, BENCH));
    await settle();
    assert.equal(calls(svc, "saveSet").length, 1);
  });

  it("a set rejected after the view was closed is reported in the workout notice", async () => {
    const svc = service();
    const root = await open(svc);
    await log(root, BENCH, { reps: "10", weight: "60" });
    click(q(root, "[data-fp-action=\"close-workout\"]"));
    await settle();
    await quietly(async () => { svc.workoutWrites[0].reject(firestoreError("permission-denied")); await settle(); });
    assert.match(hook(root, "workout-notice-text").textContent, /^Set 1 was not saved\. Permission denied/);
  });
});

/* ---------- Corrections ---------- */

describe("sets: corrections", () => {
  const stored = () => workoutSet({ reps: 10, weight: 60, loggedAt: new Date(2026, 9, 14, 9, 0) });

  it("re-saves the same ID with the original loggedAt and renders the corrected values once observed", async () => {
    const svc = service({ sets: [stored()] });
    const root = await open(svc);
    click(rowAction(root, `${BENCH}_1_B`, "edit-set"));
    await settle();
    const editor = q(setRow(root, `${BENCH}_1_B`), "[data-fp-edit-form]");
    assert.equal(q(editor, "[data-fp-edit-field=\"reps\"]").value, "10");
    type(q(editor, "[data-fp-edit-field=\"reps\"]"), "12");
    submit(editor);
    await settle();

    const [call] = calls(svc, "saveSet");
    assert.equal(call.set.setNumber, 1);
    assert.equal(call.set.side, null);
    assert.equal(call.set.reps, 12);
    assert.equal(call.set.weight, 60);
    assert.equal(call.set.loggedAt.getTime(), stored().loggedAt.getTime(), "loggedAt is preserved");
    assert.equal(call.set.correctedAt, null, "correctedAt stays null until Task 9");
    assert.deepEqual(writes(svc, "saveSet").map(w => w.id), [`${BENCH}_1_B`]);
    assert.equal(setState(root, `${BENCH}_1_B`), "Saving correction…");
    assert.ok(q(setRow(root, `${BENCH}_1_B`), "[data-fp-edit-form]"), "editor stays until observed");

    await snapshot(svc, [`${BENCH}_1_B`]);
    assert.equal(q(setRow(root, `${BENCH}_1_B`), "[data-fp-edit-form]"), null);
    assert.equal(setText(root, `${BENCH}_1_B`), "Set 1 · 12 reps × 60 kg");
    assert.equal(setState(root, `${BENCH}_1_B`), "Saved on this device, syncing…");
    assert.equal(svc.setStore.get(WID).length, 1, "no second set");
    assert.equal(root.querySelectorAll("[data-fp-set-id]").length, 1);
  });

  it("a failed correction keeps the corrected values; Retry re-sends the same ID", async () => {
    const svc = service({ sets: [stored()] });
    const root = await open(svc);
    click(rowAction(root, `${BENCH}_1_B`, "edit-set"));
    await settle();
    const editor = () => q(setRow(root, `${BENCH}_1_B`), "[data-fp-edit-form]");
    type(q(editor(), "[data-fp-edit-field=\"weight\"]"), "62.5");
    submit(editor());
    await settle();
    await quietly(async () => { svc.workoutWrites[0].reject(firestoreError("resource-exhausted")); await settle(); });
    await snapshot(svc, []); // reverted

    assert.equal(setText(root, `${BENCH}_1_B`), "Set 1 · 10 reps × 60 kg", "the stored set is unchanged");
    assert.match(setState(root, `${BENCH}_1_B`), /^Correction not saved\. Too many requests/);
    assert.equal(q(editor(), "[data-fp-edit-field=\"weight\"]").value, "62.5");
    assert.equal(q(editor(), "button[type=\"submit\"]").textContent, "Retry correction");

    submit(editor());
    await settle();
    assert.deepEqual(writes(svc, "saveSet").map(w => w.id), [`${BENCH}_1_B`, `${BENCH}_1_B`]);
    assert.equal(calls(svc, "saveSet")[1].set.weight, 62.5);
  });

  it("refuses an unchanged correction and invalid values", async () => {
    const svc = service({ sets: [stored()] });
    const root = await open(svc);
    click(rowAction(root, `${BENCH}_1_B`, "edit-set"));
    await settle();
    submit(q(root, "[data-fp-edit-form]"));
    await settle();
    assert.equal(q(root, "[data-fp-edit-error]").textContent, "Nothing to save: the values are unchanged.");
    type(q(root, "[data-fp-edit-field=\"reps\"]"), "x");
    submit(q(root, "[data-fp-edit-form]"));
    await settle();
    assert.equal(q(root, "[data-fp-edit-error]").textContent, "Enter the reps as a whole number (0 or more).");
    assert.equal(calls(svc, "saveSet").length, 0);
    click(q(root, "[data-fp-action=\"cancel-edit\"]"));
    await settle();
    assert.equal(q(root, "[data-fp-edit-form]"), null);
  });
});

/* ---------- Removal ---------- */

describe("sets: removal", () => {
  const three = () => [workoutSet(), workoutSet({ setNumber: 2, reps: 9 }), workoutSet({ setNumber: 3, reps: 8 })];

  it("needs a second tap, keeps the row until the snapshot drops it, and never renumbers", async () => {
    const svc = service({ sets: three() });
    const root = await open(svc);
    const id = `${BENCH}_2_B`;
    click(rowAction(root, id, "remove-set"));
    await settle();
    assert.equal(calls(svc, "deleteSet").length, 0);
    click(rowAction(root, id, "keep-set"));
    await settle();
    assert.ok(rowAction(root, id, "remove-set"), "Keep cancels");

    click(rowAction(root, id, "remove-set"));
    await settle();
    const confirm = rowAction(root, id, "confirm-remove");
    click(confirm);
    click(confirm);
    await settle();
    assert.deepEqual(calls(svc, "deleteSet").map(c => [c.occurrenceId, c.setNumber, c.side, c.sessionStatus]),
      [[BENCH, 2, null, "ACTIVE"]], "one deletion");
    assert.ok(setRow(root, id), "not hidden before the snapshot");
    assert.equal(setState(root, id), "Removing…");
    assert.equal(rowAction(root, id, "edit-set").disabled, true);
    assert.equal(rowAction(root, id, "remove-set").disabled, true);

    await snapshot(svc, []);
    assert.equal(setRow(root, id), null);
    assert.deepEqual(root.querySelectorAll("[data-fp-set-text]").map(n => n.textContent),
      ["Set 1 · 10 reps × 60 kg", "Set 3 · 8 reps × 60 kg"], "gap kept, no renumbering");
    assert.equal(title(entry(root, BENCH)), "Set 4");
  });

  it("removing the last set frees its number only after the deletion is settled", async () => {
    const svc = service({ sets: three() });
    const root = await open(svc);
    click(rowAction(root, `${BENCH}_3_B`, "remove-set"));
    click(rowAction(root, `${BENCH}_3_B`, "confirm-remove"));
    await settle();
    await snapshot(svc, []);
    assert.equal(title(entry(root, BENCH)), "Set 4", "not reused while the deletion is unacknowledged");
    svc.workoutWrites[0].resolve();
    await settle();
    assert.equal(title(entry(root, BENCH)), "Set 3");
  });

  it("a rejected deletion is shown on the row, can be retried, or dismissed", async () => {
    const svc = service({ sets: three() });
    const root = await open(svc);
    const id = `${BENCH}_1_B`;
    click(rowAction(root, id, "remove-set"));
    click(rowAction(root, id, "confirm-remove"));
    await settle();
    await quietly(async () => { svc.workoutWrites[0].reject(firestoreError("permission-denied")); await settle(); });
    await snapshot(svc, []); // reverted: the set is back

    assert.match(setState(root, id), /^Not removed\. Permission denied/);
    click(rowAction(root, id, "confirm-remove"));
    await settle();
    assert.equal(calls(svc, "deleteSet").length, 2);
    assert.equal(setState(root, id), "Removing…");
    await quietly(async () => { svc.workoutWrites[1].reject(firestoreError("permission-denied")); await settle(); });
    await snapshot(svc, []);
    click(rowAction(root, id, "keep-set"));
    await settle();
    assert.equal(setState(root, id), "Saved");
    assert.equal(calls(svc, "deleteSet").length, 2);
  });
});

/* ---------- Adding exercises ---------- */

describe("sets: adding an exercise", () => {
  async function openAdd(root) {
    click(hook(root, "add-open"));
    await settle();
  }

  it("offers active exercises only, re-reads the choice, and adds an ADDED item after the last one", async () => {
    const svc = service();
    const root = await open(svc);
    await openAdd(root);
    const options = hook(root, "add-exercise").querySelectorAll("option").map(o => o.value);
    assert.deepEqual(options, ["ex-bench", "ex-lunge", "ex-row"], "archived exercises are not offered");

    hook(root, "add-exercise").value = "ex-row";
    submit(hook(root, "add-form"));
    await settle();
    assert.deepEqual(svc.calls.filter(c => c.op === "get").map(c => c.id), ["ex-row"], "fresh read");
    const [call] = calls(svc, "addItem");
    assert.equal(call.sessionStatus, "ACTIVE");
    assert.match(call.item.occurrenceId, /^[a-z0-9]{12}$/);
    assert.deepEqual({ ...call.item, occurrenceId: "x" }, {
      occurrenceId: "x", order: 3, exerciseId: "ex-row", exerciseName: "Row", trackingType: "WEIGHT_AND_REPS",
      laterality: "BILATERAL", source: "ADDED", targetSets: null, repMin: null, repMax: null, targetWeight: null,
      restSeconds: null, notes: ""
    });
    assert.equal(hook(root, "add-submit").textContent, "Adding…");
    assert.equal(isShown(hook(root, "add-form")), true, "open until the snapshot shows the item");

    svc.emitWorkout(WID, { hasPendingWrites: true });
    await settle();
    assert.equal(isShown(hook(root, "add-form")), false);
    assert.equal(hook(root, "workout-notice-text").textContent, "Row added to this workout. Saved on this device, syncing…");
    const added = q(root, `[data-fp-occurrence-id="${call.item.occurrenceId}"]`);
    assert.equal(q(added, "[data-fp-badge=\"added\"]").textContent, "Added");
    assert.equal(q(added, "[data-fp-targets]").textContent, "No targets");
    assert.equal(title(entry(root, call.item.occurrenceId)), "Set 1");
    assert.deepEqual(Object.keys(svc.workoutStore.get(WID).items).slice(0, 3), [BENCH, LUNGE, BENCH2], "existing items kept");
    assert.deepEqual(svc.workoutStore.get(WID).items[BENCH], benchItem(), "existing snapshots untouched");
    assert.equal(svc.plannedCalls.filter(c => c.op !== "list" && c.op !== "get").length, 0, "planned session untouched");
    assert.equal(svc.routineCalls.filter(c => c.op === "save").length, 0, "routine untouched");
  });

  it("refuses an exercise archived since the list was loaded", async () => {
    const svc = service();
    const root = await open(svc);
    await openAdd(root);
    svc.store.set("ex-row", { ...svc.store.get("ex-row"), isArchived: true });
    hook(root, "add-exercise").value = "ex-row";
    submit(hook(root, "add-form"));
    await settle();
    assert.equal(hook(root, "add-error").textContent, "The exercise was not added. \"Row\" is archived.");
    assert.equal(calls(svc, "addItem").length, 0);
  });

  it("refuses an exercise whose tracking type or laterality changed since it was snapshotted here (R3)", async () => {
    const svc = service();
    const root = await open(svc);
    await openAdd(root);
    svc.store.set("ex-bench", { ...svc.store.get("ex-bench"), laterality: "UNILATERAL" });
    hook(root, "add-exercise").value = "ex-bench";
    submit(hook(root, "add-form"));
    await settle();
    assert.match(hook(root, "add-error").textContent,
      /^The exercise was not added\. Bench press is already in this workout with a different tracking type or laterality/);
    assert.equal(calls(svc, "addItem").length, 0);
  });

  it("allows another occurrence of an exercise whose definition is unchanged", async () => {
    const svc = service();
    const root = await open(svc);
    await openAdd(root);
    hook(root, "add-exercise").value = "ex-bench";
    submit(hook(root, "add-form"));
    await settle();
    assert.equal(calls(svc, "addItem").length, 1);
  });

  it("refuses a missing exercise", async () => {
    const svc = service();
    const root = await open(svc);
    await openAdd(root);
    svc.store.delete("ex-row");
    hook(root, "add-exercise").value = "ex-row";
    submit(hook(root, "add-form"));
    await settle();
    assert.equal(hook(root, "add-error").textContent, "The exercise was not added. It no longer exists.");
  });

  it("a second submit while adding is ignored", async () => {
    const svc = service();
    const root = await open(svc);
    await openAdd(root);
    svc.hold.get = true;
    hook(root, "add-exercise").value = "ex-row";
    submit(hook(root, "add-form"));
    submit(hook(root, "add-form"));
    await settle();
    assert.equal(hook(root, "add-cancel").disabled, true);
    svc.held.get.splice(0).forEach(d => d.resolve());
    await settle();
    submit(hook(root, "add-form"));
    await settle();
    assert.equal(svc.calls.filter(c => c.op === "get").length, 1);
    assert.equal(calls(svc, "addItem").length, 1);
  });

  it("a rejected add is shown; Retry reuses the same occurrence ID", async () => {
    const svc = service();
    const root = await open(svc);
    await openAdd(root);
    hook(root, "add-exercise").value = "ex-row";
    submit(hook(root, "add-form"));
    await settle();
    const first = calls(svc, "addItem")[0].item.occurrenceId;
    await quietly(async () => { svc.workoutWrites[0].reject(firestoreError("permission-denied")); await settle(); });
    assert.match(hook(root, "add-error").textContent, /^Row was not added\. Permission denied/);
    assert.equal(hook(root, "add-submit").disabled, false);

    submit(hook(root, "add-form"));
    await settle();
    assert.equal(calls(svc, "addItem")[1].item.occurrenceId, first);
  });
});

/* ---------- Finished workouts are read-only ---------- */

describe("sets: finished workouts", () => {
  for (const status of ["COMPLETED", "ABANDONED"]) {
    it(`a ${status} workout shows its sets with no entry, edit, remove, or add controls`, async () => {
      const svc = service({ sets: [workoutSet()] });
      const root = await open(svc);
      const finished = status === "COMPLETED"
        ? { status, completedAt: NOW, completedExerciseIds: ["ex-bench"], performanceSummary: {} }
        : { status, abandonedAt: NOW };
      svc.emitWorkout(WID, { session: { ...svc.workoutStore.get(WID), ...finished } });
      await settle();
      assert.equal(root.querySelectorAll("[data-fp-set-form]").length, 0);
      assert.equal(root.querySelectorAll("[data-fp-live] input").length, 0);
      assert.equal(rowAction(root, `${BENCH}_1_B`, "edit-set"), null);
      assert.equal(rowAction(root, `${BENCH}_1_B`, "remove-set"), null);
      assert.equal(isShown(hook(root, "live-add")), false);
      assert.equal(setText(root, `${BENCH}_1_B`), "Set 1 · 10 reps × 60 kg");
      const actions = hook(root, "live").querySelectorAll("[data-fp-action]").filter(isShown).map(b => b.dataset.fpAction);
      assert.deepEqual(actions, ["close-workout"]);
    });
  }
});

/* ---------- Safety and helpers ---------- */

describe("sets: safety and helpers", () => {
  it("renders exercise names and notes as text in entries and rows", async () => {
    const hostile = "<img src=x onerror=alert(1)>";
    const svc = service({ workouts: [workoutSession({ items: { [BENCH]: benchItem({ exerciseName: hostile, notes: hostile }) } })], sets: [workoutSet()] });
    const root = await open(svc);
    assert.match(entry(root, BENCH).getAttribute("aria-label"), /^<img src=x onerror=alert\(1\)>: log set 2$/);
    assert.equal(root.querySelectorAll("img").length, 0);
  });

  it("nextSetNumber, latestSetFor, parseSetEntry, setFromEntry", () => {
    const sets = [{ occurrenceId: "a", side: null, setNumber: 2 }, { occurrenceId: "a", side: "LEFT", setNumber: 7 }];
    assert.equal(controller.nextSetNumber(sets, "a", null), 3);
    assert.equal(controller.nextSetNumber(sets, "a", "LEFT"), 8);
    assert.equal(controller.nextSetNumber(sets, "a", "RIGHT"), 1);
    assert.equal(controller.nextSetNumber([], "b", null), 1);

    const early = { exerciseId: "e", side: null, setNumber: 5, loggedAt: new Date(1) };
    const late = { exerciseId: "e", side: null, setNumber: 1, loggedAt: new Date(2) };
    assert.equal(controller.latestSetFor([early, late], "e", null), late);
    assert.equal(controller.latestSetFor([early], "e", "LEFT"), null);

    assert.deepEqual(controller.parseSetEntry({ reps: " 8 ", weight: "62,5" }, true), { values: { reps: 8, weight: 62.5 } });
    assert.deepEqual(controller.parseSetEntry({ reps: "0", weight: "0" }, true), { values: { reps: 0, weight: 0 } });
    assert.deepEqual(controller.parseSetEntry({ reps: "12", weight: "ignored" }, false), { values: { reps: 12, weight: null } });
    for (const bad of [{ reps: "" }, { reps: "-1" }, { reps: "1e2" }, { reps: "3.5" }]) {
      assert.equal(controller.parseSetEntry({ weight: "1", ...bad }, true).field, "reps", JSON.stringify(bad));
    }
    for (const weight of ["", "abc", "-2", "1,2,3", "Infinity"]) {
      assert.equal(controller.parseSetEntry({ reps: "5", weight }, true).field, "weight", weight);
    }

    const item = { occurrenceId: "occaaaaaaaa1", exerciseId: "ex", trackingType: "REPS_ONLY" };
    assert.deepEqual(controller.setFromEntry(item, { setNumber: 3, side: "RIGHT", values: { reps: 5, weight: 9 }, loggedAt: NOW }), {
      schemaVersion: 1, occurrenceId: "occaaaaaaaa1", exerciseId: "ex", setNumber: 3, side: "RIGHT",
      trackingType: "REPS_ONLY", reps: 5, weight: null, weightUnit: null, loggedAt: NOW, correctedAt: null
    });
  });
});
