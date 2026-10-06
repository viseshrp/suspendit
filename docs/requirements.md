# Product requirements

- English-only Chrome extension with a plain popup and native context menus.
- Suspend individual tabs, Chrome-highlighted tabs in one window, Chrome tab groups, individual windows, or all normal windows.
- Prioritize memory reduction. Use native discard followed by a lightweight local placeholder, preserving the original address/title for explicit restoration. This replaces the earlier native-only requirement with user approval.
- Reuse TabMD/nufftabs build, setup, CI/release, tests, and code organization wherever applicable.
- Plain functions, TypeScript, HTML, CSS; no UI framework, runtime dependencies, classes, adapters, options page, or translations.
- Generate a scalable icon from SVG. Test the production extension with Playwright in isolated Chromium.
- Make focused commits and push each completed part.

## Suspension behavior

Select an existing awake neighbor before individually discarding an active tab. If there is no awake neighbor in the same window, explain the limitation. Bulk actions keep active, pinned, and audible tabs awake. Suspending selected tabs acts on the tabs Chrome highlights in one window and is a bulk action. An explicit individual action may suspend a pinned, audible, or protected-site tab.

Users can protect HTTP and HTTPS sites from bulk suspension. A site is the exact hostname from
the standard URL parser, ignoring scheme and port: `https://Docs.Example.com:8443/edit` and
`http://docs.example.com/view` are both `docs.example.com`, while `other.example.com` is separate.
Local files and browser pages have no protectable site. Group, window, selected-tab, and
all-window actions, including **Suspend selected tabs** in context menus, skip protected sites.
Automatic suspension uses the same authoritative protected-site list and bulk safeguards.
Protected hostnames persist in `chrome.storage.local` across popup closes, worker restarts, and
browser restarts. If they cannot be read, bulk actions suspend nothing; individual suspension
and Resume still work. Changing protection never reloads or resumes a suspended tab.

The popup shows a keyboard-accessible shield beside each web page to protect or unprotect its
site, marks protected rows, explains that the moon button overrides protection, and lists every
protected site with a remove button, including sites without open tabs. Site protection needs
no options page, sync, pattern matching, or host permissions.

The context menu offers **Suspend this tab** and **Suspend selected tabs** in every context covered by Chrome's `all` value and in the tab strip where Chrome supports the `tab` context. The selection is the highlighted tabs in the clicked tab's window.

Selecting a saved tab shows its placeholder; its Resume button reloads the original address.
The popup also resumes pages. Keep the tab, window, group, and pin state. Discard before
navigation to clear the original document from the back/forward cache. Unload inactive
placeholders too. Manual suspension and Resume require no website access. Keep persistent
content scripts and runtime frameworks out of the extension.

## Automatic suspension

Automatic suspension starts Off. Its only interval choices are Off, 15, 30, and 60 minutes
since a tab was last active. Save the choice on this device; a missing setting means Off,
and malformed settings must prevent automatic operation.

Automatic page checks require optional access to `http://*/*` and `https://*/*`, requested
when the user enables the feature. Both grants are required. Declined, partial, or revoked
access must leave automatic suspension Off or paused and explain why. Manual actions and
Resume remain available without these grants. Turning Off may retain the grants; Chrome's
extension site-access controls can remove them.

Use only the required `alarms` and `scripting` permissions in addition to the existing
`tabs`, `tabGroups`, `contextMenus`, `favicon`, and `storage` permissions. Do not request
required host access, `<all_urls>`, internal-page/file access, capture, debugger, or unrelated
permissions for automatic suspension.

Before automatic suspension, inspect HTTP/HTTPS pages locally for work that suspension could
interrupt. Keep pages with any input, textarea, select, form, contenteditable region, or
semantic editor awake, including empty, hidden, readonly, and disabled controls. Check
accessible frames and open or author-created closed shadow roots; any inaccessible,
sandboxed, changing, or unknown embedded surface keeps the whole tab awake. Failed,
malformed, timed-out, incomplete, or stale inspection never authorizes suspension.

Check playing media, visible stream attachments, fullscreen, picture-in-picture, focus,
selection state, and active interaction. Granted camera/microphone permission or an
unavailable permission-state query keeps the tab awake. These checks do not prove the
absence of browser-managed capture, private unsaved application state, or every background
task. Preserve those [capability limits](architecture.md#page-inspection-and-capability-limits)
in user-facing documentation. Do not read or retain entered values, passwords, selected
text, page text, or DOM content.

Count only observed inactivity. Enabling, changing the interval, restoring page access,
restarting the browser, or recovering from uncertain observations starts a fresh interval.
Restore trustworthy observations after ordinary worker dormancy; never infer eligibility
from missing history. Activation, navigation, selection, movement, and detected work signals
reset the affected observations. Backward clocks, future timestamps, or observation gaps
longer than two minutes require a fresh interval, including after device sleep.

Use one Chrome alarm with a one-minute cadence. An interval makes a tab eligible for a later
check; it is not an exact suspension deadline. Inspect at most 32 candidates per sweep with
four tab workers shared across suspension requests. Keep active tabs in every window,
pinned/highlighted tabs, audible or observably capturing tabs, loading or navigating tabs,
already unloaded tabs, protected sites, recent activity, unsupported pages, and tabs that
Chrome marks non-auto-discardable awake. Missing safety metadata or failed protection,
permission, or storage checks prevents automatic action.

Turning Off or losing page access cancels pending automatic work immediately. Recheck
safety before native discard and before placeholder navigation. A browser call already
dispatched can finish; if native discard succeeds before cancellation, retain the original
address and report the partial result. Do not label such a tab as kept awake. Failed saves
must show the last confirmed preference and effective paused/error state separately.

The popup provides a labelled native select with exactly Off, 15 minutes, 30 minutes, and
60 minutes. Give automatic operation its own polite live status, independent of manual
action results and protected-site errors. Show loading until the worker confirms the
setting; distinguish waiting, checking, paused access, save/scheduling errors, and the latest
bounded result counts. Keep Off available while enabling or saving, and ignore stale
permission or message replies so an abandoned enable cannot override Off.

Request page access directly from the enabling gesture. Declining the initial request keeps
Off; declining a change restores the last confirmed choice. Provide **Allow page checks**
for paused access and **Retry** for recoverable storage/alarm errors. Provide **Turn Off**
when the last confirmed select shows Off and the effective status has a nonzero preference,
an error, or an unconfirmed read, including an initial read failure. An unknown preference
must not be described as saved Off. This action must also cancel a pending enable or recovery. Preserve focus
while controls are pending, move focus to the select if a recovery button disappears, and
retain existing tab-row identity, search, scroll, themes, and the single tab-list scrollbar.
Automatic status refreshes must not query or rebuild the tab list or poll on a timer.

Sources: [Chrome Tabs API](https://developer.chrome.com/docs/extensions/reference/api/tabs#method-discard),
[Chrome Storage API](https://developer.chrome.com/docs/extensions/reference/api/storage).
