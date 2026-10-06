export const AUTOMATIC_INTERVALS = [0, 15, 30, 60] as const;
export const AUTOMATIC_ORIGINS = ["http://*/*", "https://*/*"];
export const AUTOMATIC_SETTINGS_KEY = "automaticSuspension";
export const AUTOMATIC_SESSION_KEY = "automaticSuspensionSession";
export const AUTOMATIC_TAB_PREFIX = "automaticSuspensionTab:";
export const AUTOMATIC_ALARM = "suspendit-automatic";

export const AUTOMATIC_REASONS = [
	"active", "pinned", "selected", "audio", "capture", "loading", "unsupported-page",
	"already-suspended", "not-auto-discardable", "recent-activity", "protected-site",
	"protection-unavailable", "page-access", "editable-page", "media", "interaction",
	"inaccessible-frame", "inspection-unavailable", "inspection-limit", "stale-document",
	"cancelled", "busy", "storage", "alarm", "browser-error",
] as const;
export const AUTOMATIC_ERRORS = [
	"storage", "alarm", "page-access", "inspection-unavailable", "browser-error", "invalid-request",
] as const;
const AUTOMATIC_STATES = ["off", "waiting", "enabled", "running", "paused", "error"] as const;

export type AutomaticMinutes = (typeof AUTOMATIC_INTERVALS)[number];
export type AutomaticReason = (typeof AUTOMATIC_REASONS)[number];
export type AutomaticError = (typeof AUTOMATIC_ERRORS)[number];
export type AutomaticSettings = { version: 1; minutes: AutomaticMinutes };
export type AutomaticStatus = {
	minutes: AutomaticMinutes;
	state: (typeof AUTOMATIC_STATES)[number];
	reason: AutomaticReason | null;
	lastRunAt: number | null;
	suspended: number;
	discardedOnly: number;
	skipped: number;
	failed: number;
	deferred: number;
	reasons: Partial<Record<AutomaticReason, number>>;
};
export type AutomaticSession = {
	version: 1;
	minutes: Exclude<AutomaticMinutes, 0>;
	epoch: number;
	lastSweepAt: number;
	cursor: number | null;
	activeByWindow: [number, number][];
	status: AutomaticStatus;
};
export type AutomaticTab = {
	version: 1;
	epoch: number;
	windowId: number;
	inactiveSince: number | null;
	revision: number;
};
export type AutomaticRequest =
	| { type: "automatic"; action: "get" | "retry" }
	| { type: "automatic"; action: "set"; minutes: AutomaticMinutes };
export type AutomaticReply =
	| { ok: true; status: AutomaticStatus }
	| { ok: false; error: AutomaticError; status: AutomaticStatus };
export type PageSafetyReason = Extract<AutomaticReason,
	"editable-page" | "media" | "capture" | "interaction" | "inaccessible-frame" |
	"inspection-unavailable" | "inspection-limit" | "stale-document">;

const REASON_TEXT: Record<AutomaticReason, string> = {
	active: "active tabs", pinned: "pinned tabs", selected: "selected tabs", audio: "audible tabs",
	capture: "capture signals", loading: "loading pages", "unsupported-page": "unsupported pages",
	"already-suspended": "already unloaded tabs", "not-auto-discardable": "tabs Chrome protects",
	"recent-activity": "recently active tabs", "protected-site": "protected sites",
	"protection-unavailable": "unreadable protection settings", "page-access": "missing page access",
	"editable-page": "editable pages", media: "media pages", interaction: "page interaction",
	"inaccessible-frame": "inaccessible frames", "inspection-unavailable": "unavailable page checks",
	"inspection-limit": "page check limits", "stale-document": "changed pages",
	cancelled: "cancelled checks", busy: "busy checks", storage: "storage errors",
	alarm: "scheduling errors", "browser-error": "browser errors",
};
const STATUS_REASON_LIMIT = 3;
const PRIORITY_STATUS_REASONS: readonly AutomaticReason[] = [
	"storage", "alarm", "browser-error", "protection-unavailable", "page-access",
	"inspection-unavailable", "inspection-limit", "inaccessible-frame", "stale-document",
	"editable-page", "protected-site", "capture", "media", "interaction",
];
const STATUS_REASON_ORDER = [
	...PRIORITY_STATUS_REASONS,
	...AUTOMATIC_REASONS.filter((reason) => !PRIORITY_STATUS_REASONS.includes(reason)),
];
export const AUTOMATIC_ERROR_TEXT: Record<AutomaticError, string> = {
	storage: "Could not save or read automatic settings. Retry to recover.",
	alarm: "Could not schedule automatic suspension. Retry to recover.",
	"page-access": "Allow page checks to use automatic suspension.",
	"inspection-unavailable": "Page checks are unavailable. Tabs are kept awake.",
	"browser-error": "Chrome could not complete the automatic check. Retry to recover.",
	"invalid-request": "Reopen the popup and try again.",
};

function record(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}
function keys(value: Record<string, unknown>, expected: string[]): boolean {
	return Object.keys(value).length === expected.length && expected.every((key) => Object.hasOwn(value, key));
}
export function automaticInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
export function isAutomaticMinutes(value: unknown): value is AutomaticMinutes {
	return AUTOMATIC_INTERVALS.some((minutes) => minutes === value);
}
function isReason(value: unknown): value is AutomaticReason {
	return AUTOMATIC_REASONS.some((reason) => reason === value);
}
function isError(value: unknown): value is AutomaticError {
	return AUTOMATIC_ERRORS.some((error) => error === value);
}
function isState(value: unknown): value is AutomaticStatus["state"] {
	return AUTOMATIC_STATES.some((state) => state === value);
}

export function parseAutomaticSettings(value: unknown): AutomaticSettings | undefined {
	if (value === undefined) return { version: 1, minutes: 0 };
	if (!record(value) || !keys(value, ["version", "minutes"]) || value.version !== 1 || !isAutomaticMinutes(value.minutes)) return;
	return { version: 1, minutes: value.minutes };
}

export function isAutomaticRequest(value: unknown): value is AutomaticRequest {
	if (!record(value) || value.type !== "automatic") return false;
	return value.action === "set"
		? keys(value, ["type", "action", "minutes"]) && isAutomaticMinutes(value.minutes)
		: keys(value, ["type", "action"]) && (value.action === "get" || value.action === "retry");
}

export function isAutomaticStatus(value: unknown, now = Date.now()): value is AutomaticStatus {
	if (!record(value) || !keys(value, ["minutes", "state", "reason", "lastRunAt", "suspended", "discardedOnly", "skipped", "failed", "deferred", "reasons"])) return false;
	if (!isAutomaticMinutes(value.minutes) || !isState(value.state) || (value.reason !== null && !isReason(value.reason))) return false;
	if (value.lastRunAt !== null && (!automaticInteger(value.lastRunAt) || value.lastRunAt > now)) return false;
	if (![value.suspended, value.discardedOnly, value.skipped, value.failed, value.deferred].every(automaticInteger)) return false;
	return record(value.reasons) && Object.keys(value.reasons).length <= AUTOMATIC_REASONS.length &&
		Object.entries(value.reasons).every(([reason, count]) => isReason(reason) && automaticInteger(count));
}

export function isAutomaticReply(value: unknown): value is AutomaticReply {
	if (!record(value) || !isAutomaticStatus(value.status)) return false;
	return value.ok === true ? keys(value, ["ok", "status"])
		: value.ok === false && keys(value, ["ok", "error", "status"]) && isError(value.error);
}

export function parseAutomaticSession(value: unknown, now = Date.now()): AutomaticSession | undefined {
	if (!record(value) || !keys(value, ["version", "minutes", "epoch", "lastSweepAt", "cursor", "activeByWindow", "status"])) return;
	if (value.version !== 1 || !isAutomaticMinutes(value.minutes) || value.minutes === 0 ||
		!automaticInteger(value.epoch) || value.epoch === 0 || value.epoch > now ||
		!automaticInteger(value.lastSweepAt) || value.lastSweepAt < value.epoch || value.lastSweepAt > now ||
		(value.cursor !== null && !automaticInteger(value.cursor)) || !isAutomaticStatus(value.status, now) ||
		value.status.minutes !== value.minutes || !Array.isArray(value.activeByWindow)) return;
	const activeByWindow: [number, number][] = [];
	const windows = new Set<number>();
	const tabs = new Set<number>();
	for (const pair of value.activeByWindow) {
		if (!Array.isArray(pair) || pair.length !== 2 || !automaticInteger(pair[0]) || !automaticInteger(pair[1]) || windows.has(pair[0]) || tabs.has(pair[1])) return;
		windows.add(pair[0]); tabs.add(pair[1]); activeByWindow.push([pair[0], pair[1]]);
	}
	return { version: 1, minutes: value.minutes, epoch: value.epoch, lastSweepAt: value.lastSweepAt,
		cursor: value.cursor, activeByWindow, status: value.status };
}

export function parseAutomaticTab(value: unknown, epoch: number, now = Date.now()): AutomaticTab | undefined {
	if (!record(value) || !keys(value, ["version", "epoch", "windowId", "inactiveSince", "revision"]) ||
		value.version !== 1 || value.epoch !== epoch || !automaticInteger(epoch) || epoch === 0 || epoch > now ||
		!automaticInteger(value.windowId) || !automaticInteger(value.revision) ||
		(value.inactiveSince !== null && (!automaticInteger(value.inactiveSince) || value.inactiveSince < epoch || value.inactiveSince > now))) return;
	return { version: 1, epoch, windowId: value.windowId, inactiveSince: value.inactiveSince, revision: value.revision };
}

export function automaticTabKey(id: number): string {
	// 42 -> "automaticSuspensionTab:42"; IDs come from validated Chrome tab metadata.
	return `${AUTOMATIC_TAB_PREFIX}${id}`;
}

export function automaticTabId(key: string): number | undefined {
	// "automaticSuspensionTab:42" -> 42; noncanonical "...:042" is rejected.
	if (!key.startsWith(AUTOMATIC_TAB_PREFIX)) return;
	const suffix = key.slice(AUTOMATIC_TAB_PREFIX.length);
	const id = Number(suffix);
	return automaticInteger(id) && String(id) === suffix ? id : undefined;
}

export function emptyAutomaticStatus(minutes: AutomaticMinutes = 0): AutomaticStatus {
	return { minutes, state: minutes ? "waiting" : "off", reason: null, lastRunAt: null,
		suspended: 0, discardedOnly: 0, skipped: 0, failed: 0, deferred: 0, reasons: {} };
}

export function automaticStatusMessage(status: AutomaticStatus): string {
	const totals: string[] = [];
	if (status.suspended || status.state === "enabled") totals.push(`${status.suspended} suspended`);
	if (status.skipped) totals.push(`${status.skipped} skipped`);
	if (status.failed) totals.push(`${status.failed} failed`);
	if (status.deferred) totals.push(`${status.deferred} deferred until a later check`);
	// discardedOnly: 1 -> "1 unloaded before cancellation; original addresses kept", including Off.
	if (status.discardedOnly) totals.push(`${status.discardedOnly} unloaded before cancellation; original addresses kept`);
	// Completed counters survive cancellation: Off with skipped: 2 -> "Off · Last check: 2 skipped".
	const previous = totals.length ? ` · Last check: ${totals.join(" · ")}` : "";
	if (status.state === "off") return `Off${previous}`;
	// Zero during a failed initial read is not evidence that Off was saved.
	const preference = status.minutes ? `${status.minutes} minutes saved` : "Automatic suspension";
	if (status.state === "error") return `${preference} · paused · ${isError(status.reason) ? AUTOMATIC_ERROR_TEXT[status.reason] : "Reopen the popup and try again."}${previous}`;
	if (status.state === "paused") return `${preference} · paused · allow page checks${previous}`;
	if (status.state === "waiting") return `On · ${status.minutes} minutes · waiting for a fresh inactivity interval${previous}`;
	if (status.state === "running") return `On · ${status.minutes} minutes · checking inactive tabs${totals.length ? ` · ${totals.join(" · ")}` : ""}`;
	const parts = [`On · ${status.minutes} minutes`, ...totals];
	// Keep the current stop reason first, then inspection/errors ahead of routine active-tab skips.
	const ordered = status.reason
		? [status.reason, ...STATUS_REASON_ORDER.filter((reason) => reason !== status.reason)] : STATUS_REASON_ORDER;
	const reasons = ordered.filter((reason) => status.reasons[reason] || reason === status.reason);
	// Fixed counters only: { "editable-page": 2 } -> "2 editable pages kept awake".
	for (const reason of reasons.slice(0, STATUS_REASON_LIMIT)) {
		const count = status.reasons[reason];
		parts.push(`${count ? `${count} ` : ""}${REASON_TEXT[reason]}${reason === "editable-page" ? " kept awake" : ""}`);
	}
	// Five populated reason categories -> three named reasons and "2 other reasons"; totals stay exact.
	if (reasons.length > STATUS_REASON_LIMIT) parts.push(`${reasons.length - STATUS_REASON_LIMIT} other reasons`);
	return parts.join(" · ");
}
