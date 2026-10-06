# Architecture

WXT builds `popup.html`, `suspended.html`, and an event-driven Manifest V3 service worker.
The popup reads tab/window/group metadata and renders native DOM elements cloned from HTML
templates. Titles and URLs are assigned with `textContent`. Site icons use Chrome's built-in
`_favicon` endpoint, with lazy loading and a local fallback. Search and collapsed-window/group
state live only while the popup is open. [Protected sites](#site-protection) persist in
`chrome.storage.local`.

The header, search, bulk actions, status, and footer protection note remain fixed around one
scrolling tab list. The **Protected sites** disclosure sits at the top of that list. The
selected-tabs button is enabled when an eligible highlighted tab exists in the popup's window.
Group and window chevrons collapse sections in the popup. Search temporarily expands matching
sections and restores the previous collapsed state when cleared.

Rows, groups, and windows are retained by Chrome ID; protected-site entries are kept by hostname.
Rendering counts membership and eligibility
once, updates changed text/buttons, and inserts, moves, or removes only the affected DOM elements.
Filtered rows remain cached until their tabs close, preserving their icons when search is cleared.
Tab metadata events update the corresponding record directly and coalesce rendering over 16 ms.
Structural events coalesce full queries over 75 ms. Query versions reject obsolete results, and
newer metadata is kept when it arrives during a query. The popup releases this state when closed.

The popup sends a validated scope request to the worker, which reads protected sites for bulk
scopes, re-queries tabs, applies
eligibility rules, and invokes `chrome.tabs.discard(tabId)` before navigating the same tab to
`suspended.html`. A selected-tabs request names a window; the worker queries that window's
highlighted tabs. Discard flushes the old document from the back/forward cache. Up to four
suspensions run at once. Previously discarded tabs proceed directly to the placeholder.
Each result is counted separately, so one closed or refused tab does not stop a bulk action.
The worker finishes requests independently of the popup's lifetime.

Only individual suspension may change the active tab. It selects an existing awake neighbor
in the same window. Bulk actions keep active, pinned, and audible tabs awake and skip protected
sites. Immediately before each action, the worker rechecks scope membership, including
highlighting for selected tabs. It also rechecks the active, pinned, and audible safeguards and
site protection. Chrome makes the final discard decision.

The placeholder URL fragment holds the original address and title using `URLSearchParams`.
Only HTTP, HTTPS, and file addresses are accepted. The popup decodes these values for title,
search, hostname, and favicon display. DOM text assignments prevent titles from becoming HTML.
After native discard, the worker checks the current address, active state, scope, bulk safeguards,
and site protection again before replacing the page. A failed navigation leaves the discarded original
address recoverable. Returned replacement tab IDs are followed throughout the operation.

An `onUpdated` listener discards completed, inactive placeholders. Activating a saved tab loads
only the placeholder. Its button uses Chrome's navigation API to restore the original address,
including local files; the popup can also activate and navigate the tab directly. Chrome's
normal navigation history applies. Fragment metadata survives Chrome
session restoration and does not depend on service-worker memory. Invalid metadata disables
restoration. Saved URLs remain local to Chrome's normal tab/session/history records.

There are no automatic suspension timers, content scripts, background polling, settings pages,
runtime dependencies, or network services. Chrome owns process cleanup; the browser tests
measure actual renderer RSS rather than inferring memory release from a tab flag.

The worker registers **Suspend this tab** and **Suspend selected tabs** with the `all` context
and HTTP, HTTPS, and file document patterns. Chromium's schema defines `all` as excluding the
tab strip, while Chrome's reference page omits that exclusion. The worker adds the `tab` context
when `chrome.contextMenus.ContextType` lists it (Chrome 150 and newer), because older versions
reject it. A selected-tabs click targets the highlighted tabs in the clicked tab's window.
The locked `@types/chrome` 0.1.37 lacks `tab`, so the worker declares that enum value.
Version 0.1.43 adds `TAB`; remove this declaration when updating the lockfile to 0.1.43 or newer.

## Site protection

A site is the standard URL parser's `hostname` for an HTTP or HTTPS address. Scheme and port
do not distinguish sites: `https://Docs.Example.com:8443/edit` and `http://docs.example.com/view`
both identify `docs.example.com`; `other.example.com` and `example.com` remain separate.
The parser converts `faß.example` to `xn--fa-hia.example` and `[0:0::1]` to `[::1]`, and keeps
the trailing dot in `example.com.`. Placeholder rows use their saved original address. Local
files and browser pages have no site. Matching is exact, with no wildcards or suffix rules.

The `protectedSites` key in `chrome.storage.local` holds a sorted array of unique hostnames,
such as `["docs.example.com", "intranet.example"]`. A missing key means no protected sites;
an unreadable value never means an empty list. Only hostnames are stored, on this device,
without sync or network services. Removing the extension deletes the list.

The worker accepts desired-state protection messages only from this extension's `popup.html`,
checking both the sender ID and URL. It serializes writes and replies after `set()` resolves;
a failed change does not block later changes. A request to protect an existing site or remove
an absent site writes nothing. The `clear` action writes an empty list only if the saved value
is unreadable when rechecked. The message listener returns `true` for an asynchronous reply
on Chrome 120.

The worker registers its storage listener before its first read and keeps validated hostnames
in an in-memory `Set`. Callers share one read; a revision counter prevents a read from replacing
newer state. Change events matching its current list or its write in progress need no reread.
Other events invalidate the list and trigger a fresh read; their payload is never installed
directly, so a late event cannot replace newer state. An unanswered change in either direction
counts as protected for that site until it finishes. A restarted worker reads the saved list again.

Bulk requests read the list before querying tabs; a failed or unreadable list stops the request
before any tab changes. Each candidate checks site protection immediately before discard and
again before placeholder navigation, with no `await` between either check and its Chrome call.
A protected site is skipped before discard. An unknown list fails a web-page candidate;
local files can continue if the list becomes unknown after the initial read. If protection
changes after discard, that tab fails and keeps its original address. Chrome cannot undo the
discard; selecting the tab reloads it. A navigation already dispatched may finish. Individual
requests never read or check the list, and at most four suspensions run at once.

The popup reads the saved list and listens for its changes directly. Read versions let the newest
read win over older reads or replies. Protection changes render from memory without querying
tabs and are handled even while a suspension request is busy. Each web-page shield exposes its
state through `aria-pressed`. The saved-sites list is keyed by hostname and independent of search
or open tabs. Saving uses `aria-disabled` to preserve keyboard focus; removing a focused entry
moves focus to the next entry at its position, the last entry, or the summary when none remain.
A focused recovery button moves focus to the summary when it becomes hidden. Bulk controls
wait for a readable list. Read and write failures remain in the footer: **Retry** reads again,
and **Clear saved sites** appears only for unreadable saved data.

## Automatic suspension

### State and messages

`entrypoints/shared/automatic.ts` defines the automatic setting, storage keys, validated
messages, and fixed status vocabulary. `AUTOMATIC_INTERVALS` contains `0`, `15`, `30`, and
`60`; zero means Off. The automatic alarm is named `suspendit-automatic`.

| Storage key | Validated data |
| --- | --- |
| Local `automaticSuspension` | `{ version: 1, minutes: 0 \| 15 \| 30 \| 60 }`. A missing value means Off. Null, arrays, extra fields, unknown versions, and invalid intervals are rejected. |
| Session `automaticSuspensionSession` | `{ version: 1, minutes, epoch, lastSweepAt, cursor, activeByWindow, status }`. Minutes must be nonzero. The epoch is a positive safe-integer timestamp; the heartbeat is between the epoch and now. The cursor is null or a tab ID. Active membership consists of unique `[windowId, tabId]` pairs. |
| Session `automaticSuspensionTab:<id>` | `{ version: 1, epoch, windowId, inactiveSince, revision }`. The epoch must match. Inactivity is null for active/unknown tabs or a timestamp between the epoch and now. IDs and revisions are nonnegative safe integers. |

Tab 42 uses `automaticSuspensionTab:42`; the noncanonical key `automaticSuspensionTab:042`
is rejected. These records contain no URL, title, hostname, browser document ID, or page
content. Session storage is separate from the durable preference and protected-site list.

Requests have exactly `{ type: "automatic", action: "get" }`,
`{ type: "automatic", action: "retry" }`, or
`{ type: "automatic", action: "set", minutes }`. Callers cannot supply tab IDs, timestamps,
scope, or safety flags. Replies have `{ ok: true, status }` or
`{ ok: false, error, status }`. Manual suspension requests and results keep their own shapes.

Status contains `minutes`, `state`, `reason`, `lastRunAt`, `suspended`, `discardedOnly`,
`skipped`, `failed`, `deferred`, and `reasons`. States are `off`, `waiting`, `enabled`,
`running`, `paused`, or `error`. Counts are nonnegative safe integers; the latest-run
timestamp is null or no later than now. Reasons use only the fixed keys in
`AUTOMATIC_REASONS`; arbitrary fields and reason keys are rejected. Error codes are
`storage`, `alarm`, `page-access`, `inspection-unavailable`, `browser-error`, and
`invalid-request`. User-facing text comes from these codes and counts, never raw page or
browser errors. For example, `{ "editable-page": 2 }` becomes
“2 editable pages kept awake.”

### Page inspection and capability limits

`background/page-safety.ts` supplies a self-contained probe to `chrome.scripting.executeScript`
in the isolated world. It targets the top frame and walks accessible same-origin documents
itself. A successful `allFrames` response would not prove complete coverage: Chromium 120
[omits individual failed-frame results](https://github.com/chromium/chromium/blob/120.0.6099.109/chrome/browser/extensions/api/scripting/scripting_api.cc#L714).

Each probe returns exactly `{ version: 1, safe, reason }`. A safe result has a null reason;
an unsafe result has one fixed `PageSafetyReason`: `editable-page`, `media`, `capture`,
`interaction`, `inaccessible-frame`, `inspection-unavailable`, `inspection-limit`, or
`stale-document`. The worker validates a single frame-zero result and a nonempty Chrome
document ID of at most 128 characters. The ID is transient. A follow-up probe can target
that exact document; missing or changed IDs invalidate the result. Exceptions become a
fixed unavailable-check result without forwarding their text.

| Signal | Check and conservative outcome | Limit |
| --- | --- | --- |
| Inputs and editors | Any `input`, `textarea`, `select`, `form`, contenteditable attribute, active `designMode`, textbox/searchbox/combobox role, or multiline editor flag keeps the tab awake. Empty, hidden, readonly, and disabled controls count. | Private application state need not appear in these elements or flags. A canvas also keeps the page awake without reading pixels. |
| Frames | Traverse attached, fully loaded, accessible same-origin frames, including accessible `about:blank` and `srcdoc` documents. Sandbox attributes, inaccessible frames, objects, embeds, and unknown embedded surfaces make the whole result unsafe. | Cross-origin or blocked frames are never assumed safe. Non-HTML/XHTML top documents are skipped. |
| Shadow roots | Use [Chrome DOM's `openOrClosedShadowRoot`](https://developer.chrome.com/docs/extensions/reference/api/dom#method-openOrClosedShadowRoot), available since Chrome 88, for open and author-created closed roots. Missing API support or malformed results prevent a safe result. | Browser-internal trees and private application state are outside this check. |
| Media and streams | Playing audio/video, including muted playback, and any non-null media `srcObject` keep the tab awake. | Unattached application streams and WebAudio can escape page-visible checks. |
| Picture-in-picture and fullscreen | Inspect document/shadow-root PiP and fullscreen elements. In a secure top document, require [document PiP](https://developer.chrome.com/docs/web-platform/document-picture-in-picture#interface) support and check whether its `window` is present. | Document PiP is unavailable in insecure or nested contexts. The probe neither opens a PiP window nor reads its contents; it cannot inventory all browser PiP windows. |
| Camera and microphone | Query each accessible document's permission state. Granted, missing, rejected, or malformed results keep the tab awake; only `prompt` and `denied` permit the remaining checks. | These states do not prove that screen capture or another page's capture is absent. The probe never requests device access. |
| Interaction | Check focus, the boolean state of a non-collapsed selection, transient user activation, and active elements during traversal. | No selected text or event content is read. These are current signals, not a history of all page activity. |

There is no comprehensive global capture inventory available to this extension. Chromium
120's [display-capture permission status](https://github.com/chromium/chromium/blob/120.0.6099.109/chrome/browser/display_capture/display_capture_permission_context.cc#L17)
returns ask, and its [tab-capture registry](https://github.com/chromium/chromium/blob/120.0.6099.109/chrome/browser/extensions/api/tab_capture/tab_capture_registry.cc#L145)
limits enumeration to the requesting extension. No capture or debugger permission is added.
Protect sites used for calls, screen sharing, or private unsaved work, or leave automatic
suspension Off when those limits are unsuitable. Successful native discard is not evidence
that every media or work signal was absent.

A probe allows at most 10,000 element visits across 64 documents and their discovered shadow
roots. Its discovery and final scans share that budget, so even a stable page with more than
about 5,000 elements can exceed it. It checks a shared 100 ms synchronous traversal budget
every 64 element visits, with a 2,000 ms
watchdog covering the full injection and permission queries. Reaching a bound or failing
to finish means skip. An injection still pending after timeout remains accounted for and
prevents further automatic probes until it settles or the worker stops. A late result
cannot authorize discard. No persistent listeners, main-world instrumentation, value/text
collection, arbitrary DOM serialization, telemetry, or network calls are used.

The probe rechecks frame attachment and readiness after its asynchronous permission queries
and performs its final DOM scan in that task. Chrome still provides no atomic transaction
combining inspection, discard, and placeholder navigation. A page can change in the final
browser-call gaps; these checks cannot guarantee preservation of every unsaved state.

## Permissions

| Permission | Purpose |
| --- | --- |
| `tabs` | Read titles and URLs for the popup |
| `tabGroups` | Read native group names and colors |
| `contextMenus` | Add on-demand page, toolbar, and tab-strip actions |
| `favicon` | Display site icons through Chrome's favicon service |
| `storage` | Save protected hostnames and the automatic preference locally; keep automatic observations in session storage |
| `alarms` | Schedule automatic checks without polling or keeping the service worker alive |
| `scripting` | Run bounded local safety checks before automatic suspension, after optional website access is granted |

Chrome shows no install warning for `storage`.

The manifest declares exactly `http://*/*` and `https://*/*` in `optional_host_permissions`.
Automatic checks require both grants. Manual suspension and Resume use browser metadata and
navigation APIs without website access. There are no required host permissions, optional API
permissions, file/internal-page patterns, persistent content scripts, options pages, or
web-accessible resources.

Sources: [Tabs API](https://developer.chrome.com/docs/extensions/reference/api/tabs),
[Tab Groups API](https://developer.chrome.com/docs/extensions/reference/api/tabGroups),
[Context Menus API](https://developer.chrome.com/docs/extensions/reference/api/contextMenus),
[Chromium context menu schema](https://github.com/chromium/chromium/blob/main/chrome/common/extensions/api/context_menus.json),
[Favicon service](https://developer.chrome.com/docs/extensions/how-to/ui/favicons),
[Storage API](https://developer.chrome.com/docs/extensions/reference/api/storage),
[Alarms API](https://developer.chrome.com/docs/extensions/reference/api/alarms),
[Scripting API](https://developer.chrome.com/docs/extensions/reference/api/scripting),
[Optional permissions](https://developer.chrome.com/docs/extensions/reference/api/permissions),
[URL hostname](https://url.spec.whatwg.org/#dom-url-hostname),
[Permissions list](https://developer.chrome.com/docs/extensions/reference/permissions-list).
