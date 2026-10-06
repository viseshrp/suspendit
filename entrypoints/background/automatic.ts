import {
	AUTOMATIC_ALARM, AUTOMATIC_ORIGINS, AUTOMATIC_SESSION_KEY, AUTOMATIC_SETTINGS_KEY,
	AUTOMATIC_TAB_PREFIX, automaticInteger, automaticTabId, automaticTabKey,
	emptyAutomaticStatus, parseAutomaticSession, parseAutomaticSettings, parseAutomaticTab,
	type AutomaticError, type AutomaticMinutes, type AutomaticReason, type AutomaticReply,
	type AutomaticSession, type AutomaticStatus, type AutomaticTab,
} from "../shared/automatic";
import { PROTECTED_SITES_KEY } from "../shared/protection";
import { suspendedPage } from "../shared/suspended";
import { hasPendingPageInspection, inspectPageSafety } from "./page-safety";
import { loadProtection, siteProtection } from "./protection";
import { suspendTabs, type AutomaticSuspendPolicy } from "./suspend";

export const ALARM_PERIOD_MINUTES = 1;
export const ALARM_PERIOD_MS = 60_000;
export const MAX_OBSERVATION_GAP_MS = 120_000;
export const MAX_AUTOMATIC_CANDIDATES = 32;
const SWEEP_DEADLINE_MS = 20_000;
// Bound the event journal even while an inventory request is stalled.
const MAX_PENDING_EVENTS = 10_000;

type CandidateToken = {
	generation: number; permission: number; epoch: number; revision: number;
	url: string; wall: number; monotonic: number; expectingDiscard: boolean;
};
let minutes: AutomaticMinutes = 0;
let status: AutomaticStatus = emptyAutomaticStatus();
let fault: AutomaticError | undefined;
let granted = false;
let scheduled = false;
let offRequested = false;
let generation = 0;
let permissionGeneration = 0;
let requestRevision = 0;
let storageRevision = 0;
let eventSequence = 0;
let epoch = 0;
let lastSweepAt = 0;
let cursor: number | null = null;
let resetRequired = false;
let initializing = false;
let initialized: Promise<void> | undefined;
let controls: Promise<void> = Promise.resolve();
let writes: Promise<void> = Promise.resolve();
let writeScheduled = false;
let metadataDirty = false;
let writingPreference: AutomaticMinutes | undefined;
let job: Promise<void> | undefined;
const records = new Map<number, AutomaticTab>();
const acknowledged = new Map<number, number>();
const inventory = new Map<number, chrome.tabs.Tab>();
const activeByWindow = new Map<number, number>();
const members = new Map<number, Set<number>>();
const highlighted = new Map<number, Set<number>>();
const eventRevisions = new Map<number, number>();
const windowRevisions = new Map<number, number>();
const unknownWindows = new Set<number>();
const removed = new Set<number>();
const dirty = new Set<number>();
const deleted = new Set<string>();
const tokens = new Map<number, CandidateToken>();

function snapshotStatus(): AutomaticStatus {
	return { ...status, minutes, reasons: { ...status.reasons } };
}
function reply(error?: AutomaticError): AutomaticReply {
	return error ? { ok: false, error, status: snapshotStatus() } : { ok: true, status: snapshotStatus() };
}
function cancelWork() { generation++; }
function timestamp(): number { return Date.now(); }
function sessionMetadata(heartbeat = lastSweepAt): AutomaticSession | undefined {
	if (!minutes || !automaticInteger(epoch) || !epoch || heartbeat < epoch) return;
	return { version: 1, minutes, epoch, lastSweepAt: heartbeat, cursor,
		activeByWindow: [...activeByWindow], status: snapshotStatus() };
}

function latchError(error: Exclude<AutomaticError, "invalid-request">) {
	cancelWork();
	fault = error;
	scheduled = false;
	status = { ...status, minutes, state: "error", reason: error };
	// A known saved interval can fail before observations exist. Persist its fault
	// with a fresh metadata epoch; no tab age becomes eligible from that marker.
	if (minutes && !epoch) { epoch = timestamp(); lastSweepAt = epoch; }
	// Failure reporting contains fixed codes only. Failed fault persistence cannot establish recovery.
	const failedGeneration = generation;
	const metadata = sessionMetadata();
	const clearing = chrome.alarms?.clear?.(AUTOMATIC_ALARM).catch(() => {});
	writes = writes.then(async () => {
		await clearing;
		if (generation === failedGeneration && fault === error && metadata && chrome.storage.session) {
			await chrome.storage.session.set({ [AUTOMATIC_SESSION_KEY]: metadata });
		}
	}).catch(() => {});
}

function markMetadata() { metadataDirty = true; scheduleObservationWrite(); }
function scheduleObservationWrite() {
	if (writeScheduled || initializing || !minutes || offRequested || fault) return;
	writeScheduled = true;
	queueMicrotask(() => {
		writeScheduled = false;
		void flushObservationWrites();
	});
}

function flushObservationWrites(heartbeat?: number): Promise<void> {
	const pending = writes.then(async () => {
		if (!minutes || offRequested || fault) return;
		const revision = generation;
		const payload: Record<string, unknown> = {};
		const saved = new Map<number, number>();
		for (const id of dirty) {
			const current = records.get(id);
			if (current) { payload[automaticTabKey(id)] = { ...current }; saved.set(id, current.revision); }
		}
		const removals = [...deleted];
		if (metadataDirty || heartbeat !== undefined) {
			const metadata = sessionMetadata(heartbeat);
			if (metadata) payload[AUTOMATIC_SESSION_KEY] = metadata;
		}
		metadataDirty = false;
		if (removals.length) await chrome.storage.session.remove(removals);
		if (Object.keys(payload).length) await chrome.storage.session.set(payload);
		if (revision !== generation) return;
		for (const [id, savedRevision] of saved) {
			if (records.get(id)?.revision === savedRevision) {
				acknowledged.set(id, savedRevision); dirty.delete(id);
			}
		}
		for (const key of removals) deleted.delete(key);
		if (heartbeat !== undefined) lastSweepAt = heartbeat;
	});
	writes = pending.catch(() => { latchError("storage"); });
	return writes;
}

function rememberEvent(id: number) {
	eventRevisions.set(id, ++eventSequence);
	if (eventRevisions.size + removed.size > MAX_PENDING_EVENTS) {
		// Unknown ordering cannot restore ages. The next complete inventory starts a new epoch.
		resetRequired = true; cancelWork(); eventRevisions.clear(); removed.clear();
	}
}
function invalidateTab(id: number, windowId?: number, active?: boolean) {
	if (!automaticInteger(id) || (!initializing && !minutes)) return;
	rememberEvent(id);
	const current = records.get(id);
	const window = windowId ?? current?.windowId;
	if (window === undefined || !automaticInteger(window)) return;
	const now = timestamp();
	const isActive = active ?? activeByWindow.get(window) === id;
	records.set(id, { version: 1, epoch, windowId: window,
		inactiveSince: isActive || !epoch || now < epoch ? null : now,
		revision: (current?.revision ?? 0) + 1 });
	dirty.add(id); acknowledged.delete(id); scheduleObservationWrite();
}
function removeTab(id: number) {
	rememberEvent(id); removed.add(id);
	const window = records.get(id)?.windowId ?? inventory.get(id)?.windowId;
	if (window !== undefined) {
		members.get(window)?.delete(id); highlighted.get(window)?.delete(id);
		if (activeByWindow.get(window) === id) activeByWindow.delete(window);
	}
	records.delete(id); inventory.delete(id); dirty.delete(id); acknowledged.delete(id);
	deleted.add(automaticTabKey(id)); markMetadata();
}
function resetEpoch(now: number) {
	cancelWork(); epoch = now; lastSweepAt = now; cursor = null; resetRequired = false;
	status = emptyAutomaticStatus(minutes);
	acknowledged.clear();
	for (const [id, record] of records) {
		records.set(id, { ...record, epoch, inactiveSince: null, revision: record.revision + 1 });
		dirty.add(id);
	}
	metadataDirty = true;
}

async function readPreference(): Promise<AutomaticMinutes> {
	try {
		const saved = await chrome.storage.local.get(AUTOMATIC_SETTINGS_KEY);
		const parsed = parseAutomaticSettings(saved[AUTOMATIC_SETTINGS_KEY]);
		if (!parsed) throw new Error();
		return parsed.minutes;
	} catch { throw "storage"; }
}
async function readGrants(): Promise<boolean> {
	try { return await chrome.permissions.contains({ origins: AUTOMATIC_ORIGINS }) === true; }
	catch { throw "page-access"; }
}
async function readSession(): Promise<Record<string, unknown>> {
	try { return await chrome.storage.session.get(null); }
	catch { throw "storage"; }
}
async function clearSession() {
	await writes;
	const saved = await readSession();
	const keys = Object.keys(saved).filter((key) => key === AUTOMATIC_SESSION_KEY || key.startsWith(AUTOMATIC_TAB_PREFIX));
	try { if (keys.length) await chrome.storage.session.remove(keys); }
	catch { throw "storage"; }
	records.clear(); acknowledged.clear(); inventory.clear(); activeByWindow.clear(); members.clear();
	highlighted.clear(); dirty.clear(); deleted.clear(); removed.clear(); eventRevisions.clear();
	windowRevisions.clear(); unknownWindows.clear(); metadataDirty = false; epoch = 0; lastSweepAt = 0; cursor = null;
}

async function reconcileAlarm() {
	try {
		if (!minutes || offRequested || !granted || fault) { scheduled = false; await chrome.alarms.clear(AUTOMATIC_ALARM); return; }
		const before = generation;
		const alarm = await chrome.alarms.get(AUTOMATIC_ALARM);
		if (before !== generation) { scheduled = false; return; }
		// Chrome 120 has no alarm persistence option. Recheck on every worker initialization.
		// https://developer.chrome.com/docs/extensions/reference/api/alarms#persistence
		if (!alarm || alarm.periodInMinutes !== ALARM_PERIOD_MINUTES) {
			await chrome.alarms.create(AUTOMATIC_ALARM, { delayInMinutes: ALARM_PERIOD_MINUTES, periodInMinutes: ALARM_PERIOD_MINUTES });
			if (before !== generation) { scheduled = false; await chrome.alarms.clear(AUTOMATIC_ALARM); return; }
		}
		scheduled = true;
	} catch { throw "alarm"; }
}

async function reconcileAutomatic(saved?: Record<string, unknown>, previousActive?: Map<number, number>) {
	const started = eventSequence;
	const before = epoch;
	const requested = requestRevision;
	const permission = permissionGeneration;
	const queryWall = timestamp();
	const queryMonotonic = performance.now();
	const tabs = await chrome.tabs.query({ windowType: "normal" });
	if (before !== epoch || requested !== requestRevision || permission !== permissionGeneration) return false;
	const now = timestamp();
	// A sleeping machine or stalled inventory must not turn an old age into a fresh heartbeat.
	if (resetRequired || now < queryWall || now < lastSweepAt || now - lastSweepAt > MAX_OBSERVATION_GAP_MS ||
		Math.abs(now - queryWall - (performance.now() - queryMonotonic)) > ALARM_PERIOD_MS) resetEpoch(now);
	const previous = previousActive ?? new Map(activeByWindow);
	const nextActive = new Map<number, number>();
	for (const tab of tabs) if (automaticInteger(tab.id) && tab.active && !removed.has(tab.id)) nextActive.set(tab.windowId, tab.id);
	for (const [window, revision] of windowRevisions) if (revision > started) {
		const active = activeByWindow.get(window);
		if (active === undefined) nextActive.delete(window); else nextActive.set(window, active);
	}
	activeByWindow.clear();
	for (const [window, id] of nextActive) activeByWindow.set(window, id);
	const present = new Set<number>();
	members.clear(); highlighted.clear();
	for (const queried of tabs) {
		const id = queried.id;
		if (!automaticInteger(id) || removed.has(id)) continue;
		const changed = (eventRevisions.get(id) ?? 0) > started;
		const tab = changed ? inventory.get(id) ?? queried : queried;
		present.add(id); inventory.set(id, tab);
		const windowMembers = members.get(tab.windowId) ?? new Set<number>();
		windowMembers.add(id); members.set(tab.windowId, windowMembers);
		if (tab.highlighted) {
			const selected = highlighted.get(tab.windowId) ?? new Set<number>();
			selected.add(id); highlighted.set(tab.windowId, selected);
		}
		const persisted = saved ? parseAutomaticTab(saved[automaticTabKey(id)], epoch, now) : undefined;
		const current = records.get(id) ?? persisted;
		const active = nextActive.get(tab.windowId) === id || tab.active;
		const activeChanged = previous.get(tab.windowId) !== nextActive.get(tab.windowId) &&
			(previous.get(tab.windowId) === id || nextActive.get(tab.windowId) === id);
		const valid = current?.epoch === epoch && current.windowId === tab.windowId &&
			(current.inactiveSince === null || (current.inactiveSince >= epoch && current.inactiveSince <= now));
		if (valid && !activeChanged && !unknownWindows.has(tab.windowId) && !changed &&
			(active ? current.inactiveSince === null : current.inactiveSince !== null)) {
			records.set(id, current);
			if (persisted && !dirty.has(id)) acknowledged.set(id, current.revision);
		} else if (!changed || !valid) {
			records.set(id, { version: 1, epoch, windowId: tab.windowId, inactiveSince: active ? null : now,
				revision: (current?.revision ?? 0) + 1 });
			dirty.add(id); acknowledged.delete(id);
		}
	}
	// Events arriving during the query can introduce tabs absent from its snapshot; keep their fresh records.
	for (const [id, record] of records) if (!present.has(id) && (eventRevisions.get(id) ?? 0) <= started) {
		records.delete(id); inventory.delete(id); acknowledged.delete(id); dirty.delete(id);
		deleted.add(automaticTabKey(id));
		members.get(record.windowId)?.delete(id);
	}
	if (saved) for (const key of Object.keys(saved)) if (key.startsWith(AUTOMATIC_TAB_PREFIX)) {
		const id = automaticTabId(key);
		if (id === undefined || !records.has(id)) deleted.add(key);
	}
	for (const [id, revision] of eventRevisions) if (revision <= started) eventRevisions.delete(id);
	for (const [window, revision] of windowRevisions) if (revision <= started) windowRevisions.delete(window);
	for (const id of removed) if (!present.has(id)) removed.delete(id);
	unknownWindows.clear(); metadataDirty = true;
	await flushObservationWrites(now);
	return !fault && requested === requestRevision && permission === permissionGeneration && lastSweepAt === now;
}

function fixedError(error: unknown): Exclude<AutomaticError, "invalid-request"> {
	return error === "storage" || error === "alarm" || error === "page-access" || error === "inspection-unavailable"
		? error : "browser-error";
}
async function hydrateAutomatic(force = false) {
	initializing = true;
	const requested = requestRevision;
	const permission = permissionGeneration;
	const local = storageRevision;
	try {
		await writes;
		const savedMinutes = await readPreference();
		if (requested !== requestRevision || permission !== permissionGeneration || local !== storageRevision) return;
		minutes = savedMinutes;
		const [saved, access] = await Promise.all([readSession(), readGrants()]);
		if (requested !== requestRevision || permission !== permissionGeneration || local !== storageRevision) return;
		granted = access;
		if (!minutes) {
			status = emptyAutomaticStatus(); await reconcileAlarm(); await clearSession(); return;
		}
		if (offRequested || fault) { await reconcileAlarm(); return; }
		const now = timestamp();
		const session = parseAutomaticSession(saved[AUTOMATIC_SESSION_KEY], now);
		// A worker restart is not an explicit retry. Retain a saved fault, including
		// an Off write that failed while the nonzero local preference remained saved.
		if (!force && session?.minutes === minutes && session.status.state === "error") {
			epoch = session.epoch; lastSweepAt = session.lastSweepAt; cursor = session.cursor;
			status = { ...session.status };
			latchError(fixedError(session.status.reason));
			await writes;
			return;
		}
		const restore = !force && !resetRequired && session?.minutes === minutes &&
			session.status.state !== "error" && session.status.state !== "paused" &&
			now - session.lastSweepAt <= MAX_OBSERVATION_GAP_MS;
		if (restore && session) {
			epoch = session.epoch; lastSweepAt = session.lastSweepAt; cursor = session.cursor;
			status = { ...session.status, state: session.status.state === "running" ? "enabled" : session.status.state };
		} else resetEpoch(now);
		if (!access) {
			cancelWork(); status = { ...status, minutes, state: "paused", reason: "page-access" };
			await reconcileAlarm(); await clearSession(); return;
		}
		if (!(await reconcileAutomatic(restore ? saved : undefined, restore && session ? new Map(session.activeByWindow) : undefined))) return;
		await reconcileAlarm();
	} catch (error) { latchError(fixedError(error)); }
	finally { initializing = false; scheduleObservationWrite(); }
}
function ensureHydrated() {
	initialized ??= hydrateAutomatic();
	return initialized;
}
function enqueueControl(operation: () => Promise<void>): Promise<void> {
	const next = controls.then(operation);
	controls = next.catch((error) => { latchError(fixedError(error)); });
	return controls;
}
function recoverFromEvent(reset: boolean) {
	cancelWork();
	if (reset) resetRequired = true;
	void enqueueControl(async () => { await ensureHydrated(); if (!fault) await hydrateAutomatic(reset); });
}

export async function getAutomaticStatus(): Promise<AutomaticReply> {
	await ensureHydrated(); await controls;
	return reply(fault);
}
export function changeAutomatic(next: AutomaticMinutes): Promise<AutomaticReply> {
	const requested = ++requestRevision;
	cancelWork();
	if (!next) { offRequested = true; status = { ...status, state: "waiting", reason: "cancelled" }; }
	return enqueueControl(async () => {
		await ensureHydrated();
		if (requested !== requestRevision) return;
		fault = undefined;
		if (next) {
			granted = await readGrants();
			if (!granted) { status = { ...status, state: minutes ? "paused" : "off", reason: "page-access" }; await reconcileAlarm(); return; }
			if (next === minutes && !offRequested && !resetRequired && epoch && status.state !== "error" && status.state !== "paused") {
				await reconcileAlarm();
				if (!scheduled) throw "alarm";
				if (status.state === "running") status = { ...status, state: "enabled" };
				return;
			}
		}
		writingPreference = next;
		try { await chrome.storage.local.set({ [AUTOMATIC_SETTINGS_KEY]: { version: 1, minutes: next } }); }
		catch { throw "storage"; }
		finally { writingPreference = undefined; }
		minutes = next;
		if (requested !== requestRevision) return;
		if (!next) { status = emptyAutomaticStatus(); await reconcileAlarm(); await clearSession(); return; }
		offRequested = false;
		await hydrateAutomatic(true);
		if (requested === requestRevision && !fault && !scheduled) throw "alarm";
	}).then(() => requested !== requestRevision ? reply("invalid-request") : reply(fault ?? (next && !granted ? "page-access" : undefined)));
}
export function retryAutomatic(): Promise<AutomaticReply> {
	const requested = ++requestRevision;
	cancelWork();
	return enqueueControl(async () => {
		await ensureHydrated();
		if (requested !== requestRevision) return;
		fault = undefined; offRequested = false;
		await hydrateAutomatic(true);
	}).then(() => requested !== requestRevision ? reply("invalid-request") : reply(fault ?? (minutes && !granted ? "page-access" : undefined)));
}

function metadataReason(tab: chrome.tabs.Tab, afterDiscard = false): AutomaticReason | null {
	if (!automaticInteger(tab.id)) return "browser-error";
	if (unknownWindows.has(tab.windowId)) return "recent-activity";
	if (tab.active !== false || activeByWindow.get(tab.windowId) === tab.id) return "active";
	if (tab.pinned !== false) return "pinned";
	if (tab.highlighted !== false) return "selected";
	if (tab.audible !== false) return "audio";
	if (!tab.mutedInfo || tab.mutedInfo.reason === "capture") return "capture";
	if (tab.pendingUrl || (!afterDiscard && tab.status !== "complete")) return "loading";
	if (suspendedPage(tab.url) || (!afterDiscard && tab.discarded !== false)) return "already-suspended";
	if (!tab.url) return "unsupported-page";
	try { if (!["http:", "https:"].includes(new URL(tab.url).protocol)) return "unsupported-page"; }
	catch { return "unsupported-page"; }
	if (tab.autoDiscardable !== true) return "not-auto-discardable";
	const protection = siteProtection(tab);
	if (protection !== "allowed") return protection === "protected" ? "protected-site" : "protection-unavailable";
	return null;
}
function automaticEligibility(tab: chrome.tabs.Tab): AutomaticReason | null {
	if (!minutes || offRequested || fault || resetRequired) return "cancelled";
	if (!granted) return "page-access";
	const reason = metadataReason(tab);
	if (reason) return reason;
	if (tab.id === undefined) return "browser-error";
	const record = records.get(tab.id);
	const now = timestamp();
	if (now < lastSweepAt || now - lastSweepAt > MAX_OBSERVATION_GAP_MS) {
		resetRequired = true; cancelWork(); return "recent-activity";
	}
	if (!record || record.epoch !== epoch || record.windowId !== tab.windowId ||
		record.inactiveSince === null || record.inactiveSince < epoch || record.inactiveSince > now ||
		dirty.has(tab.id) || acknowledged.get(tab.id) !== record.revision ||
		now - record.inactiveSince < minutes * ALARM_PERIOD_MS) return "recent-activity";
	return null;
}
function validToken(tab: chrome.tabs.Tab, token: CandidateToken, afterDiscard: boolean): AutomaticReason | null {
	const now = timestamp();
	const elapsed = now - token.wall;
	const monotonic = performance.now() - token.monotonic;
	if (elapsed < 0 || monotonic < 0 || Math.abs(elapsed - monotonic) > ALARM_PERIOD_MS ||
		now < lastSweepAt || now - lastSweepAt > MAX_OBSERVATION_GAP_MS) {
		resetRequired = true; cancelWork();
		return "recent-activity";
	}
	if (elapsed > SWEEP_DEADLINE_MS) return "busy";
	if (token.generation !== generation || token.permission !== permissionGeneration || token.epoch !== epoch ||
		!minutes || offRequested || fault) return "cancelled";
	if (!granted) return "page-access";
	if (tab.id === undefined) return "browser-error";
	const record = records.get(tab.id);
	if (!record || record.revision !== token.revision || dirty.has(tab.id) ||
		acknowledged.get(tab.id) !== token.revision || tab.url !== token.url) return "stale-document";
	if (afterDiscard) return metadataReason(tab, true) ?? (tab.discarded === true ? null : "stale-document");
	return automaticEligibility(tab);
}
function countReason(result: AutomaticStatus, reason: AutomaticReason | null) {
	if (reason) result.reasons[reason] = (result.reasons[reason] ?? 0) + 1;
}
function observedWork(reason: AutomaticReason | null) {
	return reason === "editable-page" || reason === "media" || reason === "capture" || reason === "interaction";
}

function automaticPolicy(candidates: chrome.tabs.Tab[], result: AutomaticStatus, sweepGeneration: number, wall: number, monotonic: number, finishCandidate: (id: number, deferred: boolean) => void): AutomaticSuspendPolicy {
	return {
		candidates,
		async prepare(tab) {
			if (sweepGeneration !== generation) return "cancelled";
			if (timestamp() - wall > SWEEP_DEADLINE_MS || hasPendingPageInspection()) return "busy";
			const reason = automaticEligibility(tab);
			if (reason) return reason;
			const id = tab.id;
			if (id === undefined || !tab.url) return "browser-error";
			const record = records.get(id);
			if (!record) return "recent-activity";
			const token: CandidateToken = { generation, permission: permissionGeneration, epoch,
				revision: record.revision, url: tab.url, wall, monotonic, expectingDiscard: false };
			tokens.set(id, token);
			const first = await inspectPageSafety(id);
			if (!first.safe || !first.documentId) {
				if (observedWork(first.reason)) invalidateTab(id, tab.windowId, false);
				return first.reason ?? "inspection-unavailable";
			}
			const current = await chrome.tabs.get(id);
			const currentReason = validToken(current, token, false);
			if (currentReason) return currentReason;
			const access = await readGrants().catch(() => false);
			if (!access) { granted = false; recoverFromEvent(true); return "page-access"; }
			const beforeSecond = validToken(current, token, false);
			if (beforeSecond) return beforeSecond;
			const second = await inspectPageSafety(id, first.documentId);
			if (!second.safe || second.documentId !== first.documentId) {
				if (observedWork(second.reason)) invalidateTab(id, tab.windowId, false);
				return second.reason ?? "stale-document";
			}
			return null;
		},
		canDiscard(tab) {
			const token = tab.id === undefined ? undefined : tokens.get(tab.id);
			if (!token) return "cancelled";
			const reason = validToken(tab, token, false);
			if (!reason) token.expectingDiscard = true;
			return reason;
		},
		async afterDiscard(original, discarded) {
			if (discarded.id !== original.id) return "stale-document";
			if (!await readGrants().catch(() => false)) { granted = false; recoverFromEvent(true); return "page-access"; }
			return null;
		},
		canNavigate(original, current) {
			const token = original.id === undefined ? undefined : tokens.get(original.id);
			if (!token || current.id !== original.id) return "stale-document";
			return validToken(current, token, true);
		},
		recordOutcome(original, outcome, reason) {
			if (original.id !== undefined) {
				tokens.delete(original.id);
				finishCandidate(original.id, reason === "busy" && outcome === "skipped");
			}
			if (reason === "busy" && outcome === "skipped") {
				result.deferred++;
			}
			else result[outcome]++;
			countReason(result, reason);
			if (original.id !== undefined && outcome !== "skipped" && outcome !== "failed") {
				invalidateTab(original.id, original.windowId);
			}
		},
	};
}

async function performSweep() {
	await ensureHydrated(); await controls;
	if (!minutes || offRequested || fault || !granted) return;
	// Preparation yields before candidates exist. A cancelled job must never adopt
	// a newer setting's generation while that setting is still being saved.
	const sweepGeneration = generation;
	const now = timestamp();
	const refresh = resetRequired || !lastSweepAt || now < lastSweepAt ||
		now - lastSweepAt > MAX_OBSERVATION_GAP_MS || [...records.values()].some((record) =>
			record.epoch !== epoch || (record.inactiveSince !== null && (record.inactiveSince < epoch || record.inactiveSince > now)));
	if (refresh) resetEpoch(now);
	const inventoryEpoch = epoch;
	if (!(await reconcileAutomatic())) return;
	if (sweepGeneration !== generation) return;
	await reconcileAlarm();
	if (sweepGeneration !== generation || refresh || epoch !== inventoryEpoch || !minutes || fault || offRequested || !granted) return;
	const accessGeneration = permissionGeneration;
	const access = await readGrants();
	if (sweepGeneration !== generation || accessGeneration !== permissionGeneration) return;
	if (!access) { granted = false; recoverFromEvent(true); return; }
	try { await loadProtection(); }
	catch {
		if (sweepGeneration !== generation) return;
		status = { ...emptyAutomaticStatus(minutes), state: "enabled", reason: "protection-unavailable", lastRunAt: timestamp() };
		markMetadata(); await flushObservationWrites(); return;
	}
	if (sweepGeneration !== generation) return;
	const result = { ...emptyAutomaticStatus(minutes), state: "running" as const, lastRunAt: timestamp() };
	status = result; markMetadata(); await flushObservationWrites();
	if (sweepGeneration !== generation || fault || offRequested || !minutes) return;
	const tabs = [...inventory.values()];
	const indices = new Map(tabs.map((tab, index) => [tab.id, index]));
	const previous = cursor === null ? undefined : indices.get(cursor);
	const start = previous === undefined ? 0 : (previous + 1) % tabs.length;
	const candidates: chrome.tabs.Tab[] = [];
	let selectionCursor = cursor;
	let visited = 0;
	for (; visited < tabs.length; visited++) {
		const tab = tabs[(start + visited) % tabs.length];
		if (tab.id !== undefined) selectionCursor = tab.id;
		const reason = automaticEligibility(tab);
		if (reason) { result.skipped++; countReason(result, reason); }
		else candidates.push(tab);
		if (candidates.length === MAX_AUTOMATIC_CANDIDATES) { visited++; break; }
	}
	// Count untouched candidates without moving the fairness cursor past them.
	for (let index = visited; index < tabs.length; index++) {
		const tab = tabs[(start + index) % tabs.length];
		const reason = automaticEligibility(tab);
		if (reason) { result.skipped++; countReason(result, reason); }
		else result.deferred++;
	}
	if (sweepGeneration !== generation) return;
	const completed = new Set<number>();
	let completedPrefix = 0;
	const finishCandidate = (id: number, deferred: boolean) => {
		if (!deferred) completed.add(id);
		while (completedPrefix < candidates.length) {
			const next = candidates[completedPrefix].id;
			if (next === undefined || !completed.has(next)) break;
			completedPrefix++;
			if (epoch === inventoryEpoch) cursor = next;
		}
		// A persisted cursor must never jump over a timed-out, unlaunched candidate.
		if (epoch === inventoryEpoch && completedPrefix === candidates.length) cursor = selectionCursor;
		markMetadata();
	};
	if (!candidates.length) { cursor = selectionCursor; markMetadata(); }
	const wall = timestamp();
	await suspendTabs({ type: "suspend", scope: "all" }, automaticPolicy(candidates, result, sweepGeneration, wall, performance.now(), finishCandidate));
	if (sweepGeneration === generation && !fault && !offRequested && minutes) {
		status = { ...result, state: "enabled" }; markMetadata(); await flushObservationWrites();
	} else {
		// Off/recovery can change the preference while Chrome finishes a dispatched call.
		// Keep that preference, but retain truthful partial outcomes from the finished batch.
		if (resetRequired && !fault && !offRequested && minutes) await hydrateAutomatic(true);
		status = { ...status, lastRunAt: result.lastRunAt <= timestamp() ? result.lastRunAt : null, suspended: result.suspended,
			discardedOnly: result.discardedOnly, skipped: result.skipped, failed: result.failed,
			deferred: result.deferred, reasons: { ...result.reasons } };
		if (status.state === "running") status = { ...status, state: "enabled" };
		markMetadata(); await flushObservationWrites();
		if (fault) { latchError(fixedError(fault)); await writes; }
	}
}
export function runAutomaticSweep(): Promise<void> {
	job ??= performSweep().catch((error) => { latchError(fixedError(error)); }).finally(() => { job = undefined; });
	return job;
}

function cacheTab(tab: chrome.tabs.Tab) {
	if (tab.id === undefined) return;
	const oldWindow = inventory.get(tab.id)?.windowId;
	if (oldWindow !== undefined && oldWindow !== tab.windowId) members.get(oldWindow)?.delete(tab.id);
	inventory.set(tab.id, tab);
	const windowMembers = members.get(tab.windowId) ?? new Set<number>();
	windowMembers.add(tab.id); members.set(tab.windowId, windowMembers);
}
function observeTab(tab: chrome.tabs.Tab) {
	if (tab.id === undefined) return;
	cacheTab(tab);
	invalidateTab(tab.id, tab.windowId, tab.active);
}
function localChanged(changes: { [key: string]: chrome.storage.StorageChange }) {
	if (PROTECTED_SITES_KEY in changes) cancelWork();
	if (!(AUTOMATIC_SETTINGS_KEY in changes)) return;
	const changed = parseAutomaticSettings(changes[AUTOMATIC_SETTINGS_KEY].newValue);
	// Matching writes are already authoritative. Event payloads never install a preference.
	if (changed && (changed.minutes === writingPreference || changed.minutes === minutes)) return;
	storageRevision++; recoverFromEvent(true);
}

export function watchAutomatic() {
	// Register synchronously; hydration must not delay any browser or manual listener.
	// https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/events
	const required = [chrome.alarms?.get, chrome.alarms?.create, chrome.alarms?.clear,
		chrome.storage.session?.get, chrome.storage.session?.set, chrome.storage.session?.remove,
		chrome.permissions?.contains, chrome.scripting?.executeScript,
		chrome.alarms?.onAlarm?.addListener, chrome.permissions?.onAdded?.addListener,
		chrome.permissions?.onRemoved?.addListener, chrome.tabs.onHighlighted?.addListener,
		chrome.tabs.onActivated?.addListener, chrome.tabs.onUpdated?.addListener,
		chrome.tabs.onCreated?.addListener, chrome.tabs.onRemoved?.addListener,
		chrome.tabs.onReplaced?.addListener, chrome.tabs.onAttached?.addListener,
		chrome.tabs.onDetached?.addListener, chrome.tabs.onMoved?.addListener,
		chrome.windows.onRemoved?.addListener];
	if (required.some((method) => typeof method !== "function")) {
		fault = "inspection-unavailable"; status = { ...status, state: "error", reason: fault };
		initialized = Promise.resolve(); return;
	}
	chrome.alarms.onAlarm.addListener((alarm) => { if (alarm.name === AUTOMATIC_ALARM) void runAutomaticSweep(); });
	chrome.storage.local.onChanged.addListener(localChanged);
	const accessChanged = () => { permissionGeneration++; granted = false; recoverFromEvent(true); };
	chrome.permissions.onAdded.addListener(accessChanged);
	chrome.permissions.onRemoved.addListener(accessChanged);
	const restarted = () => { resetRequired = true; recoverFromEvent(true); };
	chrome.runtime.onStartup.addListener(restarted);
	chrome.runtime.onInstalled.addListener(restarted);
	chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
		if (!minutes && !initializing) return;
		const previous = activeByWindow.get(windowId);
		activeByWindow.set(windowId, tabId);
		if (previous !== undefined) invalidateTab(previous, windowId, false);
		else unknownWindows.add(windowId);
		invalidateTab(tabId, windowId, true);
		windowRevisions.set(windowId, eventSequence); markMetadata();
	});
	chrome.tabs.onUpdated.addListener((id, change, tab) => {
		if (!minutes && !initializing) return;
		cacheTab(tab);
		const token = tokens.get(id);
		const expected = token?.expectingDiscard && change.discarded === true && tab.discarded &&
			tab.url === token.url && !tab.pendingUrl &&
			Object.keys(change).every((key) => key === "discarded" || (key === "status" && change.status === "unloaded"));
		if (expected) return;
		if (tab.pendingUrl || ["status", "url", "pinned", "audible", "mutedInfo", "autoDiscardable", "discarded"].some((key) => key in change)) {
			invalidateTab(id, tab.windowId, tab.active);
		}
	});
	chrome.tabs.onHighlighted.addListener(({ windowId, tabIds }) => {
		if (!minutes && !initializing) return;
		const next = new Set(tabIds);
		for (const id of highlighted.get(windowId) ?? []) if (!next.has(id)) invalidateTab(id, windowId);
		for (const id of next) invalidateTab(id, windowId);
		highlighted.set(windowId, next); windowRevisions.set(windowId, eventSequence);
	});
	chrome.tabs.onCreated.addListener((tab) => {
		if (!minutes && !initializing) return;
		if (tab.id !== undefined) removed.delete(tab.id);
		observeTab(tab);
	});
	chrome.tabs.onRemoved.addListener((id) => { if (minutes || initializing) removeTab(id); });
	chrome.tabs.onReplaced.addListener((added, old) => {
		if (!minutes && !initializing) return;
		removeTab(old); invalidateTab(added);
	});
	chrome.tabs.onAttached.addListener((id, info) => {
		if (!minutes && !initializing) return;
		const tab = inventory.get(id);
		if (tab) cacheTab({ ...tab, windowId: info.newWindowId });
		unknownWindows.add(info.newWindowId); invalidateTab(id, info.newWindowId);
	});
	chrome.tabs.onDetached.addListener((id, info) => {
		if (!minutes && !initializing) return;
		unknownWindows.add(info.oldWindowId); invalidateTab(id);
	});
	chrome.tabs.onMoved.addListener((id, info) => { invalidateTab(id, info.windowId); });
	chrome.windows.onRemoved.addListener((windowId) => {
		if (!minutes && !initializing) return;
		for (const id of members.get(windowId) ?? []) removeTab(id);
		activeByWindow.delete(windowId); members.delete(windowId); highlighted.delete(windowId); markMetadata();
	});
	void ensureHydrated();
}
