// Planned-session actions (Task 6B; design §7.1, §8.3, §9.2, §15; D1, D2):
// move, skip, cancel, refresh from routine, and manual planned sessions in the
// week view. Runs in Node with module-harness.mjs (fake service validated by
// the real engine, minimal DOM). "Today" is fixed with node:test's Date mock.
import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import {
  MODULE_DIR, setUp, mountModule, navigateAway, createFakeService, exercise, routine, routineItem,
  plannedSession, settle, click, submit, isShown
} from "./module-harness.mjs";
import { buildSnapshotItems, validatePlannedSession } from "../../public/modules/fitnessPlanner/fitnessPlanner.engine.js";

const controller = await import(new URL("fitnessPlanner.js", MODULE_DIR));

beforeEach(() => {
  mock.timers.reset();
  mock.timers.enable({ apis: ["Date"], now: new Date(2026, 9, 14, 10, 0) }); // Wed; week of Mon 12 Oct
});
afterEach(() => mock.timers.reset());

/* ---------- Helpers ---------- */

const q = (root, selector) => root.querySelector(selector);
const hook = (root, name) => q(root, `[data-fp-${name}]`);
const action = (root, name) => q(root, `[data-fp-action="${name}"]`);
const day = (root, date) => q(hook(root, "week-days"), `[data-fp-date="${date}"]`);
const sessionRow = (root, id) => q(hook(root, "week-days"), `[data-fp-planned-id="${id}"]`);
const sessionAction = (root, id, name) => q(sessionRow(root, id), `[data-fp-action="${name}"]`);
const sessionIds = (root, date) => day(root, date).querySelectorAll("[data-fp-planned-id]").map(li => li.dataset.fpPlannedId);
const addButton = (root, date) => q(day(root, date), "[data-fp-action=\"add-manual\"]");
const statusBadge = (root, id) => q(sessionRow(root, id), "[data-fp-badge=\"status\"]").textContent;
const noticeText = root => hook(root, "week-notice-text").textContent;
const calls = (svc, op) => svc.plannedCalls.filter(call => call.op === op);
const ops = svc => svc.plannedCalls.map(call => call.op);

async function open(svc) {
  setUp({ service: svc });
  const root = mountModule();
  await controller.init();
  return root;
}

async function press(root, id, name) {
  click(sessionAction(root, id, name));
  await settle();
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
const legs = () => routine({
  id: "rt-legs", name: "Legs",
  items: [routineItem({ occurrenceId: "occlegs00001", exerciseId: "ex-squat", targetWeight: null })]
});
const oldSplit = () => routine({ id: "rt-old", name: "Old split", isArchived: true, items: [] });

const MON = "2026-10-12";
const ID = `${MON}_slotaaaaaaa1`;
/** The planned session under test: Monday, PLANNED, with an unknown field and audit dates. */
const target = (overrides = {}) => plannedSession({
  note: "kept as is",
  createdAt: new Date(Date.UTC(2026, 9, 10, 9, 0, 0)),
  updatedAt: new Date(Date.UTC(2026, 9, 11, 9, 0, 0)),
  ...overrides
});
const other = () => plannedSession({
  id: "other-manual", origin: "MANUAL", templateSlotId: null, weekStart: null, localDate: "2026-10-13",
  routineId: "rt-legs", routineName: "Legs"
});

function service(options = {}) {
  return createFakeService([bench(), squat()], {
    routines: [routine(), legs(), oldSplit()],
    planned: [target(), other()],
    ...options
  });
}

/* ---------- Move ---------- */

describe("move", () => {
  it("moves a PLANNED session after a fresh read; only localDate changes", async () => {
    const svc = service();
    const root = await open(svc);
    await press(root, ID, "move-session");
    assert.deepEqual(calls(svc, "get"), [{ op: "get", id: ID }], "fresh read first");
    assert.equal(isShown(hook(root, "move-form")), true);
    assert.equal(hook(root, "move-title").textContent, "Move \"Upper body A\" on Mon 12 Oct");
    assert.equal(hook(root, "move-date").value, MON, "starts at the current date");

    hook(root, "move-date").value = "2026-10-15";
    submit(hook(root, "move-form"));
    assert.deepEqual(calls(svc, "update").map(call => call.changes), [{ localDate: "2026-10-15" }]);
    assert.deepEqual(svc.plannedStore.get(ID), { ...target(), localDate: "2026-10-15" }, "everything else is unchanged");
    assert.deepEqual(svc.plannedStore.get("other-manual"), other());
    assert.equal(isShown(hook(root, "move-form")), false);
    await settle();
    assert.equal(ops(svc).at(-1), "list", "the week is reloaded");
    assert.deepEqual(sessionIds(root, MON), []);
    assert.deepEqual(sessionIds(root, "2026-10-15"), [ID]);
    assert.equal(q(sessionRow(root, ID), "[data-fp-moved]").textContent, "Moved from Mon 12 Oct");
    assert.equal(noticeText(root), "\"Upper body A\" moved from Mon 12 Oct to Thu 15 Oct.");
  });

  it("refuses the same date and invalid dates without writing, and keeps the form", async () => {
    const svc = service();
    const root = await open(svc);
    await press(root, ID, "move-session");
    submit(hook(root, "move-form"));
    assert.match(hook(root, "move-error").textContent, /Choose a different date\. The session is already on Mon 12 Oct\./);
    assert.equal(hook(root, "move-date").getAttribute("aria-invalid"), "true");
    hook(root, "move-date").value = "2026-02-30";
    submit(hook(root, "move-form"));
    assert.equal(hook(root, "move-error").textContent, "Enter a valid date.");
    assert.equal(isShown(hook(root, "move-form")), true);
    assert.deepEqual(calls(svc, "update"), []);
  });

  it("moves outside the displayed week", async () => {
    const svc = service();
    const root = await open(svc);
    await press(root, ID, "move-session");
    hook(root, "move-date").value = "2026-11-03";
    submit(hook(root, "move-form"));
    await settle();
    assert.equal(sessionRow(root, ID), null, "no longer in this week");
    assert.equal(svc.plannedStore.get(ID).localDate, "2026-11-03");
    assert.equal(svc.plannedStore.get(ID).originalLocalDate, MON);
    assert.equal(svc.plannedStore.get(ID).weekStart, MON, "template identity unchanged");
    assert.match(noticeText(root), /to Tue 3 Nov/);
  });

  it("shows the pending state, and a rejected write restores the form with the entered date", async () => {
    const svc = service({ autoAck: false });
    const root = await open(svc);
    await press(root, ID, "move-session");
    hook(root, "move-date").value = "2026-10-16";
    submit(hook(root, "move-form"));
    await settle();
    assert.match(noticeText(root), /moved to Fri 16 Oct\. Saved on this device, syncing…/);
    assert.equal(q(sessionRow(root, ID), "[data-fp-session-sync]").textContent, "Saved on this device, syncing…");

    await quietly(async () => {
      svc.plannedWrites[0].reject(firestoreError("permission-denied"));
      await settle();
    });
    assert.match(noticeText(root), /was not moved\. Permission denied/);
    assert.equal(hook(root, "week-notice").classList.contains("fp-notice-error"), true);
    assert.equal(isShown(hook(root, "move-form")), true);
    assert.equal(hook(root, "move-date").value, "2026-10-16", "the user's date is kept");
    assert.match(hook(root, "move-error").textContent, /was not moved/);
    assert.equal(svc.plannedStore.get(ID).localDate, MON, "reverted");
    assert.deepEqual(sessionIds(root, MON), [ID], "reloaded");
    assert.equal(calls(svc, "update").length, 1, "not retried");
  });

  it("a double submit moves once", async () => {
    const svc = service();
    const root = await open(svc);
    await press(root, ID, "move-session");
    hook(root, "move-date").value = "2026-10-15";
    submit(hook(root, "move-form"));
    submit(hook(root, "move-form"));
    assert.equal(calls(svc, "update").length, 1);
  });
});

/* ---------- Fresh-read refusals (every action) ---------- */

describe("fresh read before every action", () => {
  const ACTIONS = ["move-session", "skip-session", "cancel-session", "refresh-session"];
  const cases = {
    missing: svc => { svc.plannedStore.delete(ID); },
    invalid: svc => { svc.plannedGetResult = { id: ID, invalid: true, reason: "items: bad" }; },
    started: svc => { svc.plannedGetResult = { ...target(), status: "STARTED", workoutSessionId: `p_${ID}` }; }
  };
  const messages = {
    missing: /"Upper body A" on Mon 12 Oct no longer exists\./,
    invalid: /could not be read, so it cannot be changed/,
    started: /is now started, so it can no longer be changed/
  };

  for (const name of ACTIONS) {
    for (const [kind, arrange] of Object.entries(cases)) {
      it(`${name} is refused when the session is ${kind}, and the week is reloaded`, async () => {
        const svc = service();
        const root = await open(svc);
        arrange(svc);
        if (kind === "started") svc.plannedStore.set(ID, svc.plannedGetResult);
        await press(root, ID, name);
        assert.match(noticeText(root), messages[kind]);
        assert.equal(isShown(hook(root, "move-form")), false);
        assert.equal(isShown(hook(root, "session-confirm")), false);
        assert.deepEqual(ops(svc).filter(op => ["update", "status", "create"].includes(op)), [], "no write");
        assert.equal(ops(svc).at(-1), "list", "the week is reloaded");
        if (kind === "started") {
          assert.equal(statusBadge(root, ID), "Started");
          assert.equal(sessionAction(root, ID, name), null, "the action disappears with the status change");
        }
      });
    }
  }

  it("a failed fresh read is reported and opens nothing", async () => {
    const svc = service();
    const root = await open(svc);
    svc.planFail.get = firestoreError("unavailable");
    await quietly(() => press(root, ID, "skip-session"));
    assert.match(noticeText(root), /could not be opened\. You appear to be offline/);
    assert.equal(isShown(hook(root, "session-confirm")), false);
  });

  it("actions and Add are disabled while a read or another action is open, so a double click reads once", async () => {
    const svc = service();
    const root = await open(svc);
    svc.planHold.get = true;
    click(sessionAction(root, ID, "skip-session"));
    assert.equal(sessionAction(root, ID, "move-session").disabled, true);
    click(sessionAction(root, ID, "skip-session"));
    click(sessionAction(root, "other-manual", "cancel-session"));
    svc.planHold.get = false;
    svc.planHeld.get.forEach(d => d.resolve());
    await settle();
    assert.equal(calls(svc, "get").length, 1);
    assert.equal(isShown(hook(root, "session-confirm")), true);
    for (const name of ["move-session", "skip-session", "cancel-session", "refresh-session"]) {
      assert.equal(sessionAction(root, "other-manual", name).disabled, true, name);
    }
    assert.equal(addButton(root, MON).disabled, true);
    click(action(root, "close-session-action"));
    assert.equal(sessionAction(root, "other-manual", "move-session").disabled, false);
  });
});

/* ---------- Skip and cancel ---------- */

for (const [kind, status, label, title, button] of [
  ["skip", "SKIPPED", "Skipped", "Skip \"Upper body A\" on Mon 12 Oct?", "Skip session"],
  ["cancel", "CANCELLED", "Cancelled", "Cancel \"Upper body A\" on Mon 12 Oct?", "Cancel session"]
]) {
  describe(kind, () => {
    it("asks for a confirmation that names the session and says it cannot be undone", async () => {
      const svc = service();
      const root = await open(svc);
      await press(root, ID, `${kind}-session`);
      assert.equal(isShown(hook(root, "session-confirm")), true);
      assert.equal(hook(root, "session-confirm-title").textContent, title);
      assert.match(hook(root, "session-confirm-text").textContent, /This cannot be undone\./);
      assert.equal(hook(root, "session-confirm-button").textContent, button);
      assert.equal(hook(root, "session-confirm-cancel").textContent, "Keep session");
      assert.deepEqual(calls(svc, "status"), [], "nothing is written before confirming");
    });

    it("dismissing the confirmation writes nothing", async () => {
      const svc = service();
      const root = await open(svc);
      await press(root, ID, `${kind}-session`);
      click(hook(root, "session-confirm-cancel"));
      assert.equal(isShown(hook(root, "session-confirm")), false);
      assert.deepEqual(calls(svc, "status"), []);
      assert.deepEqual(svc.plannedStore.get(ID), target());
    });

    it(`confirming sets ${status} only; the session stays visible, muted, with no actions`, async () => {
      const svc = service();
      const root = await open(svc);
      await press(root, ID, `${kind}-session`);
      click(hook(root, "session-confirm-button"));
      assert.deepEqual(calls(svc, "status").map(call => [call.id, call.to]), [[ID, status]]);
      assert.ok(calls(svc, "status")[0].now instanceof Date);
      assert.deepEqual(svc.plannedStore.get(ID), { ...target(), status }, "unrelated fields are preserved");
      assert.deepEqual(svc.plannedStore.get("other-manual"), other());
      await settle();
      assert.equal(statusBadge(root, ID), label);
      assert.equal(sessionRow(root, ID).classList.contains("fp-session-muted"), true);
      assert.equal(sessionRow(root, ID).querySelectorAll("[data-fp-action]").length, 0);
      assert.match(noticeText(root), new RegExp(`"Upper body A" on Mon 12 Oct ${label.toLowerCase()}\\.$`));
    });

    it("shows the pending state; a rejected write is reported, reverted, and reloaded", async () => {
      const svc = service({ autoAck: false });
      const root = await open(svc);
      await press(root, ID, `${kind}-session`);
      click(hook(root, "session-confirm-button"));
      await settle();
      assert.match(noticeText(root), /Saved on this device, syncing…/);
      assert.equal(q(sessionRow(root, ID), "[data-fp-session-sync]") !== null, true);
      await quietly(async () => {
        svc.plannedWrites[0].reject(firestoreError("permission-denied"));
        await settle();
      });
      assert.match(noticeText(root), new RegExp(`was not ${label.toLowerCase()}\\. Permission denied`));
      assert.equal(statusBadge(root, ID), "Planned");
      assert.equal(q(sessionRow(root, ID), "[data-fp-session-sync]"), null);
      assert.equal(calls(svc, "status").length, 1, "not retried");
    });

    it("a double confirm writes once", async () => {
      const svc = service();
      const root = await open(svc);
      await press(root, ID, `${kind}-session`);
      click(hook(root, "session-confirm-button"));
      click(hook(root, "session-confirm-button"));
      assert.equal(calls(svc, "status").length, 1);
    });
  });
}

it("skip and cancel use different wording", () => {
  const session = target();
  const skip = controller.confirmCopy({ kind: "skip", session });
  const cancel = controller.confirmCopy({ kind: "cancel", session });
  for (const key of ["title", "text", "confirm"]) assert.notEqual(skip[key], cancel[key], key);
  assert.match(skip.text, /did not train/);
  assert.match(cancel.text, /out of your plan/);
});

/* ---------- Refresh from routine ---------- */

describe("refresh from routine", () => {
  const edited = () => routine({
    name: "Upper body B",
    items: [
      routineItem({ targetSets: 5, repMin: 5, repMax: 5, targetWeight: 80 }),
      routineItem({ occurrenceId: "occbbbbbbbb2", exerciseId: "ex-squat", order: 1, targetWeight: null }),
      routineItem({ occurrenceId: "occcccccccc3", exerciseId: "ex-bench", order: 2, targetWeight: 40 })
    ]
  });

  it("re-reads the routine and exercises and confirms with the session, routine, and what changes", async () => {
    const svc = service();
    const root = await open(svc);
    svc.routineStore.set("rt-upper", edited());
    const exerciseReads = svc.calls.length;
    await press(root, ID, "refresh-session");
    assert.deepEqual(svc.routineCalls.at(-1), { op: "get", id: "rt-upper" }, "the session's own routine, read fresh");
    assert.equal(svc.calls.length, exerciseReads + 1, "exercises read fresh");
    assert.equal(hook(root, "session-confirm-title").textContent, "Refresh \"Upper body A\" on Mon 12 Oct from its routine?");
    assert.match(hook(root, "session-confirm-text").textContent,
      /\(1 exercise\) will be replaced by the current version of the routine "Upper body B" \(3 exercises\), and the session will be named "Upper body B"/);
    assert.equal(hook(root, "session-confirm-button").textContent, "Refresh session");
    assert.deepEqual(calls(svc, "update"), []);
  });

  it("confirming replaces only items and routineName; everything else is unchanged", async () => {
    const svc = service();
    const root = await open(svc);
    svc.routineStore.set("rt-upper", edited());
    const routinesBefore = structuredClone([...svc.routineStore.values()]);
    await press(root, ID, "refresh-session");
    click(hook(root, "session-confirm-button"));

    const [{ changes }] = calls(svc, "update");
    assert.deepEqual(Object.keys(changes).sort(), ["items", "routineName"], "routineId is never sent");
    const expected = buildSnapshotItems(edited(), { "ex-bench": bench(), "ex-squat": squat() });
    assert.deepEqual(changes.items, expected);
    assert.deepEqual(svc.plannedStore.get(ID), { ...target(), routineName: "Upper body B", items: expected });
    validatePlannedSession(svc.plannedStore.get(ID));
    assert.deepEqual(svc.plannedStore.get("other-manual"), other(), "other sessions are unchanged");
    assert.deepEqual([...svc.routineStore.values()], routinesBefore, "the routine is unchanged");
    assert.equal(svc.routineCalls.filter(call => call.op === "save").length, 0);
    await settle();
    assert.equal(q(sessionRow(root, ID), ".fp-session-name").textContent, "Upper body B");
    assert.equal(q(sessionRow(root, ID), ".fp-session-meta").textContent, "3 exercises");
    assert.equal(noticeText(root), "\"Upper body A\" on Mon 12 Oct refreshed from its routine.");
  });

  it("dismissing writes nothing", async () => {
    const svc = service();
    const root = await open(svc);
    await press(root, ID, "refresh-session");
    assert.equal(hook(root, "session-confirm-cancel").textContent, "Keep current version");
    click(hook(root, "session-confirm-cancel"));
    assert.deepEqual(calls(svc, "update"), []);
  });

  const refusals = {
    "a missing routine": [svc => svc.routineStore.delete("rt-upper"), /cannot be refreshed\. Its routine no longer exists\./],
    "an unreadable routine": [svc => { svc.routineGetResult = { id: "rt-upper", invalid: true, reason: "name: bad" }; },
      /cannot be refreshed\. Its routine could not be read \(name: bad\)\./],
    "an archived routine": [svc => svc.routineStore.set("rt-upper", routine({ isArchived: true })),
      /cannot be refreshed\. The routine "Upper body A" is archived, so it cannot be used\./],
    "a missing exercise": [svc => svc.routineStore.set("rt-upper", routine({ items: [routineItem({ exerciseId: "ex-gone" })] })),
      /cannot be used: Exercise not found: ex-gone\. Fix the routine first\./],
    "an unreadable exercise": [svc => { svc.store.delete("ex-squat"); svc.invalid = [{ id: "ex-squat", invalid: true, reason: "bad" }]; },
      /cannot be used: Exercise not found: ex-squat\./]
  };
  for (const [name, [arrange, message]] of Object.entries(refusals)) {
    it(`refuses ${name} without a confirmation or write`, async () => {
      const svc = service();
      const root = await open(svc);
      arrange(svc);
      await press(root, ID, "refresh-session");
      assert.match(noticeText(root), message);
      assert.equal(isShown(hook(root, "session-confirm")), false);
      assert.deepEqual(calls(svc, "update"), []);
      assert.deepEqual(svc.plannedStore.get(ID), target());
    });
  }

  it("keeps archived exercises the routine still references (§6.3)", async () => {
    const svc = service();
    const root = await open(svc);
    svc.store.set("ex-bench", { ...bench(), isArchived: true, name: "Bench (old)" });
    await press(root, ID, "refresh-session");
    click(hook(root, "session-confirm-button"));
    assert.equal(calls(svc, "update")[0].changes.items.occaaaaaaaa1.exerciseName, "Bench (old)");
  });

  it("a routine read failure is reported", async () => {
    const svc = service();
    const root = await open(svc);
    svc.routineFail.get = firestoreError("unavailable");
    await quietly(() => press(root, ID, "refresh-session"));
    assert.match(noticeText(root), /cannot be refreshed\. Its routine could not be read\. You appear to be offline/);
    assert.equal(isShown(hook(root, "session-confirm")), false);
  });

  it("shows the pending state, reports a rejected write, and writes once on a double confirm", async () => {
    const svc = service({ autoAck: false });
    const root = await open(svc);
    svc.routineStore.set("rt-upper", edited());
    await press(root, ID, "refresh-session");
    click(hook(root, "session-confirm-button"));
    click(hook(root, "session-confirm-button"));
    assert.equal(calls(svc, "update").length, 1);
    await settle();
    assert.equal(q(sessionRow(root, ID), "[data-fp-session-sync]") !== null, true);
    await quietly(async () => {
      svc.plannedWrites[0].reject(firestoreError("permission-denied"));
      await settle();
    });
    assert.match(noticeText(root), /was not refreshed\. Permission denied/);
    assert.equal(q(sessionRow(root, ID), ".fp-session-name").textContent, "Upper body A", "reverted");
  });
});

/* ---------- Manual planned sessions ---------- */

describe("manual planned session", () => {
  async function openManual(root, date = "2026-10-15") {
    click(addButton(root, date));
    await settle();
    assert.equal(isShown(hook(root, "manual-form")), true, "manual form open");
  }

  it("defaults to the day it is added from, offers active routines only, and creates a MANUAL session", async () => {
    const svc = service();
    const root = await open(svc);
    assert.equal(addButton(root, "2026-10-15").getAttribute("aria-label"), "Add a session on Thu 15 Oct");
    const routineLists = svc.routineCalls.filter(call => call.op === "list").length;
    await openManual(root);
    assert.equal(svc.routineCalls.filter(call => call.op === "list").length, routineLists + 1, "routines reloaded");
    assert.equal(hook(root, "manual-date").value, "2026-10-15");
    assert.deepEqual(hook(root, "manual-routine").children.map(o => o.value), ["rt-legs", "rt-upper"], "no archived routine");

    hook(root, "manual-date").value = "2026-10-17";
    hook(root, "manual-routine").value = "rt-legs";
    const routineGets = svc.routineCalls.filter(call => call.op === "get").length;
    submit(hook(root, "manual-form"));
    submit(hook(root, "manual-form"));
    await settle();
    assert.equal(svc.routineCalls.filter(call => call.op === "get").length, routineGets + 1, "the second submit does nothing");

    const creates = calls(svc, "create");
    assert.equal(creates.length, 1, "one creation per submit");
    assert.deepEqual(creates[0].planned, {
      schemaVersion: 1,
      origin: "MANUAL",
      templateSlotId: null,
      weekStart: null,
      localDate: "2026-10-17",
      originalLocalDate: "2026-10-17",
      routineId: "rt-legs",
      routineName: "Legs",
      items: buildSnapshotItems(legs(), { "ex-bench": bench(), "ex-squat": squat() }),
      status: "PLANNED",
      workoutSessionId: null
    });
    assert.equal("id" in creates[0].planned, false, "no client document ID");
    assert.equal(svc.routineCalls.filter(call => call.op === "get").at(-1).id, "rt-legs", "routine read fresh");
    assert.equal(isShown(hook(root, "manual-form")), false);
    assert.deepEqual(sessionIds(root, "2026-10-17"), ["manual0001"], "the week is reloaded");
    assert.equal(q(sessionRow(root, "manual0001"), "[data-fp-badge=\"manual\"]").textContent, "Manual");
    assert.equal(noticeText(root), "\"Legs\" on Sat 17 Oct added.");
  });

  it("allows any date, including outside the displayed week and in the past", async () => {
    const svc = service();
    const root = await open(svc);
    await openManual(root);
    hook(root, "manual-date").value = "2025-01-06";
    submit(hook(root, "manual-form"));
    await settle();
    assert.equal(calls(svc, "create")[0].planned.localDate, "2025-01-06");
  });

  it("refuses an invalid date or a routine that is no longer offered", async () => {
    const svc = service();
    const root = await open(svc);
    await openManual(root);
    hook(root, "manual-date").value = "2026-13-01";
    submit(hook(root, "manual-form"));
    assert.equal(hook(root, "manual-error").textContent, "Enter a valid date.");
    hook(root, "manual-date").value = "2026-10-15";
    const forced = document.createElement("option");
    forced.value = "rt-old";
    hook(root, "manual-routine").append(forced);
    hook(root, "manual-routine").value = "rt-old";
    submit(hook(root, "manual-form"));
    await settle();
    assert.equal(hook(root, "manual-error").textContent, "Choose an active routine.");
    assert.deepEqual(calls(svc, "create"), []);
  });

  const refusals = {
    "missing": [svc => svc.routineStore.delete("rt-upper"), /The session was not added\. Its routine no longer exists\./],
    "unreadable": [svc => { svc.routineGetResult = { id: "rt-upper", invalid: true, reason: "name: bad" }; }, /could not be read \(name: bad\)/],
    "archived meanwhile": [svc => svc.routineStore.set("rt-upper", routine({ isArchived: true })), /is archived, so it cannot be used/],
    "referencing a missing exercise": [svc => svc.store.delete("ex-squat"), /cannot be used: Exercise not found: ex-squat\./]
  };
  for (const [name, [arrange, message]] of Object.entries(refusals)) {
    it(`refuses a routine that is ${name} on the fresh read, keeping the form`, async () => {
      const svc = service();
      const root = await open(svc);
      await openManual(root);
      hook(root, "manual-routine").value = "rt-upper";
      arrange(svc);
      submit(hook(root, "manual-form"));
      await settle();
      assert.match(hook(root, "manual-error").textContent, message);
      assert.equal(isShown(hook(root, "manual-form")), true);
      assert.equal(hook(root, "manual-date").value, "2026-10-15");
      assert.deepEqual(calls(svc, "create"), []);
      assert.equal(hook(root, "manual-submit").disabled, false, "the user can correct and resubmit");
    });
  }

  it("a rejected write is reported, never retried, and the form reopens with the entered values", async () => {
    const svc = service({ autoAck: false });
    const root = await open(svc);
    await openManual(root);
    hook(root, "manual-date").value = "2026-10-16";
    hook(root, "manual-routine").value = "rt-upper";
    submit(hook(root, "manual-form"));
    await settle();
    assert.match(noticeText(root), /"Upper body A" on Fri 16 Oct added\. Saved on this device, syncing…/);
    await quietly(async () => {
      svc.plannedWrites[0].reject(firestoreError("permission-denied"));
      await settle();
    });
    assert.match(noticeText(root), /was not added\. Permission denied/);
    assert.equal(isShown(hook(root, "manual-form")), true);
    assert.equal(hook(root, "manual-date").value, "2026-10-16");
    assert.equal(hook(root, "manual-routine").value, "rt-upper");
    assert.match(hook(root, "manual-error").textContent, /was not added/);
    assert.equal(svc.plannedStore.has("manual0001"), false, "reverted");
    await settle();
    assert.equal(calls(svc, "create").length, 1, "never retried automatically");
  });

  it("shows the empty state and cannot submit without an active routine", async () => {
    const svc = createFakeService([bench()], { routines: [oldSplit()] });
    const root = await open(svc);
    await openManual(root);
    assert.equal(isShown(hook(root, "manual-empty")), true);
    assert.equal(hook(root, "manual-submit").disabled, true);
    submit(hook(root, "manual-form"));
    await settle();
    assert.deepEqual(calls(svc, "create"), []);
  });

  it("does not open when routines cannot be loaded", async () => {
    const svc = service();
    const root = await open(svc);
    svc.routineFail.list = firestoreError("unavailable");
    await quietly(async () => { click(addButton(root, MON)); await settle(); });
    assert.equal(isShown(hook(root, "manual-form")), false);
    assert.match(noticeText(root), /Routines could not be loaded, so a session cannot be added/);
  });

  it("Back closes the form; closing while the routine is being read creates nothing", async () => {
    const svc = service();
    const root = await open(svc);
    await openManual(root);
    svc.routineHold.get = true;
    submit(hook(root, "manual-form"));
    assert.equal(hook(root, "manual-submit").disabled, true, "disabled while saving");
    click(action(root, "close-manual"));
    svc.routineHeld.get.forEach(d => d.resolve());
    await settle();
    assert.equal(isShown(hook(root, "manual-form")), false);
    assert.deepEqual(calls(svc, "create"), []);
  });
});

/* ---------- Lifecycle and safety ---------- */

describe("session actions: lifecycle and safety", () => {
  it("a fresh read that resolves after navigation opens nothing and writes nothing", async () => {
    const svc = service();
    const root = await open(svc);
    svc.planHold.get = true;
    click(sessionAction(root, ID, "skip-session"));
    navigateAway();
    svc.planHeld.get[0].resolve();
    await settle();
    assert.equal(isShown(hook(root, "session-confirm")), false);
    assert.deepEqual(calls(svc, "status"), []);
  });

  it("a write rejected after navigation does not touch the new view or reopen a form", async () => {
    const svc = service({ autoAck: false });
    const root = await open(svc);
    await press(root, ID, "move-session");
    hook(root, "move-date").value = "2026-10-15";
    submit(hook(root, "move-form"));
    navigateAway();
    svc.autoAck = true;
    const newRoot = await open(svc);
    const before = svc.plannedCalls.length;
    await quietly(async () => {
      svc.plannedWrites[0].reject(firestoreError("permission-denied"));
      await settle();
    });
    assert.equal(isShown(hook(newRoot, "week-notice")), false);
    assert.equal(isShown(hook(newRoot, "move-form")), false);
    assert.equal(svc.plannedCalls.length, before, "the old context does not reload");
  });

  it("re-initialization does not accumulate listeners or duplicate writes", async () => {
    const svc = service();
    await open(svc);
    navigateAway();
    await open(svc);
    navigateAway();
    const root = await open(svc);
    await press(root, ID, "cancel-session");
    click(hook(root, "session-confirm-button"));
    await settle(); // the week reloads after the write
    click(addButton(root, "2026-10-16"));
    await settle();
    submit(hook(root, "manual-form"));
    await settle();
    assert.equal(calls(svc, "status").length, 1);
    assert.equal(calls(svc, "create").length, 1);
    assert.equal(calls(svc, "get").length, 1);
    assert.equal(root.listenerCount("click"), 1);
    assert.equal(root.listenerCount("submit"), 1);
  });

  it("renders routine names in confirmations and forms as text, never as markup", async () => {
    const svc = service({ planned: [target({ routineName: "<img src=x onerror=alert(1)>" })] });
    const root = await open(svc);
    await press(root, ID, "cancel-session");
    assert.equal(hook(root, "session-confirm-title").textContent, "Cancel \"<img src=x onerror=alert(1)>\" on Mon 12 Oct?");
    assert.equal(root.querySelectorAll("img").length, 0);
  });

  it("manualSessionFrom builds a valid MANUAL session without an id", () => {
    const items = buildSnapshotItems(routine(), { "ex-bench": bench(), "ex-squat": squat() });
    const planned = controller.manualSessionFrom({ localDate: "2026-10-20", routine: routine(), items });
    validatePlannedSession(planned);
    assert.equal("id" in planned, false);
    assert.equal(planned.originalLocalDate, planned.localDate);
  });
});
