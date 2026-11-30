// /modules/fitnessPlanner/fitnessPlanner.js
//
// UI controller for the Fitness Planner (technical design v1.1, §4.3, §4.6).
// The router injects fitnessPlanner.html into #content and calls init() on
// every visit; it never tears modules down and the ES module stays cached.
// So the only module-level state is `current`, the active context, and every
// listener and subscription belongs to that context.

import { auth, db } from "../../js/firebase.js";
import { getCurrentUser } from "../../js/auth.js";
import { createFitnessService, classifyError, ErrorCategory, PlannedSessionIssue } from "./fitnessPlanner.service.js";
import {
  SCHEMA_VERSION, TrackingType, Laterality, ValidationError, createLocalId,
  PlannedSessionStatus, PlannedSessionOrigin, TemplateSkipReason, WorkoutStatus, WorkoutOrigin, ItemSource, Side,
  todayLocal, addDays, weekStartOf, weekDates, isoWeekday, parseLocalDate, compareLocalDates,
  isValidLocalDate, buildSnapshotItems, buildAddedItem, buildSetId, WeightUnit, countUnfinishedSets
} from "./fitnessPlanner.engine.js";

const ROOT_ID = "fitness-planner";

/** The active module context (§4.6 rule 1). */
let current = null;

/* ===============================
   MODULE CONTEXT (§4.6)
================================ */

/**
 * Owns everything one visit to the module creates. `dispose()` aborts every
 * listener registered with `abort.signal` and calls every tracked unsubscribe.
 * Snapshot callbacks and awaited continuations must check `alive()` first.
 * Exported for the lifecycle tests; the router only calls init().
 */
export function createContext(root) {
  const context = {
    root,
    service: null,
    abort: new AbortController(),
    unsubscribers: [],
    disposed: false,

    alive() {
      return !this.disposed && this.root.isConnected;
    },

    /** Tracks an onSnapshot unsubscribe; releases it at once if already disposed. */
    track(unsubscribe) {
      if (this.disposed) {
        callSafely(unsubscribe);
      } else {
        this.unsubscribers.push(unsubscribe);
      }
      return unsubscribe;
    },

    dispose() {
      if (this.disposed) return;
      this.disposed = true;
      this.abort.abort();
      this.unsubscribers.splice(0).forEach(callSafely);
    }
  };
  return context;
}

function callSafely(unsubscribe) {
  try {
    unsubscribe();
  } catch (error) {
    console.error("Fitness Planner: unsubscribe failed", error);
  }
}

/* ===============================
   INIT
================================ */

export async function init() {
  current?.dispose();
  current = null;

  const root = document.getElementById(ROOT_ID);
  if (!root) return;

  const ctx = createContext(root);
  ctx.library = createLibraryState();
  ctx.routines = createRoutineState();
  ctx.template = createTemplateState();
  ctx.week = createWeekState(todayLocal(new Date()));
  ctx.workout = createWorkoutState();
  current = ctx;

  bindEvents(ctx);

  // The HTML and JS are cached separately, so an outdated HTML copy can arrive
  // with newer JS. Report that instead of failing on a missing element.
  if (!hasParts(ctx, SHELL_PARTS)) {
    console.error("Fitness Planner: module markup is missing; reload the page.");
    return;
  }
  if (!hasParts(ctx, LIBRARY_PARTS) || !hasParts(ctx, ROUTINE_PARTS) || !hasParts(ctx, TEMPLATE_PARTS) ||
      !hasParts(ctx, WEEK_PARTS) || !hasParts(ctx, WORKOUT_PARTS) || !hasFormFields(ctx)) {
    console.error("Fitness Planner: module markup is out of date; reload the page.");
    renderError(ctx, OUTDATED_MARKUP_MESSAGE);
    return;
  }

  setUpExerciseForm(ctx);
  setUpTemplateForm(ctx);
  renderLoading(ctx);

  try {
    // §4.5: resolve the user once per initialization; services use the bound uid.
    const uid = auth.currentUser?.uid ?? (await getCurrentUser())?.uid;
    if (!ctx.alive()) { ctx.dispose(); return; }

    if (!uid) {
      renderError(ctx, "You need to be signed in to use the Fitness Planner.");
      return;
    }

    ctx.service = createFitnessService({ db, uid });
    renderReady(ctx);
    renderWorkout(ctx);
  } catch (error) {
    console.error("Fitness Planner: initialization failed", error);
    if (ctx.alive()) renderError(ctx, "The Fitness Planner could not be loaded.");
    return;
  }

  await Promise.all([loadExercises(ctx), loadRoutines(ctx), loadTemplate(ctx), loadWeek(ctx)]);
}

/* ===============================
   EVENTS
   Delegated listeners on the root (§4.6 rule 5). Fitness markup uses
   data-fp-action, never data-route (rule 6).
================================ */

const actions = Object.freeze({
  retry: () => init(),
  "reload-exercises": ctx => loadExercises(ctx),
  "add-exercise": ctx => { if (!isBusy(ctx.library)) openForm(ctx, { mode: "create", loaded: null }); },
  "edit-exercise": (ctx, target) => beginEdit(ctx, target.dataset.fpId),
  "archive-exercise": (ctx, target) => beginArchive(ctx, target.dataset.fpId),
  "cancel-form": ctx => closeForm(ctx),
  "confirm-archive": ctx => confirmArchive(ctx),
  "cancel-archive": ctx => closeConfirm(ctx),
  "reload-routines": ctx => loadRoutines(ctx),
  "add-routine": ctx => openRoutineEditor(ctx, null),
  "edit-routine": (ctx, target) => openRoutineEditor(ctx, target.dataset.fpId),
  "cancel-routine": ctx => closeRoutineEditor(ctx),
  "add-occurrence": ctx => addOccurrence(ctx),
  "move-occurrence-up": (ctx, target) => moveOccurrence(ctx, target.dataset.fpId, -1),
  "move-occurrence-down": (ctx, target) => moveOccurrence(ctx, target.dataset.fpId, 1),
  "remove-occurrence": (ctx, target) => removeOccurrence(ctx, target.dataset.fpId),
  "reload-template": ctx => loadTemplate(ctx),
  "edit-template": ctx => openTemplateEditor(ctx),
  "cancel-template": ctx => closeTemplateEditor(ctx),
  "add-slot": ctx => addSlot(ctx),
  "move-slot-up": (ctx, target) => moveTemplateSlot(ctx, target.dataset.fpId, -1),
  "move-slot-down": (ctx, target) => moveTemplateSlot(ctx, target.dataset.fpId, 1),
  "remove-slot": (ctx, target) => removeSlot(ctx, target.dataset.fpId),
  "reload-week": ctx => loadWeek(ctx),
  "week-prev": ctx => showWeek(ctx, addDays(ctx.week.weekStart, -7)),
  "week-this": ctx => showWeek(ctx, weekStartOf(todayLocal(new Date()))),
  "week-next": ctx => showWeek(ctx, addDays(ctx.week.weekStart, 7)),
  "apply-template": ctx => applyTemplate(ctx),
  "move-session": (ctx, target) => beginMove(ctx, target.dataset.fpId),
  "skip-session": (ctx, target) => beginStatusChange(ctx, target.dataset.fpId, "skip"),
  "cancel-session": (ctx, target) => beginStatusChange(ctx, target.dataset.fpId, "cancel"),
  "refresh-session": (ctx, target) => beginRefresh(ctx, target.dataset.fpId),
  "confirm-session-action": ctx => confirmSessionAction(ctx),
  "close-session-action": ctx => closeSessionAction(ctx),
  "add-manual": (ctx, target) => openManual(ctx, target.dataset.fpDate),
  "close-manual": ctx => closeManual(ctx),
  "start-session": (ctx, target) => startPlanned(ctx, target.dataset.fpId, "start"),
  "resume-session": (ctx, target) => startPlanned(ctx, target.dataset.fpId, "resume"),
  "open-unplanned": ctx => openUnplanned(ctx),
  "close-unplanned": ctx => closeUnplanned(ctx),
  "open-workout": (ctx, target) => openBlockingWorkout(ctx, target.dataset.fpId),
  "close-workout": ctx => closeWorkout(ctx),
  "reload-workout": ctx => reloadWorkout(ctx),
  "discard-set": (ctx, target) => discardFailedSet(ctx, target.dataset.fpEntry),
  "edit-set": (ctx, target) => openCorrection(ctx, target.dataset.fpId),
  "cancel-edit": ctx => closeCorrection(ctx),
  "remove-set": (ctx, target) => askRemoveSet(ctx, target.dataset.fpId),
  "keep-set": (ctx, target) => keepSet(ctx, target.dataset.fpId),
  "confirm-remove": (ctx, target) => removeSet(ctx, target.dataset.fpId),
  "open-add-exercise": ctx => openAddExercise(ctx),
  "close-add-exercise": ctx => closeAddExercise(ctx),
  "open-complete": ctx => openFinish(ctx, "complete"),
  "open-abandon": ctx => openFinish(ctx, "abandon"),
  "close-finish": ctx => closeFinish(ctx),
  "confirm-finish": ctx => confirmFinish(ctx)
});

function bindEvents(ctx) {
  ctx.root.addEventListener("click", event => {
    if (!ctx.alive()) { ctx.dispose(); return; }
    const target = event.target.closest?.("[data-fp-action]");
    if (!target || !ctx.root.contains(target)) return;
    const name = target.dataset.fpAction;
    if (Object.hasOwn(actions, name)) actions[name](ctx, target);
  }, { signal: ctx.abort.signal });

  ctx.root.addEventListener("submit", event => {
    event.preventDefault();
    if (!ctx.alive()) { ctx.dispose(); return; }
    if (event.target.closest?.("[data-fp-form]")) saveForm(ctx);
    else if (event.target.closest?.("[data-fp-routine-form]")) saveRoutineForm(ctx);
    else if (event.target.closest?.("[data-fp-template-form]")) saveTemplateForm(ctx);
    else if (event.target.closest?.("[data-fp-move-form]")) saveMove(ctx);
    else if (event.target.closest?.("[data-fp-manual-form]")) saveManual(ctx);
    else if (event.target.closest?.("[data-fp-unplanned-form]")) startUnplanned(ctx);
    else if (event.target.closest?.("[data-fp-set-form]")) logSet(ctx, event.target.closest("[data-fp-set-form]").dataset.fpEntry);
    else if (event.target.closest?.("[data-fp-edit-form]")) saveCorrection(ctx);
    else if (event.target.closest?.("[data-fp-add-form]")) addExercise(ctx);
  }, { signal: ctx.abort.signal });

  // Task 7B: typed set values are kept in the view state, so re-renders driven
  // by snapshots never lose them. No re-render here (it would move the caret).
  ctx.root.addEventListener("input", event => {
    if (!ctx.alive()) { ctx.dispose(); return; }
    trackEntryInput(ctx, event.target);
  }, { signal: ctx.abort.signal });
}

/* ===============================
   RENDERING
   Static markup lives in fitnessPlanner.html; dynamic text uses textContent (§4.7).
================================ */

function part(ctx, name) {
  return ctx.root.querySelector(`[data-fp-${name}]`);
}

/** Every part() the shell, the library, routines, template, and week plan use; checked by init(). */
const SHELL_PARTS = Object.freeze(["status", "error", "error-message", "main"]);
const LIBRARY_PARTS = Object.freeze([
  "add", "notice", "form", "form-title", "form-error", "confirm", "confirm-title", "confirm-error",
  "confirm-cancel", "library-loading", "library-error", "library-error-message", "library-content",
  "active-list", "active-empty", "invalid", "invalid-summary", "invalid-list", "archived-section", "archived-list"
]);
const ROUTINE_PARTS = Object.freeze([
  "routine-add", "routine-notice", "routine-form", "routine-form-title", "routine-name", "routine-name-error",
  "occurrence-list", "occurrence-empty", "picker", "picker-select", "picker-empty", "routine-form-error",
  "routine-loading", "routine-error", "routine-error-message", "routine-content", "routine-list", "routine-empty",
  "routine-invalid", "routine-invalid-summary", "routine-invalid-list"
]);
const TEMPLATE_PARTS = Object.freeze([
  "template-edit", "template-notice", "template-form", "template-form-title", "slot-days", "slot-picker",
  "slot-weekday", "slot-routine", "slot-picker-empty", "template-form-error", "template-loading", "template-error",
  "template-error-message", "template-invalid", "template-invalid-reason", "template-content", "template-empty",
  "template-days"
]);
const WEEK_PARTS = Object.freeze([
  "week-label", "apply", "apply-hint", "week-notice", "week-notice-text", "apply-skipped", "week-loading",
  "week-error", "week-error-message", "week-content", "week-days", "week-invalid", "week-invalid-summary",
  "week-invalid-list", "move-form", "move-title", "move-date", "move-error", "session-confirm",
  "session-confirm-title", "session-confirm-text", "session-confirm-error", "session-confirm-button",
  "session-confirm-cancel", "manual-form", "manual-date", "manual-routine", "manual-empty", "manual-error",
  "manual-submit"
]);
const WORKOUT_PARTS = Object.freeze([
  "planning", "workout-start", "workout-notice", "workout-notice-text", "unplanned-form", "unplanned-reading",
  "unplanned-routine", "unplanned-blocking", "unplanned-blocking-list", "unplanned-unreadable", "unplanned-error",
  "unplanned-submit", "unplanned-back", "live", "live-title", "live-meta", "live-warning", "live-loading",
  "live-problem", "live-problem-text", "live-retry", "live-state", "live-sync", "live-items", "live-empty",
  "live-invalid", "live-invalid-summary", "live-invalid-list", "live-add", "add-open", "add-form", "add-loading",
  "add-exercise", "add-empty", "add-error", "add-submit", "add-cancel", "live-close", "live-outcome", "live-finish",
  "complete-open", "abandon-open", "finish-panel", "finish-title", "finish-text", "finish-summary", "finish-overall",
  "finish-warnings", "finish-error", "finish-confirm", "finish-cancel"
]);
const OUTDATED_MARKUP_MESSAGE =
  "This page has an outdated copy of the Fitness Planner. Reload the page. If this keeps happening, clear the browser's cached files.";

function hasParts(ctx, names) {
  return names.every(name => part(ctx, name) !== null);
}

function show(element, visible) {
  element?.classList.toggle("hidden", !visible);
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function renderLoading(ctx) {
  part(ctx, "status").textContent = "Loading…";
  show(part(ctx, "status"), true);
  show(part(ctx, "error"), false);
  show(part(ctx, "main"), false);
}

function renderReady(ctx) {
  show(part(ctx, "status"), false);
  show(part(ctx, "error"), false);
  show(part(ctx, "main"), true);
}

function renderError(ctx, message) {
  part(ctx, "error-message").textContent = message;
  show(part(ctx, "status"), false);
  show(part(ctx, "error"), true);
  show(part(ctx, "main"), false);
}

/* ===============================
   ERROR MESSAGES (§16)
   The service classifies errors; user-facing text belongs to the UI.
================================ */

const ERROR_MESSAGES = Object.freeze({
  [ErrorCategory.NOT_FOUND]: "The exercise no longer exists.",
  [ErrorCategory.INVALID_DOCUMENT]: "The stored exercise data could not be read.",
  [ErrorCategory.INVALID_STATE]: "This change is not allowed for the exercise in its current state.",
  [ErrorCategory.PERMISSION_DENIED]: "Permission denied. Try signing in again.",
  [ErrorCategory.UNAVAILABLE]: "You appear to be offline, and this data is not available on this device yet.",
  [ErrorCategory.FAILED_PRECONDITION]: "The database could not complete the request.",
  [ErrorCategory.RESOURCE_EXHAUSTED]: "Too many requests. Try again shortly.",
  [ErrorCategory.UNKNOWN]: "Something went wrong."
});

const ROUTINE_ERROR_MESSAGES = Object.freeze({
  [ErrorCategory.NOT_FOUND]: "The routine no longer exists.",
  [ErrorCategory.INVALID_DOCUMENT]: "The stored routine data could not be read.",
  [ErrorCategory.INVALID_STATE]: "This change is not allowed for the routine in its current state."
});

/** `overrides` replaces the exercise wording for another subject (routines). */
function errorMessage(error, overrides = {}) {
  const category = classifyError(error);
  if (category === ErrorCategory.VALIDATION) return error.message;
  return overrides[category] ?? ERROR_MESSAGES[category] ?? ERROR_MESSAGES[ErrorCategory.UNKNOWN];
}

/* ===============================
   EXERCISE LIBRARY (Task 4B; design §20.1, O6)
   Active exercises can be edited and archived. Archived exercises are listed
   separately and are read-only: no edit, restore, or delete (O6). Edits and
   archives start from a fresh getExercise() so `createdAt` and unknown fields
   are carried forward. Only one form, confirmation, or read is open at a time.
================================ */

const TRACKING_TYPE_LABELS = Object.freeze({
  [TrackingType.WEIGHT_AND_REPS]: "Weight and reps",
  [TrackingType.REPS_ONLY]: "Reps only"
});

const LATERALITY_LABELS = Object.freeze({
  [Laterality.BILATERAL]: "Bilateral",
  [Laterality.UNILATERAL]: "Unilateral (one side at a time)"
});

const FORM_FIELDS = Object.freeze(["name", "trackingType", "laterality", "equipment", "notes"]);

function createLibraryState() {
  return {
    exercises: new Map(), // id → valid exercise, as last read or saved
    invalid: [],          // { id, invalid, reason } from listExercises()
    loaded: false,
    loading: false,
    loadSeq: 0,
    loadError: null,
    reading: false,       // getExercise() for an edit or archive is in flight
    form: null,           // { mode: "create" | "edit", loaded }
    confirm: null,        // { exercise } awaiting archive confirmation
    syncing: new Map()    // id → number of writes not yet acknowledged
  };
}

function isBusy(library) {
  return library.loading || library.reading || library.form !== null || library.confirm !== null;
}

const labelFor = (labels, value) => labels[value] ?? value;

/** One-line summary shown under the name: tracking · laterality · equipment. */
export function describeExercise(exercise) {
  return [
    labelFor(TRACKING_TYPE_LABELS, exercise.trackingType),
    labelFor(LATERALITY_LABELS, exercise.laterality),
    exercise.equipment.join(", ")
  ].filter(text => text !== "").join(" · ");
}

/**
 * Form values → exercise for saveExercise(). New exercises get schemaVersion 1
 * and isArchived false; edits spread the loaded document so `id`, `createdAt`,
 * `isArchived`, and unknown fields are kept. The engine validates the result.
 */
export function exerciseFromForm(values, loaded = null) {
  const fields = {
    name: values.name.trim(),
    trackingType: values.trackingType,
    laterality: values.laterality,
    equipment: values.equipment.split(",").map(tag => tag.trim()).filter(tag => tag !== ""),
    notes: values.notes.trim()
  };
  return loaded === null
    ? { schemaVersion: SCHEMA_VERSION, ...fields, isArchived: false }
    : { ...loaded, ...fields };
}

async function loadExercises(ctx) {
  const library = ctx.library;
  const seq = ++library.loadSeq;
  library.loading = true;
  renderLibrary(ctx);

  try {
    const { docs, invalid } = await ctx.service.listExercises();
    if (!ctx.alive()) { ctx.dispose(); return; }
    if (seq !== library.loadSeq) return;
    library.exercises = new Map(docs.map(exercise => [exercise.id, exercise]));
    library.invalid = invalid;
    library.loaded = true;
    library.loadError = null;
  } catch (error) {
    if (!ctx.alive()) { ctx.dispose(); return; }
    if (seq !== library.loadSeq) return;
    console.error("Fitness Planner: loading exercises failed", error);
    library.loadError = `Exercises could not be loaded. ${errorMessage(error)}`;
  }
  library.loading = false;
  renderLibrary(ctx);
}

function renderLibrary(ctx) {
  if (!ctx.alive()) return;
  const library = ctx.library;
  const busy = isBusy(library);
  const ready = library.loaded && !library.loading && library.loadError === null;

  show(part(ctx, "library-loading"), library.loading);
  part(ctx, "library-error-message").textContent = library.loadError ?? "";
  show(part(ctx, "library-error"), !library.loading && library.loadError !== null);
  show(part(ctx, "library-content"), ready);
  part(ctx, "add").disabled = busy;

  const byName = [...library.exercises.values()].sort((a, b) => a.name.localeCompare(b.name));
  const active = byName.filter(exercise => !exercise.isArchived);
  const archived = byName.filter(exercise => exercise.isArchived);
  const item = exercise => exerciseItem(exercise, busy, library.syncing.has(exercise.id));

  part(ctx, "active-list").replaceChildren(...active.map(item));
  show(part(ctx, "active-empty"), active.length === 0);
  part(ctx, "archived-list").replaceChildren(...archived.map(item));
  show(part(ctx, "archived-section"), archived.length > 0);

  const count = library.invalid.length;
  part(ctx, "invalid-summary").textContent = count === 1
    ? "1 exercise record could not be read. It is not shown and has not been changed."
    : `${count} exercise records could not be read. They are not shown and have not been changed.`;
  part(ctx, "invalid-list").replaceChildren(...library.invalid.map(record =>
    element("li", "", `${record.id ?? "(unknown ID)"}: ${record.reason}`)));
  show(part(ctx, "invalid"), count > 0);

  // Routine summaries and the exercise picker show exercise names and archive state.
  renderRoutines(ctx);
}

function exerciseItem(exercise, busy, syncing) {
  const item = element("li", "fp-exercise");
  item.dataset.fpExerciseId = exercise.id;

  const body = element("div", "fp-exercise-body");
  const heading = element("div", "fp-exercise-heading");
  heading.append(element("span", "fp-exercise-name", exercise.name));
  if (exercise.isArchived) heading.append(element("span", "badge", "Archived"));
  if (syncing) heading.append(element("span", "fp-exercise-sync text-muted", "Saved on this device, syncing…"));
  body.append(heading, element("span", "fp-exercise-meta text-muted", describeExercise(exercise)));
  if (exercise.notes !== "") body.append(element("p", "fp-exercise-notes text-muted", exercise.notes));
  item.append(body);

  // O6: archived exercises are read-only, so they get no actions at all.
  if (!exercise.isArchived) {
    const buttons = element("div", "fp-exercise-actions");
    buttons.append(
      actionButton("edit-exercise", "Edit", exercise, busy),
      actionButton("archive-exercise", "Archive", exercise, busy)
    );
    item.append(buttons);
  }
  return item;
}

function actionButton(action, label, exercise, disabled) {
  const button = element("button", "btn-secondary btn-sm", label);
  button.type = "button";
  button.dataset.fpAction = action;
  button.dataset.fpId = exercise.id;
  button.setAttribute("aria-label", `${label} ${exercise.name}`);
  button.disabled = disabled;
  return button;
}

/* ---------- Notices and write states (§9.2) ---------- */

function setNotice(ctx, kind, message) {
  const notice = part(ctx, "notice");
  notice.textContent = message;
  notice.classList.toggle("fp-notice-error", kind === "error");
  show(notice, message !== "");
}

/**
 * Follows a write the service has applied locally. The UI is already updated;
 * `write` settles on server acknowledgement (pending while offline). On
 * rejection the change was not saved: report it, run `onFailure`, and reload.
 */
function followWrite(ctx, exercise, write, { saved, failed, onFailure }) {
  const library = ctx.library;
  const id = exercise.id;
  library.syncing.set(id, (library.syncing.get(id) ?? 0) + 1);
  renderLibrary(ctx);
  const settle = () => {
    const remaining = library.syncing.get(id) - 1;
    if (remaining > 0) library.syncing.set(id, remaining);
    else library.syncing.delete(id);
  };

  write.then(() => {
    if (!ctx.alive()) { ctx.dispose(); return; }
    settle();
    setNotice(ctx, "info", saved);
    renderLibrary(ctx);
  }, error => {
    console.error("Fitness Planner: exercise write failed", error);
    if (!ctx.alive()) { ctx.dispose(); return; }
    settle();
    setNotice(ctx, "error", `${failed} ${errorMessage(error)}`);
    onFailure?.();
    loadExercises(ctx);
  });
}

/* ---------- Reading one exercise for edit or archive ---------- */

/** Fresh read of an active exercise; null (with a notice) when it cannot be changed. */
async function readActiveExercise(ctx, id) {
  const library = ctx.library;
  const known = library.exercises.get(id);
  if (!known || known.isArchived || isBusy(library)) return null;

  library.reading = true;
  renderLibrary(ctx);
  let loaded;
  try {
    loaded = await ctx.service.getExercise(id);
  } catch (error) {
    if (!ctx.alive()) { ctx.dispose(); return null; }
    console.error("Fitness Planner: reading exercise failed", error);
    library.reading = false;
    setNotice(ctx, "error", `"${known.name}" could not be opened. ${errorMessage(error)}`);
    renderLibrary(ctx);
    return null;
  }
  if (!ctx.alive()) { ctx.dispose(); return null; }
  library.reading = false;

  if (loaded === null || loaded.invalid === true) {
    setNotice(ctx, "error", loaded === null
      ? `"${known.name}" no longer exists.`
      : `"${known.name}" could not be read, so it cannot be changed.`);
    loadExercises(ctx);
    return null;
  }
  library.exercises.set(id, loaded);
  if (loaded.isArchived) {
    setNotice(ctx, "error", `"${loaded.name}" is archived and is read-only.`);
    renderLibrary(ctx);
    return null;
  }
  return loaded;
}

/* ---------- Create and edit ---------- */

function field(ctx, name) {
  return ctx.root.querySelector(`[data-fp-field="${name}"]`);
}

function fieldError(ctx, name) {
  return ctx.root.querySelector(`[data-fp-field-error="${name}"]`);
}

function hasFormFields(ctx) {
  return FORM_FIELDS.every(name => field(ctx, name) !== null && fieldError(ctx, name) !== null);
}

function setUpExerciseForm(ctx) {
  const fill = (select, values, labels) => select.replaceChildren(...values.map(value => {
    const option = element("option", "", labelFor(labels, value));
    option.value = value;
    return option;
  }));
  fill(field(ctx, "trackingType"), Object.values(TrackingType), TRACKING_TYPE_LABELS);
  fill(field(ctx, "laterality"), Object.values(Laterality), LATERALITY_LABELS);
}

function openForm(ctx, form, draft = null) {
  const library = ctx.library;
  library.form = form;
  const source = draft ?? form.loaded ?? {
    name: "", trackingType: TrackingType.WEIGHT_AND_REPS, laterality: Laterality.BILATERAL, equipment: [], notes: ""
  };
  field(ctx, "name").value = source.name;
  field(ctx, "trackingType").value = source.trackingType;
  field(ctx, "laterality").value = source.laterality;
  field(ctx, "equipment").value = Array.isArray(source.equipment) ? source.equipment.join(", ") : source.equipment;
  field(ctx, "notes").value = source.notes;
  clearFormErrors(ctx);

  part(ctx, "form-title").textContent = form.mode === "create" ? "Add exercise" : `Edit "${form.loaded.name}"`;
  show(part(ctx, "form"), true);
  renderLibrary(ctx);
  field(ctx, "name").focus();
}

function closeForm(ctx) {
  ctx.library.form = null;
  clearFormErrors(ctx);
  show(part(ctx, "form"), false);
  renderLibrary(ctx);
}

function readFormValues(ctx) {
  return Object.fromEntries(FORM_FIELDS.map(name => [name, field(ctx, name).value]));
}

function clearFormErrors(ctx) {
  for (const name of FORM_FIELDS) {
    field(ctx, name).removeAttribute("aria-invalid");
    fieldError(ctx, name).textContent = "";
    show(fieldError(ctx, name), false);
  }
  part(ctx, "form-error").textContent = "";
  show(part(ctx, "form-error"), false);
}

/** Shows a save error next to its field when the ValidationError names a form field. */
function showFormError(ctx, error) {
  clearFormErrors(ctx);
  const name = error instanceof ValidationError ? String(error.field).split(/[.[]/)[0] : null;
  if (FORM_FIELDS.includes(name)) {
    field(ctx, name).setAttribute("aria-invalid", "true");
    fieldError(ctx, name).textContent = error.message;
    show(fieldError(ctx, name), true);
    field(ctx, name).focus();
  } else {
    part(ctx, "form-error").textContent = `The exercise was not saved. ${errorMessage(error)}`;
    show(part(ctx, "form-error"), true);
  }
}

async function beginEdit(ctx, id) {
  const loaded = await readActiveExercise(ctx, id);
  if (loaded) openForm(ctx, { mode: "edit", loaded });
}

function saveForm(ctx) {
  const library = ctx.library;
  const form = library.form;
  if (!form) return;

  const values = readFormValues(ctx);
  const exercise = exerciseFromForm(values, form.loaded);
  let result;
  try {
    result = ctx.service.saveExercise(exercise);
  } catch (error) {
    if (!(error instanceof ValidationError)) console.error("Fitness Planner: saving exercise failed", error);
    showFormError(ctx, error);
    return;
  }

  const saved = { ...exercise, id: result.id };
  library.exercises.set(saved.id, saved);
  closeForm(ctx);
  setNotice(ctx, "info", `"${saved.name}" saved on this device, syncing…`);
  followWrite(ctx, saved, result.write, {
    saved: `"${saved.name}" saved.`,
    failed: `"${saved.name}" was not saved.`,
    // Keep the entered values (§16): reopen the form unless something else is open.
    onFailure: () => { if (!isBusy(library)) openForm(ctx, form, values); }
  });
}

/* ---------- Archive (O6: confirmed, not reversible in this version) ---------- */

async function beginArchive(ctx, id) {
  const loaded = await readActiveExercise(ctx, id);
  if (!loaded) return;
  ctx.library.confirm = { exercise: loaded };
  part(ctx, "confirm-title").textContent = `Archive "${loaded.name}"?`;
  part(ctx, "confirm-error").textContent = "";
  show(part(ctx, "confirm-error"), false);
  show(part(ctx, "confirm"), true);
  renderLibrary(ctx);
  part(ctx, "confirm-cancel").focus();
}

function closeConfirm(ctx) {
  ctx.library.confirm = null;
  show(part(ctx, "confirm"), false);
  renderLibrary(ctx);
}

function confirmArchive(ctx) {
  const library = ctx.library;
  if (!library.confirm) return;

  const exercise = { ...library.confirm.exercise, isArchived: true };
  let result;
  try {
    result = ctx.service.saveExercise(exercise);
  } catch (error) {
    console.error("Fitness Planner: archiving exercise failed", error);
    part(ctx, "confirm-error").textContent = `The exercise was not archived. ${errorMessage(error)}`;
    show(part(ctx, "confirm-error"), true);
    return;
  }

  const archived = { ...exercise, id: result.id };
  library.exercises.set(archived.id, archived);
  closeConfirm(ctx);
  setNotice(ctx, "info", `"${archived.name}" archived on this device, syncing…`);
  followWrite(ctx, archived, result.write, {
    saved: `"${archived.name}" archived.`,
    failed: `"${archived.name}" was not archived.`
  });
}

/* ===============================
   ROUTINES (Task 5; design §6.4, §5.3, O6)
   A routine item is an occurrence of an exercise: its `occurrenceId` comes
   from the engine's createLocalId() when it is added and never changes after
   that. Reordering swaps `order` values, removing leaves the other items
   untouched, and saving spreads the loaded routine and each loaded item so
   `id`, `createdAt`, `isArchived`, and unknown fields are kept.
   O6: only active exercises are offered for new items. Existing items that
   reference an exercise archived later stay in the routine, labelled; the
   engine accepts them (validateRoutine only requires the exercise to exist).
================================ */

const TARGET_FIELDS = Object.freeze(["targetSets", "repMin", "repMax", "targetWeight", "restSeconds", "notes"]);

const TARGET_LABELS = Object.freeze({
  targetSets: "Sets",
  repMin: "Min reps",
  repMax: "Max reps",
  targetWeight: "Weight (kg)",
  restSeconds: "Rest (seconds)",
  notes: "Notes"
});

// Field names in engine messages → words for the user ("repMin must not exceed repMax.").
const MESSAGE_WORDS = Object.freeze({
  targetSets: "sets", repMin: "min reps", repMax: "max reps", targetWeight: "weight",
  restSeconds: "rest", notes: "notes", name: "name", exerciseId: "exercise"
});

const NUMBER_INPUTS = Object.freeze({
  targetSets: { inputmode: "numeric", min: "1", step: "1" },
  repMin: { inputmode: "numeric", min: "1", step: "1" },
  repMax: { inputmode: "numeric", min: "1", step: "1" },
  targetWeight: { inputmode: "decimal", min: "0", step: "any" },
  restSeconds: { inputmode: "numeric", min: "0", step: "1" }
});

function createRoutineState() {
  return {
    routines: new Map(), // id → valid routine, as last read or saved
    invalid: [],         // { id, invalid, reason } from listRoutines()
    loaded: false,
    loading: false,
    loadSeq: 0,
    loadError: null,
    opening: false,      // reads for the editor are in flight
    editor: null,        // { loaded, draft: { name, entries }, errors }
    syncing: new Map()   // id → number of writes not yet acknowledged
  };
}

function isRoutineBusy(state) {
  return state.loading || state.opening || state.editor !== null;
}

/* ---------- Pure helpers (exported for tests) ---------- */

const LOCAL_ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

/** Random source for createLocalId(): 12 characters of [a-z0-9], without modulo bias. */
export function randomLocalId() {
  let id = "";
  while (id.length < 12) {
    for (const byte of crypto.getRandomValues(new Uint8Array(16))) {
      if (byte < 252 && id.length < 12) id += LOCAL_ID_ALPHABET[byte % 36];
    }
  }
  return id;
}

const inputText = value => (value === null || value === undefined ? "" : String(value));

/** Blank → null (the engine rejects null where a value is required); otherwise Number(). */
function numberFromInput(text) {
  const trimmed = String(text).trim();
  return trimmed === "" ? null : Number(trimmed);
}

/** Editor entry for a stored item. `base` is the item as loaded, so unknown fields survive. */
export function entryFromItem(item) {
  return {
    occurrenceId: item.occurrenceId,
    exerciseId: item.exerciseId,
    order: item.order,
    base: item,
    values: Object.fromEntries(TARGET_FIELDS.map(name => [name, inputText(item[name])]))
  };
}

/** Draft for the editor: items sorted by `order`. */
export function draftFromRoutine(routine) {
  if (routine === null) return { name: "", entries: [] };
  return {
    name: routine.name,
    entries: [...routine.items].sort((a, b) => a.order - b.order).map(entryFromItem)
  };
}

/**
 * New occurrence of `exerciseId`: a fresh engine-built occurrenceId that no
 * entry uses, and an `order` after every existing one. Targets start blank;
 * the user enters them and the engine validates them on save.
 */
export function newEntry(exerciseId, entries, randomId = randomLocalId) {
  const taken = new Set(entries.map(entry => entry.occurrenceId));
  let occurrenceId = createLocalId(randomId);
  for (let attempt = 1; taken.has(occurrenceId); attempt += 1) {
    if (attempt >= 10) throw new Error("Could not generate a unique occurrenceId.");
    occurrenceId = createLocalId(randomId);
  }
  return {
    occurrenceId,
    exerciseId,
    order: entries.reduce((max, entry) => Math.max(max, entry.order + 1), 0),
    base: null,
    values: Object.fromEntries(TARGET_FIELDS.map(name => [name, ""]))
  };
}

/**
 * Moves the entry at `index` by `delta` (±1). The two entries swap positions
 * and `order` values; occurrence IDs, targets, and every other order stay as they were.
 */
export function moveEntry(entries, index, delta) {
  const other = index + delta;
  if (index < 0 || index >= entries.length || other < 0 || other >= entries.length) return entries;
  const next = [...entries];
  next[index] = { ...entries[other], order: entries[index].order };
  next[other] = { ...entries[index], order: entries[other].order };
  return next;
}

/**
 * Draft → routine for saveRoutine(). New routines get schemaVersion 1 and
 * isArchived false (no `id`; the service assigns it). Edits spread the loaded
 * routine; each existing item spreads its loaded item. The engine validates.
 */
export function routineFromEditor(draft, loaded = null) {
  const items = draft.entries.map(entry => ({
    ...(entry.base ?? {}),
    occurrenceId: entry.occurrenceId,
    exerciseId: entry.exerciseId,
    order: entry.order,
    targetSets: numberFromInput(entry.values.targetSets),
    repMin: numberFromInput(entry.values.repMin),
    repMax: numberFromInput(entry.values.repMax),
    targetWeight: numberFromInput(entry.values.targetWeight),
    restSeconds: numberFromInput(entry.values.restSeconds),
    notes: entry.values.notes
  }));
  const name = draft.name.trim();
  return loaded === null
    ? { schemaVersion: SCHEMA_VERSION, name, isArchived: false, items }
    : { ...loaded, name, items };
}

/** "3 × 8–12 · 60 kg · rest 90 s" */
export function describeTargets(item) {
  const reps = item.repMin === item.repMax ? `${item.repMin}` : `${item.repMin}–${item.repMax}`;
  const parts = [`${item.targetSets} × ${reps}`];
  if (item.targetWeight !== null) parts.push(`${item.targetWeight} kg`);
  if (item.restSeconds !== null) parts.push(`rest ${item.restSeconds} s`);
  return parts.join(" · ");
}

/** Exercise for a routine item, or a label saying why it cannot be shown. */
function resolveExercise(library, exerciseId) {
  const exercise = library.exercises.get(exerciseId);
  if (exercise) return { exercise, name: exercise.name, problem: null };
  if (!library.loaded) return { exercise: null, name: `Exercise ${exerciseId}`, problem: null };
  const unreadable = library.invalid.some(record => record.id === exerciseId);
  return {
    exercise: null,
    name: unreadable ? `Unreadable exercise (${exerciseId})` : `Missing exercise (${exerciseId})`,
    problem: unreadable ? "Unreadable" : "Missing"
  };
}

/** Engine message → user wording; drops the `items[i].` path prefix. */
function friendlyMessage(message) {
  const text = String(message)
    .replace(/items\[\d+\]\./g, "")
    .replace(/\b(targetSets|repMin|repMax|targetWeight|restSeconds|notes|name|exerciseId)\b/g, word => MESSAGE_WORDS[word]);
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/* ---------- Routine library ---------- */

async function loadRoutines(ctx) {
  const state = ctx.routines;
  const seq = ++state.loadSeq;
  state.loading = true;
  renderRoutines(ctx);

  try {
    const { docs, invalid } = await ctx.service.listRoutines();
    if (!ctx.alive()) { ctx.dispose(); return; }
    if (seq !== state.loadSeq) return;
    state.routines = new Map(docs.map(routine => [routine.id, routine]));
    state.invalid = invalid;
    state.loaded = true;
    state.loadError = null;
  } catch (error) {
    if (!ctx.alive()) { ctx.dispose(); return; }
    if (seq !== state.loadSeq) return;
    console.error("Fitness Planner: loading routines failed", error);
    state.loadError = `Routines could not be loaded. ${errorMessage(error, ROUTINE_ERROR_MESSAGES)}`;
  }
  state.loading = false;
  renderRoutines(ctx);
}

function renderRoutines(ctx) {
  if (!ctx.alive()) return;
  const state = ctx.routines;
  const busy = isRoutineBusy(state);
  const ready = state.loaded && !state.loading && state.loadError === null;

  show(part(ctx, "routine-loading"), state.loading);
  part(ctx, "routine-error-message").textContent = state.loadError ?? "";
  show(part(ctx, "routine-error"), !state.loading && state.loadError !== null);
  show(part(ctx, "routine-content"), ready);
  part(ctx, "routine-add").disabled = busy;

  const byName = [...state.routines.values()].sort((a, b) => a.name.localeCompare(b.name));
  part(ctx, "routine-list").replaceChildren(...byName.map(routine =>
    routineItem(ctx, routine, busy, state.syncing.has(routine.id))));
  show(part(ctx, "routine-empty"), byName.length === 0);

  const count = state.invalid.length;
  part(ctx, "routine-invalid-summary").textContent = count === 1
    ? "1 routine record could not be read. It is not shown and has not been changed."
    : `${count} routine records could not be read. They are not shown and have not been changed.`;
  part(ctx, "routine-invalid-list").replaceChildren(...state.invalid.map(record =>
    element("li", "", `${record.id ?? "(unknown ID)"}: ${record.reason}`)));
  show(part(ctx, "routine-invalid"), count > 0);

  renderPicker(ctx);
  // Template slots show routine names and archive state.
  renderTemplate(ctx);
}

function routineItem(ctx, routine, busy, syncing) {
  const item = element("li", "fp-routine");
  item.dataset.fpRoutineId = routine.id;

  const body = element("div", "fp-exercise-body");
  const heading = element("div", "fp-exercise-heading");
  heading.append(element("span", "fp-routine-name", routine.name));
  if (routine.isArchived) heading.append(element("span", "badge", "Archived"));
  if (syncing) heading.append(element("span", "fp-routine-sync text-muted", "Saved on this device, syncing…"));
  const count = routine.items.length;
  body.append(heading, element("span", "fp-routine-meta text-muted",
    count === 0 ? "No exercises" : count === 1 ? "1 exercise" : `${count} exercises`));

  if (count > 0) {
    const list = element("ol", "fp-routine-items");
    for (const routineItemEntry of [...routine.items].sort((a, b) => a.order - b.order)) {
      const { exercise, name, problem } = resolveExercise(ctx.library, routineItemEntry.exerciseId);
      const line = element("li", "fp-routine-item");
      line.dataset.fpOccurrenceId = routineItemEntry.occurrenceId;
      line.append(element("span", "fp-routine-item-name", name));
      if (exercise?.isArchived) line.append(" ", element("span", "badge", "Archived exercise"));
      if (problem) line.append(" ", element("span", "badge fp-badge-warning", problem));
      line.append(element("span", "fp-routine-item-targets text-muted", ` — ${describeTargets(routineItemEntry)}`));
      list.append(line);
    }
    body.append(list);
  }
  item.append(body);

  const buttons = element("div", "fp-exercise-actions");
  buttons.append(actionButton("edit-routine", "Edit", routine, busy));
  item.append(buttons);
  return item;
}

function setRoutineNotice(ctx, kind, message) {
  const notice = part(ctx, "routine-notice");
  notice.textContent = message;
  notice.classList.toggle("fp-notice-error", kind === "error");
  show(notice, message !== "");
}

/* ---------- Opening the editor ---------- */

/**
 * `id === null` creates a routine. Editing starts from a fresh getRoutine()
 * so the save carries `createdAt` and unknown fields. Both paths reload the
 * exercise library first, so the picker and the references are current.
 */
async function openRoutineEditor(ctx, id) {
  const state = ctx.routines;
  if (isRoutineBusy(state)) return;
  const known = id === null ? null : state.routines.get(id);
  if (id !== null && !known) return;

  state.opening = true;
  renderRoutines(ctx);
  let loaded = null;
  try {
    [loaded] = await Promise.all([id === null ? null : ctx.service.getRoutine(id), loadExercises(ctx)]);
  } catch (error) {
    if (!ctx.alive()) { ctx.dispose(); return; }
    console.error("Fitness Planner: reading routine failed", error);
    state.opening = false;
    setRoutineNotice(ctx, "error", `"${known.name}" could not be opened. ${errorMessage(error, ROUTINE_ERROR_MESSAGES)}`);
    renderRoutines(ctx);
    return;
  }
  if (!ctx.alive()) { ctx.dispose(); return; }
  state.opening = false;

  if (id !== null && (loaded === null || loaded.invalid === true)) {
    setRoutineNotice(ctx, "error", loaded === null
      ? `"${known.name}" no longer exists.`
      : `"${known.name}" could not be read, so it cannot be changed.`);
    loadRoutines(ctx);
    return;
  }
  const library = ctx.library;
  if (!library.loaded || library.loadError !== null) {
    setRoutineNotice(ctx, "error", "Exercises could not be loaded, so routines cannot be edited. Retry in the exercise library.");
    renderRoutines(ctx);
    return;
  }
  if (loaded !== null) state.routines.set(id, loaded);
  showRoutineEditor(ctx, { loaded, draft: draftFromRoutine(loaded) });
}

function emptyRoutineErrors() {
  return { name: null, form: null, occurrences: {} };
}

function showRoutineEditor(ctx, { loaded, draft }, errors = emptyRoutineErrors()) {
  ctx.routines.editor = { loaded, draft, errors };
  part(ctx, "routine-name").value = draft.name;
  part(ctx, "routine-form-title").textContent = loaded === null ? "Add routine" : `Edit "${loaded.name}"`;
  part(ctx, "occurrence-list").replaceChildren();
  renderRoutineEditor(ctx, { sync: false });
  show(part(ctx, "routine-form"), true);
  renderRoutines(ctx);
  part(ctx, "routine-name").focus();
}

function closeRoutineEditor(ctx) {
  ctx.routines.editor = null;
  part(ctx, "occurrence-list").replaceChildren();
  part(ctx, "routine-name").value = "";
  part(ctx, "routine-name").removeAttribute("aria-invalid");
  show(part(ctx, "routine-name-error"), false);
  show(part(ctx, "routine-form-error"), false);
  show(part(ctx, "routine-form"), false);
  renderRoutines(ctx);
}

/* ---------- Editor rendering ---------- */

function occurrenceRow(ctx, occurrenceId) {
  return part(ctx, "occurrence-list").querySelector(`[data-fp-occurrence-id="${occurrenceId}"]`);
}

/** Copies the editor inputs into the draft, so a re-render never loses typed values. */
function syncDraft(ctx) {
  const editor = ctx.routines.editor;
  if (!editor) return;
  editor.draft.name = part(ctx, "routine-name").value;
  for (const entry of editor.draft.entries) {
    const row = occurrenceRow(ctx, entry.occurrenceId);
    if (!row) continue;
    for (const name of TARGET_FIELDS) {
      const input = row.querySelector(`[data-fp-target="${name}"]`);
      if (input) entry.values[name] = input.value;
    }
  }
}

function renderRoutineEditor(ctx, { sync = true } = {}) {
  const editor = ctx.routines.editor;
  if (!editor || !ctx.alive()) return;
  if (sync) syncDraft(ctx);
  const { draft, errors } = editor;
  const count = draft.entries.length;

  part(ctx, "occurrence-list").replaceChildren(...draft.entries.map((entry, index) =>
    occurrenceEditor(ctx, entry, index, count, errors.occurrences[entry.occurrenceId] ?? null)));
  show(part(ctx, "occurrence-empty"), count === 0);

  const name = part(ctx, "routine-name");
  if (errors.name) name.setAttribute("aria-invalid", "true");
  else name.removeAttribute("aria-invalid");
  part(ctx, "routine-name-error").textContent = errors.name ?? "";
  show(part(ctx, "routine-name-error"), errors.name !== null);
  part(ctx, "routine-form-error").textContent = errors.form ?? "";
  show(part(ctx, "routine-form-error"), errors.form !== null);

  renderPicker(ctx);
}

function occurrenceEditor(ctx, entry, index, count, error) {
  const { exercise, name, problem } = resolveExercise(ctx.library, entry.exerciseId);
  const id = entry.occurrenceId;
  const row = element("li", "fp-occurrence");
  row.dataset.fpOccurrenceId = id;

  const header = element("div", "fp-occurrence-header");
  const body = element("div", "fp-exercise-body");
  const heading = element("div", "fp-exercise-heading");
  heading.append(element("span", "fp-exercise-name", name));
  if (exercise?.isArchived) heading.append(element("span", "badge", "Archived exercise"));
  if (problem) heading.append(element("span", "badge fp-badge-warning", problem));
  body.append(heading);
  if (exercise) body.append(element("span", "fp-exercise-meta text-muted", describeExercise(exercise)));
  header.append(body);

  const label = `${name} (position ${index + 1})`;
  const buttons = element("div", "fp-exercise-actions");
  buttons.append(
    occurrenceButton("move-occurrence-up", "Up", `Move ${label} up`, id, index === 0),
    occurrenceButton("move-occurrence-down", "Down", `Move ${label} down`, id, index === count - 1),
    occurrenceButton("remove-occurrence", "Remove", `Remove ${label}`, id, false)
  );
  header.append(buttons);
  row.append(header);

  // REPS_ONLY items carry no weight (§6.4). A stored weight is still shown so it can be cleared.
  const repsOnly = exercise?.trackingType === TrackingType.REPS_ONLY;
  const showWeight = !repsOnly || entry.values.targetWeight.trim() !== "";
  const targets = element("div", "fp-targets");
  for (const field of TARGET_FIELDS) {
    if (field === "targetWeight" && !showWeight) continue;
    targets.append(targetInput(entry, field, error?.field === field));
  }
  row.append(targets);

  if (repsOnly && showWeight) {
    row.append(element("p", "fp-occurrence-note text-muted", "Reps-only exercises have no target weight. Clear the weight to save."));
  }
  if (exercise?.isArchived) {
    row.append(element("p", "fp-occurrence-note text-muted", "This exercise is archived. It stays in this routine, but it cannot be added again."));
  }
  if (problem) {
    row.append(element("p", "fp-occurrence-note fp-form-error",
      "This exercise is not in your exercise library, so the routine cannot be saved while it is here. Remove it to save."));
  }
  const message = element("p", "fp-field-error", error?.message ?? "");
  message.dataset.fpOccurrenceError = "";
  show(message, error !== null);
  row.append(message);
  return row;
}

function targetInput(entry, field, invalid) {
  const wrapper = element("div", "fp-target");
  const inputId = `fp-occurrence-${entry.occurrenceId}-${field}`;
  const label = element("label", "", TARGET_LABELS[field]);
  label.setAttribute("for", inputId);

  const input = element("input");
  input.setAttribute("id", inputId);
  input.setAttribute("autocomplete", "off");
  const numeric = NUMBER_INPUTS[field];
  if (numeric) {
    input.type = "number";
    for (const [name, value] of Object.entries(numeric)) input.setAttribute(name, value);
  } else {
    input.type = "text";
  }
  input.dataset.fpTarget = field;
  input.value = entry.values[field];
  if (invalid) input.setAttribute("aria-invalid", "true");
  wrapper.append(label, input);
  return wrapper;
}

function occurrenceButton(action, text, ariaLabel, occurrenceId, disabled) {
  const button = element("button", "btn-secondary btn-sm", text);
  button.type = "button";
  button.dataset.fpAction = action;
  button.dataset.fpId = occurrenceId;
  button.setAttribute("aria-label", ariaLabel);
  button.disabled = disabled;
  return button;
}

/** Active exercises only (O6). Keeps the current selection when it is still offered. */
function renderPicker(ctx) {
  if (!ctx.routines.editor) return;
  const select = part(ctx, "picker-select");
  const previous = select.value;
  const active = [...ctx.library.exercises.values()]
    .filter(exercise => !exercise.isArchived)
    .sort((a, b) => a.name.localeCompare(b.name));
  select.replaceChildren(...active.map(exercise => {
    const option = element("option", "", `${exercise.name} (${labelFor(TRACKING_TYPE_LABELS, exercise.trackingType)})`);
    option.value = exercise.id;
    return option;
  }));
  if (active.some(exercise => exercise.id === previous)) select.value = previous;
  show(part(ctx, "picker"), active.length > 0);
  show(part(ctx, "picker-empty"), active.length === 0);
}

/* ---------- Editing occurrences ---------- */

function addOccurrence(ctx) {
  const editor = ctx.routines.editor;
  if (!editor) return;
  const exercise = ctx.library.exercises.get(part(ctx, "picker-select").value);
  if (!exercise || exercise.isArchived) return; // O6: never a new item for an archived exercise
  syncDraft(ctx);
  const entry = newEntry(exercise.id, editor.draft.entries);
  editor.draft.entries = [...editor.draft.entries, entry];
  renderRoutineEditor(ctx, { sync: false });
  occurrenceRow(ctx, entry.occurrenceId)?.querySelector("[data-fp-target]")?.focus();
}

function moveOccurrence(ctx, occurrenceId, delta) {
  const editor = ctx.routines.editor;
  if (!editor) return;
  const index = editor.draft.entries.findIndex(entry => entry.occurrenceId === occurrenceId);
  if (index === -1) return;
  syncDraft(ctx);
  editor.draft.entries = moveEntry(editor.draft.entries, index, delta);
  renderRoutineEditor(ctx, { sync: false });
  const row = occurrenceRow(ctx, occurrenceId);
  const same = row?.querySelector(`[data-fp-action="${delta < 0 ? "move-occurrence-up" : "move-occurrence-down"}"]`);
  const other = row?.querySelector(`[data-fp-action="${delta < 0 ? "move-occurrence-down" : "move-occurrence-up"}"]`);
  (same && !same.disabled ? same : other)?.focus();
}

function removeOccurrence(ctx, occurrenceId) {
  const editor = ctx.routines.editor;
  if (!editor) return;
  syncDraft(ctx);
  editor.draft.entries = editor.draft.entries.filter(entry => entry.occurrenceId !== occurrenceId);
  const { [occurrenceId]: _removed, ...remaining } = editor.errors.occurrences;
  editor.errors.occurrences = remaining;
  renderRoutineEditor(ctx, { sync: false });
  part(ctx, "routine-name").focus();
}

/* ---------- Saving ---------- */

/** Places a save error next to the routine name, an occurrence, or on the form. */
function routineErrors(error, routine) {
  const errors = emptyRoutineErrors();
  if (!(error instanceof ValidationError)) {
    errors.form = `The routine was not saved. ${errorMessage(error, ROUTINE_ERROR_MESSAGES)}`;
    return errors;
  }
  const fieldPath = String(error.field);
  const match = /^items\[(\d+)\](?:\.(\w+))?/.exec(fieldPath);
  const item = match ? routine.items[Number(match[1])] : undefined;
  if (item && typeof item === "object") {
    errors.occurrences[item.occurrenceId] = { field: match[2] ?? null, message: friendlyMessage(error.message) };
  } else if (fieldPath === "name") {
    errors.name = friendlyMessage(error.message);
  } else {
    errors.form = `The routine was not saved. ${friendlyMessage(error.message)}`;
  }
  return errors;
}

function focusFirstError(ctx) {
  const invalid = ctx.root.querySelector("[data-fp-routine-form] [aria-invalid=\"true\"]");
  if (invalid) { invalid.focus(); return; }
  const editor = ctx.routines.editor;
  const occurrenceId = Object.keys(editor?.errors.occurrences ?? {})[0];
  (occurrenceId ? occurrenceRow(ctx, occurrenceId)?.querySelector("[data-fp-target]") : null)?.focus();
}

function saveRoutineForm(ctx) {
  const state = ctx.routines;
  const editor = state.editor;
  if (!editor) return;
  syncDraft(ctx);

  // O6: an item added in this edit must not reference an exercise archived since.
  const archivedNew = editor.draft.entries.find(entry =>
    entry.base === null && ctx.library.exercises.get(entry.exerciseId)?.isArchived === true);
  if (archivedNew) {
    editor.errors = emptyRoutineErrors();
    editor.errors.occurrences[archivedNew.occurrenceId] = {
      field: null,
      message: "This exercise was archived after you added it, so it cannot be added. Remove it to save."
    };
    renderRoutineEditor(ctx, { sync: false });
    focusFirstError(ctx);
    return;
  }

  const routine = routineFromEditor(editor.draft, editor.loaded);
  // Archived exercises stay resolvable: existing items may reference them (§6.3).
  const exercisesById = Object.fromEntries(ctx.library.exercises);
  let result;
  try {
    result = ctx.service.saveRoutine(routine, exercisesById);
  } catch (error) {
    if (!(error instanceof ValidationError)) console.error("Fitness Planner: saving routine failed", error);
    editor.errors = routineErrors(error, routine);
    renderRoutineEditor(ctx, { sync: false });
    focusFirstError(ctx);
    return;
  }

  const saved = { ...routine, id: result.id };
  state.routines.set(saved.id, saved);
  const reopen = { loaded: editor.loaded, draft: editor.draft };
  closeRoutineEditor(ctx);
  setRoutineNotice(ctx, "info", `"${saved.name}" saved on this device, syncing…`);
  followRoutineWrite(ctx, saved, result.write, reopen);
}

/**
 * §9.2: the UI is already updated; `write` settles on server acknowledgement.
 * A rejection means the routine was not saved: report it, reopen the editor
 * with the user's draft when no other editor is open, and reload.
 */
function followRoutineWrite(ctx, routine, write, reopen) {
  const state = ctx.routines;
  const id = routine.id;
  state.syncing.set(id, (state.syncing.get(id) ?? 0) + 1);
  renderRoutines(ctx);
  const settleWrite = () => {
    const remaining = state.syncing.get(id) - 1;
    if (remaining > 0) state.syncing.set(id, remaining);
    else state.syncing.delete(id);
  };

  write.then(() => {
    if (!ctx.alive()) { ctx.dispose(); return; }
    settleWrite();
    setRoutineNotice(ctx, "info", `"${routine.name}" saved.`);
    renderRoutines(ctx);
  }, error => {
    console.error("Fitness Planner: routine write failed", error);
    if (!ctx.alive()) { ctx.dispose(); return; }
    settleWrite();
    const message = `"${routine.name}" was not saved. ${errorMessage(error, ROUTINE_ERROR_MESSAGES)}`;
    setRoutineNotice(ctx, "error", message);
    if (state.editor === null && !state.opening) {
      showRoutineEditor(ctx, reopen, { ...emptyRoutineErrors(), form: message });
    }
    loadRoutines(ctx);
  });
}

/* ===============================
   WEEKLY TEMPLATE (Task 6A; design §8.1, §8.3, §5.3)
   One stored template (`fitnessConfig/weeklyTemplate`) of slots
   { slotId, weekday 1–7, routineId, order }. A new slot gets its slotId from
   the engine's createLocalId(); slotIds never change afterwards. Slots can be
   added, removed, and reordered within their weekday only (D4): a slot's
   weekday and routine are never edited in place. Saving spreads the loaded
   template and each loaded slot, so `createdAt` and unknown fields are kept.
   An invalid stored template is shown with its reason and is never edited,
   applied, or rewritten (D3). Only active routines are offered for new slots;
   slots whose routine is archived, missing, or unreadable stay, labelled.
================================ */

const WEEKDAY_NAMES = Object.freeze(["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]);
const WEEKDAY_SHORT = Object.freeze(["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]);
const MONTH_SHORT = Object.freeze(["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]);

const TEMPLATE_ERROR_MESSAGES = Object.freeze({
  [ErrorCategory.NOT_FOUND]: "There is no saved weekly template.",
  [ErrorCategory.INVALID_DOCUMENT]: "The stored weekly template could not be read.",
  [ErrorCategory.INVALID_STATE]: "This change is not allowed for the weekly template."
});

function createTemplateState() {
  return {
    template: null,  // valid stored template, or null when none is stored
    invalid: null,   // { id, invalid, reason } when the stored template fails validation (D3)
    loaded: false,
    loading: false,
    loadSeq: 0,
    loadError: null,
    opening: false,  // reads for the editor are in flight
    editor: null,    // { loaded, slots: [{ slotId, weekday, routineId, order, base }], error }
    syncing: 0       // template writes not yet acknowledged; Apply waits for them
  };
}

function isTemplateBusy(state) {
  return state.loading || state.opening || state.editor !== null;
}

/* ---------- Pure helpers (exported for tests) ---------- */

/** Editor slots for a stored template (null: a new, empty template). `base` keeps unknown fields. */
export function draftFromTemplate(template) {
  if (template === null) return [];
  return template.slots.map(slot => ({
    slotId: slot.slotId, weekday: slot.weekday, routineId: slot.routineId, order: slot.order, base: slot
  }));
}

/**
 * New slot for `routineId` on `weekday`: an engine-built slotId that no slot
 * uses, and an `order` after every slot already on that weekday.
 */
export function newSlot(weekday, routineId, slots, randomId = randomLocalId) {
  const taken = new Set(slots.map(slot => slot.slotId));
  let slotId = createLocalId(randomId);
  for (let attempt = 1; taken.has(slotId); attempt += 1) {
    if (attempt >= 10) throw new Error("Could not generate a unique slotId.");
    slotId = createLocalId(randomId);
  }
  const order = slots
    .filter(slot => slot.weekday === weekday)
    .reduce((max, slot) => Math.max(max, slot.order + 1), 0);
  return { slotId, weekday, routineId, order, base: null };
}

/** Slots of one weekday in display order. */
export function slotsOfDay(slots, weekday) {
  return slots.filter(slot => slot.weekday === weekday).sort((a, b) => a.order - b.order);
}

/**
 * Moves a slot by `delta` (±1) within its weekday: it swaps `order` values
 * with its neighbour on that day. Every other slot, ID, and weekday is unchanged.
 */
export function moveSlot(slots, slotId, delta) {
  const slot = slots.find(entry => entry.slotId === slotId);
  if (!slot) return slots;
  const day = slotsOfDay(slots, slot.weekday);
  const other = day[day.indexOf(slot) + delta];
  if (!other) return slots;
  return slots.map(entry => {
    if (entry.slotId === slot.slotId) return { ...entry, order: other.order };
    if (entry.slotId === other.slotId) return { ...entry, order: slot.order };
    return entry;
  });
}

/**
 * Editor slots → template for saveWeeklyTemplate(). A new template gets
 * schemaVersion 1; an edit spreads the loaded template and each loaded slot.
 */
export function templateFromEditor(slots, loaded = null) {
  const stored = slots.map(slot => ({
    ...(slot.base ?? {}),
    slotId: slot.slotId,
    weekday: slot.weekday,
    routineId: slot.routineId,
    order: slot.order
  }));
  return loaded === null ? { schemaVersion: SCHEMA_VERSION, slots: stored } : { ...loaded, slots: stored };
}

/** Routine for a slot, or a label saying why it cannot be shown. */
function resolveRoutine(routines, routineId) {
  const routine = routines.routines.get(routineId);
  if (routine) return { routine, name: routine.name, problem: null };
  if (!routines.loaded) return { routine: null, name: `Routine ${routineId}`, problem: null };
  const unreadable = routines.invalid.some(record => record.id === routineId);
  return {
    routine: null,
    name: unreadable ? `Unreadable routine (${routineId})` : `Missing routine (${routineId})`,
    problem: unreadable ? "Unreadable" : "Missing"
  };
}

/* ---------- Loading and the read-only view ---------- */

async function loadTemplate(ctx) {
  const state = ctx.template;
  const seq = ++state.loadSeq;
  state.loading = true;
  renderTemplate(ctx);

  try {
    const result = await ctx.service.getWeeklyTemplate();
    if (!ctx.alive()) { ctx.dispose(); return; }
    if (seq !== state.loadSeq) return;
    applyTemplateRead(state, result);
    state.loadError = null;
  } catch (error) {
    if (!ctx.alive()) { ctx.dispose(); return; }
    if (seq !== state.loadSeq) return;
    console.error("Fitness Planner: loading weekly template failed", error);
    state.loadError = `The weekly template could not be loaded. ${errorMessage(error, TEMPLATE_ERROR_MESSAGES)}`;
  }
  state.loading = false;
  renderTemplate(ctx);
}

/** Stores a getWeeklyTemplate() result: null (none), invalid (D3), or a valid template. */
function applyTemplateRead(state, result) {
  state.template = result === null || result.invalid === true ? null : result;
  state.invalid = result?.invalid === true ? result : null;
  state.loaded = true;
}

function renderTemplate(ctx) {
  if (!ctx.alive() || !ctx.template) return;
  const state = ctx.template;
  const ready = state.loaded && !state.loading && state.loadError === null;

  show(part(ctx, "template-loading"), state.loading);
  part(ctx, "template-error-message").textContent = state.loadError ?? "";
  show(part(ctx, "template-error"), !state.loading && state.loadError !== null);
  part(ctx, "template-invalid-reason").textContent = state.invalid ? `Reason: ${state.invalid.reason}` : "";
  show(part(ctx, "template-invalid"), ready && state.invalid !== null);

  const edit = part(ctx, "template-edit");
  edit.textContent = state.template === null ? "Create template" : "Edit template";
  // D3: an invalid stored template cannot be edited.
  show(edit, state.invalid === null);
  edit.disabled = !state.loaded || isTemplateBusy(state) || state.invalid !== null;

  show(part(ctx, "template-content"), ready && state.invalid === null);
  show(part(ctx, "template-empty"), state.template === null);
  const slots = state.template ? draftFromTemplate(state.template) : [];
  part(ctx, "template-days").replaceChildren(...(state.template === null ? [] : WEEKDAY_NAMES.map((name, i) => {
    const day = element("li", "fp-template-day");
    day.dataset.fpWeekday = String(i + 1);
    day.append(element("h5", "", name));
    const daySlots = slotsOfDay(slots, i + 1);
    if (daySlots.length === 0) {
      day.append(element("p", "fp-day-empty text-muted", "No sessions"));
    } else {
      const list = element("ul", "fp-slot-list");
      list.append(...daySlots.map(slot => slotSummary(ctx, slot)));
      day.append(list);
    }
    return day;
  })));

  renderTemplateEditor(ctx);
  renderApply(ctx);
}

function slotLabel(ctx, slot) {
  const { routine, name, problem } = resolveRoutine(ctx.routines, slot.routineId);
  const heading = element("div", "fp-exercise-heading");
  heading.append(element("span", "fp-exercise-name", name));
  if (routine?.isArchived) heading.append(element("span", "badge", "Archived routine"));
  if (problem) heading.append(element("span", "badge fp-badge-warning", problem));
  return { heading, routine, name, problem };
}

function slotSummary(ctx, slot) {
  const item = element("li", "fp-slot");
  item.dataset.fpSlotId = slot.slotId;
  item.append(slotLabel(ctx, slot).heading);
  return item;
}

function setTemplateNotice(ctx, kind, message) {
  const notice = part(ctx, "template-notice");
  notice.textContent = message;
  notice.classList.toggle("fp-notice-error", kind === "error");
  show(notice, message !== "");
}

/* ---------- Editor ---------- */

function setUpTemplateForm(ctx) {
  part(ctx, "slot-weekday").replaceChildren(...WEEKDAY_NAMES.map((name, i) => {
    const option = element("option", "", name);
    option.value = String(i + 1);
    return option;
  }));
}

/**
 * Starts from a fresh getWeeklyTemplate() so the save carries `createdAt` and
 * unknown fields, and reloads routines so the picker and labels are current.
 */
async function openTemplateEditor(ctx) {
  const state = ctx.template;
  if (!state.loaded || isTemplateBusy(state) || state.invalid !== null) return;

  state.opening = true;
  renderTemplate(ctx);
  let loaded;
  try {
    [loaded] = await Promise.all([ctx.service.getWeeklyTemplate(), loadRoutines(ctx)]);
  } catch (error) {
    if (!ctx.alive()) { ctx.dispose(); return; }
    console.error("Fitness Planner: reading weekly template failed", error);
    state.opening = false;
    setTemplateNotice(ctx, "error", `The weekly template could not be opened. ${errorMessage(error, TEMPLATE_ERROR_MESSAGES)}`);
    renderTemplate(ctx);
    return;
  }
  if (!ctx.alive()) { ctx.dispose(); return; }
  state.opening = false;
  applyTemplateRead(state, loaded);

  if (state.invalid !== null) {
    setTemplateNotice(ctx, "error", "The stored weekly template could not be read, so it cannot be edited.");
    renderTemplate(ctx);
    return;
  }
  const routines = ctx.routines;
  if (!routines.loaded || routines.loadError !== null) {
    setTemplateNotice(ctx, "error", "Routines could not be loaded, so the template cannot be edited. Retry in Routines.");
    renderTemplate(ctx);
    return;
  }
  showTemplateEditor(ctx, { loaded: state.template, slots: draftFromTemplate(state.template) });
}

function showTemplateEditor(ctx, { loaded, slots }, error = null) {
  ctx.template.editor = { loaded, slots, error };
  part(ctx, "template-form-title").textContent = loaded === null ? "Create weekly template" : "Edit weekly template";
  show(part(ctx, "template-form"), true);
  renderTemplate(ctx);
  part(ctx, "slot-weekday").focus();
}

function closeTemplateEditor(ctx) {
  ctx.template.editor = null;
  part(ctx, "slot-days").replaceChildren();
  show(part(ctx, "template-form-error"), false);
  show(part(ctx, "template-form"), false);
  renderTemplate(ctx);
}

function slotRow(ctx, slotId) {
  return part(ctx, "slot-days").querySelector(`[data-fp-slot-id="${slotId}"]`);
}

function renderTemplateEditor(ctx) {
  const editor = ctx.template.editor;
  if (!editor) return;
  const { slots, error } = editor;

  part(ctx, "slot-days").replaceChildren(...WEEKDAY_NAMES.map((dayName, i) => {
    const weekday = i + 1;
    const day = element("li", "fp-template-day");
    day.dataset.fpWeekday = String(weekday);
    day.append(element("h5", "", dayName));
    const daySlots = slotsOfDay(slots, weekday);
    if (daySlots.length === 0) {
      day.append(element("p", "fp-day-empty text-muted", "No sessions"));
    } else {
      const list = element("ol", "fp-slot-list");
      list.append(...daySlots.map((slot, index) =>
        slotEditor(ctx, slot, dayName, index, daySlots.length, error?.slotId === slot.slotId ? error.message : null)));
      day.append(list);
    }
    return day;
  }));

  part(ctx, "template-form-error").textContent = error?.message ?? "";
  show(part(ctx, "template-form-error"), error !== null);
  renderSlotPicker(ctx);
}

function slotEditor(ctx, slot, dayName, index, count, message) {
  const { heading, routine, name, problem } = slotLabel(ctx, slot);
  const row = element("li", "fp-slot");
  row.dataset.fpSlotId = slot.slotId;
  if (message) row.classList.add("fp-slot-invalid");
  const body = element("div", "fp-exercise-body");
  body.append(heading);
  row.append(body);

  const label = `${name} on ${dayName} (position ${index + 1})`;
  const buttons = element("div", "fp-exercise-actions");
  buttons.append(
    occurrenceButton("move-slot-up", "Up", `Move ${label} up`, slot.slotId, index === 0),
    occurrenceButton("move-slot-down", "Down", `Move ${label} down`, slot.slotId, index === count - 1),
    occurrenceButton("remove-slot", "Remove", `Remove ${label}`, slot.slotId, false)
  );
  row.append(buttons);

  if (routine?.isArchived) {
    row.append(element("p", "fp-slot-note text-muted",
      "This routine is archived. The slot is kept, but applying the template skips it."));
  }
  if (problem) {
    row.append(element("p", "fp-slot-note fp-badge-warning",
      "This routine is not available. The slot is kept, but applying the template skips it."));
  }
  if (message) row.append(element("p", "fp-slot-note fp-field-error", message));
  return row;
}

/** Active routines only. Keeps the current selection when it is still offered. */
function renderSlotPicker(ctx) {
  const select = part(ctx, "slot-routine");
  const previous = select.value;
  const active = [...ctx.routines.routines.values()]
    .filter(routine => !routine.isArchived)
    .sort((a, b) => a.name.localeCompare(b.name));
  select.replaceChildren(...active.map(routine => {
    const option = element("option", "", routine.name);
    option.value = routine.id;
    return option;
  }));
  if (active.some(routine => routine.id === previous)) select.value = previous;
  show(part(ctx, "slot-picker"), active.length > 0);
  show(part(ctx, "slot-picker-empty"), active.length === 0);
}

function addSlot(ctx) {
  const editor = ctx.template.editor;
  if (!editor) return;
  const weekday = Number(part(ctx, "slot-weekday").value);
  const routine = ctx.routines.routines.get(part(ctx, "slot-routine").value);
  if (!routine || routine.isArchived || !Number.isInteger(weekday) || weekday < 1 || weekday > 7) return;
  const slot = newSlot(weekday, routine.id, editor.slots);
  editor.slots = [...editor.slots, slot];
  renderTemplateEditor(ctx);
  slotRow(ctx, slot.slotId)?.querySelector("[data-fp-action=\"remove-slot\"]")?.focus();
}

function moveTemplateSlot(ctx, slotId, delta) {
  const editor = ctx.template.editor;
  if (!editor) return;
  editor.slots = moveSlot(editor.slots, slotId, delta);
  renderTemplateEditor(ctx);
  const row = slotRow(ctx, slotId);
  const same = row?.querySelector(`[data-fp-action="${delta < 0 ? "move-slot-up" : "move-slot-down"}"]`);
  const other = row?.querySelector(`[data-fp-action="${delta < 0 ? "move-slot-down" : "move-slot-up"}"]`);
  (same && !same.disabled ? same : other)?.focus();
}

function removeSlot(ctx, slotId) {
  const editor = ctx.template.editor;
  if (!editor) return;
  editor.slots = editor.slots.filter(slot => slot.slotId !== slotId);
  if (editor.error?.slotId === slotId) editor.error = null;
  renderTemplateEditor(ctx);
  part(ctx, "slot-weekday").focus();
}

/* ---------- Saving ---------- */

/** Places a save error on the slot it names (`slots[i]…`), else on the form. */
function templateSaveError(ctx, error, template) {
  if (!(error instanceof ValidationError)) {
    return { slotId: null, message: `The template was not saved. ${errorMessage(error, TEMPLATE_ERROR_MESSAGES)}` };
  }
  const match = /^slots\[(\d+)\]/.exec(String(error.field));
  const slot = match ? template.slots[Number(match[1])] : undefined;
  if (slot && typeof slot === "object") {
    const { name } = resolveRoutine(ctx.routines, slot.routineId);
    return { slotId: slot.slotId, message: `${WEEKDAY_NAMES[slot.weekday - 1] ?? "Slot"} · ${name}: ${error.message}` };
  }
  return { slotId: null, message: `The template was not saved. ${error.message}` };
}

function saveTemplateForm(ctx) {
  const state = ctx.template;
  const editor = state.editor;
  if (!editor) return;

  const template = templateFromEditor(editor.slots, editor.loaded);
  let result;
  try {
    result = ctx.service.saveWeeklyTemplate(template);
  } catch (error) {
    if (!(error instanceof ValidationError)) console.error("Fitness Planner: saving weekly template failed", error);
    editor.error = templateSaveError(ctx, error, template);
    renderTemplateEditor(ctx);
    return;
  }

  state.template = { ...template, id: result.id };
  state.invalid = null;
  const reopen = { loaded: editor.loaded, slots: editor.slots };
  // Closing the editor makes a second submit a no-op.
  closeTemplateEditor(ctx);
  setTemplateNotice(ctx, "info", "Weekly template saved on this device, syncing…");
  followTemplateWrite(ctx, result.write, reopen);
}

/**
 * §9.2: the UI is already updated; `write` settles on server acknowledgement.
 * Apply stays disabled meanwhile (it reads the template from the server). A
 * rejection reopens the editor with the user's slots and reloads.
 */
function followTemplateWrite(ctx, write, reopen) {
  const state = ctx.template;
  state.syncing += 1;
  renderTemplate(ctx);

  write.then(() => {
    if (!ctx.alive()) { ctx.dispose(); return; }
    state.syncing -= 1;
    setTemplateNotice(ctx, "info", "Weekly template saved.");
    renderTemplate(ctx);
  }, error => {
    console.error("Fitness Planner: weekly template write failed", error);
    if (!ctx.alive()) { ctx.dispose(); return; }
    state.syncing -= 1;
    const message = `The weekly template was not saved. ${errorMessage(error, TEMPLATE_ERROR_MESSAGES)}`;
    setTemplateNotice(ctx, "error", message);
    if (state.editor === null && !state.opening) showTemplateEditor(ctx, reopen, { slotId: null, message });
    loadTemplate(ctx);
  });
}

/* ===============================
   WEEK PLAN (Task 6A; design §8.2, §8.3, §7.1, §13.1)
   A week is seven local dates from Monday (engine date helpers). Sessions come
   from listPlannedSessions(weekStart, weekStart + 6) and are sorted per day by
   routine name, then ID. "Moved" and "Missed" are derived for display only and
   never stored; the past never changes a status. Only PLANNED sessions have
   actions (start, move, skip, cancel, refresh: Tasks 6B and 7A); STARTED
   sessions offer Resume (Task 7A); every other status is read-only.
================================ */

const STATUS_LABELS = Object.freeze({
  [PlannedSessionStatus.PLANNED]: "Planned",
  [PlannedSessionStatus.STARTED]: "Started",
  [PlannedSessionStatus.COMPLETED]: "Completed",
  [PlannedSessionStatus.ABANDONED]: "Abandoned",
  [PlannedSessionStatus.SKIPPED]: "Skipped",
  [PlannedSessionStatus.CANCELLED]: "Cancelled"
});
const MUTED_STATUSES = new Set([PlannedSessionStatus.SKIPPED, PlannedSessionStatus.CANCELLED]);

const SKIP_REASON_TEXT = Object.freeze({
  [TemplateSkipReason.ROUTINE_NOT_FOUND]: "the routine no longer exists",
  [TemplateSkipReason.ROUTINE_ARCHIVED]: "the routine is archived",
  [TemplateSkipReason.ROUTINE_INVALID]: "the routine cannot be used"
});

const APPLY_OFFLINE_MESSAGE =
  "Applying the template needs an internet connection, and the server could not be reached. Nothing was created. Try again when you are online.";

function createWeekState(today) {
  return {
    weekStart: weekStartOf(today),
    sessions: [],    // valid planned sessions of the loaded week
    invalid: [],     // { id, invalid, reason } from listPlannedSessions()
    loaded: false,
    loading: false,
    loadSeq: 0,
    loadError: null,
    applying: false,
    notice: null,    // { kind, text, details: [string] } from the last apply or session action
    reading: false,  // a fresh read for a session action or the manual form is in flight (Task 6B)
    action: null,    // { kind: "move" | "skip" | "cancel" | "refresh", session, routine?, items?, error }
    manual: null,    // { saving, error } while the manual-session form is open
    starting: false, // a planned start or resume is in flight (Task 7A)
    syncing: new Map() // planned-session id → writes not yet acknowledged
  };
}

/** One session action, manual form, fresh read, or start at a time. */
function isWeekBusy(week) {
  return week.reading || week.starting || week.action !== null || week.manual !== null;
}

/* ---------- Pure helpers (exported for tests) ---------- */

/** "Wed 14 Oct" */
export function formatDayLabel(localDate) {
  const { month, day } = parseLocalDate(localDate);
  return `${WEEKDAY_SHORT[isoWeekday(localDate) - 1]} ${day} ${MONTH_SHORT[month - 1]}`;
}

/** "12 Oct – 18 Oct 2026", or "28 Dec 2026 – 3 Jan 2027" across a year. */
export function formatWeekRange(weekStart) {
  const dates = weekDates(weekStart);
  const first = parseLocalDate(dates[0]);
  const last = parseLocalDate(dates[6]);
  const label = ({ day, month }) => `${day} ${MONTH_SHORT[month - 1]}`;
  return first.year === last.year
    ? `${label(first)} – ${label(last)} ${last.year}`
    : `${label(first)} ${first.year} – ${label(last)} ${last.year}`;
}

/** Derived display state (§8.1): never stored. */
export function sessionFlags(session, today) {
  return {
    moved: session.localDate !== session.originalLocalDate,
    missed: session.status === PlannedSessionStatus.PLANNED && compareLocalDates(session.localDate, today) < 0
  };
}

/** By routine name, then ID. */
export function compareSessions(a, b) {
  return a.routineName.localeCompare(b.routineName) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** The seven days of the week, each with its sessions in display order. */
export function groupSessionsByDay(weekStart, sessions) {
  return weekDates(weekStart).map(date => ({
    date,
    sessions: sessions.filter(session => session.localDate === date).sort(compareSessions)
  }));
}

/* ---------- Loading and navigation ---------- */

async function loadWeek(ctx) {
  const week = ctx.week;
  const seq = ++week.loadSeq;
  const weekStart = week.weekStart;
  week.loading = true;
  renderWeek(ctx);

  try {
    const { docs, invalid } = await ctx.service.listPlannedSessions(weekStart, addDays(weekStart, 6));
    if (!ctx.alive()) { ctx.dispose(); return; }
    if (seq !== week.loadSeq) return;
    week.sessions = docs;
    week.invalid = invalid;
    week.loaded = true;
    week.loadError = null;
  } catch (error) {
    if (!ctx.alive()) { ctx.dispose(); return; }
    if (seq !== week.loadSeq) return;
    console.error("Fitness Planner: loading week failed", error);
    week.loadError = `The week could not be loaded. ${errorMessage(error)}`;
  }
  week.loading = false;
  renderWeek(ctx);
}

function showWeek(ctx, weekStart) {
  const week = ctx.week;
  week.weekStart = weekStart;
  week.sessions = [];
  week.invalid = [];
  week.loaded = false;
  week.loadError = null;
  loadWeek(ctx);
}

/* ---------- Rendering ---------- */

function renderWeek(ctx) {
  if (!ctx.alive()) return;
  const week = ctx.week;
  const today = todayLocal(new Date());
  const ready = week.loaded && !week.loading && week.loadError === null;

  const thisWeek = week.weekStart === weekStartOf(today);
  part(ctx, "week-label").textContent = `${formatWeekRange(week.weekStart)}${thisWeek ? " (this week)" : ""}`;
  show(part(ctx, "week-loading"), week.loading);
  part(ctx, "week-error-message").textContent = week.loadError ?? "";
  show(part(ctx, "week-error"), !week.loading && week.loadError !== null);
  show(part(ctx, "week-content"), ready);

  const busy = isWeekBusy(week);
  part(ctx, "week-days").replaceChildren(...(ready ? groupSessionsByDay(week.weekStart, week.sessions) : [])
    .map(day => dayItem(ctx, day, today, busy)));

  const count = week.invalid.length;
  part(ctx, "week-invalid-summary").textContent = count === 1
    ? "1 planned session record could not be read. It is not shown and has not been changed."
    : `${count} planned session records could not be read. They are not shown and have not been changed.`;
  part(ctx, "week-invalid-list").replaceChildren(...week.invalid.map(record =>
    element("li", "", `${record.id ?? "(unknown ID)"}: ${record.reason}`)));
  show(part(ctx, "week-invalid"), count > 0);

  const notice = part(ctx, "week-notice");
  part(ctx, "week-notice-text").textContent = week.notice?.text ?? "";
  part(ctx, "apply-skipped").replaceChildren(...(week.notice?.details ?? []).map(text => element("li", "", text)));
  notice.classList.toggle("fp-notice-error", week.notice?.kind === "error");
  show(notice, week.notice !== null);

  renderSessionPanels(ctx);
  renderApply(ctx);
}

function dayItem(ctx, day, today, busy) {
  const item = element("li", "fp-day");
  item.dataset.fpDate = day.date;
  const label = formatDayLabel(day.date);
  const heading = element("h4", "fp-day-heading", label);
  if (day.date === today) {
    item.classList.add("fp-day-today");
    heading.append(element("span", "badge", "Today"));
  }
  // Task 6B: a manual session defaults to the day it is added from.
  const add = element("button", "btn-secondary btn-sm", "Add");
  add.type = "button";
  add.dataset.fpAction = "add-manual";
  add.dataset.fpDate = day.date;
  add.setAttribute("aria-label", `Add a session on ${label}`);
  add.disabled = busy;
  const header = element("div", "fp-day-header");
  header.append(heading, add);
  item.append(header);
  if (day.sessions.length === 0) {
    item.append(element("p", "fp-day-empty text-muted", "Nothing planned"));
  } else {
    const list = element("ul", "fp-session-list");
    list.append(...day.sessions.map(session => sessionItem(ctx, session, today, busy)));
    item.append(list);
  }
  return item;
}

function badge(className, text, kind) {
  const node = element("span", `badge ${className}`.trim(), text);
  node.dataset.fpBadge = kind;
  return node;
}

function sessionItem(ctx, session, today, busy) {
  const { moved, missed } = sessionFlags(session, today);
  const item = element("li", "fp-session");
  item.dataset.fpPlannedId = session.id;
  item.dataset.fpStatus = session.status;
  if (MUTED_STATUSES.has(session.status)) item.classList.add("fp-session-muted");

  const heading = element("div", "fp-exercise-heading");
  heading.append(
    element("span", "fp-session-name", session.routineName),
    badge(`fp-status fp-status-${session.status.toLowerCase()}`, STATUS_LABELS[session.status] ?? session.status, "status")
  );
  if (missed) heading.append(badge("fp-badge-warning", "Missed", "missed"));
  if (session.origin === PlannedSessionOrigin.MANUAL) heading.append(badge("", "Manual", "manual"));
  item.append(heading);

  const count = Object.keys(session.items).length;
  const meta = element("span", "fp-session-meta text-muted",
    count === 0 ? "No exercises" : count === 1 ? "1 exercise" : `${count} exercises`);
  item.append(meta);
  if (moved) {
    const note = element("span", "fp-session-meta text-muted", `Moved from ${formatDayLabel(session.originalLocalDate)}`);
    note.dataset.fpMoved = "";
    item.append(note);
  }
  if (ctx.week.syncing.has(session.id)) {
    const sync = element("span", "fp-session-sync text-muted", "Saved on this device, syncing…");
    sync.dataset.fpSessionSync = "";
    item.append(sync);
  }

  // Lifecycle actions exist only while the session is PLANNED (§7.1); a STARTED
  // session can be resumed (Task 7A). Terminal statuses have no actions.
  const label = `${session.routineName} on ${formatDayLabel(session.localDate)}`;
  if (session.status === PlannedSessionStatus.STARTED) {
    const buttons = element("div", "fp-session-actions");
    buttons.append(startButton("resume-session", "Resume", `Resume ${label}`, session.id, busy));
    item.append(buttons);
  }
  if (session.status === PlannedSessionStatus.PLANNED) {
    const buttons = element("div", "fp-session-actions");
    buttons.append(
      startButton("start-session", "Start", `Start ${label}`, session.id, busy),
      occurrenceButton("move-session", "Move", `Move ${label}`, session.id, busy),
      occurrenceButton("skip-session", "Skip", `Skip ${label}`, session.id, busy),
      occurrenceButton("cancel-session", "Cancel session", `Cancel ${label}`, session.id, busy),
      occurrenceButton("refresh-session", "Refresh from routine", `Refresh ${label} from its routine`, session.id, busy)
    );
    item.append(buttons);
  }
  return item;
}

/* ---------- Apply the template to the selected week (§8.2) ---------- */

/** Why Apply is unavailable right now, or null when it can run. */
function applyBlocker(ctx) {
  const state = ctx.template;
  if (ctx.week.applying) return "Applying the template…";
  if (state.loadError !== null && !state.loading) return "The weekly template could not be loaded.";
  if (!state.loaded || state.loading) return "Loading the weekly template…";
  if (state.invalid !== null) return "The stored weekly template cannot be read, so it cannot be applied.";
  if (state.template === null) return "Create a weekly template first.";
  if (state.syncing > 0) return "The template is still saving. You can apply it once it has synced.";
  return null;
}

function renderApply(ctx) {
  if (!ctx.alive() || !ctx.week || !ctx.template) return;
  const blocker = applyBlocker(ctx);
  const button = part(ctx, "apply");
  button.disabled = blocker !== null;
  button.textContent = ctx.week.applying ? "Applying…" : "Apply template to this week";
  part(ctx, "apply-hint").textContent = blocker ??
    "Needs an internet connection. Sessions already planned for this week are kept; only missing ones are created.";
}

/** Result of applyWeeklyTemplate() → notice text and one line per skipped slot. */
export function describeApplyResult(result, { slots = [], routineName = id => id } = {}) {
  const created = result.created.length;
  const existing = result.skippedExisting.length;
  const unavailable = result.skippedUnavailable.length;
  const parts = [
    created === 0 ? "no new sessions created" : created === 1 ? "1 session created" : `${created} sessions created`
  ];
  if (existing > 0) parts.push(existing === 1 ? "1 already planned and kept" : `${existing} already planned and kept`);
  if (unavailable > 0) parts.push(unavailable === 1 ? "1 could not be created" : `${unavailable} could not be created`);

  const details = result.skippedUnavailable.map(entry => {
    const slot = slots.find(candidate => candidate.slotId === entry.slotId);
    const where = slot
      ? `${WEEKDAY_NAMES[slot.weekday - 1]} · ${routineName(slot.routineId)}`
      : `Template slot ${entry.slotId}`;
    let reason = SKIP_REASON_TEXT[entry.reason] ?? "it could not be created";
    if (entry.reason === TemplateSkipReason.ROUTINE_INVALID && entry.message) {
      reason += `: ${String(entry.message).replace(/^[^:]*: /, "")}`;
    }
    return `${where}: ${reason}`;
  });
  return { text: `Week of ${formatWeekRange(result.weekStart)}: ${parts.join(", ")}.`, details };
}

/**
 * Online only (§8.2): the service reads from the server and resolves after the
 * server acknowledges the batch. Never retried automatically. A result that
 * arrives after navigation is dropped by the alive() guard.
 */
async function applyTemplate(ctx) {
  if (applyBlocker(ctx) !== null) return;
  const week = ctx.week;
  const weekStart = week.weekStart;
  week.applying = true;
  week.notice = null;
  renderWeek(ctx);

  let result;
  try {
    result = await ctx.service.applyWeeklyTemplate(weekStart);
  } catch (error) {
    if (!ctx.alive()) { ctx.dispose(); return; }
    console.error("Fitness Planner: applying weekly template failed", error);
    week.applying = false;
    const category = classifyError(error);
    const reason = category === ErrorCategory.UNAVAILABLE
      ? APPLY_OFFLINE_MESSAGE
      : `The template was not applied. ${errorMessage(error, TEMPLATE_ERROR_MESSAGES)}`;
    week.notice = { kind: "error", text: `Week of ${formatWeekRange(weekStart)}: ${reason}`, details: [] };
    renderWeek(ctx);
    if (category === ErrorCategory.NOT_FOUND || category === ErrorCategory.INVALID_DOCUMENT) loadTemplate(ctx);
    return;
  }
  if (!ctx.alive()) { ctx.dispose(); return; }
  week.applying = false;
  const stored = ctx.template.template;
  week.notice = {
    kind: "info",
    ...describeApplyResult(result, {
      slots: stored ? stored.slots : [],
      routineName: id => resolveRoutine(ctx.routines, id).name
    })
  };
  renderWeek(ctx);
  loadWeek(ctx);
}

/* ===============================
   PLANNED-SESSION ACTIONS (Task 6B; design §7.1, §8.3, §9.2, §15; D1, D2)
   Move, skip, cancel, and refresh apply to PLANNED sessions only. Each starts
   with a fresh getPlannedSession() and refuses when the session is missing,
   invalid, or no longer PLANNED (then the week is reloaded). D2: there is no
   transaction, so a session started on another device that this device has
   not seen yet can still be changed here; that window is accepted.
   - Move: updatePlannedSession(session, { localDate }) only; originalLocalDate stays.
   - Skip / cancel: confirmed (D1, §15), terminal, setPlannedSessionStatus().
   - Refresh: confirmed (§15). Fresh routine + exercises → buildSnapshotItems();
     updatePlannedSession(session, { routineName, items }). The session keeps its
     own routineId; archived routines are refused, archived exercises are kept (§6.3).
   - Manual: any date, an active routine, a fresh snapshot, origin MANUAL, no
     client ID (createManualPlannedSession). Never retried automatically.
   One action, form, or read at a time; writes follow §9.2 (local first, then
   acknowledgement), and the week is reloaded after every write.
================================ */

const PLANNED_ERROR_MESSAGES = Object.freeze({
  [ErrorCategory.NOT_FOUND]: "The planned session no longer exists.",
  [ErrorCategory.INVALID_DOCUMENT]: "The stored planned session could not be read.",
  [ErrorCategory.INVALID_STATE]: "The session is no longer planned, so it cannot be changed."
});

/** `"Upper body A" on Wed 14 Oct` */
export function sessionLabel(session) {
  return `"${session.routineName}" on ${formatDayLabel(session.localDate)}`;
}

const countText = count => (count === 1 ? "1 exercise" : `${count} exercises`);

/** Title, explanation, and button texts for a skip, cancel, or refresh confirmation. */
export function confirmCopy(action) {
  const label = sessionLabel(action.session);
  if (action.kind === "skip") {
    return {
      title: `Skip ${label}?`,
      text: "Skipping records that you did not train this planned session. It stays in your plan, marked Skipped, " +
        "and can no longer be moved, refreshed, or started. This cannot be undone.",
      confirm: "Skip session",
      dismiss: "Keep session"
    };
  }
  if (action.kind === "cancel") {
    return {
      title: `Cancel ${label}?`,
      text: "Cancelling takes this session out of your plan. It stays visible, marked Cancelled, " +
        "and can no longer be moved, refreshed, or started. This cannot be undone.",
      confirm: "Cancel session",
      dismiss: "Keep session"
    };
  }
  const now = Object.keys(action.session.items).length;
  const next = Object.keys(action.items).length;
  return {
    title: `Refresh ${label} from its routine?`,
    text: `Its exercises and targets (${countText(now)}) will be replaced by the current version of the routine ` +
      `"${action.routine.name}" (${countText(next)}), and the session will be named "${action.routine.name}". ` +
      "Its date and status do not change. The routine and other sessions are not changed.",
    confirm: "Refresh session",
    dismiss: "Keep current version"
  };
}

/** New MANUAL planned session (§6.6) for createManualPlannedSession(); no `id`. */
export function manualSessionFrom({ localDate, routine, items }) {
  return {
    schemaVersion: SCHEMA_VERSION,
    origin: PlannedSessionOrigin.MANUAL,
    templateSlotId: null,
    weekStart: null,
    localDate,
    originalLocalDate: localDate,
    routineId: routine.id,
    routineName: routine.name,
    items,
    status: PlannedSessionStatus.PLANNED,
    workoutSessionId: null
  };
}

function setWeekNotice(ctx, kind, text) {
  ctx.week.notice = { kind, text, details: [] };
  renderWeek(ctx);
}

/* ---------- Fresh reads ---------- */

/**
 * Fresh read of a session shown as PLANNED; null (with a notice and a week
 * reload) when it no longer exists, cannot be read, or is no longer PLANNED.
 */
async function readPlannedForAction(ctx, id) {
  const week = ctx.week;
  const known = week.sessions.find(entry => entry.id === id);
  if (!known || known.status !== PlannedSessionStatus.PLANNED || isWeekBusy(week)) return null;
  const label = sessionLabel(known);

  week.reading = true;
  renderWeek(ctx);
  let loaded;
  try {
    loaded = await ctx.service.getPlannedSession(id);
  } catch (error) {
    if (!ctx.alive()) { ctx.dispose(); return null; }
    console.error("Fitness Planner: reading planned session failed", error);
    week.reading = false;
    setWeekNotice(ctx, "error", `${label} could not be opened. ${errorMessage(error, PLANNED_ERROR_MESSAGES)}`);
    return null;
  }
  if (!ctx.alive()) { ctx.dispose(); return null; }
  week.reading = false;

  let problem = null;
  if (loaded === null) problem = `${label} no longer exists.`;
  else if (loaded.invalid === true) problem = `${label} could not be read, so it cannot be changed.`;
  else if (loaded.status !== PlannedSessionStatus.PLANNED) {
    problem = `${label} is now ${(STATUS_LABELS[loaded.status] ?? loaded.status).toLowerCase()}, so it can no longer be changed.`;
  }
  if (problem !== null) {
    setWeekNotice(ctx, "error", problem);
    loadWeek(ctx);
    return null;
  }
  return loaded;
}

/**
 * Fresh routine and exercises → `{ routine, items }`, or `{ problem }` when the
 * routine is missing, unreadable, archived, or references a missing or
 * unreadable exercise. Archived exercises stay usable (§6.3). Read errors reject.
 */
async function readRoutineSnapshot(ctx, routineId) {
  const [routine, { docs }] = await Promise.all([ctx.service.getRoutine(routineId), ctx.service.listExercises()]);
  if (routine === null) return { problem: "Its routine no longer exists." };
  if (routine.invalid === true) return { problem: `Its routine could not be read (${routine.reason}).` };
  if (routine.isArchived) return { problem: `The routine "${routine.name}" is archived, so it cannot be used.` };
  try {
    return { routine, items: buildSnapshotItems(routine, Object.fromEntries(docs.map(entry => [entry.id, entry]))) };
  } catch (error) {
    if (!(error instanceof ValidationError)) throw error;
    return { problem: `The routine "${routine.name}" cannot be used: ${friendlyMessage(error.message)} Fix the routine first.` };
  }
}

/* ---------- Panels ---------- */

function renderSessionPanels(ctx) {
  const week = ctx.week;
  const action = week.action;

  const moving = action?.kind === "move";
  show(part(ctx, "move-form"), moving);
  part(ctx, "move-title").textContent = moving ? `Move ${sessionLabel(action.session)}` : "Move session";
  part(ctx, "move-error").textContent = moving ? action.error ?? "" : "";
  show(part(ctx, "move-error"), moving && action.error !== null);
  if (moving && action.error !== null) part(ctx, "move-date").setAttribute("aria-invalid", "true");
  else part(ctx, "move-date").removeAttribute("aria-invalid");

  const confirming = action !== null && !moving;
  show(part(ctx, "session-confirm"), confirming);
  const copy = confirming ? confirmCopy(action) : { title: "", text: "", confirm: "", dismiss: "" };
  part(ctx, "session-confirm-title").textContent = copy.title;
  part(ctx, "session-confirm-text").textContent = copy.text;
  part(ctx, "session-confirm-button").textContent = copy.confirm;
  part(ctx, "session-confirm-cancel").textContent = copy.dismiss;
  part(ctx, "session-confirm-error").textContent = confirming ? action.error ?? "" : "";
  show(part(ctx, "session-confirm-error"), confirming && action.error !== null);

  const manual = week.manual;
  show(part(ctx, "manual-form"), manual !== null);
  const offered = manual !== null ? renderManualPicker(ctx) : 0;
  part(ctx, "manual-error").textContent = manual?.error ?? "";
  show(part(ctx, "manual-error"), manual !== null && manual.error !== null);
  part(ctx, "manual-submit").disabled = manual === null || manual.saving || offered === 0;
}

/** Active routines only. Keeps the current selection when it is still offered; returns the count. */
function renderManualPicker(ctx) {
  const select = part(ctx, "manual-routine");
  const previous = select.value;
  const active = [...ctx.routines.routines.values()]
    .filter(routine => !routine.isArchived)
    .sort((a, b) => a.name.localeCompare(b.name));
  select.replaceChildren(...active.map(routine => {
    const option = element("option", "", routine.name);
    option.value = routine.id;
    return option;
  }));
  if (active.some(routine => routine.id === previous)) select.value = previous;
  show(select, active.length > 0);
  show(part(ctx, "manual-empty"), active.length === 0);
  return active.length;
}

function closeSessionAction(ctx) {
  ctx.week.action = null;
  renderWeek(ctx);
}

/* ---------- Write states (§9.2) ---------- */

/**
 * The week was updated locally; `write` settles on server acknowledgement. A
 * rejection means the change was not saved: report it, run `onFailure` with
 * the message (to restore the user's input), and reload the week.
 */
function followSessionWrite(ctx, id, write, { saved, failed, onFailure }) {
  const week = ctx.week;
  week.syncing.set(id, (week.syncing.get(id) ?? 0) + 1);
  const settleWrite = () => {
    const remaining = week.syncing.get(id) - 1;
    if (remaining > 0) week.syncing.set(id, remaining);
    else week.syncing.delete(id);
  };

  write.then(() => {
    if (!ctx.alive()) { ctx.dispose(); return; }
    settleWrite();
    setWeekNotice(ctx, "info", saved);
  }, error => {
    console.error("Fitness Planner: planned-session write failed", error);
    if (!ctx.alive()) { ctx.dispose(); return; }
    settleWrite();
    const message = `${failed} ${errorMessage(error, PLANNED_ERROR_MESSAGES)}`;
    setWeekNotice(ctx, "error", message);
    onFailure?.(message);
    loadWeek(ctx);
  });
}

/* ---------- Move ---------- */

async function beginMove(ctx, id) {
  const session = await readPlannedForAction(ctx, id);
  if (session) showMove(ctx, session, session.localDate);
}

function showMove(ctx, session, date, error = null) {
  ctx.week.action = { kind: "move", session, error };
  part(ctx, "move-date").value = date;
  renderWeek(ctx);
  part(ctx, "move-date").focus();
}

function saveMove(ctx) {
  const week = ctx.week;
  const action = week.action;
  if (action?.kind !== "move") return;
  const session = action.session;
  const date = part(ctx, "move-date").value.trim();
  if (!isValidLocalDate(date)) {
    action.error = "Enter a valid date.";
    renderWeek(ctx);
    return;
  }
  if (date === session.localDate) {
    action.error = `Choose a different date. The session is already on ${formatDayLabel(date)}.`;
    renderWeek(ctx);
    return;
  }

  let result;
  try {
    result = ctx.service.updatePlannedSession(session, { localDate: date });
  } catch (error) {
    if (!(error instanceof ValidationError)) console.error("Fitness Planner: moving planned session failed", error);
    action.error = `The session was not moved. ${errorMessage(error, PLANNED_ERROR_MESSAGES)}`;
    renderWeek(ctx);
    return;
  }

  // Closing the form makes a second submit a no-op.
  week.action = null;
  const name = `"${session.routineName}"`;
  week.notice = { kind: "info", text: `${name} moved to ${formatDayLabel(date)}. Saved on this device, syncing…`, details: [] };
  followSessionWrite(ctx, result.id, result.write, {
    saved: `${name} moved from ${formatDayLabel(session.localDate)} to ${formatDayLabel(date)}.`,
    failed: `${name} was not moved.`,
    onFailure: message => { if (!isWeekBusy(week)) showMove(ctx, session, date, message); }
  });
  loadWeek(ctx);
}

/* ---------- Skip, cancel, refresh (confirmed) ---------- */

async function beginStatusChange(ctx, id, kind) {
  const session = await readPlannedForAction(ctx, id);
  if (!session) return;
  openConfirm(ctx, { kind, session, error: null });
}

async function beginRefresh(ctx, id) {
  const session = await readPlannedForAction(ctx, id);
  if (!session) return;
  const week = ctx.week;
  const label = sessionLabel(session);

  week.reading = true;
  renderWeek(ctx);
  let snapshot;
  try {
    snapshot = await readRoutineSnapshot(ctx, session.routineId);
  } catch (error) {
    if (!ctx.alive()) { ctx.dispose(); return; }
    console.error("Fitness Planner: reading routine for refresh failed", error);
    week.reading = false;
    setWeekNotice(ctx, "error", `${label} cannot be refreshed. Its routine could not be read. ${errorMessage(error, ROUTINE_ERROR_MESSAGES)}`);
    return;
  }
  if (!ctx.alive()) { ctx.dispose(); return; }
  week.reading = false;
  if (snapshot.problem) {
    setWeekNotice(ctx, "error", `${label} cannot be refreshed. ${snapshot.problem}`);
    return;
  }
  openConfirm(ctx, { kind: "refresh", session, routine: snapshot.routine, items: snapshot.items, error: null });
}

function openConfirm(ctx, action) {
  ctx.week.action = action;
  renderWeek(ctx);
  part(ctx, "session-confirm-cancel").focus();
}

const STATUS_CHANGE = Object.freeze({
  skip: { to: PlannedSessionStatus.SKIPPED, done: "skipped", notDone: "was not skipped" },
  cancel: { to: PlannedSessionStatus.CANCELLED, done: "cancelled", notDone: "was not cancelled" }
});

function confirmSessionAction(ctx) {
  const week = ctx.week;
  const action = week.action;
  if (action === null || action.kind === "move") return;
  const { session } = action;
  const label = sessionLabel(session);
  const change = STATUS_CHANGE[action.kind];

  let result;
  try {
    result = change
      ? ctx.service.setPlannedSessionStatus(session, change.to, new Date())
      // The session keeps its own routineId; only the snapshot fields are replaced.
      : ctx.service.updatePlannedSession(session, { routineName: action.routine.name, items: action.items });
  } catch (error) {
    if (!(error instanceof ValidationError)) console.error("Fitness Planner: planned-session action failed", error);
    action.error = `${label} ${change ? change.notDone : "was not refreshed"}. ${errorMessage(error, PLANNED_ERROR_MESSAGES)}`;
    renderWeek(ctx);
    return;
  }

  // Closing the confirmation makes a second click a no-op.
  week.action = null;
  const done = change ? change.done : "refreshed from its routine";
  week.notice = { kind: "info", text: `${label} ${done}. Saved on this device, syncing…`, details: [] };
  followSessionWrite(ctx, result.id, result.write, {
    saved: `${label} ${done}.`,
    failed: `${label} ${change ? change.notDone : "was not refreshed"}.`
  });
  loadWeek(ctx);
}

/* ---------- Manual planned session ---------- */

/** Opens the form for `date` after reloading routines, so the picker is current. */
async function openManual(ctx, date) {
  const week = ctx.week;
  if (isWeekBusy(week) || !isValidLocalDate(date)) return;
  week.reading = true;
  renderWeek(ctx);
  await loadRoutines(ctx);
  if (!ctx.alive()) { ctx.dispose(); return; }
  week.reading = false;
  const routines = ctx.routines;
  if (!routines.loaded || routines.loadError !== null) {
    setWeekNotice(ctx, "error", "Routines could not be loaded, so a session cannot be added. Retry in Routines.");
    return;
  }
  showManual(ctx, { date, routineId: null });
}

function showManual(ctx, { date, routineId }, error = null) {
  ctx.week.manual = { saving: false, error };
  part(ctx, "manual-date").value = date;
  renderManualPicker(ctx);
  if (routineId !== null) part(ctx, "manual-routine").value = routineId;
  renderWeek(ctx);
  part(ctx, "manual-date").focus();
}

function closeManual(ctx) {
  ctx.week.manual = null;
  renderWeek(ctx);
}

/**
 * Validates the form, re-reads the routine and exercises for a current
 * snapshot, and creates the session once. `saving` blocks a second submit
 * while the reads run; the form closes once the write is applied locally.
 */
async function saveManual(ctx) {
  const week = ctx.week;
  const manual = week.manual;
  if (!manual || manual.saving) return;
  const date = part(ctx, "manual-date").value.trim();
  const routineId = part(ctx, "manual-routine").value;
  const known = ctx.routines.routines.get(routineId);
  if (!isValidLocalDate(date)) {
    manual.error = "Enter a valid date.";
    renderWeek(ctx);
    return;
  }
  if (!known || known.isArchived) {
    manual.error = "Choose an active routine.";
    renderWeek(ctx);
    return;
  }

  manual.saving = true;
  manual.error = null;
  renderWeek(ctx);
  let snapshot;
  try {
    snapshot = await readRoutineSnapshot(ctx, routineId);
  } catch (error) {
    if (!ctx.alive()) { ctx.dispose(); return; }
    console.error("Fitness Planner: reading routine for a manual session failed", error);
    if (week.manual !== manual) return;
    manual.saving = false;
    manual.error = `The session was not added. The routine could not be read. ${errorMessage(error, ROUTINE_ERROR_MESSAGES)}`;
    renderWeek(ctx);
    return;
  }
  if (!ctx.alive()) { ctx.dispose(); return; }
  if (week.manual !== manual) return; // closed meanwhile
  if (snapshot.problem) {
    manual.saving = false;
    manual.error = `The session was not added. ${snapshot.problem}`;
    renderWeek(ctx);
    return;
  }

  const planned = manualSessionFrom({ localDate: date, routine: snapshot.routine, items: snapshot.items });
  let result;
  try {
    result = ctx.service.createManualPlannedSession(planned);
  } catch (error) {
    if (!(error instanceof ValidationError)) console.error("Fitness Planner: creating manual session failed", error);
    manual.saving = false;
    manual.error = `The session was not added. ${errorMessage(error, PLANNED_ERROR_MESSAGES)}`;
    renderWeek(ctx);
    return;
  }

  week.manual = null;
  const what = `"${planned.routineName}" on ${formatDayLabel(date)}`;
  week.notice = { kind: "info", text: `${what} added. Saved on this device, syncing…`, details: [] };
  followSessionWrite(ctx, result.id, result.write, {
    saved: `${what} added.`,
    failed: `${what} was not added.`,
    // Not idempotent (§9.2): never retried. The form is reopened with the entered values.
    onFailure: message => { if (!isWeekBusy(week)) showManual(ctx, { date, routineId }, message); }
  });
  loadWeek(ctx);
}

/* ===============================
   WORKOUTS: START, RESUME, LIVE VIEW (Task 7A; design §6.7, §7, §9.2–§9.4, §15)
   - Planned: Start on PLANNED sessions and Resume on STARTED sessions call
     startPlannedWorkout(), which reads the session fresh and either resumes
     `p_<id>` or creates it in one batch. When the service could not confirm
     its reads with the server and created a workout, the view warns that a
     start made on another device may be overwritten on sync (§9.3, R2).
   - Unplanned: an active routine (fresh snapshot; archived refused) or an
     empty workout, via startUnplannedWorkout(). Never retried. Refused while
     any ACTIVE workout is known (listActiveWorkoutSessions, §9.3 step 1); the
     blocking workout can be opened. Planned starts are not guarded.
   - Live view: subscribes to the workout and its sets (ctx.track), shows the
     items, targets, and already logged sets. Read-only in Task 7A: no logging,
     adding, completing, or abandoning. Closing it releases both subscriptions
     and never changes the workout. No init-time discovery (Task 8).
================================ */

const WORKOUT_ERROR_MESSAGES = Object.freeze({
  [ErrorCategory.NOT_FOUND]: "The workout no longer exists.",
  [ErrorCategory.INVALID_DOCUMENT]: "The stored workout data could not be read.",
  [ErrorCategory.INVALID_STATE]: "The workout is no longer in progress."
});

const WORKOUT_STATUS_LABELS = Object.freeze({
  [WorkoutStatus.ACTIVE]: "In progress",
  [WorkoutStatus.COMPLETED]: "Completed",
  [WorkoutStatus.ABANDONED]: "Abandoned"
});

export const UNCONFIRMED_START_WARNING =
  "This device could not check with the server whether this session was already started on another device. " +
  "If it was, the workout recorded there may be overwritten when this device syncs. Sets logged there are kept.";

const NOT_ON_DEVICE_MESSAGE =
  "This workout is not available on this device yet. If it was started on another device or while offline, " +
  "it appears once this device has synced with the server. Nothing has been changed.";
const NOT_FOUND_MESSAGE = "This workout does not exist on the server. Nothing has been changed.";

function createWorkoutState() {
  return {
    notice: null,    // { kind, text }
    unplanned: null, // { reading, saving, error, blocking: [workout], unreadable } while the form is open
    view: null       // the open live view (openWorkout)
  };
}

/* ---------- Pure helpers (exported for tests) ---------- */

/** `"Upper body A" workout` or `Unplanned workout`, with no date. */
export function workoutName(session) {
  if (session.routineName !== null) return `"${session.routineName}" workout`;
  return session.origin === WorkoutOrigin.UNPLANNED ? "Unplanned workout" : "Workout";
}

/** `"Upper body A" workout, started Wed 14 Oct` */
export function workoutLabel(session) {
  return `${workoutName(session)}, started ${formatDayLabel(session.localDate)}`;
}

/** "10 reps × 60 kg", "Left: 12 reps" */
export function describeSet(set) {
  const side = set.side === Side.LEFT ? "Left: " : set.side === Side.RIGHT ? "Right: " : "";
  const reps = set.reps === 1 ? "1 rep" : `${set.reps} reps`;
  return `${side}${reps}${set.weight === null ? "" : ` × ${set.weight} kg`}`;
}

/** Items in prescription order (then occurrence ID), each with its sets by number and side. */
export function liveItems(session, sets) {
  const sideRank = side => (side === null ? 0 : side === Side.LEFT ? 1 : 2);
  return Object.values(session.items)
    .sort((a, b) => a.order - b.order || (a.occurrenceId < b.occurrenceId ? -1 : 1))
    .map(item => ({
      item,
      sets: sets.filter(set => set.occurrenceId === item.occurrenceId)
        .sort((a, b) => a.setNumber - b.setNumber || sideRank(a.side) - sideRank(b.side))
    }));
}

/* ---------- Notices and write follow-up ---------- */

function setWorkoutNotice(ctx, kind, text) {
  ctx.workout.notice = { kind, text };
  renderWorkout(ctx);
}

/**
 * A start was applied locally; `write` settles on server acknowledgement. A
 * rejection means it was not saved (Firestore reverts it): report it. Never retried.
 */
function followWorkoutStart(ctx, write, { saved, failed, reloadWeek = false }) {
  write.then(() => {
    if (!ctx.alive()) { ctx.dispose(); return; }
    setWorkoutNotice(ctx, "info", saved);
    if (reloadWeek) loadWeek(ctx);
  }, error => {
    console.error("Fitness Planner: workout start write failed", error);
    if (!ctx.alive()) { ctx.dispose(); return; }
    setWorkoutNotice(ctx, "error", `${failed} ${errorMessage(error, WORKOUT_ERROR_MESSAGES)}`);
    if (reloadWeek) loadWeek(ctx);
  });
}

/* ---------- Planned start and resume (§9.3) ---------- */

/**
 * `kind` is "start" (PLANNED row) or "resume" (STARTED row). The service reads
 * the session fresh, so a status changed elsewhere is refused (or resumed).
 */
async function startPlanned(ctx, id, kind) {
  const week = ctx.week;
  const known = week.sessions.find(entry => entry.id === id);
  const expected = kind === "start" ? PlannedSessionStatus.PLANNED : PlannedSessionStatus.STARTED;
  if (!known || known.status !== expected || isWeekBusy(week) || ctx.workout.view !== null ||
      ctx.workout.unplanned?.saving) return;
  const label = sessionLabel(known);
  const verb = kind === "start" ? "started" : "resumed";

  week.starting = true;
  renderWeek(ctx);
  let result;
  try {
    result = await ctx.service.startPlannedWorkout(id, new Date());
  } catch (error) {
    if (!ctx.alive()) { ctx.dispose(); return; }
    week.starting = false;
    const refused = error instanceof ValidationError && error.field === "status";
    if (!refused) console.error(`Fitness Planner: planned workout could not be ${verb}`, error);
    setWeekNotice(ctx, "error", refused
      ? `${label} can no longer be ${verb}. Its status has changed; the week has been reloaded.`
      : `${label} could not be ${verb}. ${errorMessage(error, PLANNED_ERROR_MESSAGES)}`);
    loadWeek(ctx);
    return;
  }
  if (!ctx.alive()) { ctx.dispose(); return; }
  week.starting = false;

  const created = !result.resumed;
  if (created) {
    ctx.workout.notice = { kind: "info", text: `${label} started. Saved on this device, syncing…` };
    followWorkoutStart(ctx, result.write, {
      saved: `${label} started.`,
      failed: `${label} was not started.`,
      reloadWeek: true
    });
  } else {
    ctx.workout.notice = kind === "start"
      ? { kind: "info", text: `${label} had already been started. It has been resumed.` }
      : null;
  }
  openWorkout(ctx, result.workoutSessionId, {
    warning: created && result.serverConfirmed !== true ? UNCONFIRMED_START_WARNING : null
  });
  loadWeek(ctx);
}

/* ---------- Unplanned start (§9.3) ---------- */

/** `{ docs, invalid }` of ACTIVE workouts, or `{ error }`. */
async function readActiveWorkouts(ctx) {
  try {
    return await ctx.service.listActiveWorkoutSessions();
  } catch (error) {
    console.error("Fitness Planner: checking workouts in progress failed", error);
    return { error };
  }
}

/** Applies a guard read to the open form; true when an unplanned start may go ahead. */
function applyActiveCheck(form, active, prefix) {
  if (active.error) {
    form.blocking = [];
    form.unreadable = 0;
    form.error = `${prefix}Workouts in progress could not be checked. ${errorMessage(active.error, WORKOUT_ERROR_MESSAGES)}`;
    return false;
  }
  form.blocking = [...active.docs].sort((a, b) => a.startedAt - b.startedAt);
  form.unreadable = active.invalid.length;
  return form.blocking.length === 0;
}

/** Opens the form after reloading routines and checking for ACTIVE workouts. */
async function openUnplanned(ctx) {
  const state = ctx.workout;
  if (state.unplanned !== null || state.view !== null) return;
  const form = { reading: true, saving: false, error: null, blocking: [], unreadable: 0 };
  state.unplanned = form;
  state.notice = null;
  renderWorkout(ctx);
  part(ctx, "unplanned-routine").focus();

  const [, active] = await Promise.all([loadRoutines(ctx), readActiveWorkouts(ctx)]);
  if (!ctx.alive()) { ctx.dispose(); return; }
  if (state.unplanned !== form) return; // closed meanwhile
  form.reading = false;
  applyActiveCheck(form, active, "");
  if (form.error === null && (!ctx.routines.loaded || ctx.routines.loadError !== null)) {
    form.error = "Routines could not be loaded, so only an empty workout can be started. Retry in Routines.";
  }
  renderWorkout(ctx);
}

function closeUnplanned(ctx) {
  const form = ctx.workout.unplanned;
  if (!form || form.saving) return;
  ctx.workout.unplanned = null;
  renderWorkout(ctx);
}

/**
 * Re-checks for ACTIVE workouts, re-reads the routine (refusing archived,
 * missing, or unusable ones), then calls startUnplannedWorkout() once.
 */
async function startUnplanned(ctx) {
  const state = ctx.workout;
  const form = state.unplanned;
  if (!form || form.reading || form.saving) return;
  const routineId = part(ctx, "unplanned-routine").value;
  if (routineId !== "") {
    const known = ctx.routines.routines.get(routineId);
    if (!known || known.isArchived) {
      form.error = "Choose an active routine or an empty workout.";
      renderWorkout(ctx);
      return;
    }
  }

  form.saving = true;
  form.error = null;
  renderWorkout(ctx);
  const stillOpen = () => {
    if (!ctx.alive()) { ctx.dispose(); return false; }
    return state.unplanned === form;
  };
  const refuse = message => {
    form.saving = false;
    form.error = message;
    renderWorkout(ctx);
  };

  const active = await readActiveWorkouts(ctx);
  if (!stillOpen()) return;
  if (!applyActiveCheck(form, active, "The workout was not started. ")) {
    refuse(form.error ?? "The workout was not started. Another workout is in progress.");
    return;
  }

  let routine = null;
  if (routineId !== "") {
    let snapshot;
    try {
      snapshot = await readRoutineSnapshot(ctx, routineId);
    } catch (error) {
      if (!stillOpen()) return;
      console.error("Fitness Planner: reading routine for an unplanned workout failed", error);
      refuse(`The workout was not started. The routine could not be read. ${errorMessage(error, ROUTINE_ERROR_MESSAGES)}`);
      return;
    }
    if (!stillOpen()) return;
    if (snapshot.problem) {
      refuse(`The workout was not started. ${snapshot.problem}`);
      return;
    }
    routine = snapshot.routine;
  }

  let result;
  try {
    result = await ctx.service.startUnplannedWorkout({ routineId: routine ? routine.id : null, now: new Date() });
  } catch (error) {
    if (!stillOpen()) return;
    if (!(error instanceof ValidationError)) console.error("Fitness Planner: starting an unplanned workout failed", error);
    // Not idempotent (§9.2): never retried automatically.
    refuse(`The workout was not started. ${errorMessage(error, routine ? ROUTINE_ERROR_MESSAGES : WORKOUT_ERROR_MESSAGES)}`);
    return;
  }
  if (!ctx.alive()) { ctx.dispose(); return; }

  const what = routine ? `Unplanned "${routine.name}" workout` : "Empty unplanned workout";
  state.unplanned = null;
  state.notice = { kind: "info", text: `${what} started. Saved on this device, syncing…` };
  followWorkoutStart(ctx, result.write, { saved: `${what} started.`, failed: `${what} was not started.` });
  openWorkout(ctx, result.workoutSessionId);
}

/** Opens a workout listed as blocking an unplanned start (Task 8 boundary: no global discovery). */
function openBlockingWorkout(ctx, id) {
  const form = ctx.workout.unplanned;
  if (!form || form.saving || !form.blocking.some(session => session.id === id)) return;
  ctx.workout.notice = null;
  openWorkout(ctx, id);
}

/* ---------- Live view (§9.2, §9.4) ---------- */

function openWorkout(ctx, workoutSessionId, { warning = null } = {}) {
  releaseView(ctx);
  ctx.workout.unplanned = null;
  const view = {
    id: workoutSessionId,
    warning,
    session: undefined,   // undefined: no snapshot yet; null: no document; { invalid }; or the workout
    sessionFromCache: false,
    sessionPending: false,
    sets: [],
    invalidSets: [],
    pendingIds: new Set(),
    setsFromCache: false,
    error: null,
    unsubscribers: [],
    // Task 7B: set writes by set ID (see logSet), typed entry values by entry
    // key, per-entry errors, the open correction, the pending removal
    // confirmation, and the add-exercise form.
    writes: new Map(),
    drafts: new Map(),
    entryErrors: new Map(),
    editing: null,
    confirmRemove: null,
    adding: null,
    // Task 7C: the open completion/abandon confirmation ({ kind, running, error })
    // and the planned-session outcome of a finished lifecycle operation (R1).
    finish: null,
    outcome: null
  };
  ctx.workout.view = view;
  renderWorkout(ctx);
  part(ctx, "live-title").focus();
  subscribeView(ctx, view);
}

function subscribeView(ctx, view) {
  const current = () => {
    if (!ctx.alive()) { ctx.dispose(); return false; }
    return ctx.workout.view === view;
  };
  const failed = error => {
    if (!current()) return;
    console.error("Fitness Planner: workout subscription failed", error);
    view.error = `The workout could not be loaded. ${errorMessage(error, WORKOUT_ERROR_MESSAGES)}`;
    renderWorkout(ctx);
  };
  try {
    view.unsubscribers.push(ctx.track(ctx.service.subscribeWorkoutSession(view.id, snapshot => {
      if (!current()) return;
      view.session = snapshot.session;
      view.sessionPending = snapshot.hasPendingWrites;
      view.sessionFromCache = snapshot.fromCache;
      reconcileAdd(ctx, view);
      renderWorkout(ctx);
    }, failed)));
    view.unsubscribers.push(ctx.track(ctx.service.subscribeWorkoutSets(view.id, snapshot => {
      if (!current()) return;
      view.sets = snapshot.docs;
      view.invalidSets = snapshot.invalid;
      view.pendingIds = snapshot.pendingIds;
      view.setsFromCache = snapshot.fromCache;
      reconcileWrites(view);
      renderWorkout(ctx);
    }, failed)));
  } catch (error) {
    failed(error);
  }
}

/** Releases the open view's subscriptions (also removing them from the context) and closes it. */
function releaseView(ctx) {
  const view = ctx.workout.view;
  if (!view) return;
  ctx.workout.view = null;
  for (const unsubscribe of view.unsubscribers.splice(0)) {
    const index = ctx.unsubscribers.indexOf(unsubscribe);
    if (index !== -1) ctx.unsubscribers.splice(index, 1);
    callSafely(unsubscribe);
  }
}

/** Back to the plan. The workout itself is not changed. */
function closeWorkout(ctx) {
  if (!ctx.workout.view || ctx.workout.view.finish?.running) return;
  releaseView(ctx);
  renderWorkout(ctx);
  loadWeek(ctx);
}

function reloadWorkout(ctx) {
  const view = ctx.workout.view;
  if (view) openWorkout(ctx, view.id, { warning: view.warning });
}

/* ---------- Rendering ---------- */

function renderWorkout(ctx) {
  if (!ctx.alive()) return;
  const state = ctx.workout;
  show(part(ctx, "planning"), state.view === null);
  show(part(ctx, "workout-start"), state.view === null && state.unplanned === null);

  const notice = part(ctx, "workout-notice");
  part(ctx, "workout-notice-text").textContent = state.notice?.text ?? "";
  notice.classList.toggle("fp-notice-error", state.notice?.kind === "error");
  show(notice, state.notice !== null);

  renderUnplanned(ctx);
  renderLive(ctx);
}

/** "Empty workout" first, then active routines by name. Keeps a still-offered selection. */
function renderUnplannedPicker(ctx) {
  const select = part(ctx, "unplanned-routine");
  const previous = select.value;
  const empty = element("option", "", "Empty workout");
  empty.value = "";
  const active = [...ctx.routines.routines.values()]
    .filter(routine => !routine.isArchived)
    .sort((a, b) => a.name.localeCompare(b.name));
  select.replaceChildren(empty, ...active.map(routine => {
    const option = element("option", "", routine.name);
    option.value = routine.id;
    return option;
  }));
  if (active.some(routine => routine.id === previous)) select.value = previous;
}

function renderUnplanned(ctx) {
  const form = ctx.workout.unplanned;
  const open = form !== null && ctx.workout.view === null;
  show(part(ctx, "unplanned-form"), open);
  if (open) renderUnplannedPicker(ctx);
  show(part(ctx, "unplanned-reading"), open && form.reading);

  const blocking = open ? form.blocking : [];
  part(ctx, "unplanned-blocking-list").replaceChildren(...blocking.map(session => {
    const item = element("li", "fp-blocking-item");
    item.dataset.fpWorkoutId = session.id;
    const label = workoutLabel(session);
    const button = element("button", "btn-secondary btn-sm", "Open");
    button.type = "button";
    button.dataset.fpAction = "open-workout";
    button.dataset.fpId = session.id;
    button.setAttribute("aria-label", `Open ${label}`);
    button.disabled = form.saving;
    item.append(element("span", "", label), button);
    return item;
  }));
  show(part(ctx, "unplanned-blocking"), blocking.length > 0);

  const unreadable = open ? form.unreadable : 0;
  part(ctx, "unplanned-unreadable").textContent = unreadable === 0 ? "" : unreadable === 1
    ? "1 workout record marked as in progress could not be read. It is not shown and has not been changed."
    : `${unreadable} workout records marked as in progress could not be read. They are not shown and have not been changed.`;
  show(part(ctx, "unplanned-unreadable"), unreadable > 0);

  part(ctx, "unplanned-error").textContent = open ? form.error ?? "" : "";
  show(part(ctx, "unplanned-error"), open && form.error !== null);
  part(ctx, "unplanned-submit").disabled = !open || form.reading || form.saving || blocking.length > 0;
  part(ctx, "unplanned-back").disabled = open && form.saving;
}

function renderLive(ctx) {
  const view = ctx.workout.view;
  show(part(ctx, "live"), view !== null);
  const session = view?.session;
  const valid = session !== undefined && session !== null && session.invalid !== true;

  part(ctx, "live-title").textContent = valid ? workoutName(session) : "Workout";
  part(ctx, "live-meta").textContent = valid
    ? [
      WORKOUT_STATUS_LABELS[session.status] ?? session.status,
      session.origin === WorkoutOrigin.PLANNED ? "Planned" : "Unplanned",
      `Started ${formatDayLabel(session.localDate)}`
    ].join(" · ")
    : "";

  part(ctx, "live-warning").textContent = view?.warning ?? "";
  show(part(ctx, "live-warning"), Boolean(view?.warning));
  show(part(ctx, "live-loading"), view !== null && session === undefined && view.error === null);

  let problem = null;
  if (view?.error) problem = view.error;
  else if (view && session === null) problem = view.sessionFromCache ? NOT_ON_DEVICE_MESSAGE : NOT_FOUND_MESSAGE;
  else if (session?.invalid === true) problem = `This workout could not be read (${session.reason}). It has not been changed.`;
  part(ctx, "live-problem-text").textContent = problem ?? "";
  show(part(ctx, "live-problem"), problem !== null);
  show(part(ctx, "live-retry"), problem !== null);

  const finished = valid && session.status !== WorkoutStatus.ACTIVE;
  part(ctx, "live-state").textContent = finished
    ? `This workout is ${(WORKOUT_STATUS_LABELS[session.status] ?? session.status).toLowerCase()}. It can no longer be changed here.`
    : "";
  show(part(ctx, "live-state"), finished);

  // §9.2: pending writes and cache-only data are stated, never presented as confirmed.
  let sync = null;
  if (valid && (view.sessionPending || view.pendingIds.size > 0)) sync = "Saved on this device, syncing…";
  else if (valid && (view.sessionFromCache || view.setsFromCache)) sync = "Showing data saved on this device. Changes from other devices may not be included yet.";
  part(ctx, "live-sync").textContent = sync ?? "";
  show(part(ctx, "live-sync"), sync !== null);

  const entries = valid ? liveItems(session, view.sets) : [];
  const editable = valid && session.status === WorkoutStatus.ACTIVE && !view.finish?.running;
  const focused = focusKeyIn(part(ctx, "live-items"));
  part(ctx, "live-items").replaceChildren(...entries.map(entry => liveItem(view, entry, editable)));
  restoreFocus(part(ctx, "live-items"), focused);
  renderAddExercise(ctx, view, editable);
  renderFinish(ctx, view, valid && session.status === WorkoutStatus.ACTIVE);
  part(ctx, "live-outcome").textContent = view?.outcome ?? "";
  show(part(ctx, "live-outcome"), Boolean(view?.outcome));
  show(part(ctx, "live-items"), entries.length > 0);
  show(part(ctx, "live-empty"), valid && entries.length === 0);

  // Invalid set documents, and sets whose item is not in the workout, are reported, never rendered or rewritten.
  const orphans = valid ? view.sets.filter(set => !Object.hasOwn(session.items, set.occurrenceId)) : [];
  const problems = valid
    ? [
      ...view.invalidSets.map(record => `${record.id ?? "(unknown ID)"}: ${record.reason}`),
      ...orphans.map(set => `${set.id}: not part of an exercise in this workout`)
    ]
    : [];
  part(ctx, "live-invalid-summary").textContent = problems.length === 1
    ? "1 set record could not be shown. It has not been changed."
    : `${problems.length} set records could not be shown. They have not been changed.`;
  part(ctx, "live-invalid-list").replaceChildren(...problems.map(text => element("li", "", text)));
  show(part(ctx, "live-invalid"), problems.length > 0);
}

function liveItem(view, { item, sets }, editable) {
  const node = element("li", "fp-live-item");
  node.dataset.fpOccurrenceId = item.occurrenceId;
  const heading = element("div", "fp-exercise-heading");
  heading.append(element("span", "fp-live-item-name", item.exerciseName));
  if (item.source === ItemSource.ADDED) heading.append(badge("", "Added", "added"));
  node.append(heading);

  const kind = [TRACKING_TYPE_LABELS[item.trackingType] ?? item.trackingType];
  if (item.laterality === Laterality.UNILATERAL) kind.push("each side");
  const targets = item.source === ItemSource.PRESCRIBED ? `Target: ${describeTargets(item)}` : "No targets";
  const targetLine = element("p", "fp-live-targets", targets);
  targetLine.dataset.fpTargets = "";
  node.append(targetLine, element("p", "text-muted fp-session-meta", kind.join(" · ")));
  if (item.notes.trim() !== "") node.append(element("p", "text-muted fp-session-meta", item.notes));

  const summary = element("p", "text-muted fp-session-meta", sets.length === 0
    ? "No sets logged"
    : sets.length === 1 ? "1 set logged" : `${sets.length} sets logged`);
  summary.dataset.fpSetCount = "";
  node.append(summary);
  if (sets.length > 0) {
    const list = element("ol", "fp-live-sets");
    list.append(...sets.map(set => setRow(view, item, set, editable)));
    node.append(list);
  }
  if (editable) node.append(...itemSides(item).map(side => entryForm(view, item, side)));
  return node;
}

function startButton(action, text, ariaLabel, id, disabled) {
  const button = occurrenceButton(action, text, ariaLabel, id, disabled);
  button.className = "btn-primary btn-sm";
  return button;
}

/* ===============================
   SET LOGGING, CORRECTION, REMOVAL, ADDING EXERCISES (Task 7B; design §6.5–§6.8, §9.2)
   - Identity: a set's ID is buildSetId(occurrenceId, setNumber, side). A new
     set takes max(setNumber) + 1 for its occurrence and side, over the
     snapshot and every write still tracked (so numbers are never reused while
     a write is open). Unilateral items have a Left and a Right entry.
   - Writes go through saveSet / deleteSet / addWorkoutItem with the latest
     session snapshot. Each set write is tracked in `view.writes` by set ID:
     `saving` until the local sets snapshot shows it ("observed"), then the
     snapshot's metadata decides: pending → "Saved on this device, syncing…",
     otherwise "Saved". The write promise alone never marks a set saved and
     never clears an input. A rejected write becomes `failed`: the values
     stay, and Retry re-sends the same set ID (and, for a new set, the same
     loggedAt). Nothing is retried automatically.
   - Corrections re-save the stored set with new reps/weight: same ID, same
     loggedAt, correctedAt stays null (Task 9 handles corrections after completion).
   - Removal needs a second tap; the row stays, marked "Removing…", until the
     snapshot no longer has it. Numbers are never reassigned.
   - Entry values are prefilled from the latest set of the same exercise and
     side in this workout, marked as prefilled, and never saved without Log set.
================================ */

/** Entry sides of an item: Left and Right for unilateral items, else one entry (null). */
export function itemSides(item) {
  return item.laterality === Laterality.UNILATERAL ? [Side.LEFT, Side.RIGHT] : [null];
}

/** `<occurrenceId>:<B|L|R>`, the side token of the set ID (§5.3). */
export function entryKey(occurrenceId, side) {
  return `${occurrenceId}:${side === Side.LEFT ? "L" : side === Side.RIGHT ? "R" : "B"}`;
}

/** max(setNumber) + 1 for one occurrence and side (§6.8); gaps are kept, never filled. */
export function nextSetNumber(sets, occurrenceId, side) {
  let max = 0;
  for (const set of sets) {
    if (set.occurrenceId === occurrenceId && set.side === side && set.setNumber > max) max = set.setNumber;
  }
  return max + 1;
}

/** Latest set (by loggedAt, then set number) of `exerciseId` on `side` in these sets, or null. */
export function latestSetFor(sets, exerciseId, side) {
  let latest = null;
  for (const set of sets) {
    if (set.exerciseId !== exerciseId || set.side !== side) continue;
    if (latest === null || set.loggedAt > latest.loggedAt ||
        (set.loggedAt.getTime() === latest.loggedAt.getTime() && set.setNumber > latest.setNumber)) latest = set;
  }
  return latest;
}

/**
 * Parses typed values. Reps: a whole number ≥ 0. Weight (weighted exercises
 * only): a number ≥ 0 in kg; a decimal comma is accepted. Returns
 * `{ values: { reps, weight } }` (weight null for reps-only) or `{ field, error }`.
 */
export function parseSetEntry({ reps, weight }, weighted) {
  const repsText = String(reps ?? "").trim();
  if (!/^\d{1,4}$/.test(repsText)) return { field: "reps", error: "Enter the reps as a whole number (0 or more)." };
  if (!weighted) return { values: { reps: Number(repsText), weight: null } };
  const weightText = String(weight ?? "").trim().replace(",", ".");
  if (!/^\d{1,4}(\.\d{1,3})?$/.test(weightText)) return { field: "weight", error: "Enter the weight in kg (0 or more)." };
  return { values: { reps: Number(repsText), weight: Number(weightText) } };
}

/** Set (§6.8) for saveSet(); `loggedAt` is the first entry's time and is kept across retries. */
export function setFromEntry(item, { setNumber, side, values, loggedAt }) {
  const weighted = item.trackingType === TrackingType.WEIGHT_AND_REPS;
  return {
    schemaVersion: SCHEMA_VERSION,
    occurrenceId: item.occurrenceId,
    exerciseId: item.exerciseId,
    setNumber,
    side,
    trackingType: item.trackingType,
    reps: values.reps,
    weight: weighted ? values.weight : null,
    weightUnit: weighted ? WeightUnit.KG : null,
    loggedAt,
    correctedAt: null
  };
}

const SIDE_LABELS = Object.freeze({ [Side.LEFT]: "Left", [Side.RIGHT]: "Right" });

/** The ACTIVE session of the open view, or null. */
function activeSession(view) {
  const session = view?.session;
  return session && session.invalid !== true && session.status === WorkoutStatus.ACTIVE ? session : null;
}

/** Sets in the snapshot plus every tracked write, for numbering. */
function numberingSets(view) {
  return [...view.sets, ...view.writes.values()];
}

/** The tracked write of a new set for this entry that is not yet observed (saving or failed). */
function openCreate(view, occurrenceId, side) {
  for (const record of view.writes.values()) {
    if (record.kind === "create" && !record.observed && record.occurrenceId === occurrenceId && record.side === side) {
      return record;
    }
  }
  return null;
}

/** True when the local sets snapshot reflects the write. */
function isObserved(view, record) {
  const stored = view.sets.find(set => set.id === record.setId);
  if (record.kind === "delete") return stored === undefined;
  return stored !== undefined && stored.reps === record.set.reps && stored.weight === record.set.weight;
}

/** Marks writes the snapshot now shows as observed; drops those also acknowledged. */
function reconcileWrites(view) {
  for (const record of view.writes.values()) {
    if (record.status !== "saving" || record.observed || !isObserved(view, record)) continue;
    record.observed = true;
    if (record.kind === "create") {
      // §9.2: the entry is cleared only now; the next set is prefilled from this one.
      view.drafts.delete(entryKey(record.occurrenceId, record.side));
      view.entryErrors.delete(entryKey(record.occurrenceId, record.side));
    } else if (record.kind === "correct" && view.editing?.setId === record.setId) {
      view.editing = null;
    }
  }
  for (const [setId, record] of view.writes) {
    if (record.observed && record.acknowledged) view.writes.delete(setId);
  }
}

const describeSetWrite = record =>
  `Set ${record.setNumber}${record.side ? ` (${SIDE_LABELS[record.side].toLowerCase()})` : ""}`;

/** Follows one set write's acknowledgement. `record` is the tracked write. */
function followSetWrite(ctx, view, record, write) {
  write.then(() => {
    if (!ctx.alive()) { ctx.dispose(); return; }
    record.acknowledged = true;
    if (view.writes.get(record.setId) === record && record.observed) view.writes.delete(record.setId);
    if (ctx.workout.view === view) renderWorkout(ctx);
  }, error => {
    console.error("Fitness Planner: set write failed", error);
    if (!ctx.alive()) { ctx.dispose(); return; }
    if (view.writes.get(record.setId) !== record) return; // superseded by a retry
    const message = errorMessage(error, WORKOUT_ERROR_MESSAGES);
    record.status = "failed";
    record.observed = false;
    record.error = message;
    if (record.kind === "create") {
      // Firestore reverts the set; the entered values come back for Retry.
      view.drafts.set(entryKey(record.occurrenceId, record.side), { ...record.entry });
    } else if (record.kind === "correct" && view.editing === null) {
      view.editing = { setId: record.setId, draft: { ...record.entry }, error: null };
    }
    if (ctx.workout.view === view) renderWorkout(ctx);
    else setWorkoutNotice(ctx, "error", `${describeSetWrite(record)} was not saved. ${message}`);
  });
}

/** Sends one set write and tracks it. Synchronous refusals are returned as a message. */
function sendSetWrite(ctx, view, record, send) {
  let result;
  try {
    result = send();
  } catch (error) {
    if (!(error instanceof ValidationError)) console.error("Fitness Planner: set write refused", error);
    return errorMessage(error, WORKOUT_ERROR_MESSAGES);
  }
  view.writes.set(record.setId, record);
  reconcileWrites(view);
  followSetWrite(ctx, view, record, result.write);
  return null;
}

/* ---------- Log a new set (and Retry) ---------- */

function logSet(ctx, key) {
  const view = ctx.workout.view;
  const session = activeSession(view);
  if (!session || view.finish?.running) return;
  const [occurrenceId, sideToken] = String(key).split(":");
  const item = session.items[occurrenceId];
  const side = sideToken === "L" ? Side.LEFT : sideToken === "R" ? Side.RIGHT : null;
  if (!item || !itemSides(item).includes(side)) return;
  const pending = openCreate(view, occurrenceId, side);
  if (pending?.status === "saving") return; // one write per entry at a time

  const form = part(ctx, "live-items").querySelector(`[data-fp-entry="${key}"]`);
  const entry = {
    reps: form?.querySelector("[data-fp-entry-field=\"reps\"]")?.value ?? "",
    weight: form?.querySelector("[data-fp-entry-field=\"weight\"]")?.value ?? ""
  };
  view.drafts.set(key, { ...entry });
  const parsed = parseSetEntry(entry, item.trackingType === TrackingType.WEIGHT_AND_REPS);
  if (parsed.error) {
    view.entryErrors.set(key, { field: parsed.field, message: parsed.error });
    renderWorkout(ctx);
    return;
  }

  // A failed write keeps its set number and loggedAt: Retry re-sends the same ID.
  const setNumber = pending ? pending.setNumber : nextSetNumber(numberingSets(view), occurrenceId, side);
  const loggedAt = pending ? pending.set.loggedAt : new Date();
  const set = setFromEntry(item, { setNumber, side, values: parsed.values, loggedAt });
  const record = {
    kind: "create", setId: buildSetId(occurrenceId, setNumber, side), occurrenceId, setNumber, side, set, entry,
    status: "saving", observed: false, acknowledged: false, error: null
  };
  const refused = sendSetWrite(ctx, view, record, () => ctx.service.saveSet(session, set));
  if (refused) view.entryErrors.set(key, { field: null, message: `The set was not saved. ${refused}` });
  else view.entryErrors.delete(key);
  renderWorkout(ctx);
}

/** Drops a failed new set (nothing was saved); its number becomes free again. */
function discardFailedSet(ctx, key) {
  const view = ctx.workout.view;
  if (!view) return;
  const [occurrenceId, sideToken] = String(key).split(":");
  const side = sideToken === "L" ? Side.LEFT : sideToken === "R" ? Side.RIGHT : null;
  const record = openCreate(view, occurrenceId, side);
  if (record?.status !== "failed") return;
  view.writes.delete(record.setId);
  view.drafts.delete(key);
  view.entryErrors.delete(key);
  renderWorkout(ctx);
}

/* ---------- Correct a logged set ---------- */

function setBusy(view, setId) {
  const record = view.writes.get(setId);
  return record !== undefined && !record.observed && record.status === "saving";
}

function openCorrection(ctx, setId) {
  const view = ctx.workout.view;
  if (!activeSession(view) || view.editing !== null || setBusy(view, setId)) return;
  const stored = view.sets.find(set => set.id === setId);
  if (!stored) return;
  view.confirmRemove = null;
  // After a failed correction the corrected values come back, not the stored ones.
  const failed = view.writes.get(setId);
  view.editing = {
    setId,
    draft: failed?.kind === "correct" && failed.status === "failed"
      ? { ...failed.entry }
      : { reps: String(stored.reps), weight: stored.weight === null ? "" : String(stored.weight) },
    error: null
  };
  renderWorkout(ctx);
  part(ctx, "live-items").querySelector(`[data-fp-focus="edit:${setId}:reps"]`)?.focus();
}

function closeCorrection(ctx) {
  const view = ctx.workout.view;
  if (!view?.editing || setBusy(view, view.editing.setId)) return;
  const record = view.writes.get(view.editing.setId);
  if (record?.kind === "correct" && record.status === "failed") view.writes.delete(record.setId);
  view.editing = null;
  renderWorkout(ctx);
}

function saveCorrection(ctx) {
  const view = ctx.workout.view;
  const session = activeSession(view);
  const editing = view?.editing;
  if (!session || !editing || setBusy(view, editing.setId) || view.finish?.running) return;
  const stored = view.sets.find(set => set.id === editing.setId);
  if (!stored) {
    editing.error = "This set no longer exists, so it cannot be corrected.";
    renderWorkout(ctx);
    return;
  }
  const entry = { ...editing.draft };
  const parsed = parseSetEntry(entry, stored.trackingType === TrackingType.WEIGHT_AND_REPS);
  if (parsed.error) {
    editing.error = parsed.error;
    renderWorkout(ctx);
    return;
  }
  if (parsed.values.reps === stored.reps && parsed.values.weight === stored.weight) {
    editing.error = "Nothing to save: the values are unchanged.";
    renderWorkout(ctx);
    return;
  }
  // Same deterministic ID; loggedAt, set number, and side come from the stored set (§6.8).
  const { id: _id, ...fields } = stored;
  const set = { ...fields, reps: parsed.values.reps, weight: parsed.values.weight, correctedAt: null };
  const record = {
    kind: "correct", setId: stored.id, occurrenceId: stored.occurrenceId, setNumber: stored.setNumber, side: stored.side,
    set, entry, status: "saving", observed: false, acknowledged: false, error: null
  };
  const refused = sendSetWrite(ctx, view, record, () => ctx.service.saveSet(session, set));
  editing.error = refused ? `The correction was not saved. ${refused}` : null;
  renderWorkout(ctx);
}

/* ---------- Remove a logged set ---------- */

function askRemoveSet(ctx, setId) {
  const view = ctx.workout.view;
  if (!activeSession(view) || setBusy(view, setId) || !view.sets.some(set => set.id === setId)) return;
  if (view.editing?.setId === setId) return;
  view.confirmRemove = setId;
  renderWorkout(ctx);
}

/** Cancels a removal confirmation, or dismisses a failed removal (the set was never removed). */
function keepSet(ctx, setId) {
  const view = ctx.workout.view;
  if (!view) return;
  const record = setId ? view.writes.get(setId) : undefined;
  if (record?.kind === "delete" && record.status === "failed") view.writes.delete(setId);
  view.confirmRemove = null;
  renderWorkout(ctx);
}

/** Second tap (or Retry after a failure): deleteSet on the set's deterministic ID. */
function removeSet(ctx, setId) {
  const view = ctx.workout.view;
  const session = activeSession(view);
  if (!session || setBusy(view, setId) || view.finish?.running) return;
  const previous = view.writes.get(setId);
  const retrying = previous?.kind === "delete" && previous.status === "failed";
  if (view.confirmRemove !== setId && !retrying) return;
  const stored = view.sets.find(set => set.id === setId);
  if (!stored) return;
  view.confirmRemove = null;
  const target = { occurrenceId: stored.occurrenceId, setNumber: stored.setNumber, side: stored.side };
  const record = {
    kind: "delete", setId, ...target, set: null, entry: null,
    status: "saving", observed: false, acknowledged: false, error: null
  };
  const refused = sendSetWrite(ctx, view, record, () => ctx.service.deleteSet(session, target));
  if (refused) {
    view.writes.set(setId, { ...record, status: "failed", error: refused });
  }
  renderWorkout(ctx);
}

/* ---------- Typed values ---------- */

/** Keeps typed values in the view state and drops the prefilled marking of the edited field. */
function trackEntryInput(ctx, target) {
  const view = ctx.workout?.view;
  if (!view || !target?.dataset) return;
  const entryField = target.dataset.fpEntryField;
  const editField = target.dataset.fpEditField;
  if (entryField) {
    const form = target.closest("[data-fp-entry]");
    if (!form) return;
    const key = form.dataset.fpEntry;
    view.drafts.set(key, { ...(view.drafts.get(key) ?? {}), [entryField]: target.value });
    target.classList.remove("fp-prefilled");
    const note = form.querySelector("[data-fp-prefill-note]");
    if (note && form.querySelectorAll(".fp-prefilled").length === 0) show(note, false);
  } else if (editField && view.editing) {
    view.editing.draft[editField] = target.value;
  }
}

/** Remembers which control in `container` has focus, so a re-render can restore it. */
function focusKeyIn(container) {
  const active = document.activeElement;
  return active && container.contains(active) ? active.dataset?.fpFocus ?? null : null;
}

function restoreFocus(container, key) {
  if (key) container.querySelector(`[data-fp-focus="${key}"]`)?.focus();
}

/* ---------- Rendering ---------- */

function liveButton(className, text, action, attributes = {}) {
  const button = element("button", className, text);
  button.type = "button";
  if (action) button.dataset.fpAction = action;
  for (const [name, value] of Object.entries(attributes)) button.setAttribute(name, value);
  return button;
}

/** A numeric field. Reps use the numeric keypad; weight the decimal keypad (kg only). */
function numberField(label, field, value, { placeholder, decimal, prefilled, focus, kind }) {
  const wrapper = element("label", "fp-entry-field");
  const input = element("input", prefilled ? "fp-prefilled" : "");
  input.type = "text";
  input.setAttribute("inputmode", decimal ? "decimal" : "numeric");
  if (!decimal) input.setAttribute("pattern", "[0-9]*");
  input.setAttribute("autocomplete", "off");
  input.setAttribute("placeholder", placeholder);
  input.dataset[kind] = field;
  input.dataset.fpFocus = focus;
  input.value = value;
  wrapper.append(element("span", "fp-entry-label", label), input);
  return { wrapper, input };
}

function repsPlaceholder(item) {
  if (item.source !== ItemSource.PRESCRIBED) return "reps";
  return item.repMin === item.repMax ? `${item.repMin}` : `${item.repMin}–${item.repMax}`;
}

function weightPlaceholder(item) {
  return item.source === ItemSource.PRESCRIBED && item.targetWeight !== null ? `${item.targetWeight}` : "kg";
}

/** The entry for one side of an item: next set number, prefilled or typed values, write state. */
function entryForm(view, item, side) {
  const key = entryKey(item.occurrenceId, side);
  const weighted = item.trackingType === TrackingType.WEIGHT_AND_REPS;
  const record = openCreate(view, item.occurrenceId, side);
  const saving = record?.status === "saving";
  const failed = record?.status === "failed";
  const setNumber = record ? record.setNumber : nextSetNumber(numberingSets(view), item.occurrenceId, side);
  const label = side ? `${SIDE_LABELS[side]} · set ${setNumber}` : `Set ${setNumber}`;

  const form = element("form", "fp-set-entry");
  form.dataset.fpSetForm = "";
  form.dataset.fpEntry = key;
  form.setAttribute("aria-label", `${item.exerciseName}: log ${label.toLowerCase()}`);
  form.append(element("p", "fp-entry-title", label));

  // Values: the in-flight write's, else typed values, else the latest set on this side (prefill).
  const draft = saving ? record.entry : view.drafts.get(key) ?? {};
  const latest = latestSetFor(view.sets, item.exerciseId, side);
  const prefill = {
    reps: latest ? String(latest.reps) : "",
    weight: latest && latest.weight !== null ? String(latest.weight) : ""
  };
  const valueOf = field => (draft[field] !== undefined ? { value: draft[field], prefilled: false }
    : { value: prefill[field], prefilled: prefill[field] !== "" });

  const fields = element("div", "fp-entry-fields");
  const reps = valueOf("reps");
  const repsField = numberField("Reps", "reps", reps.value, {
    placeholder: repsPlaceholder(item), decimal: false, prefilled: reps.prefilled, focus: `${key}:reps`, kind: "fpEntryField"
  });
  fields.append(repsField.wrapper);
  const inputs = [repsField.input];
  let anyPrefilled = reps.prefilled;
  if (weighted) {
    const weight = valueOf("weight");
    const weightField = numberField("Weight (kg)", "weight", weight.value, {
      placeholder: weightPlaceholder(item), decimal: true, prefilled: weight.prefilled, focus: `${key}:weight`, kind: "fpEntryField"
    });
    fields.append(weightField.wrapper);
    inputs.push(weightField.input);
    anyPrefilled = anyPrefilled || weight.prefilled;
  }
  const error = view.entryErrors.get(key);
  for (const input of inputs) {
    input.disabled = saving;
    if (error?.field === input.dataset.fpEntryField) input.setAttribute("aria-invalid", "true");
  }

  const submit = element("button", "btn-primary", saving ? `Saving set ${setNumber}…` : failed ? `Retry set ${setNumber}` : `Log set ${setNumber}`);
  submit.type = "submit";
  submit.disabled = saving;
  submit.dataset.fpFocus = `${key}:submit`;
  fields.append(submit);
  if (failed) {
    fields.append(liveButton("btn-secondary", "Discard", "discard-set", { "data-fp-entry": key, "data-fp-focus": `${key}:discard` }));
  }
  form.append(fields);

  if (anyPrefilled && !saving) {
    const note = element("p", "text-muted fp-prefill-note", "Prefilled from your last set on this exercise. Check before logging.");
    note.dataset.fpPrefillNote = "";
    form.append(note);
  }
  const status = element("p", "fp-entry-status", "");
  status.dataset.fpEntryStatus = "";
  status.setAttribute("role", "status");
  if (saving) status.textContent = "Saving…";
  else if (failed) {
    status.textContent = `Set ${setNumber} was not saved. ${record.error} Your values are kept; Retry sends the same set again.`;
    status.classList.add("fp-form-error");
  } else if (error) {
    status.textContent = error.message;
    status.classList.add("fp-form-error");
  }
  if (status.textContent !== "") form.append(status);
  return form;
}

/** Write state of a stored set, from the tracked write and the snapshot metadata only. */
function setState(view, set) {
  const record = view.writes.get(set.id);
  if (record && !record.observed) {
    if (record.kind === "delete") {
      return record.status === "failed"
        ? { text: `Not removed. ${record.error}`, kind: "failed" }
        : { text: "Removing…", kind: "saving" };
    }
    if (record.kind === "correct") {
      return record.status === "failed"
        ? { text: `Correction not saved. ${record.error}`, kind: "failed" }
        : { text: "Saving correction…", kind: "saving" };
    }
  }
  if (view.pendingIds.has(set.id)) return { text: "Saved on this device, syncing…", kind: "pending" };
  return { text: "Saved", kind: "saved" };
}

function setRow(view, item, set, editable) {
  const state = setState(view, set);
  const row = element("li", `fp-live-set fp-live-set-${state.kind}`);
  row.dataset.fpSetId = set.id;
  const text = element("span", "fp-live-set-text", `Set ${set.setNumber} · ${describeSet(set)}`);
  text.dataset.fpSetText = "";
  const stateNode = element("span", "fp-live-set-state", state.text);
  stateNode.dataset.fpSetState = state.kind;
  row.append(text, stateNode);
  if (!editable) return row;

  const editing = view.editing?.setId === set.id;
  const busy = state.kind === "saving";
  const label = `set ${set.setNumber}${set.side ? ` (${SIDE_LABELS[set.side].toLowerCase()})` : ""} of ${item.exerciseName}`;
  if (editing) {
    row.append(correctionForm(view, set, label, busy));
    return row;
  }
  const actions = element("div", "fp-live-set-actions");
  const record = view.writes.get(set.id);
  if (record?.kind === "delete" && record.status === "failed" && !record.observed) {
    actions.append(
      liveButton("btn-secondary btn-sm", "Retry remove", "confirm-remove",
        { "data-fp-id": set.id, "aria-label": `Retry removing ${label}`, "data-fp-focus": `${set.id}:retry-remove` }),
      liveButton("btn-secondary btn-sm", "Keep set", "keep-set",
        { "data-fp-id": set.id, "aria-label": `Keep ${label}`, "data-fp-focus": `${set.id}:keep` })
    );
  } else if (view.confirmRemove === set.id) {
    actions.append(
      liveButton("btn-primary btn-sm", "Remove set", "confirm-remove",
        { "data-fp-id": set.id, "aria-label": `Confirm removing ${label}`, "data-fp-focus": `${set.id}:confirm` }),
      liveButton("btn-secondary btn-sm", "Keep", "keep-set", { "data-fp-focus": `${set.id}:keep` })
    );
  } else {
    const edit = liveButton("btn-secondary btn-sm", "Edit", "edit-set",
      { "data-fp-id": set.id, "aria-label": `Correct ${label}`, "data-fp-focus": `${set.id}:edit` });
    const remove = liveButton("btn-secondary btn-sm", "Remove", "remove-set",
      { "data-fp-id": set.id, "aria-label": `Remove ${label}`, "data-fp-focus": `${set.id}:remove` });
    edit.disabled = busy || view.editing !== null;
    remove.disabled = busy;
    actions.append(edit, remove);
  }
  row.append(actions);
  return row;
}

function correctionForm(view, set, label, busy) {
  const editing = view.editing;
  const form = element("form", "fp-set-entry fp-set-correction");
  form.dataset.fpEditForm = "";
  form.setAttribute("aria-label", `Correct ${label}`);
  const fields = element("div", "fp-entry-fields");
  const reps = numberField("Reps", "reps", editing.draft.reps ?? "", {
    placeholder: "reps", decimal: false, prefilled: false, focus: `edit:${set.id}:reps`, kind: "fpEditField"
  });
  reps.input.disabled = busy;
  fields.append(reps.wrapper);
  if (set.trackingType === TrackingType.WEIGHT_AND_REPS) {
    const weight = numberField("Weight (kg)", "weight", editing.draft.weight ?? "", {
      placeholder: "kg", decimal: true, prefilled: false, focus: `edit:${set.id}:weight`, kind: "fpEditField"
    });
    weight.input.disabled = busy;
    fields.append(weight.wrapper);
  }
  const record = view.writes.get(set.id);
  const failed = record?.kind === "correct" && record.status === "failed" && !record.observed;
  const save = element("button", "btn-primary btn-sm", busy ? "Saving…" : failed ? "Retry correction" : "Save correction");
  save.type = "submit";
  save.disabled = busy;
  save.dataset.fpFocus = `edit:${set.id}:save`;
  const cancel = liveButton("btn-secondary btn-sm", "Cancel", "cancel-edit", { "data-fp-focus": `edit:${set.id}:cancel` });
  cancel.disabled = busy;
  fields.append(save, cancel);
  form.append(fields);
  const message = editing.error ?? (failed ? `The correction was not saved. ${record.error} Your values are kept.` : null);
  if (message) {
    const error = element("p", "fp-form-error", message);
    error.dataset.fpEditError = "";
    error.setAttribute("role", "alert");
    form.append(error);
  }
  return form;
}

/* ---------- Add an exercise (§6.7, O6, R3) ---------- */

async function openAddExercise(ctx) {
  const view = ctx.workout.view;
  if (!activeSession(view) || view.adding !== null) return;
  const adding = { loading: true, saving: false, error: null, exercises: [], pending: null };
  view.adding = adding;
  renderWorkout(ctx);
  let result;
  try {
    result = await ctx.service.listExercises();
  } catch (error) {
    if (!ctx.alive()) { ctx.dispose(); return; }
    console.error("Fitness Planner: loading exercises to add failed", error);
    if (view.adding !== adding) return;
    adding.loading = false;
    adding.error = `Exercises could not be loaded. ${errorMessage(error)}`;
    renderWorkout(ctx);
    return;
  }
  if (!ctx.alive()) { ctx.dispose(); return; }
  if (view.adding !== adding) return;
  adding.loading = false;
  adding.exercises = result.docs.filter(exercise => !exercise.isArchived).sort((a, b) => a.name.localeCompare(b.name));
  renderWorkout(ctx);
  part(ctx, "add-exercise").focus();
}

function closeAddExercise(ctx) {
  const view = ctx.workout.view;
  if (!view?.adding || view.adding.saving) return;
  view.adding = null;
  renderWorkout(ctx);
}

/**
 * Re-reads the chosen exercise, builds the ADDED item with the engine
 * (archived and incompatible definitions refused), then addWorkoutItem() once.
 * A Retry after a rejected write reuses the same occurrenceId.
 */
async function addExercise(ctx) {
  const view = ctx.workout.view;
  const adding = view?.adding;
  if (!activeSession(view) || !adding || adding.loading || adding.saving || view.finish?.running) return;
  const exerciseId = part(ctx, "add-exercise").value;
  if (!adding.exercises.some(exercise => exercise.id === exerciseId)) {
    adding.error = "Choose an active exercise.";
    renderWorkout(ctx);
    return;
  }
  adding.saving = true;
  adding.error = null;
  renderWorkout(ctx);
  const refuse = message => {
    adding.saving = false;
    adding.error = message;
    renderWorkout(ctx);
  };

  let exercise;
  try {
    exercise = await ctx.service.getExercise(exerciseId);
  } catch (error) {
    if (!ctx.alive()) { ctx.dispose(); return; }
    console.error("Fitness Planner: reading exercise to add failed", error);
    if (view.adding === adding) refuse(`The exercise was not added. ${errorMessage(error)}`);
    return;
  }
  if (!ctx.alive()) { ctx.dispose(); return; }
  if (view.adding !== adding) return;
  if (exercise === null) { refuse("The exercise was not added. It no longer exists."); return; }
  if (exercise.invalid === true) { refuse(`The exercise was not added. It could not be read (${exercise.reason}).`); return; }
  if (exercise.isArchived) { refuse(`The exercise was not added. "${exercise.name}" is archived.`); return; }
  const session = activeSession(view);
  if (!session) { refuse("The exercise was not added. The workout is no longer in progress."); return; }

  const retryId = adding.pending?.exerciseId === exercise.id && !Object.hasOwn(session.items, adding.pending.occurrenceId)
    ? adding.pending.occurrenceId : null;
  let item;
  let result;
  try {
    item = buildAddedItem(exercise, session.items, retryId ? reuseOnce(retryId) : randomLocalId);
    result = ctx.service.addWorkoutItem(session, item);
  } catch (error) {
    if (!(error instanceof ValidationError)) console.error("Fitness Planner: adding exercise refused", error);
    refuse(`The exercise was not added. ${errorMessage(error, WORKOUT_ERROR_MESSAGES)}`);
    return;
  }
  adding.pending = { exerciseId: exercise.id, occurrenceId: item.occurrenceId, name: exercise.name, observed: false };
  const pending = adding.pending;
  reconcileAdd(ctx, view);
  renderWorkout(ctx);

  result.write.then(() => {
    if (!ctx.alive()) { ctx.dispose(); return; }
    if (pending.observed && ctx.workout.view === view) setWorkoutNotice(ctx, "info", `${pending.name} added to this workout.`);
  }, error => {
    console.error("Fitness Planner: adding exercise failed", error);
    if (!ctx.alive()) { ctx.dispose(); return; }
    const message = `${pending.name} was not added. ${errorMessage(error, WORKOUT_ERROR_MESSAGES)}`;
    if (view.adding?.pending === pending) {
      view.adding.saving = false;
      view.adding.error = `${message} Retry adds it with the same entry.`;
      renderWorkout(ctx);
    } else {
      setWorkoutNotice(ctx, "error", message);
    }
  });
}

/** First call returns `id`, later calls a random ID (buildAddedItem regenerates only on collision). */
function reuseOnce(id) {
  let used = false;
  return () => {
    if (used) return randomLocalId();
    used = true;
    return id;
  };
}

/** Closes the add form once the session snapshot contains the added item. */
function reconcileAdd(ctx, view) {
  const pending = view.adding?.pending;
  const session = view.session;
  if (!pending || pending.observed || !view.adding.saving || !session || session.invalid === true) return;
  if (!Object.hasOwn(session.items, pending.occurrenceId)) return;
  pending.observed = true;
  view.adding = null;
  ctx.workout.notice = { kind: "info", text: `${pending.name} added to this workout. Saved on this device, syncing…` };
}

function renderAddExercise(ctx, view, editable) {
  const adding = editable ? view.adding : null;
  show(part(ctx, "live-add"), editable);
  show(part(ctx, "add-open"), editable && adding === null);
  show(part(ctx, "add-form"), adding !== null);
  show(part(ctx, "add-loading"), adding?.loading === true);
  const select = part(ctx, "add-exercise");
  if (adding && !adding.loading) {
    const previous = select.value;
    select.replaceChildren(...adding.exercises.map(exercise => {
      const option = element("option", "", exercise.name);
      option.value = exercise.id;
      return option;
    }));
    if (adding.exercises.some(exercise => exercise.id === previous)) select.value = previous;
  }
  show(select, adding !== null && !adding.loading && adding.exercises.length > 0);
  show(part(ctx, "add-empty"), adding !== null && !adding.loading && adding.exercises.length === 0 && adding.error === null);
  part(ctx, "add-error").textContent = adding?.error ?? "";
  show(part(ctx, "add-error"), Boolean(adding?.error));
  part(ctx, "add-submit").disabled = !adding || adding.loading || adding.saving || adding.exercises.length === 0;
  part(ctx, "add-submit").textContent = adding?.saving ? "Adding…" : "Add exercise";
  part(ctx, "add-cancel").disabled = Boolean(adding?.saving);
}

/* ===============================
   COMPLETION AND ABANDONMENT (Task 7C; design §7.2, §9.3, §15; R1)
   - Finish workout opens a summary: per item, logged sets and, for
     prescribed items, unfinished sets from the engine's countUnfinishedSets()
     (per side for unilateral items); ADDED items have no target and are never
     counted as unfinished. Warnings: no sets logged (completion still
     allowed), sets saved on this device but not yet on the server (included;
     the completion batch is queued after them), cache-only data, values typed
     but not logged, and an unsaved correction. Completion is refused while a
     set write is saving or has failed, or while set records cannot be read or
     summarized (the service would refuse them too).
   - Confirm calls completeWorkout / abandonWorkout once (the service builds
     and commits the batch; nothing is written here). Running: every workout
     control is frozen and the view stays open. The result is reported as
     "Saved on this device, syncing…" until the batch is acknowledged; a
     rejection is reported, Firestore reverts the workout to ACTIVE, and the
     user can try again. The week is reloaded after each outcome.
   - R1: when the service reports plannedSessionUpdated === false, a separate
     alert says the workout was finished but its planned session was not
     updated (missing, unreadable, or no longer started) and was left as is.
   - Abandon requires its own confirmation; sets are kept, nothing is deleted.
     Finished workouts are read-only: no finish or abandon controls.
================================ */

const PLANNED_ISSUE_TEXT = Object.freeze({
  [PlannedSessionIssue.MISSING]: () => "its planned session no longer exists",
  [PlannedSessionIssue.INVALID]: () => "its planned session could not be read",
  [PlannedSessionIssue.NOT_STARTED]: issue =>
    `its planned session is now ${(STATUS_LABELS[issue.status] ?? issue.status).toLowerCase()}`
});

/** The R1 alert text, or null when the planned session was updated (or there is none). */
export function plannedOutcomeText(kind, result) {
  if (result?.plannedSessionUpdated !== false) return null;
  const issue = result.plannedSessionIssue ?? {};
  const why = PLANNED_ISSUE_TEXT[issue.reason]?.(issue) ?? "its planned session could not be updated";
  const done = kind === "complete" ? "completed" : "abandoned";
  return `The workout was ${done}, but ${why}, so the planned session was not updated. It was left unchanged.`;
}

/**
 * Completion summary from the workout snapshot and its valid sets. Pure; uses
 * countUnfinishedSets() for every prescribed item (unilateral sides counted
 * independently). Returns `{ entries, loggedSets, unfinishedSets, error }`;
 * `error` is set when the sets cannot be summarized (completion would be refused).
 */
export function buildCompletionSummary(session, sets) {
  try {
    const entries = liveItems(session, sets).map(({ item, sets: itemSets }) => ({
      item,
      logged: itemSets.length,
      counts: countUnfinishedSets(item, itemSets)
    }));
    return {
      entries,
      loggedSets: entries.reduce((sum, entry) => sum + entry.logged, 0),
      unfinishedSets: entries.reduce((sum, entry) => sum + (entry.counts?.unfinished ?? 0), 0),
      error: null
    };
  } catch (error) {
    if (!(error instanceof ValidationError)) throw error;
    return { entries: [], loggedSets: 0, unfinishedSets: 0, error: error.message };
  }
}

const setCount = count => (count === 1 ? "1 set" : `${count} sets`);

/** One summary line: "Bench press: 2 of 3 sets logged · 1 unfinished". */
export function describeSummaryEntry({ item, logged, counts }) {
  if (counts === null) {
    return `${item.exerciseName} (added): ${logged === 0 ? "no sets logged" : `${setCount(logged)} logged`}`;
  }
  const unfinished = counts.unfinished === 0 ? "complete" : `${counts.unfinished} unfinished`;
  if (counts.bySide === null) {
    const done = logged === 0 ? "no sets logged" : `${counts.logged} of ${item.targetSets} sets logged`;
    return `${item.exerciseName}: ${done} · ${unfinished}`;
  }
  const side = ({ logged: count }) => `${count} of ${item.targetSets}`;
  const done = logged === 0 ? "no sets logged" : `left ${side(counts.bySide.LEFT)}, right ${side(counts.bySide.RIGHT)} sets logged`;
  return `${item.exerciseName}: ${done} · ${unfinished}`;
}

/** Reasons completion cannot run now (shown, and the confirm button disabled). */
function completionBlockers(view, summary) {
  const blockers = [];
  const records = [...view.writes.values()].filter(record => !record.observed);
  if (records.some(record => record.status === "saving")) {
    blockers.push("A set change is still saving. Wait until it shows as saved.");
  }
  const failed = records.filter(record => record.status === "failed");
  if (failed.length) {
    blockers.push(`${failed.length === 1 ? "A set change" : `${failed.length} set changes`} failed. Retry or discard ${failed.length === 1 ? "it" : "them"} first, so nothing is left out.`);
  }
  const orphans = view.sets.filter(set => !Object.hasOwn(view.session.items, set.occurrenceId)).length;
  if (view.invalidSets.length + orphans > 0 || summary.error) {
    blockers.push("Some set records could not be read or do not match this workout, so it cannot be completed until they are fixed. You can abandon it instead.");
  }
  return blockers;
}

/** Non-blocking warnings shown before completing. */
function completionWarnings(view, summary) {
  const warnings = [];
  if (summary.loggedSets === 0) warnings.push("No sets have been logged. Completing records a workout with no sets.");
  const pending = view.sets.filter(set => view.pendingIds.has(set.id)).length;
  if (pending > 0 || view.sessionPending) {
    warnings.push(`${pending > 0 ? `${setCount(pending)} ${pending === 1 ? "is" : "are"}` : "Changes are"} saved on this device but not yet on the server. ` +
      "They are included, and the completion syncs after them when this device is online. Until then they exist only on this device.");
  }
  if (view.sessionFromCache || view.setsFromCache) {
    warnings.push("This view shows data saved on this device. Sets logged on another device that have not synced here are not included.");
  }
  const typed = [...view.drafts.entries()].filter(([key, draft]) => {
    const [occurrenceId, token] = key.split(":");
    const side = token === "L" ? Side.LEFT : token === "R" ? Side.RIGHT : null;
    return !openCreate(view, occurrenceId, side) && Object.values(draft).some(value => String(value ?? "").trim() !== "");
  }).length;
  if (typed > 0) warnings.push("Values typed but not logged are not included. Log them first if you did those sets.");
  if (view.editing) warnings.push("The correction you are editing is not saved and is not included.");
  return warnings;
}

function openFinish(ctx, kind) {
  const view = ctx.workout.view;
  if (!activeSession(view) || view.finish !== null) return;
  view.finish = { kind, running: false, error: null };
  view.confirmRemove = null;
  renderWorkout(ctx);
  part(ctx, "finish-title").focus();
}

function closeFinish(ctx) {
  const view = ctx.workout.view;
  if (!view?.finish || view.finish.running) return;
  view.finish = null;
  renderWorkout(ctx);
}

async function confirmFinish(ctx) {
  const view = ctx.workout.view;
  const finish = view?.finish;
  const session = activeSession(view);
  if (!session || !finish || finish.running) return;
  const complete = finish.kind === "complete";
  if (complete && completionBlockers(view, buildCompletionSummary(session, view.sets)).length) return;
  const name = workoutName(session);
  const done = complete ? "completed" : "abandoned";

  finish.running = true;
  finish.error = null;
  view.outcome = null;
  renderWorkout(ctx);
  let result;
  try {
    result = complete
      ? await ctx.service.completeWorkout(view.id, new Date())
      : await ctx.service.abandonWorkout(view.id, new Date());
  } catch (error) {
    if (!ctx.alive()) { ctx.dispose(); return; }
    if (!(error instanceof ValidationError)) console.error(`Fitness Planner: workout could not be ${done}`, error);
    if (view.finish !== finish) return;
    finish.running = false;
    const reason = error instanceof ValidationError && error.field === "status"
      ? "The workout is no longer in progress."
      : errorMessage(error, WORKOUT_ERROR_MESSAGES);
    finish.error = `${name} was not ${done}. ${reason} Nothing was changed.`;
    renderWorkout(ctx);
    return;
  }
  if (!ctx.alive()) { ctx.dispose(); return; }

  // Applied on this device; acknowledgement follows. The snapshot makes the view read-only.
  view.finish = null;
  view.outcome = plannedOutcomeText(finish.kind, result);
  ctx.workout.notice = { kind: "info", text: `${name} ${done}. Saved on this device, syncing…` };
  result.write.then(() => {
    if (!ctx.alive()) { ctx.dispose(); return; }
    setWorkoutNotice(ctx, "info", `${name} ${done}.`);
    loadWeek(ctx);
  }, error => {
    console.error(`Fitness Planner: workout ${done} write failed`, error);
    if (!ctx.alive()) { ctx.dispose(); return; }
    // Firestore reverts the batch: the workout (and any planned session) is in progress again.
    if (ctx.workout.view === view) view.outcome = null;
    setWorkoutNotice(ctx, "error",
      `${name} was not ${done}. ${errorMessage(error, WORKOUT_ERROR_MESSAGES)} It is still in progress; you can try again.`);
    loadWeek(ctx);
  });
  renderWorkout(ctx);
  loadWeek(ctx);
}

function renderFinish(ctx, view, active) {
  const finish = active ? view.finish : null;
  show(part(ctx, "live-finish"), active && finish === null);
  show(part(ctx, "finish-panel"), finish !== null);
  part(ctx, "live-close").disabled = Boolean(view?.finish?.running);
  if (finish === null) {
    part(ctx, "finish-summary").replaceChildren();
    part(ctx, "finish-warnings").replaceChildren();
    return;
  }
  const session = view.session;
  const name = workoutName(session);
  const complete = finish.kind === "complete";
  let blockers = [];
  if (complete) {
    const summary = buildCompletionSummary(session, view.sets);
    blockers = completionBlockers(view, summary);
    part(ctx, "finish-title").textContent = `Complete ${name}?`;
    part(ctx, "finish-text").textContent =
      "Review what will be recorded. Unfinished sets are recorded as unfinished, not as zero. This cannot be undone.";
    part(ctx, "finish-summary").replaceChildren(...summary.entries.map(entry => {
      const line = element("li", entry.counts === null ? "fp-finish-added" : "", describeSummaryEntry(entry));
      line.dataset.fpSummaryOccurrence = entry.item.occurrenceId;
      return line;
    }));
    part(ctx, "finish-overall").textContent = summary.entries.length === 0
      ? "This workout has no exercises."
      : summary.unfinishedSets === 0
        ? `${setCount(summary.loggedSets)} logged. All prescribed sets are done.`
        : `${setCount(summary.loggedSets)} logged. ${setCount(summary.unfinishedSets)} of the prescription ${summary.unfinishedSets === 1 ? "is" : "are"} unfinished.`;
    const warnings = [
      ...blockers.map(text => ({ text, blocking: true })),
      ...completionWarnings(view, summary).map(text => ({ text, blocking: false }))
    ];
    part(ctx, "finish-warnings").replaceChildren(...warnings.map(({ text, blocking }) => {
      const line = element("li", blocking ? "fp-finish-blocker" : "fp-finish-warning", text);
      line.dataset.fpFinishWarning = blocking ? "blocking" : "warning";
      return line;
    }));
  } else {
    const logged = view.sets.length;
    part(ctx, "finish-title").textContent = `Abandon ${workoutLabel(session)}?`;
    part(ctx, "finish-text").textContent =
      "Abandoning ends this workout without completing it. " +
      `Its ${logged === 1 ? "1 logged set is" : `${logged} logged sets are`} kept but not counted in history or personal bests` +
      (session.origin === WorkoutOrigin.PLANNED ? ", and its planned session is marked Abandoned and cannot be restarted (you can start an unplanned workout instead)" : "") +
      ". This cannot be undone.";
    part(ctx, "finish-summary").replaceChildren();
    part(ctx, "finish-overall").textContent = "";
    part(ctx, "finish-warnings").replaceChildren();
  }
  part(ctx, "finish-error").textContent = finish.error ?? "";
  show(part(ctx, "finish-error"), finish.error !== null);
  const confirm = part(ctx, "finish-confirm");
  confirm.textContent = finish.running
    ? (complete ? "Completing…" : "Abandoning…")
    : (complete ? "Complete workout" : "Abandon workout");
  confirm.disabled = finish.running || blockers.length > 0;
  const cancel = part(ctx, "finish-cancel");
  cancel.textContent = complete ? "Back to workout" : "Keep workout";
  cancel.disabled = finish.running;
}
