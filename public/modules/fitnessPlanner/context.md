# Fitness Planner – Module Context

Last updated: 2026-11-29 (after Task 6B; Task 6 complete)

Records the conventions as implemented and deliberate deviations. The design
(`technical_design_and_implementation_plan.md`, v1.1) is not repeated here.

---

## Implemented files

| File | Role |
|---|---|
| `fitnessPlanner.engine.js` | Pure domain engine (Task 2). No Firebase/DOM imports. |
| `fitnessPlanner.service.js` | Firestore boundary (Task 3). `createFitnessService({ db, uid })`. |
| `fitnessPlanner.html` | Module shell (Task 4), exercise library (Task 4B), routines (Task 5), weekly template and week plan (Task 6A), and planned-session action forms (Task 6B) markup: stylesheet link first, `#fitness-planner.fp` root. Sections are stacked; no tabs. |
| `fitnessPlanner.js` | UI controller: `init()`, module context, delegated events (Task 4); exercise library (Task 4B); routines (Task 5); weekly template, week view, apply-to-week (Task 6A); move, skip, cancel, refresh, manual sessions (Task 6B). |
| `fitnessPlanner.css` | Module styles, every selector under `.fp`. |
| `tests/fitnessPlanner/*.test.mjs` | `node:test` suites. `module-harness.mjs` stubs the browser imports and builds a minimal DOM from the real HTML; `module-foundation.test.mjs`, `exercise-library.test.mjs`, `routines.test.mjs`, `weekly-planning.test.mjs`, and `session-actions.test.mjs` cover the controller; the rest cover the engine. The fake service also covers the weekly template and planned sessions (list, apply via the real `planTemplateApplication`, get, update, status, manual create; writes mirror the service guards and merge like `updateDoc`). The planning suites fix "today" with `node:test`'s `mock.timers` (`Date` only). |

Navigation: one sidebar button `data-route="fitnessPlanner"` in `public/index.html`. The router is unchanged.

## Module lifecycle conventions

- **Context:** `let current = null` is the only module-level state. `init()` calls `current?.dispose()` and then creates a context `{ root, service, abort, unsubscribers, disposed, alive(), track(), dispose() }`.
- **Listeners:** one delegated `click` and one `submit` listener on `ctx.root`, registered with `{ signal: ctx.abort.signal }`. Controls use `data-fp-action="<name>"`; handlers live in the `actions` map (own properties only). Never `data-route` inside module markup.
- **Subscriptions:** pass every unsubscribe through `ctx.track(fn)`. `dispose()` calls each one once (one failing does not stop the rest). `track()` on an already disposed context releases the subscription immediately.
- **Async guard:** after every `await` and at the start of every snapshot callback, `if (!ctx.alive()) { ctx.dispose(); return; }`.
- **Identity:** `init()` resolves `uid` once (`auth.currentUser`, else `getCurrentUser()`). No user means an error state and no service. Initialization errors render the error state instead of rejecting, because the router does not await `init()`.
- **Markup check:** before any rendering or service call, `init()` checks that every hook in `SHELL_PARTS`, `LIBRARY_PARTS`, `ROUTINE_PARTS`, `TEMPLATE_PARTS`, `WEEK_PARTS`, and the form fields exists. Outdated markup (e.g. a cached older `fitnessPlanner.html` arriving with newer JS) shows a reload message instead of throwing. Add new hooks to these lists (a test in `exercise-library.test.mjs` enforces it and names every list). `firebase.json` serves `/modules/**` and `/js/**` with `Cache-Control: no-cache` so HTML and JS revalidate together.
- **Rendering:** static markup lives in the HTML; JS fills dynamic text with `textContent` and toggles the shared `.hidden` class. Shell regions are found with `root.querySelector("[data-fp-<name>]")`, not global IDs.

## Exercise library conventions (Task 4B)

- **O6 accepted (2026-10-18, Task 4B brief):** active exercises are listed in the library; archived ones in a separate read-only Archived section with no edit, restore, archive, or delete action; archiving needs a confirmation that names the exercise and says it cannot be undone. **Task 5 must not offer archived exercises for new routine items.** Design §21 still lists O6 as open.
- **State:** `ctx.library` holds the exercises by ID, invalid records, and the open form or confirmation. Only one form, confirmation, or `getExercise` read is open at a time; list actions and Add are disabled meanwhile.
- **Reads:** `listExercises()` on entry and after any failed write; invalid documents are listed by ID and reason, never rendered as exercises or rewritten. Edit and archive start with a fresh `getExercise()` so the save carries `createdAt` and unknown fields; a fresh read showing `isArchived: true` refuses the action.
- **Writes:** create = `exerciseFromForm(values)` (`schemaVersion: 1`, `isArchived: false`, no `id`; the service assigns it). Edit = `{ ...loaded, ...fields }`. Archive = `{ ...loaded, isArchived: true }`. The UI updates when `saveExercise` returns; validation errors are shown next to the field named by `ValidationError.field`.
- **Labels:** enum labels live in the controller (`TRACKING_TYPE_LABELS`, `LATERALITY_LABELS`); options are built from the engine enums.

## Routine conventions (Task 5)

- **State:** `ctx.routines` holds routines by ID, invalid records, the open editor (`{ loaded, draft, errors }`), and write states. One editor or editor read at a time; Add routine and Edit are disabled meanwhile. `init()` loads exercises and routines in parallel.
- **Reads:** `listRoutines()` on entry and after a failed write; invalid documents are listed by ID and reason, never rendered or rewritten. Opening the editor reloads the exercise library (`loadExercises`) and, for an edit, reads a fresh `getRoutine()`; it refuses to open if exercises cannot be loaded, the routine is gone, or it is invalid.
- **Occurrence IDs:** a new item gets `createLocalId(randomLocalId)` (engine builder; the controller only supplies a `crypto.getRandomValues` source over `[a-z0-9]`) and is regenerated only if it collides within the routine. IDs never change afterwards and never derive from positions.
- **Order:** the editor shows items sorted by `order`. Move up/down swaps the two items' positions *and* `order` values; removing leaves every other `order` as stored; adding uses `max(order) + 1`. Unmoved items keep their stored `order` exactly. The engine's duplicate-order check stays authoritative.
- **Writes:** create = `{ schemaVersion: 1, name, isArchived: false, items }` (no `id`). Edit = `{ ...loaded, name, items }` and each existing item = `{ ...loadedItem, targets }`, so `id`, `createdAt`, `isArchived`, and unknown fields survive. `saveRoutine(routine, exercisesById)` receives every valid exercise, archived included. Validation errors are placed on the name, the occurrence named by `items[i]`, or the form. Write states and rejection handling mirror exercises (rejected write → notice, reopen editor with the draft if none is open, reload).
- **Targets:** inputs for `targetSets`, `repMin`, `repMax`, `targetWeight` (kg), `restSeconds`, `notes`; blank numbers become `null` and the engine decides. New items start blank (no invented defaults). REPS_ONLY items show no weight input; a stored non-null weight on a REPS_ONLY item is shown with a note so it can be cleared (the engine rejects it otherwise).
- **O6 (Task 5 side):** the picker lists active exercises only; `addOccurrence` re-checks `isArchived`; a save is refused locally when an item added in the current edit references an exercise archived since. Existing items whose exercise was archived later are kept, labelled "Archived exercise", and stay editable/movable/removable — `validateRoutine` and `buildSnapshotItems` accept archived exercises, and O6 restricts only new items. An item's exercise cannot be swapped (remove and add instead).
- **Unresolved references:** items whose exercise is missing or unreadable are labelled ("Missing"/"Unreadable") and kept; the engine refuses the save (`Exercise not found`) until the user removes them. Nothing is removed automatically.
- **Routine `isArchived`:** no archive action exists in Task 5. A stored archived routine is badged and its flag is preserved on edit.

## Weekly template conventions (Task 6A)

- **Decisions applied:** D3 – an invalid stored template is shown with its reason (`Reason: …`), the Edit button is hidden, and it is never edited, applied, or rewritten; the user must fix the document outside the app. D4 – slots can only be added, removed, and reordered within their weekday; a slot's weekday and routine have no control.
- **State:** `ctx.template` holds the valid template (or `null` when none is stored), the invalid record, load state (`loadSeq`), `opening`, the editor (`{ loaded, slots, error }`), and `syncing` (unacknowledged writes). One editor or editor read at a time.
- **Reads:** `getWeeklyTemplate()` on entry. Opening the editor reads a fresh copy and reloads routines in parallel; it refuses to open if routines cannot be loaded or the fresh copy is invalid.
- **Slot IDs:** `newSlot()` uses `createLocalId(randomLocalId)`, retried only on a collision within the template, and never changes afterwards. A new slot's `order` is `max(order on that weekday) + 1`; moving swaps `order` with the neighbour on the same weekday; removing leaves every other `order` as stored. Removing and re-adding a slot gives it a new `slotId`, so re-applying to an already-applied week then adds a session for it (§8.2 behaviour, accepted with D4).
- **Writes:** create = `{ schemaVersion: 1, slots }` (no `id`); edit = `{ ...loaded, slots }` with each existing slot `{ ...loadedSlot, slotId, weekday, routineId, order }`, so `createdAt` and unknown fields survive. Validation errors naming `slots[i]` are shown on that slot and on the form. Write states mirror routines: syncing → saved; a rejected write shows the error, reopens the editor with the user's slots (if none is open), and reloads.
- **Routine references:** the picker lists active (non-archived, valid) routines by name. Existing slots whose routine is archived, missing, or unreadable are kept and labelled ("Archived routine", "Missing", "Unreadable") with a note that applying skips them. `validateWeeklyTemplate` does not check that routines exist, so these slots save normally.

## Week view conventions (Task 6A)

- **Week:** `ctx.week.weekStart` starts at `weekStartOf(todayLocal(new Date()))` and moves by `addDays(±7)`; "This week" recomputes it. The seven days come from `weekDates()`; labels use `parseLocalDate`/`isoWeekday` with fixed English names. No other date logic.
- **Reads:** `listPlannedSessions(weekStart, weekStart + 6)` per week, guarded by `loadSeq`; navigating clears the shown sessions first. Invalid records are listed by ID and reason, never rendered or rewritten. There is no subscription and no `fromCache` notice (the list method returns none; same as deviation 6).
- **Display:** sessions sit on their current `localDate`, sorted by `routineName` (`localeCompare`), then ID. Status badges for every status; SKIPPED and CANCELLED are muted (struck-through name) and stay visible. "Moved from <day>" (`localDate !== originalLocalDate`) and "Missed" (PLANNED and `localDate` < today) are derived on every render and never stored; nothing changes status automatically. A "Manual" badge marks `origin: MANUAL`.
- **Actions:** only PLANNED sessions have buttons (Move, Skip, Cancel session, Refresh from routine; Task 6B). STARTED, COMPLETED, ABANDONED, SKIPPED, and CANCELLED have none. Each day has an Add button for a manual session. There is no Start control (Task 7).

## Apply-to-week (Task 6A)

- Applies to the selected week, past weeks included, through `applyWeeklyTemplate(weekStart)` (no new service or engine contract). It is disabled, with the reason shown, while the template is loading, failed to load, absent, invalid, has an unacknowledged save, or an apply is running. It is never retried automatically.
- The result notice names the week applied to (also after navigating meanwhile): created, "already planned and kept" (`skippedExisting`), and "could not be created" with one line per slot (weekday · routine: reason, including the engine message for `ROUTINE_INVALID`). The week is reloaded afterwards.
- Errors: `unavailable` → "needs an internet connection … Nothing was created"; `NOT_FOUND` / `INVALID_DOCUMENT` → reported and the template is reloaded; others use the shared messages.
- **Limitation:** the service resolves only after the server acknowledges the batch. If the connection drops after its server reads, the batch is queued and the button stays on "Applying…" until reconnection (the sessions are already in the local cache). Navigating away drops the result (`alive()` guard).

## Planned-session actions (Task 6B)

- **State:** `ctx.week` adds `reading` (a fresh read is in flight), `action` (`{ kind: "move" | "skip" | "cancel" | "refresh", session, routine?, items?, error }`), `manual` (`{ saving, error }`), and `syncing` (id → unacknowledged writes, shown as "Saved on this device, syncing…" on the row). Only one action, form, or read at a time: every session button and every Add button is disabled meanwhile.
- **Fresh read (D2):** every action starts with `getPlannedSession(id)`. Missing, invalid, or no-longer-PLANNED sessions are refused with a notice naming the session, and the week is reloaded, so the buttons follow the new status. There is no transaction: a session started on another device that this device has not seen can still be moved, skipped, cancelled, or refreshed here. Skipping or cancelling it would leave an invalid planned session (status SKIPPED/CANCELLED with a `workoutSessionId`). This is the accepted D2 limitation. It becomes reachable once Task 7 adds starting.
- **Move:** a date input (any valid date, inside or outside the shown week). The same date and invalid dates are refused locally. Writes `updatePlannedSession(session, { localDate })` only; `originalLocalDate`, `weekStart`, IDs, snapshot, and unknown fields are unchanged. A rejected write reopens the form with the entered date.
- **Skip / cancel:** a confirmation names the session (`"Routine" on Day DD Mon`) and says it cannot be undone (D1, §15). Skip means "you did not train it"; cancel means "taken out of the plan". Both are terminal, call `setPlannedSessionStatus(session, SKIPPED | CANCELLED, new Date())`, and stay visible, muted, with no actions.
- **Refresh:** after the fresh session read, the session's own `routineId` and all exercises are read fresh (`getRoutine` + `listExercises`) and the snapshot is built with `buildSnapshotItems`. Refused (no confirmation shown) when the routine is missing, unreadable, archived, or references a missing or unreadable exercise. Archived exercises are kept (§6.3). The confirmation names the session and routine and gives the exercise counts before and after. Writes `updatePlannedSession(session, { routineName, items })`; `routineId` is never sent and the routine and other sessions are not touched.
- **Manual session:** the day's Add button opens the form with that date (any date can be entered). Routines are reloaded first, and the picker lists active routines only. On submit, the routine and exercises are re-read and snapshotted, then `createManualPlannedSession(manualSessionFrom(...))` is called once: `origin: MANUAL`, `templateSlotId`/`weekStart` null, `originalLocalDate = localDate`, PLANNED, `workoutSessionId: null`, no `id`. `saving` blocks a second submit during the reads; closing the form meanwhile drops the result. Refusals keep the form and its values. A rejected write is never retried; it reopens the form with the entered date and routine.
- **After every write:** a notice ("… Saved on this device, syncing…" → "…" / "… was not …"), then a week reload. A rejection is reverted by Firestore, so the reload shows the stored state.

## Service conventions

- **Identity:** `uid` is bound once in the factory. Every path is built from it; caller-supplied IDs are checked with the engine's `isValidDocumentId` (no `/`), so no method can address another user's data.
- **Mapping:** reads convert `Timestamp` → `Date`, add `id`, then run `checkDocument`. Invalid or unknown-version documents come back as `{ id, invalid: true, reason }` and are never rewritten. List methods return `{ docs, invalid }`.
- **Writes:** validated by the engine first. `id` is not stored as a field. Full writes carry forward a previously read `createdAt` (else `serverTimestamp()`), and always set `updatedAt: serverTimestamp()`. Domain timestamps (`startedAt`, `completedAt`, `abandonedAt`, `loggedAt`, `correctedAt`) are client `Timestamp.fromDate(now)`. Callers pass domain objects that already carry `schemaVersion: 1`; the service does not add or change it.
- **Saves:** callers must spread the document they read (`{ ...loaded, ...edits }`) so `createdAt` and unknown fields are kept.
- **Write promises:** write methods return `{ ..., write }` once the write is applied locally; `write` settles on server acknowledgement. The UI must not await it before updating (§9.2) and must attach a rejection handler.
- **Errors:** engine `ValidationError` (`code: "VALIDATION"`), `FitnessServiceError` (`NOT_FOUND`, `INVALID_DOCUMENT`, `INVALID_STATE`), and Firestore errors all propagate. `classifyError(error)` maps them to an `ErrorCategory`; user-facing messages belong to the UI.

## Offline behaviour

| Operation | Offline? |
|---|---|
| CRUD saves, set save/delete, add item, unplanned start | Yes (queued by the persistent cache) |
| Planned start, complete, abandon | Yes, when the documents they read are in the local cache |
| Collection reads and queries | Yes (served from cache, possibly incomplete) |
| Single-document reads | Yes when cached; a never-cached document rejects with `unavailable` (SDK behaviour) |
| `applyWeeklyTemplate` | **No** – server reads by design (§8.2) |
| Move, skip, cancel, refresh, manual session (Task 6B) | Writes queue offline; they need the fresh reads first, which work offline only when the planned session, the routine, and the exercises are already in the local cache |

Batches: planned start (workout set + planned update), complete, abandon, apply template. No transactions.

## Deviations and interpretations

1. **§9.3 step 4 cache miss.** With SDK 10.12.2, `getDoc` offline rejects with `unavailable` for a document the cache has never seen. The `p_<plannedSessionId>` existence check treats that as "not known locally" and proceeds; otherwise an offline planned start could never succeed. A concurrent start on another device that this cache has not seen is the known limitation already accepted in §9.3.
2. **Small persistence guards not in the engine:** set save/delete and add-item require an `ACTIVE` workout (corrections on completed sessions must rebuild the summary, Task 9); `updatePlannedSession` requires `PLANNED` and allows only `localDate`, `routineId`, `routineName`, `items`; `addWorkoutItem` accepts only new `ADDED` items. These could move into the engine later.
3. **Not enforced by the service:** "no unplanned start while another session is ACTIVE" (§9.3 step 1) is left to the module, which owns the active-session subscription.
4. **Task 4 delivered the module foundation, not the exercise library.** The Task 4 brief excluded exercise management. Exercise CRUD/archive is now Task 4B in design §20 (criteria in §20.1) and must be completed before Task 5. Commit `f9d3735` carries the original title "Exercise library + navigation entry" but contains only the foundation.
5. **Template application race:** server reads narrow but do not close the window between the existence check and the batch; a session created elsewhere in between would be overwritten.
6. **Exercise write states come from the `write` promise, not snapshot metadata.** The service has no exercise subscription, so "saved on this device, syncing…" means `saveExercise` returned and `write` is pending; "saved" means it resolved; a rejection shows the error, reopens a create/edit form with the entered values, and reloads the list (Firestore reverts the rejected local write). There is no offline notice (`fromCache`) on this screen.

## Next task

Task 7 — live logging and completion (design §20): planned and unplanned start, set logging with write states, add exercise, remove set, completion summary and batch, abandon. Planned start uses `startPlannedWorkout`; the Start control belongs on PLANNED (and resume on STARTED) sessions in the week view. Task 6 (6A and 6B) is implemented; its browser checks are listed below. The technical design is the source of truth for scope and architecture; this file records implementation status and conventions only.

## Manual verification still required

Nothing below has been run in a browser.

- **Indexes (§10.3):** in the browser console, run each query (`listPlannedSessions`, `listActiveWorkoutSessions`, `listCompletedWorkouts`, `listCompletedWorkoutsForExercise`) online and confirm there is no `failed-precondition` missing-index error.
- **Basic persistence:** create/read profile, exercise, routine, weekly template, manual planned session; apply the template to a week twice (second run creates nothing); move a session and re-apply (not recreated).
- **Offline:** start an unplanned workout online → DevTools offline → log sets (pending) → reload if the app still loads → reconnect → documents appear in the Firebase console.
- **Planned offline start:** load a week online, go offline, start a planned session, log a set, reconnect; one `p_<id>` workout exists and the planned session is `STARTED`.
- **Recovery:** start a workout, close the tab, reopen; `listActiveWorkoutSessions` returns it with its sets.
- **Multi-tab:** two tabs open, no initialization error; a set saved in one appears in the other's subscription; starting the same planned session in both yields one workout ID.
- **Fallback:** private window – note the "Falling back to memory cache" warning and confirm online use still works.
- **User isolation (Rules Playground):** user B `get`/`list`/`write` on `users/{A}/fitness*/…` and `…/sets/…` denied; user A allowed. Confirm deployed rules equal `firestore.rules`.
- **Module foundation (Task 4):** Fitness Planner opens with no console errors; `fitnessPlanner.css` applies (assumption §19.3, `<link>` injected through `innerHTML`); navigate away and back several times without errors or duplicate handling; the other modules still load.
- **Exercise library (Task 4B):** active exercises load; create, edit, and archive one (confirmation names it); it moves to Archived with no actions; reload and confirm the changes persisted; navigate away and back several times and confirm no duplicate writes (Firebase console) or doubled handling; offline create shows "syncing" and completes on reconnect.
- **Routines (Task 5):** create a routine (empty, then with exercises); confirm archived exercises are not in the picker; add the same exercise twice; set targets including weight; reorder and remove; save, reload the page, and confirm order, targets, and occurrence IDs (Firebase console) are unchanged; edit again and confirm `createdAt` is unchanged; archive an exercise used by a routine and confirm the routine still shows and saves it; navigate away and back several times and confirm one write per save.
- **Weekly template (Task 6A):** create a template with two slots on one day and one on another; confirm archived routines are not in the picker; reorder within a day; save, reload the page, and confirm slot IDs, weekdays, and orders (Firebase console) are unchanged and `createdAt` is kept on a second save; remove a routine's availability (e.g. archive it in the console) and confirm its slot is labelled and kept; corrupt the template document in the console (e.g. `weekday: 9`) and confirm the reason is shown, Edit is hidden, and the document is not rewritten.
- **Week view (Task 6A):** today's week opens with today marked; Previous/Next/This week across a month end and the DST change; confirm the `localDate` range query raises no missing-index error; a session moved in the console shows "Moved from …" on its new day; a past PLANNED session shows "Missed"; SKIPPED/CANCELLED appear muted.
- **Apply (Task 6A):** apply to the current week (sessions appear); apply again (nothing created, all kept); move one session in the console and apply again (not recreated); apply to a past week; DevTools offline → apply shows the connection message and creates nothing; save the template and confirm Apply is disabled until it has synced; navigate away during an apply and back (no errors).
- **Session actions (Task 6B):** move a session to another day in the week and to a date in another week; confirm in the Firebase console that only `localDate` (and `updatedAt`) changed and `originalLocalDate` is kept; skip and cancel one each, check the confirmations name the session, that dismissing writes nothing, and that the sessions stay visible and muted with no buttons; edit a routine (rename, change targets), then refresh a session from it and confirm `items`/`routineName` changed while `routineId`, dates, and status did not, and that other sessions and the routine are unchanged; archive a routine in the console and confirm refresh and manual creation are refused; add a manual session and check its document shape (MANUAL, auto-ID, `originalLocalDate = localDate`, `workoutSessionId: null`); with DevTools offline, move/skip/cancel a session that was loaded online (syncing → saved on reconnect); change a session's status in the console, then try an action (refused, week reloads); navigate away and back several times and confirm one write per action; reload after each action to confirm persistence.
- **Regression (shared cache, Task 3A):** playlists load and write; daily plan behaviour observed (cache-then-server snapshot race); Side Quests loads.
