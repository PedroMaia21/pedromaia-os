// Shared harness for Fitness Planner UI-controller tests (Tasks 4, 4B, 5, 6A, 6B, and 7A–7C).
//
// - node:module hooks replace the browser-only imports: the Firebase CDN
//   modules, the shared public/js/firebase.js, and (for the controller only)
//   createFitnessService, which delegates to a per-test fake service.
//   classifyError/ErrorCategory still come from the real service module.
// - A minimal DOM, built by parsing the real fitnessPlanner.html. It supports
//   only what the controller uses; `innerHTML` throws so any use fails a test.
//
// Import this module before importing the controller.
import { registerHooks } from "node:module";
import { readFileSync } from "node:fs";
import {
  ValidationError, LifecycleKind, validateExercise, validateRoutine, validateWeeklyTemplate,
  validatePlannedSession, planTemplateApplication, compareLocalDates, transition,
  validateWorkoutSession, buildSnapshotItems, todayLocal, validateSet, buildSetId, validateSnapshotItems,
  completeWorkoutSession
} from "../../public/modules/fitnessPlanner/fitnessPlanner.engine.js";

export const MODULE_DIR = new URL("../../public/modules/fitnessPlanner/", import.meta.url);
const CONTROLLER_URL = new URL("fitnessPlanner.js", MODULE_DIR).href;
const SERVICE_URL = new URL("fitnessPlanner.service.js", MODULE_DIR).href;
const MODULE_HTML = readFileSync(new URL("fitnessPlanner.html", MODULE_DIR), "utf8");

/* ===============================
   IMPORT STUBS
================================ */

const CDN = "https://www.gstatic.com/firebasejs/10.12.2/";
const FIRESTORE_FUNCTIONS = ["collection", "doc", "getDoc", "getDocs", "getDocFromServer", "getDocsFromServer",
  "setDoc", "updateDoc", "deleteDoc", "writeBatch", "query", "where", "orderBy", "limit", "startAfter",
  "onSnapshot", "serverTimestamp"];

const stubs = {
  // Every Firestore function records the call, so tests can assert the module makes none.
  firestore: FIRESTORE_FUNCTIONS
    .map(name => `export function ${name}() { globalThis.__fp.firestoreCalls.push("${name}"); }`)
    .join("\n") + "\nexport class Timestamp {}",
  firebaseAuth: `
    export const signInWithEmailAndPassword = () => {};
    export const createUserWithEmailAndPassword = () => {};
    export const signInWithPopup = () => {};`,
  firebase: `
    export const db = globalThis.__fp.db;
    export const auth = {
      get currentUser() { return globalThis.__fp.auth.currentUser; },
      onAuthStateChanged: callback => globalThis.__fp.auth.onAuthStateChanged(callback)
    };
    export const googleProvider = {};`,
  service: `
    export { classifyError, ErrorCategory, FitnessServiceError, ServiceErrorCode, PlannedSessionIssue } from ${JSON.stringify(SERVICE_URL)};
    export function createFitnessService(args) { return globalThis.__fp.createService(args); }`
};
const dataUrl = source => `data:text/javascript,${encodeURIComponent(source)}`;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === `${CDN}firebase-firestore.js`) return { url: dataUrl(stubs.firestore), shortCircuit: true };
    if (specifier === `${CDN}firebase-auth.js`) return { url: dataUrl(stubs.firebaseAuth), shortCircuit: true };
    const resolved = nextResolve(specifier, context);
    if (resolved.url.endsWith("/public/js/firebase.js")) return { url: dataUrl(stubs.firebase), shortCircuit: true };
    if (resolved.url === SERVICE_URL && context.parentURL === CONTROLLER_URL) {
      return { url: dataUrl(stubs.service), shortCircuit: true };
    }
    return resolved;
  }
});

// The real service's error classes, loaded after the hooks so its Firestore import is stubbed.
const { FitnessServiceError, ServiceErrorCode } = await import(SERVICE_URL);

/* ===============================
   MINIMAL DOM
================================ */

class FakeNode {
  constructor() { this.parentNode = null; }
  remove() {
    if (!this.parentNode) return;
    const siblings = this.parentNode.childNodes;
    siblings.splice(siblings.indexOf(this), 1);
    this.parentNode = null;
  }
  get isConnected() {
    let node = this;
    while (node.parentNode) node = node.parentNode;
    return node === fakeDocument.documentElement;
  }
}

class FakeText extends FakeNode {
  constructor(data) { super(); this.nodeType = 3; this.data = String(data); }
  get textContent() { return this.data; }
}

const kebab = name => name.replace(/[A-Z]/g, c => `-${c.toLowerCase()}`);

class FakeElement extends FakeNode {
  constructor(tag) {
    super();
    this.nodeType = 1;
    this.tagName = tag.toUpperCase();
    this.attributes = new Map();
    this.childNodes = [];
    this.listeners = [];
    this._value = null;
    const element = this;
    this.dataset = new Proxy({}, {
      get: (_, key) => (typeof key === "string" ? element.getAttribute(`data-${kebab(key)}`) ?? undefined : undefined),
      set: (_, key, value) => { element.setAttribute(`data-${kebab(key)}`, value); return true; },
      has: (_, key) => element.hasAttribute(`data-${kebab(key)}`)
    });
    this.classList = {
      contains: name => element.classes().includes(name),
      add: name => element.classList.toggle(name, true),
      remove: name => element.classList.toggle(name, false),
      toggle(name, force = !element.classList.contains(name)) {
        const set = new Set(element.classes());
        force ? set.add(name) : set.delete(name);
        element.setAttribute("class", [...set].join(" "));
        return force;
      }
    };
  }

  classes() { return (this.getAttribute("class") ?? "").split(/\s+/).filter(Boolean); }
  getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  hasAttribute(name) { return this.attributes.has(name); }
  removeAttribute(name) { this.attributes.delete(name); }

  get id() { return this.getAttribute("id") ?? ""; }
  get className() { return this.getAttribute("class") ?? ""; }
  set className(value) { this.setAttribute("class", value); }
  get type() { return this.getAttribute("type") ?? ""; }
  set type(value) { this.setAttribute("type", value); }
  get disabled() { return this.hasAttribute("disabled"); }
  set disabled(value) { value ? this.setAttribute("disabled", "") : this.removeAttribute("disabled"); }

  get value() {
    switch (this.tagName) {
      case "INPUT": return this._value ?? this.getAttribute("value") ?? "";
      case "TEXTAREA": return this._value ?? this.textContent;
      case "OPTION": return this.getAttribute("value") ?? this.textContent;
      case "SELECT": {
        const options = this.querySelectorAll("option");
        if (this._value === null) return options[0]?.value ?? "";
        return options.some(option => option.value === this._value) ? this._value : "";
      }
      default: return undefined;
    }
  }
  set value(value) {
    if (this.tagName === "OPTION") this.setAttribute("value", value);
    else this._value = String(value);
  }

  get children() { return this.childNodes.filter(node => node.nodeType === 1); }
  get textContent() { return this.childNodes.map(node => node.textContent).join(""); }
  set textContent(value) { this.replaceChildren(...(String(value) === "" ? [] : [new FakeText(value)])); }
  get innerHTML() { throw new Error("innerHTML is not supported by the test DOM"); }
  set innerHTML(_) { throw new Error("innerHTML is not supported by the test DOM"); }

  append(...nodes) {
    for (const item of nodes) {
      const node = typeof item === "string" ? new FakeText(item) : item;
      node.remove();
      node.parentNode = this;
      this.childNodes.push(node);
    }
  }
  appendChild(node) { this.append(node); return node; }
  replaceChildren(...nodes) {
    for (const node of [...this.childNodes]) node.remove();
    this.append(...nodes);
  }
  contains(node) {
    for (let n = node; n; n = n.parentNode) if (n === this) return true;
    return false;
  }

  descendants() {
    return this.children.flatMap(child => [child, ...child.descendants()]);
  }
  matches(selector) { return matchesComplex(this, parseSelector(selector)); }
  closest(selector) {
    const parsed = parseSelector(selector);
    for (let n = this; n && n.nodeType === 1; n = n.parentNode) if (matchesComplex(n, parsed)) return n;
    return null;
  }
  querySelectorAll(selector) {
    const parsed = parseSelector(selector);
    return this.descendants().filter(node => matchesComplex(node, parsed));
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }

  addEventListener(type, handler, options = {}) {
    if (options.signal?.aborted) return;
    const entry = { type, handler, signal: options.signal ?? null };
    this.listeners.push(entry);
    options.signal?.addEventListener("abort", () => {
      this.listeners.splice(this.listeners.indexOf(entry), 1);
    }, { once: true });
  }
  listenerCount(type) { return this.listeners.filter(entry => entry.type === type).length; }
  dispatchEvent(event) {
    event.target = this;
    for (let n = this; n; n = n.parentNode) {
      for (const { type, handler } of [...(n.listeners ?? [])]) if (type === event.type) handler(event);
    }
    return !event.defaultPrevented;
  }
  focus() { fakeDocument.activeElement = this; }
}

/* Selectors: compound parts (tag, #id, .class, [attr], [attr="value"]) joined by descendant spaces. */
function parseSelector(selector) {
  return selector.trim().split(/\s+(?![^[]*\])/).map(compound => {
    const parts = [];
    for (const m of compound.matchAll(/([a-zA-Z][\w-]*)|#([\w-]+)|\.([\w-]+)|\[([\w-]+)(?:="([^"]*)")?\]/g)) {
      if (m[1]) parts.push(node => node.tagName === m[1].toUpperCase());
      else if (m[2]) parts.push(node => node.id === m[2]);
      else if (m[3]) parts.push(node => node.classList.contains(m[3]));
      else parts.push(node => node.hasAttribute(m[4]) && (m[5] === undefined || node.getAttribute(m[4]) === m[5]));
    }
    return parts;
  });
}

function matchesComplex(node, compounds) {
  const matches = (n, parts) => parts.every(test => test(n));
  if (!matches(node, compounds.at(-1))) return false;
  let ancestor = node.parentNode;
  for (let i = compounds.length - 2; i >= 0; i -= 1) {
    while (ancestor && ancestor.nodeType === 1 && !matches(ancestor, compounds[i])) ancestor = ancestor.parentNode;
    if (!ancestor || ancestor.nodeType !== 1) return false;
    ancestor = ancestor.parentNode;
  }
  return true;
}

const VOID_ELEMENTS = new Set(["link", "input", "br", "meta", "img", "hr"]);
const decode = text => text.replace(/&quot;/g, "\"").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

/** Parses developer-authored markup; throws on mismatched or unclosed tags. */
export function parseHtml(html) {
  const container = new FakeElement("div");
  const stack = [container];
  const token = /<!--[\s\S]*?-->|<\/([a-zA-Z][\w-]*)\s*>|<([a-zA-Z][\w-]*)((?:\s+[^\s=>/]+(?:="[^"]*")?)*)\s*\/?>|([^<]+)/g;
  let consumed = 0;
  for (const m of html.matchAll(token)) {
    consumed += m[0].length;
    if (m[1]) {
      const open = stack.pop();
      if (open.tagName !== m[1].toUpperCase()) throw new Error(`Mismatched </${m[1]}> (open: ${open.tagName})`);
    } else if (m[2]) {
      const node = new FakeElement(m[2]);
      for (const a of m[3].matchAll(/([^\s=>/]+)(?:="([^"]*)")?/g)) node.setAttribute(a[1], decode(a[2] ?? ""));
      stack.at(-1).append(node);
      if (!VOID_ELEMENTS.has(m[2].toLowerCase())) stack.push(node);
    } else if (m[4] && m[4].trim() !== "") {
      stack.at(-1).append(new FakeText(decode(m[4].trim())));
    }
  }
  if (consumed !== html.length) throw new Error("Unparsed markup");
  if (stack.length !== 1) throw new Error(`Unclosed <${stack.at(-1).tagName.toLowerCase()}>`);
  return [...container.childNodes];
}

const fakeDocument = {
  documentElement: new FakeElement("html"),
  activeElement: null,
  createElement: tag => new FakeElement(tag),
  createTextNode: data => new FakeText(data),
  getElementById(id) { return this.documentElement.querySelector(`#${id}`); }
};
const body = new FakeElement("body");
const content = new FakeElement("main");
content.setAttribute("id", "content");
body.append(content);
fakeDocument.documentElement.append(body);
globalThis.document = fakeDocument;

/** Simulates the router: replaces #content with fresh module markup. Returns the new root. */
export function mountModule() {
  content.replaceChildren(...parseHtml(MODULE_HTML));
  return fakeDocument.getElementById("fitness-planner");
}

/** Simulates navigating to another module (the Fitness root leaves the document). */
export function navigateAway() {
  content.replaceChildren(new FakeElement("h1"));
}

/* ===============================
   TEST STATE AND HELPERS
================================ */

export const harness = globalThis.__fp = {
  db: { name: "shared-db" },
  auth: null,
  authListenerCount: 0,
  serviceCalls: [],
  firestoreCalls: [],
  service: null,
  createService(args) {
    if (args.uid === "service-throws") throw new Error("service failure");
    harness.serviceCalls.push(args);
    return harness.service;
  }
};

/** Resets per-test state. `service` is what createFitnessService returns. */
export function setUp({ currentUser = { uid: "user-a" }, authStateUser = currentUser, service = createFakeService() } = {}) {
  harness.auth = {
    currentUser,
    onAuthStateChanged(callback) {
      harness.authListenerCount += 1;
      queueMicrotask(() => callback(authStateUser));
      return () => {};
    }
  };
  harness.authListenerCount = 0;
  harness.serviceCalls = [];
  harness.firestoreCalls = [];
  harness.service = service;
  return harness;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/**
 * In-memory stand-in for the exercise and routine parts of createFitnessService.
 * Writes are validated by the real engine first (synchronous ValidationError,
 * like the service), applied locally, and return `{ id, write }`. `write` stays
 * pending until the test settles it, unless `autoAck` is set. A rejected write
 * reverts the stored document, as Firestore does. Exercise calls are recorded
 * in `calls`; routine calls in `routineCalls`, and routine writes in `routineWrites`.
 * Weekly-template calls go to `templateCalls`/`templateWrites`; planned-session
 * calls (list, apply, get, update, status, create) to `plannedCalls`, and their
 * writes to `plannedWrites`. Planned-session writes mirror the service guards
 * (PLANNED only, allowed fields, MANUAL creation rules) and merge like updateDoc. `template` is the stored template (null:
 * none); `invalidTemplate` is a `{ id, invalid, reason }` record returned instead.
 */
export function createFakeService(initial = [], {
  invalid = [], autoAck = true, routines = [], invalidRoutines = [],
  template = null, invalidTemplate = null, planned = [], invalidPlanned = [],
  workouts = [], invalidWorkouts = [], sets = {}
} = {}) {
  const clone = value => structuredClone(value);
  const store = new Map(initial.map(exercise => [exercise.id, clone(exercise)]));
  const routineStore = new Map(routines.map(routine => [routine.id, clone(routine)]));
  const plannedStore = new Map(planned.map(session => [session.id, clone(session)]));
  const workoutStore = new Map(workouts.map(session => [session.id, clone(session)]));
  const setStore = new Map(Object.entries(sets).map(([id, list]) => [id, list.map(clone)]));
  let nextId = 1;
  let nextRoutineId = 1;
  let nextPlannedId = 1;
  let nextWorkoutId = 1;

  /** Workout document as a subscription would deliver it (invalid records included). */
  function workoutSnapshotSession(id) {
    const invalidRecord = service.invalidWorkouts.find(record => record.id === id);
    if (invalidRecord) return clone(invalidRecord);
    return workoutStore.has(id) ? clone(workoutStore.get(id)) : null;
  }

  /** Records a workout write; a rejection runs `revert`, as Firestore does. */
  function workoutWrite(id, revert, kind = "start") {
    const write = deferred();
    const entry = {
      id,
      kind,
      resolve: () => write.resolve(),
      reject: error => { revert(); write.reject(error); }
    };
    service.workoutWrites.push(entry);
    if (service.autoAck) entry.resolve();
    return write.promise;
  }

  /** Applies a planned-session write locally; a rejection reverts it, as Firestore does. */
  function plannedWrite(id, apply) {
    const previous = plannedStore.get(id);
    plannedStore.set(id, apply(previous === undefined ? undefined : clone(previous)));
    const write = deferred();
    const entry = {
      id,
      resolve: () => write.resolve(),
      reject: error => {
        previous === undefined ? plannedStore.delete(id) : plannedStore.set(id, previous);
        write.reject(error);
      }
    };
    service.plannedWrites.push(entry);
    if (service.autoAck) entry.resolve();
    return { id, write: write.promise };
  }
  const service = {
    uid: "user-a",
    calls: [],
    store,
    invalid,
    autoAck,
    writes: [],
    hold: { list: false, get: false },
    held: { list: [], get: [] },
    fail: { list: null, get: null },

    async listExercises() {
      service.calls.push({ op: "list" });
      if (service.hold.list) { const d = deferred(); service.held.list.push(d); await d.promise; }
      if (service.fail.list) throw service.fail.list;
      return { docs: [...store.values()].map(clone), invalid: service.invalid.map(clone) };
    },

    async getExercise(id) {
      service.calls.push({ op: "get", id });
      if (service.hold.get) { const d = deferred(); service.held.get.push(d); await d.promise; }
      if (service.fail.get) throw service.fail.get;
      return store.has(id) ? clone(store.get(id)) : null;
    },

    saveExercise(exercise) {
      service.calls.push({ op: "save", exercise: clone(exercise) });
      validateExercise(exercise);
      const id = exercise.id ?? `auto${String(nextId++).padStart(4, "0")}`;
      const previous = store.get(id);
      const { id: _ignored, ...fields } = exercise;
      store.set(id, { id, ...clone(fields) });
      const write = deferred();
      const entry = {
        id,
        resolve: () => write.resolve(),
        reject: error => {
          previous === undefined ? store.delete(id) : store.set(id, previous);
          write.reject(error);
        }
      };
      service.writes.push(entry);
      if (service.autoAck) entry.resolve();
      return { id, write: write.promise };
    },

    routineCalls: [],
    routineStore,
    invalidRoutines,
    routineWrites: [],
    routineHold: { list: false, get: false },
    routineHeld: { list: [], get: [] },
    routineFail: { list: null, get: null },
    routineGetResult: null, // when set, getRoutine returns this instead of the store

    async listRoutines() {
      service.routineCalls.push({ op: "list" });
      if (service.routineHold.list) { const d = deferred(); service.routineHeld.list.push(d); await d.promise; }
      if (service.routineFail.list) throw service.routineFail.list;
      return { docs: [...routineStore.values()].map(clone), invalid: service.invalidRoutines.map(clone) };
    },

    async getRoutine(id) {
      service.routineCalls.push({ op: "get", id });
      if (service.routineHold.get) { const d = deferred(); service.routineHeld.get.push(d); await d.promise; }
      if (service.routineFail.get) throw service.routineFail.get;
      if (service.routineGetResult !== null) return clone(service.routineGetResult);
      return routineStore.has(id) ? clone(routineStore.get(id)) : null;
    },

    saveRoutine(routine, exercisesById) {
      service.routineCalls.push({ op: "save", routine: clone(routine), exercisesById: clone(exercisesById) });
      validateRoutine(routine, exercisesById);
      const id = routine.id ?? `routine${String(nextRoutineId++).padStart(4, "0")}`;
      const previous = routineStore.get(id);
      const { id: _ignored, ...fields } = routine;
      routineStore.set(id, { id, ...clone(fields) });
      const write = deferred();
      const entry = {
        id,
        resolve: () => write.resolve(),
        reject: error => {
          previous === undefined ? routineStore.delete(id) : routineStore.set(id, previous);
          write.reject(error);
        }
      };
      service.routineWrites.push(entry);
      if (service.autoAck) entry.resolve();
      return { id, write: write.promise };
    },

    /* ---------- Weekly template and planned sessions (Task 6A) ---------- */

    templateCalls: [],
    templateStore: template === null ? null : clone(template),
    invalidTemplate,
    templateWrites: [],
    plannedCalls: [],
    plannedStore,
    invalidPlanned,
    plannedWrites: [],
    planHold: { template: false, list: false, apply: false, get: false },
    planHeld: { template: [], list: [], apply: [], get: [] },
    planFail: { template: null, list: null, apply: null, get: null },
    plannedGetResult: null, // when set, getPlannedSession returns this instead of the store

    async getWeeklyTemplate() {
      service.templateCalls.push({ op: "get" });
      if (service.planHold.template) { const d = deferred(); service.planHeld.template.push(d); await d.promise; }
      if (service.planFail.template) throw service.planFail.template;
      if (service.invalidTemplate) return clone(service.invalidTemplate);
      return service.templateStore === null ? null : clone(service.templateStore);
    },

    saveWeeklyTemplate(weeklyTemplate) {
      service.templateCalls.push({ op: "save", template: clone(weeklyTemplate) });
      validateWeeklyTemplate(weeklyTemplate);
      const previous = service.templateStore;
      const { id: _ignored, ...fields } = weeklyTemplate;
      service.templateStore = { id: "weeklyTemplate", ...clone(fields) };
      const write = deferred();
      const entry = {
        id: "weeklyTemplate",
        resolve: () => write.resolve(),
        reject: error => {
          service.templateStore = previous;
          write.reject(error);
        }
      };
      service.templateWrites.push(entry);
      if (service.autoAck) entry.resolve();
      return { id: "weeklyTemplate", write: write.promise };
    },

    async listPlannedSessions(startLocalDate, endLocalDate) {
      service.plannedCalls.push({ op: "list", startLocalDate, endLocalDate });
      if (service.planHold.list) { const d = deferred(); service.planHeld.list.push(d); await d.promise; }
      if (service.planFail.list) throw service.planFail.list;
      const inRange = session => compareLocalDates(session.localDate, startLocalDate) >= 0 &&
        compareLocalDates(session.localDate, endLocalDate) <= 0;
      return { docs: [...plannedStore.values()].filter(inRange).map(clone), invalid: service.invalidPlanned.map(clone) };
    },

    async getPlannedSession(id) {
      service.plannedCalls.push({ op: "get", id });
      if (service.planHold.get) { const d = deferred(); service.planHeld.get.push(d); await d.promise; }
      if (service.planFail.get) throw service.planFail.get;
      if (service.plannedGetResult !== null) return clone(service.plannedGetResult);
      const invalidRecord = service.invalidPlanned.find(record => record.id === id);
      if (invalidRecord) return clone(invalidRecord);
      return plannedStore.has(id) ? clone(plannedStore.get(id)) : null;
    },

    /** Like the service: PLANNED only, allowed fields only, validated merge; the stored document is merged (updateDoc). */
    updatePlannedSession(planned, changes) {
      service.plannedCalls.push({ op: "update", id: planned?.id, changes: clone(changes) });
      if (planned?.status !== "PLANNED") {
        throw new FitnessServiceError(ServiceErrorCode.INVALID_STATE, "Only PLANNED sessions can be edited.");
      }
      const keys = Object.keys(changes ?? {});
      if (!keys.length || keys.some(key => !["localDate", "routineId", "routineName", "items"].includes(key))) {
        throw new ValidationError("changes", "changes must contain only localDate, routineId, routineName, items.");
      }
      validatePlannedSession({ ...planned, ...changes });
      return plannedWrite(planned.id, previous => ({ ...previous, ...clone(changes) }));
    },

    setPlannedSessionStatus(planned, to, now) {
      service.plannedCalls.push({ op: "status", id: planned?.id, to, now });
      if (to !== "SKIPPED" && to !== "CANCELLED") {
        throw new ValidationError("status", "Use the workout operations to start, complete, or abandon a planned session.");
      }
      const next = transition(LifecycleKind.PLANNED_SESSION, planned, to, now);
      validatePlannedSession(next);
      return plannedWrite(planned.id, previous => ({ ...previous, status: next.status }));
    },

    createManualPlannedSession(planned) {
      service.plannedCalls.push({ op: "create", planned: clone(planned) });
      if (planned?.id !== undefined) throw new ValidationError("id", "A new manual planned session must not have an id.");
      if (planned.origin !== "MANUAL") throw new ValidationError("origin", "origin must be MANUAL.");
      if (planned.status !== "PLANNED") throw new ValidationError("status", "A new planned session must be PLANNED.");
      validatePlannedSession(planned);
      const id = `manual${String(nextPlannedId++).padStart(4, "0")}`;
      return plannedWrite(id, () => ({ id, ...clone(planned) }));
    },

    /**
     * Mirrors the service's applyWeeklyTemplate (§8.2) with the real engine
     * planner: every existing ID is skipped; missing sessions are created.
     * Resolves after "server acknowledgement" (here: when not held).
     */
    async applyWeeklyTemplate(weekStart) {
      service.plannedCalls.push({ op: "apply", weekStart });
      if (service.planHold.apply) { const d = deferred(); service.planHeld.apply.push(d); await d.promise; }
      if (service.planFail.apply) throw service.planFail.apply;
      if (service.invalidTemplate) {
        throw new FitnessServiceError(ServiceErrorCode.INVALID_DOCUMENT, "Weekly template could not be read.");
      }
      if (service.templateStore === null) throw new FitnessServiceError(ServiceErrorCode.NOT_FOUND, "Weekly template not found.");
      const plan = planTemplateApplication({
        template: service.templateStore,
        weekStart,
        routinesById: Object.fromEntries(routineStore),
        exercisesById: Object.fromEntries(store),
        existingPlannedSessionIds: [...plannedStore.keys(), ...service.invalidPlanned.map(record => record.id)]
      });
      for (const { id, plannedSession } of plan.toCreate) plannedStore.set(id, { id, ...clone(plannedSession) });
      return {
        weekStart: plan.weekStart,
        created: plan.toCreate.map(entry => entry.id),
        skippedExisting: plan.skippedExisting,
        skippedUnavailable: plan.skippedUnavailable
      };
    },

    /* ---------- Workouts (Task 7A) ----------
     * Mirrors the service: startPlannedWorkout reads the planned session,
     * resumes STARTED sessions or an existing p_<id>, refuses other statuses
     * with the engine's ValidationError, and otherwise creates the workout and
     * marks the session STARTED (one write; a rejection reverts both).
     * `serverConfirmed` is what the next new start reports. Subscriptions are
     * recorded in `subscriptions`; each emits the stored state once (in a
     * microtask) unless `holdEmit` is set; tests emit more with emitWorkout /
     * emitSets / failSubscription. Calls go to `workoutCalls`, writes to `workoutWrites`.
     */
    workoutCalls: [],
    workoutStore,
    setStore,
    invalidWorkouts,
    workoutWrites: [],
    subscriptions: [],
    serverConfirmed: true,
    holdEmit: false,
    workoutHold: { start: false, active: false, unplanned: false, finish: false },
    workoutHeld: { start: [], active: [], unplanned: [], finish: [] },
    workoutFail: { start: null, active: null, unplanned: null, subscribe: null, finish: null },

    async startPlannedWorkout(plannedSessionId, now) {
      service.workoutCalls.push({ op: "startPlanned", id: plannedSessionId, now });
      if (service.workoutHold.start) { const d = deferred(); service.workoutHeld.start.push(d); await d.promise; }
      if (service.workoutFail.start) throw service.workoutFail.start;
      if (service.invalidPlanned.some(record => record.id === plannedSessionId)) {
        throw new FitnessServiceError(ServiceErrorCode.INVALID_DOCUMENT, "Planned session could not be read.");
      }
      const planned = plannedStore.get(plannedSessionId);
      if (!planned) throw new FitnessServiceError(ServiceErrorCode.NOT_FOUND, "Planned session not found.");
      const serverConfirmed = service.serverConfirmed;
      if (planned.status === "STARTED") {
        return { workoutSessionId: planned.workoutSessionId, resumed: true, serverConfirmed, write: null };
      }
      const next = transition(LifecycleKind.PLANNED_SESSION, planned, "STARTED", now);
      validatePlannedSession(next);
      const workoutSessionId = next.workoutSessionId;
      if (workoutStore.has(workoutSessionId)) return { workoutSessionId, resumed: true, serverConfirmed, write: null };

      const workout = {
        id: workoutSessionId, schemaVersion: 1, origin: "PLANNED", plannedSessionId: planned.id,
        routineId: planned.routineId, routineName: planned.routineName, localDate: todayLocal(now),
        status: "ACTIVE", startedAt: now, completedAt: null, abandonedAt: null, items: clone(planned.items)
      };
      validateWorkoutSession(workout);
      const previousPlanned = clone(planned);
      workoutStore.set(workoutSessionId, workout);
      plannedStore.set(planned.id, { ...clone(planned), status: "STARTED", workoutSessionId });
      const write = workoutWrite(workoutSessionId, () => {
        workoutStore.delete(workoutSessionId);
        plannedStore.set(planned.id, previousPlanned);
      });
      return { workoutSessionId, resumed: false, serverConfirmed, write };
    },

    async startUnplannedWorkout({ routineId = null, now } = {}) {
      service.workoutCalls.push({ op: "startUnplanned", routineId, now });
      if (service.workoutHold.unplanned) { const d = deferred(); service.workoutHeld.unplanned.push(d); await d.promise; }
      if (service.workoutFail.unplanned) throw service.workoutFail.unplanned;
      let routineValue = null;
      let items = {};
      if (routineId !== null) {
        routineValue = routineStore.get(routineId);
        if (!routineValue) throw new FitnessServiceError(ServiceErrorCode.NOT_FOUND, "Routine not found.");
        items = buildSnapshotItems(routineValue, Object.fromEntries(store));
      }
      const id = `unplanned${String(nextWorkoutId++).padStart(4, "0")}`;
      const workout = {
        id, schemaVersion: 1, origin: "UNPLANNED", plannedSessionId: null,
        routineId: routineValue ? routineValue.id : null, routineName: routineValue ? routineValue.name : null,
        localDate: todayLocal(now), status: "ACTIVE", startedAt: now, completedAt: null, abandonedAt: null, items
      };
      validateWorkoutSession(workout);
      workoutStore.set(id, workout);
      return { workoutSessionId: id, resumed: false, write: workoutWrite(id, () => workoutStore.delete(id)) };
    },

    async listActiveWorkoutSessions() {
      service.workoutCalls.push({ op: "listActive" });
      if (service.workoutHold.active) { const d = deferred(); service.workoutHeld.active.push(d); await d.promise; }
      if (service.workoutFail.active) throw service.workoutFail.active;
      return {
        docs: [...workoutStore.values()].filter(session => session.status === "ACTIVE").map(clone),
        invalid: service.invalidWorkouts.map(clone)
      };
    },

    subscribeWorkoutSession(id, onNext, onError) {
      return subscribe("session", id, onNext, onError,
        () => ({ session: workoutSnapshotSession(id), hasPendingWrites: false, fromCache: false }));
    },

    subscribeWorkoutSets(id, onNext, onError) {
      return subscribe("sets", id, onNext, onError,
        () => ({ docs: (setStore.get(id) ?? []).map(clone), invalid: [], pendingIds: new Set(), fromCache: false }));
    },

    /** Subscriptions of `kind` for `id` that are still listening. */
    listening(kind, id) {
      return service.subscriptions.filter(sub => sub.kind === kind && (id === undefined || sub.id === id) && !sub.unsubscribed);
    },

    /** Emits a session snapshot (defaults: the stored state, no pending writes, from the server). */
    emitWorkout(id, payload = {}) {
      const snapshot = { session: workoutSnapshotSession(id), hasPendingWrites: false, fromCache: false, ...clone(payload) };
      for (const sub of service.listening("session", id)) sub.onNext(clone(snapshot));
    },

    /** Emits a sets snapshot (defaults: the stored sets, none pending, from the server). */
    emitSets(id, payload = {}) {
      const snapshot = { docs: (setStore.get(id) ?? []).map(clone), invalid: [], pendingIds: new Set(), fromCache: false, ...payload };
      for (const sub of service.listening("sets", id)) sub.onNext({ ...snapshot, docs: clone(snapshot.docs) });
    },

    failSubscription(kind, id, error) {
      for (const sub of service.listening(kind, id)) sub.onError(error);
    },

    /* ---------- Set and item writes (Task 7B) ----------
     * Mirror the service: ACTIVE sessions only (FitnessServiceError
     * INVALID_STATE), engine validation, deterministic set IDs, field-level
     * item add. Writes apply to the stores at once but are NOT emitted: tests
     * deliver the local snapshot with emitSets / emitWorkout, so "written" and
     * "observed" can be tested apart. A rejected write reverts the store.
     */
    saveSet(session, set) {
      service.workoutCalls.push({ op: "saveSet", sessionStatus: session?.status, set: clone(set) });
      requireActiveWorkout(session);
      const item = session.items[set?.occurrenceId];
      if (!item) throw new ValidationError("occurrenceId", `No item ${String(set?.occurrenceId)} in this workout.`);
      validateSet(set, item);
      const setId = buildSetId(set.occurrenceId, set.setNumber, set.side);
      const before = (setStore.get(session.id) ?? []).map(clone);
      const { id: _ignored, ...fields } = set;
      setStore.set(session.id, [...before.filter(stored => stored.id !== setId), { id: setId, ...clone(fields) }]);
      const write = workoutWrite(setId, () => setStore.set(session.id, before), "saveSet");
      return { workoutSessionId: session.id, setId, write };
    },

    deleteSet(session, { occurrenceId, setNumber, side }) {
      service.workoutCalls.push({ op: "deleteSet", sessionStatus: session?.status, occurrenceId, setNumber, side });
      requireActiveWorkout(session);
      const setId = buildSetId(occurrenceId, setNumber, side);
      const before = (setStore.get(session.id) ?? []).map(clone);
      setStore.set(session.id, before.filter(stored => stored.id !== setId));
      const write = workoutWrite(setId, () => setStore.set(session.id, before), "deleteSet");
      return { workoutSessionId: session.id, setId, write };
    },

    addWorkoutItem(session, item) {
      service.workoutCalls.push({ op: "addItem", sessionStatus: session?.status, item: clone(item) });
      requireActiveWorkout(session);
      if (item?.source !== "ADDED") throw new ValidationError("source", "Only ADDED items can be added to a workout.");
      if (Object.hasOwn(session.items, item.occurrenceId)) {
        throw new ValidationError("occurrenceId", `Item ${item.occurrenceId} already exists in this workout.`);
      }
      const items = { ...session.items, [item.occurrenceId]: item };
      validateSnapshotItems(items);
      const stored = workoutStore.get(session.id);
      const before = clone(stored);
      workoutStore.set(session.id, { ...clone(stored), items: { ...clone(stored.items), [item.occurrenceId]: clone(item) } });
      const write = workoutWrite(item.occurrenceId, () => workoutStore.set(session.id, before), "addItem");
      return { workoutSessionId: session.id, occurrenceId: item.occurrenceId, write };
    },

    /* ---------- Completion and abandonment (Task 7C) ----------
     * Mirror the service: read the stored workout (NOT_FOUND / INVALID_DOCUMENT),
     * the engine transition (ValidationError when not ACTIVE), the summary from
     * the stored sets, and R1: a missing, invalid, or non-STARTED planned
     * session is left untouched and reported. Both documents change at once
     * (one "batch"); a rejected write reverts both. Not emitted (tests emit).
     */
    async completeWorkout(workoutSessionId, now) {
      return finishWorkout("complete", workoutSessionId, now);
    },

    async abandonWorkout(workoutSessionId, now) {
      return finishWorkout("abandon", workoutSessionId, now);
    }
  };

  async function finishWorkout(kind, workoutSessionId, now) {
    service.workoutCalls.push({ op: kind, id: workoutSessionId, now });
    if (service.workoutHold.finish) { const d = deferred(); service.workoutHeld.finish.push(d); await d.promise; }
    if (service.workoutFail.finish) throw service.workoutFail.finish;
    if (service.invalidWorkouts.some(record => record.id === workoutSessionId)) {
      throw new FitnessServiceError(ServiceErrorCode.INVALID_DOCUMENT, "Workout session could not be read.");
    }
    const session = workoutStore.get(workoutSessionId);
    if (!session) throw new FitnessServiceError(ServiceErrorCode.NOT_FOUND, "Workout session not found.");
    const next = kind === "complete"
      ? completeWorkoutSession(session, setStore.get(workoutSessionId) ?? [], now)
      : transition(LifecycleKind.WORKOUT_SESSION, session, "ABANDONED", now);
    validateWorkoutSession(next);

    let planned = { plannedSessionUpdated: null, plannedSessionIssue: null };
    let plannedBefore;
    if (session.origin === "PLANNED") {
      const id = session.plannedSessionId;
      const invalidRecord = service.invalidPlanned.find(record => record.id === id);
      const stored = plannedStore.get(id);
      const issue = extra => ({ plannedSessionUpdated: false, plannedSessionIssue: { plannedSessionId: id, ...extra } });
      if (invalidRecord) planned = issue({ reason: "INVALID", detail: invalidRecord.reason });
      else if (!stored) planned = issue({ reason: "MISSING" });
      else if (stored.status !== "STARTED") planned = issue({ reason: "NOT_STARTED", status: stored.status });
      else {
        plannedBefore = clone(stored);
        plannedStore.set(id, { ...clone(stored), status: kind === "complete" ? "COMPLETED" : "ABANDONED" });
        planned = { plannedSessionUpdated: true, plannedSessionIssue: null };
      }
    }
    const before = clone(session);
    workoutStore.set(workoutSessionId, clone(next));
    const write = workoutWrite(workoutSessionId, () => {
      workoutStore.set(workoutSessionId, before);
      if (plannedBefore) plannedStore.set(plannedBefore.id, plannedBefore);
    }, kind);
    return { workoutSessionId, session: next, ...planned, write };
  }

  function requireActiveWorkout(session) {
    if (session?.status !== "ACTIVE") {
      throw new FitnessServiceError(ServiceErrorCode.INVALID_STATE, `Workout session ${session?.id} is ${session?.status}, not ACTIVE.`);
    }
  }

  function subscribe(kind, id, onNext, onError, initial) {
    service.workoutCalls.push({ op: `subscribe-${kind}`, id });
    if (service.workoutFail.subscribe) throw service.workoutFail.subscribe;
    const sub = { kind, id, onNext, onError, unsubscribed: false, unsubscribeCalls: 0 };
    service.subscriptions.push(sub);
    if (!service.holdEmit) queueMicrotask(() => { if (!sub.unsubscribed) onNext(initial()); });
    return () => { sub.unsubscribeCalls += 1; sub.unsubscribed = true; };
  }
  return service;
}

/** Stored ACTIVE workout (§6.7) started from the Monday planned session, with one prescribed item. */
export function workoutSession(overrides = {}) {
  const plannedSessionId = overrides.plannedSessionId === undefined ? "2026-10-12_slotaaaaaaa1" : overrides.plannedSessionId;
  return {
    id: plannedSessionId === null ? "unplanned-a" : `p_${plannedSessionId}`,
    schemaVersion: 1,
    origin: plannedSessionId === null ? "UNPLANNED" : "PLANNED",
    plannedSessionId,
    routineId: "rt-upper",
    routineName: "Upper body A",
    localDate: "2026-10-12",
    status: "ACTIVE",
    startedAt: new Date(Date.UTC(2026, 9, 12, 8, 0, 0)),
    completedAt: null,
    abandonedAt: null,
    items: plannedSession().items,
    ...overrides
  };
}

/** Stored set (§6.8) of the bench item. */
export function workoutSet(overrides = {}) {
  const set = {
    schemaVersion: 1, occurrenceId: "occaaaaaaaa1", exerciseId: "ex-bench", setNumber: 1, side: null,
    trackingType: "WEIGHT_AND_REPS", reps: 10, weight: 60, weightUnit: "KG",
    loggedAt: new Date(Date.UTC(2026, 9, 12, 8, 5, 0)), correctedAt: null, ...overrides
  };
  const token = set.side === null ? "B" : set.side === "LEFT" ? "L" : "R";
  return { id: `${set.occurrenceId}_${set.setNumber}_${token}`, ...set };
}

/** Stored weekly template (§8.1): Monday upper body, Thursday upper body. */
export function weeklyTemplate(overrides = {}) {
  return {
    id: "weeklyTemplate",
    schemaVersion: 1,
    slots: [
      { slotId: "slotaaaaaaa1", weekday: 1, routineId: "rt-upper", order: 0 },
      { slotId: "slotbbbbbbb2", weekday: 4, routineId: "rt-upper", order: 0 }
    ],
    createdAt: new Date(Date.UTC(2026, 9, 4, 12, 0, 0)),
    updatedAt: new Date(Date.UTC(2026, 9, 5, 12, 0, 0)),
    ...overrides
  };
}

/** Stored PLANNED TEMPLATE session (§6.6) on Monday 2026-10-12, with one snapshot item. */
export function plannedSession(overrides = {}) {
  const weekStart = overrides.weekStart ?? "2026-10-12";
  const templateSlotId = overrides.templateSlotId ?? "slotaaaaaaa1";
  const localDate = overrides.localDate ?? weekStart;
  return {
    id: `${weekStart}_${templateSlotId}`,
    schemaVersion: 1,
    origin: "TEMPLATE",
    templateSlotId,
    weekStart,
    localDate,
    originalLocalDate: localDate,
    routineId: "rt-upper",
    routineName: "Upper body A",
    items: {
      occaaaaaaaa1: {
        occurrenceId: "occaaaaaaaa1", order: 0, exerciseId: "ex-bench", exerciseName: "Bench press",
        trackingType: "WEIGHT_AND_REPS", laterality: "BILATERAL", source: "PRESCRIBED",
        targetSets: 3, repMin: 8, repMax: 12, targetWeight: 60, restSeconds: 90, notes: ""
      }
    },
    status: "PLANNED",
    workoutSessionId: null,
    ...overrides
  };
}

/** Stored routine (§6.4) with two items; occurrence IDs match the engine format. */
export function routine(overrides = {}) {
  return {
    id: "rt-upper",
    schemaVersion: 1,
    name: "Upper body A",
    isArchived: false,
    items: [
      routineItem(),
      routineItem({ occurrenceId: "occbbbbbbbb2", exerciseId: "ex-squat", order: 1, targetWeight: null, restSeconds: null, notes: "" })
    ],
    createdAt: new Date(Date.UTC(2026, 9, 2, 12, 0, 0)),
    updatedAt: new Date(Date.UTC(2026, 9, 3, 12, 0, 0)),
    ...overrides
  };
}

export function routineItem(overrides = {}) {
  return {
    occurrenceId: "occaaaaaaaa1",
    exerciseId: "ex-bench",
    order: 0,
    targetSets: 3,
    repMin: 8,
    repMax: 12,
    targetWeight: 60,
    restSeconds: 90,
    notes: "Pause on chest",
    ...overrides
  };
}

export function exercise(overrides = {}) {
  return {
    id: "ex-bench",
    schemaVersion: 1,
    name: "Bench press",
    trackingType: "WEIGHT_AND_REPS",
    laterality: "BILATERAL",
    equipment: ["barbell", "bench"],
    notes: "",
    isArchived: false,
    createdAt: new Date(Date.UTC(2026, 9, 1, 12, 0, 0)),
    updatedAt: new Date(Date.UTC(2026, 9, 1, 12, 0, 0)),
    ...overrides
  };
}

/** Lets pending promise continuations run. */
export async function settle() {
  for (let i = 0; i < 10; i += 1) await new Promise(resolve => setImmediate(resolve));
}

export function click(node) {
  assert(node, "click target exists");
  node.dispatchEvent({ type: "click", defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } });
}

export function submit(form) {
  const event = { type: "submit", defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
  form.dispatchEvent(event);
  return event;
}

/** True when the node and every ancestor up to the module root lack `.hidden`. */
export function isShown(node) {
  for (let n = node; n && n.nodeType === 1; n = n.parentNode) {
    if (n.classList.contains("hidden")) return false;
    if (n.id === "fitness-planner") return true;
  }
  return true;
}

function assert(value, message) {
  if (!value) throw new Error(message);
}
