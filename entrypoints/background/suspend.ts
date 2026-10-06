import type { AutomaticReason } from "../shared/automatic";
import { suspendedPage, suspendedUrl } from "../shared/suspended";
import { awakeNeighbor, skipReason, type SuspendRequest, type SuspendResult } from "../shared/tabs";
import { getErrorMessage, runWithConcurrency, SUSPEND_CONCURRENCY } from "../shared/utils";
import { loadProtection, siteProtection, PROTECTION_UNAVAILABLE, PROTECTION_CHANGED } from "./protection";

export type AutomaticOutcome = "suspended" | "skipped" | "failed" | "discardedOnly";
/** Worker-owned policy; runtime messages cannot supply inspection results or bypass checks. */
export type AutomaticSuspendPolicy = {
	candidates: chrome.tabs.Tab[];
	prepare: (tab: chrome.tabs.Tab) => Promise<AutomaticReason | null>;
	canDiscard: (tab: chrome.tabs.Tab) => AutomaticReason | null;
	afterDiscard: (original: chrome.tabs.Tab, discarded: chrome.tabs.Tab) => Promise<AutomaticReason | null>;
	canNavigate: (original: chrome.tabs.Tab, current: chrome.tabs.Tab) => AutomaticReason | null;
	recordOutcome: (original: chrome.tabs.Tab, outcome: AutomaticOutcome, reason: AutomaticReason | null) => void;
};

let requests: Promise<unknown> = Promise.resolve();
const claimedTabs = new Set<number>();
type PlaceholderRequest = { promise: Promise<void>; resolve: () => void; reject: (error: unknown) => void };
const pendingPlaceholders = new Map<number, PlaceholderRequest>();
let placeholderScheduled = false;

function enqueue<T>(operation: () => Promise<T>): Promise<T> {
	const running = requests.then(operation);
	// Failure is returned to this caller; the next request still gets a usable queue.
	requests = running.catch(() => {});
	return running;
}

export function suspendTabs(request: SuspendRequest, policy?: AutomaticSuspendPolicy): Promise<SuspendResult> {
	return enqueue(() => suspendRequest(request, policy));
}

async function suspendRequest(request: SuspendRequest, policy?: AutomaticSuspendPolicy): Promise<SuspendResult> {
	const result: SuspendResult = { suspended: 0, skipped: 0, failed: 0, errors: [] };
	const bulk = policy !== undefined || request.scope !== "tab";
	let outcomeFailed = false;
	try {
		// Bulk actions start only from a readable list; individual actions never wait for it.
		if (bulk) await loadProtection();
		const tabs = policy ? policy.candidates : request.scope === "tab"
			? [await chrome.tabs.get(request.id)]
			: await chrome.tabs.query({
				windowType: "normal",
				...(request.scope === "window" || request.scope === "selected" ? { windowId: request.id } : {}),
				...(request.scope === "group" ? { groupId: request.id } : {}),
				...(request.scope === "selected" ? { highlighted: true } : {}),
			});
		await runWithConcurrency(tabs, SUSPEND_CONCURRENCY, async (original) => {
			let outcome: AutomaticOutcome = "failed";
			let reason: AutomaticReason | null = "browser-error";
			let nativeDiscarded = false;
			const ownedIds: number[] = [];
			try {
				if (original.id !== undefined) {
					if (claimedTabs.has(original.id)) { outcome = "skipped"; reason = "busy"; return; }
					claimedTabs.add(original.id);
					ownedIds.push(original.id);
				}
				// Re-read immediately before each action: tabs can move, close, or start audio.
				let tab = original.id === undefined ? original : await chrome.tabs.get(original.id);
				if (policy) {
					// Preparation owns both probes and their intermediate metadata/access reads.
					reason = await policy.prepare(tab);
					if (reason) { outcome = "skipped"; return; }
					if (tab.id === undefined) { outcome = "skipped"; reason = "browser-error"; return; }
					tab = await chrome.tabs.get(tab.id);
					reason = policy.canDiscard(tab);
					if (reason) { outcome = "skipped"; return; }
				}
				if (skipReason(tab, bulk) ||
					((request.scope === "window" || request.scope === "selected") && tab.windowId !== request.id) ||
					(request.scope === "group" && tab.groupId !== request.id) ||
					(request.scope === "selected" && !tab.highlighted)) {
					outcome = "skipped";
					reason = "stale-document";
					return;
				}
				if (tab.id === undefined) { outcome = "skipped"; reason = "browser-error"; return; }
				if (!bulk && tab.active) {
					const neighbor = awakeNeighbor(tab, await chrome.tabs.query({ windowId: tab.windowId }));
					if (neighbor?.id === undefined) {
						throw new Error("Keep another tab awake in this window, then try again.");
					}
					await chrome.tabs.update(neighbor.id, { active: true });
				}
				// No await may separate this protection check from the discard call.
				if (bulk) {
					const protection = siteProtection(tab);
					if (protection === "protected") { outcome = "skipped"; reason = "protected-site"; return; }
					if (protection === "unavailable") {
						reason = "protection-unavailable";
						throw new Error(PROTECTION_UNAVAILABLE);
					}
				}
				// Discard first so the old document cannot survive in the back/forward cache.
				// https://developer.chrome.com/docs/extensions/reference/api/tabs#method-discard
				const discarded = tab.discarded ? tab : await chrome.tabs.discard(tab.id);
				if (!discarded?.discarded) throw new Error("Chrome could not suspend this tab.");
				nativeDiscarded = true;
				if (policy) {
					reason = await policy.afterDiscard(tab, discarded);
					if (reason) { outcome = "discardedOnly"; return; }
				}
				if (discarded.id === undefined) throw new Error("Chrome could not suspend this tab.");
				if (discarded.id !== original.id) {
					if (claimedTabs.has(discarded.id)) throw new Error("The tab changed while suspending. Try again.");
					claimedTabs.add(discarded.id);
					ownedIds.push(discarded.id);
				}
				if (!bulk) result.tabId = discarded.id;
				const current = await chrome.tabs.get(discarded.id);
				const savedUrl = suspendedUrl(tab);
				if (policy) {
					reason = policy.canNavigate(tab, current);
					if (reason) { outcome = "discardedOnly"; return; }
				}
				// Selection membership was confirmed before discard; only window moves invalidate it here.
				if (current.id === undefined || current.active || current.pendingUrl || current.url !== tab.url || !current.discarded ||
					skipReason(current, bulk) ||
					((request.scope === "window" || request.scope === "selected") && current.windowId !== request.id) ||
					(request.scope === "group" && current.groupId !== request.id)) {
					throw new Error("The tab changed while suspending. Try again.");
				}
				// Chrome cannot undo the discard; keep its original address if protection changed.
				// No await may separate this check from the placeholder navigation call.
				if (bulk) {
					const protection = siteProtection(current);
					if (protection !== "allowed") {
						reason = protection === "protected" ? "protected-site" : "protection-unavailable";
						throw new Error(PROTECTION_CHANGED);
					}
				}
				const updated = await chrome.tabs.update(current.id, { url: savedUrl });
				if ((updated?.pendingUrl ?? updated?.url) !== savedUrl) throw new Error("Chrome could not save the suspended page.");
				outcome = "suspended";
				reason = null;
			} catch (error) {
				outcome = nativeDiscarded ? "discardedOnly" : "failed";
				reason ??= "browser-error";
				if (!policy) result.errors.push(getErrorMessage(error));
			} finally {
				for (const id of ownedIds) claimedTabs.delete(id);
				result[outcome === "discardedOnly" ? "failed" : outcome]++;
				if (policy) {
					if (outcome === "failed" || outcome === "discardedOnly") result.errors.push(reason ?? "browser-error");
					// Even a failed status callback must wait for the other workers before releasing the queue.
					try { policy.recordOutcome(original, outcome, reason); }
					catch { outcomeFailed = true; }
				}
			}
		});
	} catch (error) {
		if (policy) {
			// The only awaited setup before candidate workers is authoritative protection loading.
			for (const tab of policy.candidates) policy.recordOutcome(tab, "failed", "protection-unavailable");
			result.failed += policy.candidates.length;
			result.errors.push("protection-unavailable");
		} else {
			result.failed++;
			result.errors.push(getErrorMessage(error));
		}
	}
	if (outcomeFailed) throw new Error("browser-error");
	return result;
}

/** Coalesce completed placeholders and share the same four-operation request queue. */
export function discardPlaceholder(id: number): Promise<void> {
	const pending = pendingPlaceholders.get(id);
	if (pending) return pending.promise;
	let resolve = () => {};
	let reject = (_error: unknown) => {};
	const promise = new Promise<void>((accept, decline) => { resolve = accept; reject = decline; });
	pendingPlaceholders.set(id, { promise, resolve, reject });
	schedulePlaceholders();
	return promise;
}

function schedulePlaceholders() {
	if (placeholderScheduled) return;
	placeholderScheduled = true;
	void enqueue(async () => {
		const ids: number[] = [];
		for (const id of pendingPlaceholders.keys()) {
			ids.push(id);
			if (ids.length === SUSPEND_CONCURRENCY) break;
		}
		await runWithConcurrency(ids, SUSPEND_CONCURRENCY, async (id) => {
			const pending = pendingPlaceholders.get(id);
			if (!pending) return;
			let claimed = false;
			try {
				if (!claimedTabs.has(id)) {
					claimedTabs.add(id);
					claimed = true;
					const tab = await chrome.tabs.get(id);
					if (tab.id === id && !tab.active && !tab.discarded && !tab.pendingUrl &&
						tab.status === "complete" && suspendedPage(tab.url)) await chrome.tabs.discard(id);
				}
				pending.resolve();
			} catch (error) {
				pending.reject(error);
			} finally {
				if (claimed) claimedTabs.delete(id);
				pendingPlaceholders.delete(id);
			}
		});
	}).finally(() => {
		placeholderScheduled = false;
		// Appending a fresh chunk lets suspension requests already in the tail run first.
		if (pendingPlaceholders.size) schedulePlaceholders();
	});
}
