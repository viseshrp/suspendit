import type { PageSafetyReason } from "../shared/automatic";

type PageSafetyPayload = { version: 1; safe: boolean; reason: PageSafetyReason | null };
export type PageSafetyResult = {
	safe: boolean;
	reason: PageSafetyReason | null;
	documentId?: string;
};
type PageSafetyLimits = {
	elements: number;
	documents: number;
	traversalMs: number;
	clockCheckInterval: number;
};

const PAGE_LIMITS: PageSafetyLimits = {
	elements: 10_000, documents: 64, traversalMs: 100, clockCheckInterval: 64,
};
const INSPECTION_TIMEOUT_MS = 2_000;
const DOCUMENT_ID_LIMIT = 128;
const PAGE_REASONS: readonly PageSafetyReason[] = [
	"editable-page", "media", "capture", "interaction", "inaccessible-frame",
	"inspection-unavailable", "inspection-limit", "stale-document",
];
let timedOutInjections = 0;

/** A timed-out browser call still occupies its original work slot until it settles. */
export function hasPendingPageInspection(): boolean {
	return timedOutInjections > 0;
}

/**
 * Serialized into Chrome's isolated world: all runtime helpers stay inside this function.
 * Only bounded safety flags leave the page; browser document identities are added separately.
 */
export async function probePageSafety(limits: PageSafetyLimits): Promise<PageSafetyPayload> {
	const unsafe = (reason: PageSafetyReason): PageSafetyPayload => ({ version: 1, safe: false, reason });
	try {
		if (!limits || Object.keys(limits).length !== 4 ||
			![limits.elements, limits.documents, limits.traversalMs, limits.clockCheckInterval]
				.every((limit) => Number.isSafeInteger(limit) && limit > 0)) return unsafe("inspection-unavailable");
		if (typeof chrome?.dom?.openOrClosedShadowRoot !== "function") return unsafe("inspection-unavailable");
		if (document.contentType !== "text/html" && document.contentType !== "application/xhtml+xml") {
			return unsafe("inspection-unavailable");
		}
		type Frame = HTMLIFrameElement | HTMLFrameElement;
		type InspectedDocument = { document: Document; frame: Frame | null };
		const documents: InspectedDocument[] = [{ document, frame: null }];
		const knownDocuments = new Map<Document, Frame | null>([[document, null]]);
		let visitedElements = 0;
		let traversalMs = 0;
		const semanticAttributeLimit = 128;

		function documentState(doc: Document, frame: Frame | null): PageSafetyReason | null {
			if (doc.readyState !== "complete" || !doc.documentElement?.isConnected || !doc.defaultView) {
				return frame ? "inaccessible-frame" : "stale-document";
			}
			if (frame && (!frame.isConnected || frame.hasAttribute("sandbox") || frame.contentDocument !== doc)) {
				return "inaccessible-frame";
			}
			if (doc.contentType !== "text/html" && doc.contentType !== "application/xhtml+xml") {
				return "inspection-unavailable";
			}
			if (doc.designMode === "on") return "editable-page";
			if (doc.fullscreenElement || doc.pictureInPictureElement) return "media";
			const view = doc.defaultView;
			if (doc.hasFocus()) return "interaction";
			const selection = view.getSelection();
			if (selection && !selection.isCollapsed) return "interaction";
			if (typeof view.navigator.userActivation?.isActive !== "boolean") return "inspection-unavailable";
			if (view.navigator.userActivation.isActive) return "interaction";
			return null;
		}

		function documentPipState(): PageSafetyReason | null {
			// Document PiP is secure-context/top-level only; the getter reads native document state.
			// https://developer.chrome.com/docs/web-platform/document-picture-in-picture
			if (!window.isSecureContext) return null;
			if (!("documentPictureInPicture" in window)) return "inspection-unavailable";
			const pip = window.documentPictureInPicture;
			if (!pip || typeof pip !== "object" || !("window" in pip)) return "inspection-unavailable";
			const pipWindow = pip.window;
			if (pipWindow === null) return null;
			return typeof pipWindow === "object" ? "media" : "inspection-unavailable";
		}

		function walk(final: boolean): PageSafetyReason | null {
			const started = performance.now();
			const seenDocuments = new Set<Document>([document]);
			const stack: Element[] = [];
			if (!document.documentElement) return "stale-document";
			stack.push(document.documentElement);
			const topReason = documentState(document, null) ?? documentPipState();
			if (topReason) return topReason;
			while (stack.length) {
				const element = stack.pop();
				if (!element) return "inspection-unavailable";
				visitedElements++;
				if (visitedElements > limits.elements) return "inspection-limit";
				if (visitedElements % limits.clockCheckInterval === 0 &&
					traversalMs + performance.now() - started > limits.traversalMs) return "inspection-limit";
				const doc = element.ownerDocument;
				const view = doc.defaultView;
				if (!element.isConnected || !view || !knownDocuments.has(doc)) return "stale-document";

				const name = element.localName;
				if (name === "input" || name === "textarea" || name === "select" || name === "form" ||
					element.hasAttribute("contenteditable")) return "editable-page";
				const role = element.getAttribute("role");
				const multiline = element.getAttribute("aria-multiline");
				if ((role?.length ?? 0) > semanticAttributeLimit || (multiline?.length ?? 0) > semanticAttributeLimit) {
					return "inspection-limit";
				}
				// "TEXTBOX searchbox" -> ["textbox", "searchbox"]; only bounded semantic tokens are read.
				if (role?.toLowerCase().split(/\s+/).some((token) =>
					token === "textbox" || token === "searchbox" || token === "combobox") ||
					multiline?.toLowerCase() === "true") return "editable-page";
				if (element.matches(":active")) return "interaction";
				if (name === "canvas") return "interaction";
				if (name === "object" || name === "embed" || name === "fencedframe" || name === "portal") {
					return "inaccessible-frame";
				}

				// Owner-realm constructors recognize accessible frame elements without top-window casts.
				if (element instanceof view.HTMLElement) {
					if (element.isContentEditable) return "editable-page";
					if (element instanceof view.HTMLMediaElement) {
						if (element.srcObject !== null) return "capture";
						if (!element.paused && !element.ended) return "media";
					}
					// Chrome 88+ exposes author-created open and closed roots in content scripts.
					// https://developer.chrome.com/docs/extensions/reference/api/dom
					const root = chrome.dom.openOrClosedShadowRoot(element);
					if (root !== null) {
						if (!(root instanceof view.ShadowRoot) || root.host !== element || !root.isConnected) {
							return "inspection-unavailable";
						}
						if (root.fullscreenElement || root.pictureInPictureElement) return "media";
						if (root.firstElementChild) stack.push(root.firstElementChild);
					}
				}

				if (name === "iframe" || name === "frame") {
					if (!(element instanceof view.HTMLIFrameElement) && !(element instanceof view.HTMLFrameElement)) {
						return "inaccessible-frame";
					}
					if (element.hasAttribute("sandbox")) return "inaccessible-frame";
					const child = element.contentDocument;
					if (!child || seenDocuments.has(child)) return "inaccessible-frame";
					const frameReason = documentState(child, element);
					if (frameReason) return frameReason;
					seenDocuments.add(child);
					if (seenDocuments.size > limits.documents) return "inspection-limit";
					if (final) {
						if (knownDocuments.get(child) !== element) return "stale-document";
					} else {
						knownDocuments.set(child, element);
						documents.push({ document: child, frame: element });
					}
					stack.push(child.documentElement);
				}
				// Push one sibling at a time: a wide DOM cannot allocate an unbounded child array.
				if (element.nextElementSibling) stack.push(element.nextElementSibling);
				if (element.firstElementChild) stack.push(element.firstElementChild);
			}
			traversalMs += performance.now() - started;
			if (traversalMs > limits.traversalMs) return "inspection-limit";
			if (final && seenDocuments.size !== knownDocuments.size) return "stale-document";
			return null;
		}

		const initialReason = walk(false);
		if (initialReason) return unsafe(initialReason);
		for (const entry of documents) {
			const permissions = entry.document.defaultView?.navigator.permissions;
			if (typeof permissions?.query !== "function") return unsafe("inspection-unavailable");
			// Chrome 120 supports both descriptor names. Queries never request device access.
			// https://w3c.github.io/permissions/#query-method
			for (const name of ["camera", "microphone"] as const) {
				const status = await permissions.query({ name });
				if (status?.state === "granted") return unsafe("capture");
				if (status?.state !== "prompt" && status?.state !== "denied") return unsafe("inspection-unavailable");
			}
		}
		// Permission queries yield. Recheck every attached document and scan again in one task.
		for (const entry of documents) {
			const reason = documentState(entry.document, entry.frame);
			if (reason) return unsafe(reason);
		}
		const finalReason = walk(true);
		return finalReason ? unsafe(finalReason) : { version: 1, safe: true, reason: null };
	} catch {
		return unsafe("inspection-unavailable");
	}
}

function record(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}
function validDocumentId(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && value.length <= DOCUMENT_ID_LIMIT;
}
function parseInspection(value: unknown, expectedDocumentId?: string): PageSafetyResult {
	const unavailable: PageSafetyResult = { safe: false, reason: "inspection-unavailable" };
	if (!Array.isArray(value) || value.length !== 1) return unavailable;
	const injection = value[0];
	if (!record(injection) || injection.frameId !== 0 || !validDocumentId(injection.documentId)) return unavailable;
	if (expectedDocumentId !== undefined && injection.documentId !== expectedDocumentId) {
		return { safe: false, reason: "stale-document" };
	}
	const payload = injection.result;
	if (!record(payload) || Object.keys(payload).length !== 3 || payload.version !== 1) return unavailable;
	if (payload.safe === true && payload.reason === null) return { safe: true, reason: null, documentId: injection.documentId };
	const reason = PAGE_REASONS.find((known) => known === payload.reason);
	return payload.safe === false && reason
		? { safe: false, reason, documentId: injection.documentId } : unavailable;
}

/** Timeout limits the result, while the underlying injection remains counted until settlement. */
export async function inspectPageSafety(tabId: number, documentId?: string): Promise<PageSafetyResult> {
	const unavailable: PageSafetyResult = { safe: false, reason: "inspection-unavailable" };
	if (hasPendingPageInspection() || !Number.isSafeInteger(tabId) || tabId < 0 ||
		(documentId !== undefined && !validDocumentId(documentId))) return unavailable;
	return new Promise<PageSafetyResult>((resolve) => {
		let timedOut = false;
		const timeout = setTimeout(() => {
			timedOut = true;
			timedOutInjections++;
			resolve(unavailable);
		}, INSPECTION_TIMEOUT_MS);
		const settle = (value?: unknown) => {
			clearTimeout(timeout);
			if (timedOut) {
				timedOutInjections--;
				return;
			}
			try { resolve(parseInspection(value, documentId)); }
			catch { resolve(unavailable); }
		};
		try {
			void chrome.scripting.executeScript({
				target: documentId === undefined ? { tabId, frameIds: [0] } : { tabId, documentIds: [documentId] },
				world: "ISOLATED", func: probePageSafety, args: [PAGE_LIMITS],
			}).then(settle, () => settle());
		} catch { settle(); }
	});
}
