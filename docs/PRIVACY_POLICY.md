# Privacy policy

SuspendIt does not send browsing data to a server, sell data, or use analytics.
It reads open-tab titles and URLs, window membership, group names/colors, and tab
state to show its popup and carry out actions you choose.

When you suspend a page, SuspendIt saves its original address and title in the fragment of a
local extension URL. This keeps the page recoverable after a browser restart without a database
or extension storage. Chrome may retain that URL in its own tab/session/history records.
Treat suspended tabs like ordinary tabs when sharing addresses or browser profiles. SuspendIt
does not create a separate browsing-history log or transmit this metadata.

When you protect a site, SuspendIt saves only its hostname, such as `docs.example.com`, in
Chrome's local extension storage (`chrome.storage.local`) on this device. It does not save page
addresses, titles, tab IDs, or history for this feature, and it does not sync or send protected
sites anywhere. Removing a site from **Protected sites** in the popup deletes it; removing the
extension deletes the whole list.

The extension first uses Chrome's discard API, navigates to the local placeholder, and unloads
the inactive placeholder. Resuming contacts the original site in the normal way. The placeholder
sets a no-referrer policy. Site icons in the popup come through Chrome's built-in favicon
endpoint; the extension does not use third-party favicon providers, remote fonts, or remote scripts.

## Automatic page checks

Automatic suspension starts Off. Enabling it requests optional HTTP and HTTPS website access
for local safety checks. These checks use the `scripting` permission; `alarms` schedules them.
Manual suspension and Resume work without website access. The extension declares no required
host permissions, file/internal-page access, or persistent content scripts.

Automatic checks inspect element types and bounded semantic flags for inputs, forms, editors,
media, and interaction. An empty input box is enough to keep a page awake; its value is not
read. Checks include accessible same-origin frames and open or author-created closed shadow
roots. Inaccessible frames or missing inspection capabilities keep the whole page awake.
The checks query camera/microphone permission state without requesting device access. They
inspect only the presence of a picture-in-picture window, never its contents.

Automatic checks return only bounded safety flags and fixed reasons. They do not read,
retain, transmit, or log form values, passwords, selected text, page text, or DOM content.
Automatic status uses fixed messages and aggregate counts without page addresses or raw
browser errors. Turning Off may leave previously granted access in place; remove it through
Chrome's extension site-access controls.

Checks cannot prove the absence of private application state, browser-internal shadow trees,
unattached media streams, or capture managed by another page, extension, or application.
Suspension can lose unsaved work that these checks cannot observe. See the
[capability limits](architecture.md#page-inspection-and-capability-limits); use exact-host
site protection or Off for work that needs to stay loaded.

## Local settings and session observations

The `automaticSuspension` key in `chrome.storage.local` contains only the schema version and
the selected interval: Off, 15, 30, or 60 minutes. The existing `protectedSites` key holds
protected hostnames. Neither setting syncs to another device. Removing the extension deletes
its local settings.

Automatic observations use `chrome.storage.session`: `automaticSuspensionSession` contains
the interval, observation epoch, latest successful sweep time, cursor tab ID, active tab/window
ID pairs, and latest aggregate status. Each `automaticSuspensionTab:<id>` record contains an
epoch, window ID, inactivity timestamp or null, and revision. These fields let the worker
validate its observations after going dormant. They contain no URLs, titles, hostnames,
document IDs, form values, or page content. Chrome clears session storage on browser restart,
extension reload, update, or disable; it is not a durable browsing-history log.
The worker removes a tab's observations when the tab closes, replaces them with fresh
observations on reset, and clears this feature's session data on Off. Only the latest
aggregate result is retained.
Browser document IDs used to match two page checks stay in the current operation and never
enter storage or status messages.

The `tabs`, `tabGroups`, `contextMenus`, `favicon`, and `storage` permissions support the
popup, manual actions, site protection, and local settings. Placeholders require no website
access. See [Chrome's storage documentation](https://developer.chrome.com/docs/extensions/reference/api/storage#storage_areas)
for local and session storage lifetimes.

Questions can be raised in the [project's issue tracker](https://github.com/viseshrp/suspendit/issues).
