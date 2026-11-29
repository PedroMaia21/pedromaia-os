// Weekly template, week view, and apply-to-week (Task 6A; design §8, §7.1,
// §13.1; decisions D3, D4). Runs in Node with module-harness.mjs (fake service
// validated by the real engine, minimal DOM). "Today" is fixed with
// node:test's Date mock; the suite is run under several TZ values (§17.1).
import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  MODULE_DIR, setUp, mountModule, navigateAway, createFakeService, exercise, routine, routineItem,
  weeklyTemplate, plannedSession, settle, click, submit, isShown
} from "./module-harness.mjs";
import {
  ValidationError, isValidLocalId, validateWeeklyTemplate, validatePlannedSession
} from "../../public/modules/fitnessPlanner/fitnessPlanner.engine.js";

const controller = await import(new URL("fitnessPlanner.js", MODULE_DIR));

/* ---------- Clock ---------- */

/** Fixes "now" at a local wall-clock time (month is 1-based). */
function today(year, month, day, hour = 10, minute = 0) {
  mock.timers.reset();
  mock.timers.enable({ apis: ["Date"], now: new Date(year, month - 1, day, hour, minute) });
}

beforeEach(() => today(2026, 10, 14)); // Wednesday; the week starts Monday 2026-10-12
afterEach(() => mock.timers.reset());

/* ---------- Helpers ---------- */

const q = (root, selector) => root.querySelector(selector);
const hook = (root, name) => q(root, `[data-fp-${name}]`);
const action = (root, name) => q(root, `[data-fp-action="${name}"]`);
const tops = service => service.templateCalls.map(call => call.op);
const templateSaves = service => service.templateCalls.filter(call => call.op === "save");
const lastSavedTemplate = service => templateSaves(service).at(-1).template;
const pops = service => service.plannedCalls.map(call => call.op);
const applies = service => service.plannedCalls.filter(call => call.op === "apply");
const lists = service => service.plannedCalls.filter(call => call.op === "list");

// Template read view and editor
const viewSlot = (root, slotId) => q(hook(root, "template-days"), `[data-fp-slot-id="${slotId}"]`);
const viewDay = (root, weekday) => q(hook(root, "template-days"), `[data-fp-weekday="${weekday}"]`);
const editorDay = (root, weekday) => q(hook(root, "slot-days"), `[data-fp-weekday="${weekday}"]`);
const editorSlotIds = (root, weekday) =>
  editorDay(root, weekday).querySelectorAll("[data-fp-slot-id]").map(li => li.dataset.fpSlotId);
const editorSlot = (root, slotId) => q(hook(root, "slot-days"), `[data-fp-slot-id="${slotId}"]`);
const slotAction = (root, slotId, name) => q(editorSlot(root, slotId), `[data-fp-action="${name}"]`);
const pickerValues = root => hook(root, "slot-routine").children.map(option => option.value);

// Week view
const dayDates = root => hook(root, "week-days").children.map(li => li.dataset.fpDate);
const day = (root, date) => q(hook(root, "week-days"), `[data-fp-date="${date}"]`);
const sessionIds = (root, date) => day(root, date).querySelectorAll("[data-fp-planned-id]").map(li => li.dataset.fpPlannedId);
const session = (root, id) => q(hook(root, "week-days"), `[data-fp-planned-id="${id}"]`);
const badgeText = (node, kind) => q(node, `[data-fp-badge="${kind}"]`)?.textContent ?? null;
const weekLabel = root => hook(root, "week-label").textContent;
const noticeText = root => hook(root, "week-notice-text").textContent;
const skippedLines = root => hook(root, "apply-skipped").children.map(li => li.textContent);

async function open(service) {
  setUp({ service });
  const root = mountModule();
  await controller.init();
  return root;
}

async function openEditor(root) {
  click(hook(root, "template-edit"));
  await settle();
  assert.equal(isShown(hook(root, "template-form")), true, "template editor open");
}

function addSlot(root, weekday, routineId) {
  hook(root, "slot-weekday").value = String(weekday);
  hook(root, "slot-routine").value = routineId;
  click(action(root, "add-slot"));
  return editorSlotIds(root, weekday).at(-1);
}

async function quietly(fn) {
  const original = console.error;
  console.error = () => {};
  try { return await fn(); } finally { console.error = original; }
}

const firestoreError = code => Object.assign(new Error(code), { code });

const bench = () => exercise();
const squat = () => exercise({
  id: "ex-squat", name: "Split squat", trackingType: "REPS_ONLY", laterality: "UNILATERAL", equipment: []
});
const exercises = () => [bench(), squat()];
const upper = () => routine();
const legs = () => routine({
  id: "rt-legs", name: "Legs",
  items: [routineItem({ occurrenceId: "occlegs00001", exerciseId: "ex-squat", targetWeight: null })]
});
const oldSplit = () => routine({ id: "rt-old", name: "Old split", isArchived: true, items: [] });
const routines = () => [upper(), legs(), oldSplit()];

const MON = "2026-10-12";
const SLOT_1 = "slotaaaaaaa1";
const SLOT_2 = "slotbbbbbbb2";

function service(options = {}) {
  return createFakeService(exercises(), { routines: routines(), ...options });
}

/* ---------- Template: loading ---------- */

describe("weekly template: loading", () => {
  it("with no stored template: empty state, Create template, and Apply explains why it is disabled", async () => {
    const root = await open(service());
    assert.equal(isShown(hook(root, "template-content")), true);
    assert.equal(isShown(hook(root, "template-empty")), true);
    assert.equal(hook(root, "template-days").children.length, 0);
    assert.equal(hook(root, "template-edit").textContent, "Create template");
    assert.equal(hook(root, "template-edit").disabled, false);
    assert.equal(hook(root, "apply").disabled, true);
    assert.equal(hook(root, "apply-hint").textContent, "Create a weekly template first.");
  });

  it("lists a stored template by weekday with routine names, and enables Apply", async () => {
    const root = await open(service({ template: weeklyTemplate() }));
    assert.equal(isShown(hook(root, "template-empty")), false);
    assert.equal(hook(root, "template-edit").textContent, "Edit template");
    assert.equal(hook(root, "template-days").children.length, 7);
    assert.equal(q(viewSlot(root, SLOT_1), ".fp-exercise-name").textContent, "Upper body A");
    assert.equal(viewSlot(root, SLOT_1).parentNode.parentNode, viewDay(root, 1));
    assert.equal(viewSlot(root, SLOT_2).parentNode.parentNode, viewDay(root, 4));
    assert.equal(q(viewDay(root, 2), ".fp-day-empty").textContent, "No sessions");
    assert.equal(hook(root, "apply").disabled, false);
    assert.match(hook(root, "apply-hint").textContent, /Needs an internet connection/);
  });

  it("D3: an invalid stored template shows its reason and cannot be edited, applied, or rewritten", async () => {
    const svc = service({ invalidTemplate: { id: "weeklyTemplate", invalid: true, reason: "slots[0].weekday: weekday must be an integer from 1 (Monday) to 7 (Sunday)." } });
    const root = await open(svc);
    assert.equal(isShown(hook(root, "template-invalid")), true);
    assert.match(hook(root, "template-invalid-reason").textContent, /^Reason: slots\[0\]\.weekday: weekday must be/);
    assert.equal(isShown(hook(root, "template-content")), false);
    assert.equal(isShown(hook(root, "template-edit")), false);
    assert.equal(hook(root, "template-edit").disabled, true);

    click(hook(root, "template-edit")); // even a forced click opens nothing
    await settle();
    assert.equal(isShown(hook(root, "template-form")), false);
    assert.equal(hook(root, "apply").disabled, true);
    assert.match(hook(root, "apply-hint").textContent, /cannot be read, so it cannot be applied/);
    click(hook(root, "apply"));
    await settle();
    assert.deepEqual(tops(svc), ["get"], "no further reads and no save");
    assert.deepEqual(applies(svc), []);
  });

  it("shows a load error with Retry, and Retry reloads", async () => {
    const svc = service({ template: weeklyTemplate() });
    svc.planFail.template = firestoreError("unavailable");
    const root = await quietly(() => open(svc));
    assert.equal(isShown(hook(root, "template-error")), true);
    assert.match(hook(root, "template-error-message").textContent, /could not be loaded.*offline/);
    assert.equal(hook(root, "apply").disabled, true);

    svc.planFail.template = null;
    click(action(root, "reload-template"));
    await settle();
    assert.equal(isShown(hook(root, "template-error")), false);
    assert.equal(isShown(hook(root, "template-content")), true);
    assert.equal(hook(root, "apply").disabled, false);
  });

  it("a slower earlier template read never overwrites a newer one", async () => {
    const svc = service({ template: weeklyTemplate() });
    const root = await open(svc);
    svc.planHold.template = true;
    click(action(root, "reload-template"));
    click(action(root, "reload-template"));
    await settle();
    svc.templateStore = weeklyTemplate({ slots: [] });
    svc.planHeld.template[1].resolve();
    await settle();
    svc.templateStore = weeklyTemplate();
    svc.planHeld.template[0].resolve();
    await settle();
    assert.equal(viewSlot(root, SLOT_1), null, "the newer (empty) result is kept");
  });
});

/* ---------- Template: labels for unavailable routines ---------- */

describe("weekly template: routine references", () => {
  const references = () => weeklyTemplate({
    slots: [
      { slotId: SLOT_1, weekday: 1, routineId: "rt-old", order: 0 },
      { slotId: SLOT_2, weekday: 1, routineId: "rt-gone", order: 1 },
      { slotId: "slotccccccc3", weekday: 2, routineId: "rt-bad", order: 0 }
    ]
  });
  const options = () => ({
    template: references(),
    invalidRoutines: [{ id: "rt-bad", invalid: true, reason: "name: bad" }]
  });

  it("labels archived, missing, and unreadable routines in the template view", async () => {
    const root = await open(service(options()));
    assert.equal(badgeText(viewSlot(root, SLOT_1), "status"), null);
    assert.match(viewSlot(root, SLOT_1).textContent, /Old split.*Archived routine/);
    assert.match(viewSlot(root, SLOT_2).textContent, /Missing routine \(rt-gone\).*Missing/);
    assert.match(viewSlot(root, "slotccccccc3").textContent, /Unreadable routine \(rt-bad\).*Unreadable/);
  });

  it("keeps them in the editor with an explanation, never offers them, and saves them unchanged", async () => {
    const svc = service(options());
    const root = await open(svc);
    await openEditor(root);
    assert.deepEqual(pickerValues(root), ["rt-legs", "rt-upper"], "active routines only, by name");
    assert.match(editorSlot(root, SLOT_1).textContent, /archived.*applying the template skips it/);
    assert.match(editorSlot(root, SLOT_2).textContent, /not available.*applying the template skips it/);
    submit(hook(root, "template-form"));
    assert.deepEqual(lastSavedTemplate(svc).slots, references().slots);
  });

  it("an archived routine forced into the picker is not added", async () => {
    const svc = service();
    const root = await open(svc);
    await openEditor(root);
    const select = hook(root, "slot-routine");
    const forced = document.createElement("option");
    forced.value = "rt-old";
    select.append(forced);
    select.value = "rt-old";
    click(action(root, "add-slot"));
    assert.equal(hook(root, "slot-days").querySelectorAll("[data-fp-slot-id]").length, 0);
  });

  it("shows the no-active-routines state", async () => {
    const root = await open(createFakeService(exercises(), { routines: [oldSplit()] }));
    await openEditor(root);
    assert.equal(isShown(hook(root, "slot-picker")), false);
    assert.equal(isShown(hook(root, "slot-picker-empty")), true);
  });
});

/* ---------- Template: editing ---------- */

describe("weekly template: create and edit", () => {
  it("creates a template: engine-format unique slot IDs, several slots per weekday, the same routine twice", async () => {
    const svc = service();
    const root = await open(svc);
    await openEditor(root);
    assert.equal(hook(root, "template-form-title").textContent, "Create weekly template");
    assert.deepEqual(hook(root, "slot-weekday").children.map(o => o.value), ["1", "2", "3", "4", "5", "6", "7"]);

    const a = addSlot(root, 1, "rt-upper");
    const b = addSlot(root, 1, "rt-legs");
    const c = addSlot(root, 4, "rt-upper");
    assert.deepEqual(editorSlotIds(root, 1), [a, b]);
    submit(hook(root, "template-form"));

    const saved = lastSavedTemplate(svc);
    assert.deepEqual(Object.keys(saved).sort(), ["schemaVersion", "slots"], "no id, no audit fields from the client");
    assert.equal(saved.schemaVersion, 1);
    assert.deepEqual(saved.slots, [
      { slotId: a, weekday: 1, routineId: "rt-upper", order: 0 },
      { slotId: b, weekday: 1, routineId: "rt-legs", order: 1 },
      { slotId: c, weekday: 4, routineId: "rt-upper", order: 0 }
    ]);
    for (const id of [a, b, c]) assert.equal(isValidLocalId(id), true, id);
    assert.equal(new Set([a, b, c]).size, 3);
    assert.equal(isShown(hook(root, "template-form")), false);
    assert.equal(hook(root, "template-edit").textContent, "Edit template");
    assert.equal(viewSlot(root, b).parentNode.parentNode, viewDay(root, 1));
  });

  it("edits a fresh copy; an unchanged save keeps the ID, createdAt, and unknown fields", async () => {
    const stored = weeklyTemplate({
      label: "kept",
      slots: [{ slotId: SLOT_1, weekday: 1, routineId: "rt-upper", order: 3, colour: "kept" }]
    });
    const svc = service({ template: weeklyTemplate() });
    const root = await open(svc);
    svc.templateStore = stored; // changed elsewhere since the list was shown
    await openEditor(root);
    assert.deepEqual(tops(svc), ["get", "get"], "the editor starts from a fresh read");
    assert.equal(hook(root, "template-form-title").textContent, "Edit weekly template");
    submit(hook(root, "template-form"));
    assert.deepEqual(lastSavedTemplate(svc), stored);
  });

  it("moving a slot swaps orders within its weekday only; IDs and other days are unchanged", async () => {
    const svc = service({
      template: weeklyTemplate({
        slots: [
          { slotId: SLOT_1, weekday: 1, routineId: "rt-upper", order: 0 },
          { slotId: SLOT_2, weekday: 1, routineId: "rt-legs", order: 4 },
          { slotId: "slotccccccc3", weekday: 1, routineId: "rt-upper", order: 7 },
          { slotId: "slotddddddd4", weekday: 2, routineId: "rt-upper", order: 0 }
        ]
      })
    });
    const root = await open(svc);
    await openEditor(root);
    assert.equal(slotAction(root, SLOT_1, "move-slot-up").disabled, true);
    assert.equal(slotAction(root, "slotccccccc3", "move-slot-down").disabled, true);
    assert.equal(slotAction(root, "slotddddddd4", "move-slot-up").disabled, true, "alone on its day");
    assert.equal(slotAction(root, "slotddddddd4", "move-slot-down").disabled, true, "never moves to another day");

    click(slotAction(root, "slotccccccc3", "move-slot-up"));
    assert.deepEqual(editorSlotIds(root, 1), [SLOT_1, "slotccccccc3", SLOT_2]);
    submit(hook(root, "template-form"));
    assert.deepEqual(lastSavedTemplate(svc).slots, [
      { slotId: SLOT_1, weekday: 1, routineId: "rt-upper", order: 0 },
      { slotId: SLOT_2, weekday: 1, routineId: "rt-legs", order: 7 },
      { slotId: "slotccccccc3", weekday: 1, routineId: "rt-upper", order: 4 },
      { slotId: "slotddddddd4", weekday: 2, routineId: "rt-upper", order: 0 }
    ]);
  });

  it("removing a slot keeps every other ID and order; a new slot goes after the highest order on its day", async () => {
    const svc = service({
      template: weeklyTemplate({
        slots: [
          { slotId: SLOT_1, weekday: 1, routineId: "rt-upper", order: 2 },
          { slotId: SLOT_2, weekday: 1, routineId: "rt-legs", order: 5 }
        ]
      })
    });
    const root = await open(svc);
    await openEditor(root);
    click(slotAction(root, SLOT_1, "remove-slot"));
    const added = addSlot(root, 1, "rt-upper");
    submit(hook(root, "template-form"));
    assert.deepEqual(lastSavedTemplate(svc).slots, [
      { slotId: SLOT_2, weekday: 1, routineId: "rt-legs", order: 5 },
      { slotId: added, weekday: 1, routineId: "rt-upper", order: 6 }
    ]);
  });

  it("D4: slots have no control to change their weekday or routine", async () => {
    const root = await open(service({ template: weeklyTemplate() }));
    await openEditor(root);
    const controls = editorSlot(root, SLOT_1).querySelectorAll("[data-fp-action]").map(b => b.dataset.fpAction);
    assert.deepEqual(controls, ["move-slot-up", "move-slot-down", "remove-slot"]);
    assert.equal(editorSlot(root, SLOT_1).querySelectorAll("select").length, 0);
    assert.equal(editorSlot(root, SLOT_1).querySelectorAll("input").length, 0);
  });

  it("Cancel closes the editor without saving", async () => {
    const svc = service({ template: weeklyTemplate() });
    const root = await open(svc);
    await openEditor(root);
    addSlot(root, 3, "rt-legs");
    click(action(root, "cancel-template"));
    assert.equal(isShown(hook(root, "template-form")), false);
    assert.equal(templateSaves(svc).length, 0);
    assert.equal(hook(root, "template-days").querySelectorAll("[data-fp-slot-id]").length, 2);
  });

  it("does not open when routines cannot be loaded, or when the fresh read is invalid (D3)", async () => {
    const svc = service({ template: weeklyTemplate() });
    const root = await open(svc);
    svc.routineFail.list = firestoreError("unavailable");
    await quietly(async () => { click(hook(root, "template-edit")); await settle(); });
    assert.equal(isShown(hook(root, "template-form")), false);
    assert.match(hook(root, "template-notice").textContent, /Routines could not be loaded/);

    svc.routineFail.list = null;
    await settle();
    svc.invalidTemplate = { id: "weeklyTemplate", invalid: true, reason: "schemaVersion: bad" };
    click(hook(root, "template-edit"));
    await settle();
    assert.equal(isShown(hook(root, "template-form")), false);
    assert.match(hook(root, "template-notice").textContent, /cannot be edited/);
    assert.equal(isShown(hook(root, "template-invalid")), true);
    assert.equal(templateSaves(svc).length, 0);
  });

  it("a failed editor read is reported and the editor stays closed", async () => {
    const svc = service({ template: weeklyTemplate() });
    const root = await open(svc);
    svc.planFail.template = firestoreError("permission-denied");
    await quietly(async () => { click(hook(root, "template-edit")); await settle(); });
    assert.equal(isShown(hook(root, "template-form")), false);
    assert.match(hook(root, "template-notice").textContent, /could not be opened.*Permission denied/);
  });

  it("Edit is disabled while the editor or its read is open, so a double click reads once", async () => {
    const svc = service({ template: weeklyTemplate() });
    const root = await open(svc);
    svc.planHold.template = true;
    click(hook(root, "template-edit"));
    assert.equal(hook(root, "template-edit").disabled, true);
    click(hook(root, "template-edit"));
    svc.planHold.template = false;
    svc.planHeld.template.forEach(d => d.resolve());
    await settle();
    assert.deepEqual(tops(svc), ["get", "get"]);
    assert.equal(hook(root, "template-edit").disabled, true, "disabled while the editor is open");
  });
});

/* ---------- Template: saving ---------- */

describe("weekly template: saving", () => {
  it("a validation error is shown on the slot it names and keeps the editor and the slots", async () => {
    const svc = service({ template: weeklyTemplate() });
    const root = await open(svc);
    await openEditor(root);
    const real = svc.saveWeeklyTemplate;
    svc.saveWeeklyTemplate = t => { svc.templateCalls.push({ op: "save", template: t }); throw new ValidationError("slots[1].order", "Duplicate order."); };
    submit(hook(root, "template-form"));
    assert.equal(isShown(hook(root, "template-form")), true);
    assert.equal(editorSlot(root, SLOT_2).classList.contains("fp-slot-invalid"), true);
    assert.match(editorSlot(root, SLOT_2).textContent, /Thursday · Upper body A: Duplicate order\./);
    assert.match(hook(root, "template-form-error").textContent, /Duplicate order/);
    assert.deepEqual(editorSlotIds(root, 1), [SLOT_1]);

    svc.saveWeeklyTemplate = real;
    submit(hook(root, "template-form"));
    assert.equal(isShown(hook(root, "template-form")), false);
  });

  it("the engine rejects duplicate orders within a weekday, and helpers never produce one", () => {
    assert.throws(() => validateWeeklyTemplate(weeklyTemplate({ slots: [
      { slotId: SLOT_1, weekday: 1, routineId: "rt-upper", order: 0 },
      { slotId: SLOT_2, weekday: 1, routineId: "rt-upper", order: 0 }
    ] })), ValidationError);

    let seed = 7;
    const random = () => { seed = (seed * 48271) % 2147483647; return seed; };
    let slots = controller.draftFromTemplate(weeklyTemplate());
    for (let step = 0; step < 300; step += 1) {
      const pick = slots[random() % Math.max(slots.length, 1)];
      const choice = random() % 4;
      if (choice === 0 || !pick) slots = [...slots, controller.newSlot(1 + (random() % 7), "rt-upper", slots)];
      else if (choice === 1) slots = controller.moveSlot(slots, pick.slotId, -1);
      else if (choice === 2) slots = controller.moveSlot(slots, pick.slotId, 1);
      else slots = slots.filter(slot => slot.slotId !== pick.slotId);
      validateWeeklyTemplate(controller.templateFromEditor(slots, null));
    }
  });

  it("newSlot uses the engine builder and never reuses an ID already in the template", () => {
    const ids = [SLOT_1, SLOT_1, "slotzzzzzzz9"];
    const slot = controller.newSlot(2, "rt-legs", controller.draftFromTemplate(weeklyTemplate()), () => ids.shift());
    assert.equal(slot.slotId, "slotzzzzzzz9");
    assert.deepEqual({ ...slot, slotId: null }, { slotId: null, weekday: 2, routineId: "rt-legs", order: 0, base: null });
    assert.throws(() => controller.newSlot(1, "rt-legs", [], () => "BAD"), ValidationError);
  });

  it("shows the §9.2 write state, and Apply waits until the template is acknowledged", async () => {
    const svc = service({ template: weeklyTemplate(), autoAck: false });
    const root = await open(svc);
    await openEditor(root);
    addSlot(root, 3, "rt-legs");
    submit(hook(root, "template-form"));
    assert.equal(hook(root, "template-notice").textContent, "Weekly template saved on this device, syncing…");
    assert.equal(hook(root, "apply").disabled, true);
    assert.match(hook(root, "apply-hint").textContent, /still saving/);
    click(hook(root, "apply"));
    await settle();
    assert.deepEqual(applies(svc), [], "no apply while the template save is pending");

    svc.templateWrites[0].resolve();
    await settle();
    assert.equal(hook(root, "template-notice").textContent, "Weekly template saved.");
    assert.equal(hook(root, "apply").disabled, false);
  });

  it("a rejected write is reported, reopens the editor with the user's slots, and reloads", async () => {
    const svc = service({ template: weeklyTemplate(), autoAck: false });
    const root = await open(svc);
    await openEditor(root);
    const added = addSlot(root, 6, "rt-legs");
    submit(hook(root, "template-form"));
    await quietly(async () => {
      svc.templateWrites[0].reject(firestoreError("permission-denied"));
      await settle();
    });
    assert.match(hook(root, "template-notice").textContent, /was not saved.*Permission denied/);
    assert.equal(isShown(hook(root, "template-form")), true);
    assert.deepEqual(editorSlotIds(root, 6), [added], "the draft survives");
    assert.match(hook(root, "template-form-error").textContent, /was not saved/);
    assert.equal(tops(svc).at(-1), "get", "reloaded after the failure");
    assert.equal(viewSlot(root, added), null, "the view shows the stored template again");
    assert.equal(hook(root, "apply").disabled, false);
  });

  it("a double submit saves once", async () => {
    const svc = service();
    const root = await open(svc);
    await openEditor(root);
    addSlot(root, 1, "rt-upper");
    submit(hook(root, "template-form"));
    submit(hook(root, "template-form"));
    assert.equal(templateSaves(svc).length, 1);
  });
});

/* ---------- Week view ---------- */

describe("week view: navigation and dates", () => {
  it("opens on the current Monday-starting week with seven days and today marked", async () => {
    const svc = service();
    const root = await open(svc);
    assert.equal(weekLabel(root), "12 Oct – 18 Oct 2026 (this week)");
    assert.deepEqual(lists(svc), [{ op: "list", startLocalDate: MON, endLocalDate: "2026-10-18" }]);
    assert.deepEqual(dayDates(root), ["2026-10-12", "2026-10-13", "2026-10-14", "2026-10-15", "2026-10-16", "2026-10-17", "2026-10-18"]);
    assert.equal(q(day(root, MON), ".fp-day-heading").textContent, "Mon 12 Oct");
    assert.equal(day(root, "2026-10-14").classList.contains("fp-day-today"), true);
    assert.equal(day(root, "2026-10-13").classList.contains("fp-day-today"), false);
    assert.equal(q(day(root, MON), ".fp-day-empty").textContent, "Nothing planned");
  });

  it("Previous, Next, and This week move by whole weeks and query each range", async () => {
    const svc = service();
    const root = await open(svc);
    click(action(root, "week-next"));
    await settle();
    assert.equal(weekLabel(root), "19 Oct – 25 Oct 2026");
    click(action(root, "week-prev"));
    click(action(root, "week-prev"));
    await settle();
    assert.equal(weekLabel(root), "5 Oct – 11 Oct 2026");
    click(action(root, "week-this"));
    await settle();
    assert.equal(weekLabel(root), "12 Oct – 18 Oct 2026 (this week)");
    assert.deepEqual(lists(svc).map(call => [call.startLocalDate, call.endLocalDate]), [
      [MON, "2026-10-18"], ["2026-10-19", "2026-10-25"], [MON, "2026-10-18"], ["2026-10-05", "2026-10-11"], [MON, "2026-10-18"]
    ]);
  });

  it("crosses month and year boundaries", async () => {
    today(2026, 12, 31);
    const svc = service();
    const root = await open(svc);
    assert.equal(weekLabel(root), "28 Dec 2026 – 3 Jan 2027 (this week)");
    assert.deepEqual(dayDates(root).slice(3, 5), ["2026-12-31", "2027-01-01"]);
    click(action(root, "week-next"));
    await settle();
    assert.equal(weekLabel(root), "4 Jan – 10 Jan 2027");

    today(2026, 9, 30);
    const other = await open(service());
    assert.equal(weekLabel(other), "28 Sep – 4 Oct 2026 (this week)");

    today(2028, 3, 1);
    const leap = await open(service());
    assert.deepEqual(dayDates(leap).slice(0, 3), ["2028-02-28", "2028-02-29", "2028-03-01"]);
  });

  it("weeks containing DST changes (EU 25 Oct, US 1 Nov 2026) have seven consecutive days", async () => {
    today(2026, 10, 28);
    const svc = service();
    const root = await open(svc);
    assert.deepEqual(dayDates(root), ["2026-10-26", "2026-10-27", "2026-10-28", "2026-10-29", "2026-10-30", "2026-10-31", "2026-11-01"]);
    click(action(root, "week-next"));
    await settle();
    assert.equal(dayDates(root)[0], "2026-11-02");
    click(action(root, "week-prev"));
    click(action(root, "week-prev"));
    await settle();
    assert.deepEqual(dayDates(root).slice(5), ["2026-10-24", "2026-10-25"]);
  });

  it("the current week follows the local date at the edges of a day", async () => {
    today(2026, 10, 18, 23, 59); // Sunday night
    assert.equal(weekLabel(await open(service())), "12 Oct – 18 Oct 2026 (this week)");
    today(2026, 10, 19, 0, 1); // Monday just after midnight
    assert.equal(weekLabel(await open(service())), "19 Oct – 25 Oct 2026 (this week)");
  });

  it("a slower earlier week load never overwrites the week now selected", async () => {
    const svc = service({
      planned: [plannedSession(), plannedSession({ id: "manual-next", origin: "MANUAL", templateSlotId: null, weekStart: null, localDate: "2026-10-20" })]
    });
    const root = await open(svc);
    svc.planHold.list = true;
    click(action(root, "week-next"));
    await settle();
    click(action(root, "week-prev"));
    await settle();
    click(action(root, "week-next"));
    await settle();
    assert.equal(isShown(hook(root, "week-loading")), true);
    svc.planHeld.list[2].resolve(); // the current request (19 Oct)
    await settle();
    svc.planHeld.list[0].resolve(); // an earlier 19 Oct request
    await settle();
    svc.planHeld.list[1].resolve(); // the 12 Oct request, last
    await settle();
    assert.equal(weekLabel(root), "19 Oct – 25 Oct 2026");
    assert.deepEqual(sessionIds(root, "2026-10-20"), ["manual-next"]);
    assert.equal(session(root, plannedSession().id), null);
    assert.equal(isShown(hook(root, "week-loading")), false);
  });

  it("shows a load error with Retry, and Retry reloads the same week", async () => {
    const svc = service({ planned: [plannedSession()] });
    svc.planFail.list = firestoreError("unavailable");
    const root = await quietly(() => open(svc));
    assert.equal(isShown(hook(root, "week-error")), true);
    assert.match(hook(root, "week-error-message").textContent, /week could not be loaded.*offline/);
    assert.equal(isShown(hook(root, "week-content")), false);
    svc.planFail.list = null;
    click(action(root, "reload-week"));
    await settle();
    assert.equal(isShown(hook(root, "week-error")), false);
    assert.deepEqual(sessionIds(root, MON), [plannedSession().id]);
  });
});

describe("week view: sessions", () => {
  const SESSIONS = () => [
    plannedSession({ id: "zz-manual", origin: "MANUAL", templateSlotId: null, weekStart: null, routineName: "Arms" }),
    plannedSession(), // Upper body A, Monday
    plannedSession({ id: "aa-manual", origin: "MANUAL", templateSlotId: null, weekStart: null, routineName: "Upper body A" }),
    plannedSession({ id: "moved", origin: "MANUAL", templateSlotId: null, weekStart: null, localDate: "2026-10-13", originalLocalDate: MON }),
    plannedSession({ id: "on-today", origin: "MANUAL", templateSlotId: null, weekStart: null, localDate: "2026-10-14" }),
    plannedSession({ id: "skipped", origin: "MANUAL", templateSlotId: null, weekStart: null, localDate: "2026-10-13", routineName: "Legs", status: "SKIPPED" }),
    plannedSession({ id: "cancelled", origin: "MANUAL", templateSlotId: null, weekStart: null, localDate: "2026-10-15", status: "CANCELLED" }),
    plannedSession({ id: "started", origin: "MANUAL", templateSlotId: null, weekStart: null, localDate: "2026-10-16", status: "STARTED", workoutSessionId: "p_started" }),
    plannedSession({ id: "completed", origin: "MANUAL", templateSlotId: null, weekStart: null, localDate: "2026-10-16", status: "COMPLETED", workoutSessionId: "p_completed", routineName: "B" }),
    plannedSession({ id: "abandoned", origin: "MANUAL", templateSlotId: null, weekStart: null, localDate: "2026-10-17", status: "ABANDONED", workoutSessionId: "p_abandoned" })
  ];

  it("fixtures are valid planned sessions", () => {
    for (const s of SESSIONS()) validatePlannedSession(s);
  });

  it("places sessions on their current date, sorted by routine name then ID", async () => {
    const root = await open(service({ planned: SESSIONS() }));
    assert.deepEqual(sessionIds(root, MON), ["zz-manual", plannedSession().id, "aa-manual"].sort((a, b) => {
      const name = { "zz-manual": "Arms", [plannedSession().id]: "Upper body A", "aa-manual": "Upper body A" };
      return name[a].localeCompare(name[b]) || (a < b ? -1 : 1);
    }));
    assert.deepEqual(sessionIds(root, MON), ["zz-manual", "2026-10-12_slotaaaaaaa1", "aa-manual"]);
    assert.deepEqual(sessionIds(root, "2026-10-13"), ["skipped", "moved"]);
    assert.deepEqual(sessionIds(root, "2026-10-16"), ["completed", "started"]);
    assert.equal(q(session(root, "zz-manual"), ".fp-session-name").textContent, "Arms");
    assert.equal(q(session(root, "zz-manual"), ".fp-session-meta").textContent, "1 exercise");
    assert.equal(badgeText(session(root, "zz-manual"), "manual"), "Manual");
    assert.equal(badgeText(session(root, plannedSession().id), "manual"), null, "template sessions are not badged");
  });

  it("derives Moved and Missed for display only; the past keeps its status", async () => {
    const svc = service({ planned: SESSIONS() });
    const root = await open(svc);
    assert.equal(q(session(root, "moved"), "[data-fp-moved]").textContent, "Moved from Mon 12 Oct");
    assert.equal(q(session(root, "aa-manual"), "[data-fp-moved]"), null);

    assert.equal(badgeText(session(root, "aa-manual"), "missed"), "Missed", "PLANNED before today");
    assert.equal(badgeText(session(root, "moved"), "missed"), "Missed");
    assert.equal(badgeText(session(root, "on-today"), "missed"), null, "today is not missed");
    assert.equal(badgeText(session(root, "skipped"), "missed"), null, "only PLANNED can be missed");
    assert.equal(badgeText(session(root, "aa-manual"), "status"), "Planned", "status is unchanged");
    assert.deepEqual(pops(svc), ["list"], "nothing is written");
    for (const stored of svc.plannedStore.values()) {
      assert.equal("moved" in stored || "missed" in stored, false);
    }
  });

  it("shows status badges; SKIPPED and CANCELLED stay visible and muted", async () => {
    const root = await open(service({ planned: SESSIONS() }));
    const expected = { skipped: "Skipped", cancelled: "Cancelled", started: "Started", completed: "Completed", abandoned: "Abandoned", "on-today": "Planned" };
    for (const [id, label] of Object.entries(expected)) assert.equal(badgeText(session(root, id), "status"), label, id);
    for (const id of ["skipped", "cancelled"]) assert.equal(session(root, id).classList.contains("fp-session-muted"), true, id);
    for (const id of ["started", "completed", "abandoned", "on-today"]) assert.equal(session(root, id).classList.contains("fp-session-muted"), false, id);
  });

  it("only PLANNED sessions have actions (Task 6B), and there is no Start control (Task 7)", async () => {
    const root = await open(service({ planned: SESSIONS() }));
    for (const s of SESSIONS()) {
      const actions = session(root, s.id).querySelectorAll("[data-fp-action]").map(b => b.dataset.fpAction);
      assert.deepEqual(actions, s.status === "PLANNED"
        ? ["move-session", "skip-session", "cancel-session", "refresh-session"]
        : [], s.id);
    }
    for (const button of root.querySelectorAll("button")) {
      assert.doesNotMatch(button.textContent, /^Start\b/, "no Start button");
    }
  });

  it("lists invalid planned-session records by ID and reason and never renders them", async () => {
    const svc = service({
      planned: [plannedSession()],
      invalidPlanned: [{ id: "bad-one", invalid: true, reason: "status: Invalid status." }]
    });
    const root = await open(svc);
    assert.equal(isShown(hook(root, "week-invalid")), true);
    assert.match(hook(root, "week-invalid-summary").textContent, /1 planned session record could not be read/);
    assert.equal(hook(root, "week-invalid-list").textContent, "bad-one: status: Invalid status.");
    assert.equal(session(root, "bad-one"), null);
    assert.deepEqual(pops(svc), ["list"]);
  });
});

/* ---------- Apply to week ---------- */

describe("apply template to week", () => {
  it("creates the week's sessions, reports them, and reloads the week", async () => {
    const svc = service({ template: weeklyTemplate() });
    const root = await open(svc);
    click(hook(root, "apply"));
    await settle();
    assert.deepEqual(applies(svc), [{ op: "apply", weekStart: MON }]);
    assert.equal(noticeText(root), "Week of 12 Oct – 18 Oct 2026: 2 sessions created.");
    assert.deepEqual(skippedLines(root), []);
    assert.deepEqual(sessionIds(root, MON), [`${MON}_${SLOT_1}`]);
    assert.deepEqual(sessionIds(root, "2026-10-15"), [`${MON}_${SLOT_2}`]);
    assert.deepEqual(pops(svc), ["list", "apply", "list"]);
  });

  it("re-applying creates nothing, and a moved session is never recreated", async () => {
    const moved = plannedSession({ localDate: "2026-10-13", originalLocalDate: MON });
    const svc = service({ template: weeklyTemplate(), planned: [moved] });
    const root = await open(svc);
    click(hook(root, "apply"));
    await settle();
    assert.equal(noticeText(root), "Week of 12 Oct – 18 Oct 2026: 1 session created, 1 already planned and kept.");
    assert.deepEqual(sessionIds(root, MON), [], "the moved session is not recreated on its original day");
    assert.deepEqual(sessionIds(root, "2026-10-13"), [moved.id]);

    click(hook(root, "apply"));
    await settle();
    assert.equal(noticeText(root), "Week of 12 Oct – 18 Oct 2026: no new sessions created, 2 already planned and kept.");
    assert.equal(svc.plannedStore.size, 2);
  });

  it("reports slots that could not be created, with their day, routine, and reason", async () => {
    const broken = routine({ id: "rt-broken", name: "Broken", items: [routineItem({ exerciseId: "ex-gone" })] });
    const svc = createFakeService(exercises(), {
      routines: [...routines(), broken],
      template: weeklyTemplate({
        slots: [
          { slotId: SLOT_1, weekday: 1, routineId: "rt-upper", order: 0 },
          { slotId: SLOT_2, weekday: 2, routineId: "rt-old", order: 0 },
          { slotId: "slotccccccc3", weekday: 3, routineId: "rt-gone", order: 0 },
          { slotId: "slotddddddd4", weekday: 5, routineId: "rt-broken", order: 0 }
        ]
      })
    });
    const root = await open(svc);
    click(hook(root, "apply"));
    await settle();
    assert.equal(noticeText(root), "Week of 12 Oct – 18 Oct 2026: 1 session created, 3 could not be created.");
    assert.deepEqual(skippedLines(root), [
      "Tuesday · Old split: the routine is archived",
      "Wednesday · Missing routine (rt-gone): the routine no longer exists",
      "Friday · Broken: the routine cannot be used: Exercise not found: ex-gone."
    ]);
  });

  it("applies to a past week", async () => {
    const svc = service({ template: weeklyTemplate() });
    const root = await open(svc);
    click(action(root, "week-prev"));
    click(action(root, "week-prev"));
    await settle();
    assert.equal(hook(root, "apply").disabled, false);
    click(hook(root, "apply"));
    await settle();
    assert.deepEqual(applies(svc), [{ op: "apply", weekStart: "2026-09-28" }]);
    assert.deepEqual(sessionIds(root, "2026-09-28"), [`2026-09-28_${SLOT_1}`]);
    assert.equal(badgeText(session(root, `2026-09-28_${SLOT_1}`), "missed"), "Missed");
  });

  it("is disabled while it runs, so a double click applies once", async () => {
    const svc = service({ template: weeklyTemplate() });
    const root = await open(svc);
    svc.planHold.apply = true;
    click(hook(root, "apply"));
    click(hook(root, "apply"));
    assert.equal(hook(root, "apply").disabled, true);
    assert.equal(hook(root, "apply").textContent, "Applying…");
    svc.planHeld.apply.forEach(d => d.resolve());
    await settle();
    assert.equal(applies(svc).length, 1);
    assert.equal(hook(root, "apply").disabled, false);
    assert.equal(hook(root, "apply").textContent, "Apply template to this week");
  });

  it("offline: explains that it needs a connection, creates nothing, and does not retry", async () => {
    const svc = service({ template: weeklyTemplate() });
    const root = await open(svc);
    svc.planFail.apply = firestoreError("unavailable");
    await quietly(async () => { click(hook(root, "apply")); await settle(); });
    assert.match(noticeText(root), /^Week of 12 Oct – 18 Oct 2026: Applying the template needs an internet connection.*Nothing was created/);
    assert.equal(hook(root, "week-notice").classList.contains("fp-notice-error"), true);
    assert.equal(svc.plannedStore.size, 0);
    await settle();
    assert.equal(applies(svc).length, 1, "no automatic retry");
    assert.equal(hook(root, "apply").disabled, false, "the user can try again");
  });

  it("a template deleted or broken elsewhere is reported and the template is reloaded", async () => {
    const svc = service({ template: weeklyTemplate() });
    const root = await open(svc);
    svc.templateStore = null;
    await quietly(async () => { click(hook(root, "apply")); await settle(); });
    assert.match(noticeText(root), /The template was not applied\. There is no saved weekly template\./);
    assert.equal(tops(svc).at(-1), "get");
    assert.equal(hook(root, "apply-hint").textContent, "Create a weekly template first.");
  });

  it("the notice names the week applied to, even after navigating meanwhile", async () => {
    const svc = service({ template: weeklyTemplate() });
    const root = await open(svc);
    svc.planHold.apply = true;
    click(hook(root, "apply"));
    click(action(root, "week-next"));
    await settle();
    svc.planHeld.apply[0].resolve();
    await settle();
    assert.equal(noticeText(root), "Week of 12 Oct – 18 Oct 2026: 2 sessions created.");
    assert.equal(weekLabel(root), "19 Oct – 25 Oct 2026");
    assert.deepEqual(sessionIds(root, "2026-10-19"), []);
  });

  it("describeApplyResult covers singular, plural, and empty templates", () => {
    const result = (created, existing, unavailable) => ({
      weekStart: MON,
      created: Array(created).fill("x"),
      skippedExisting: Array(existing).fill({ slotId: SLOT_1 }),
      skippedUnavailable: Array(unavailable).fill({ slotId: "unknownslot1", reason: "ROUTINE_NOT_FOUND" })
    });
    assert.equal(controller.describeApplyResult(result(0, 0, 0)).text, "Week of 12 Oct – 18 Oct 2026: no new sessions created.");
    assert.equal(controller.describeApplyResult(result(3, 2, 2)).text,
      "Week of 12 Oct – 18 Oct 2026: 3 sessions created, 2 already planned and kept, 2 could not be created.");
    assert.deepEqual(controller.describeApplyResult(result(0, 0, 1)).details,
      ["Template slot unknownslot1: the routine no longer exists"]);
  });
});

/* ---------- Lifecycle ---------- */

describe("weekly planning: lifecycle", () => {
  it("template and week reads that arrive after navigation do not update any view", async () => {
    const svc = service({ template: weeklyTemplate(), planned: [plannedSession()] });
    const root = await open(svc);
    svc.planHold.template = true;
    svc.planHold.list = true;
    click(action(root, "reload-template"));
    click(action(root, "week-next"));
    await settle();
    navigateAway();
    svc.planHeld.template[0].resolve();
    svc.planHeld.list[0].resolve();
    await settle();
    assert.equal(isShown(hook(root, "template-loading")), true, "the old view is left as it was");
    assert.equal(isShown(hook(root, "week-loading")), true);
  });

  it("an editor read that resolves after navigation opens no editor", async () => {
    const svc = service({ template: weeklyTemplate() });
    const root = await open(svc);
    svc.planHold.template = true;
    click(hook(root, "template-edit"));
    await settle();
    navigateAway();
    svc.planHeld.template[0].resolve();
    await settle();
    assert.equal(isShown(hook(root, "template-form")), false);
  });

  it("a template write settled after navigation does not touch the new view or reopen an editor", async () => {
    const svc = service({ template: weeklyTemplate(), autoAck: false });
    const root = await open(svc);
    await openEditor(root);
    submit(hook(root, "template-form"));
    navigateAway();
    svc.autoAck = true;
    const newRoot = await open(svc);
    const callsBefore = svc.templateCalls.length;
    await quietly(async () => {
      svc.templateWrites[0].reject(firestoreError("permission-denied"));
      await settle();
    });
    assert.equal(isShown(hook(newRoot, "template-notice")), false);
    assert.equal(isShown(hook(newRoot, "template-form")), false);
    assert.equal(svc.templateCalls.length, callsBefore, "the old context does not reload");
  });

  it("an apply that finishes after navigation does not update or reload anything", async () => {
    const svc = service({ template: weeklyTemplate() });
    const root = await open(svc);
    svc.planHold.apply = true;
    click(hook(root, "apply"));
    navigateAway();
    svc.planHold.apply = false;
    const newRoot = await open(svc);
    const listsBefore = lists(svc).length;
    svc.planHeld.apply[0].resolve();
    await settle();
    assert.equal(isShown(hook(newRoot, "week-notice")), false);
    assert.equal(lists(svc).length, listsBefore, "the old context does not reload the week");
    assert.equal(isShown(hook(root, "week-notice")), false);
  });

  it("re-initialization does not accumulate listeners or duplicate saves and applies", async () => {
    const svc = service({ template: weeklyTemplate() });
    await open(svc);
    navigateAway();
    await open(svc);
    navigateAway();
    const root = await open(svc);
    await openEditor(root);
    const added = addSlot(root, 2, "rt-legs");
    assert.deepEqual(editorSlotIds(root, 2), [added], "one click adds one slot");
    submit(hook(root, "template-form"));
    assert.equal(templateSaves(svc).length, 1);
    await settle(); // the save is acknowledged; Apply is enabled again
    click(hook(root, "apply"));
    await settle();
    assert.equal(applies(svc).length, 1);
    assert.equal(root.listenerCount("click"), 1);
    assert.equal(root.listenerCount("submit"), 1);
  });
});

/* ---------- Safety ---------- */

describe("weekly planning: safety", () => {
  it("renders routine names in the template and sessions as text, never as markup", async () => {
    const hostile = routine({ name: "<img src=x onerror=alert(1)>" });
    const root = await open(createFakeService(exercises(), {
      routines: [hostile],
      template: weeklyTemplate(),
      planned: [plannedSession({ routineName: "<script>alert(2)</script>" })]
    }));
    assert.equal(q(viewSlot(root, SLOT_1), ".fp-exercise-name").textContent, hostile.name);
    assert.equal(q(session(root, plannedSession().id), ".fp-session-name").textContent, "<script>alert(2)</script>");
    await openEditor(root);
    assert.equal(hook(root, "slot-routine").children[0].textContent, hostile.name);
    for (const tag of ["img", "script"]) assert.equal(root.querySelectorAll(tag).length, 0, tag);
  });

  it("slot IDs come from the engine builder and dates from the engine helpers", async () => {
    const js = await readFile(new URL("fitnessPlanner.js", MODULE_DIR), "utf8");
    assert.match(js, /let slotId = createLocalId\(randomId\)/);
    assert.doesNotMatch(js, /slotId: (index|i)\b|slotId: `/, "no index-based slot IDs");
    assert.doesNotMatch(js, /toISOString|getDay\(|setDate\(|getTimezoneOffset/, "no competing date logic");
    assert.doesNotMatch(js, /\b(setDoc|updateDoc|deleteDoc|getDocs?|collection|writeBatch)\(/);
  });
});
