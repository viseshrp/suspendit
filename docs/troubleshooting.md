# Memory after suspension

SuspendIt discards the original page, replaces it with a lightweight local placeholder, then
unloads that placeholder while it is in the background. The address and title stay in the
placeholder's URL fragment. Selecting the tab shows **Resume page**; clicking it reloads the
original address. Clicking its title in the popup also resumes it.

Native discard alone sometimes stopped a page's activity while leaving its renderer memory
allocated. Replacing the discarded document lets Chrome retire the old page's renderer.
Discarding before navigation also prevents the old document surviving in the back/forward
cache. Manual unloading requires no website scripts. Optional automatic checks inspect local
safety flags before unloading a page. The extension uses no process-killing APIs, debugger
permissions, or Chrome flags.

## Memory release can take a few seconds

Chrome may retain an empty renderer briefly for reuse. Chrome 154's
[transient keep-alive policy](https://github.com/chromium/chromium/blob/154.0.8037.92/chrome/browser/performance_manager/policies/transient_keep_alive_policy.cc)
has a [23-second default timeout](https://github.com/chromium/chromium/blob/154.0.8037.92/components/performance_manager/features.cc).
[Local tests](measurements/2026-10-01-memory.json) with Chrome for Testing 154.0.8037.92 showed the original renderer exiting after
about 23 seconds in four consecutive cases. Each fixture held 128 MiB of random bytes; its
renderer RSS fell from 216–222 MiB to zero. These are isolated fixture measurements, not a
promise of an identical saving for every website.

Other tabs, frames, or workers can share a process and keep it alive. Chrome controls those
resources. The extension cannot promise that the whole browser's memory will immediately
fall by a fixed amount. A suspended count measures tabs, not RAM saved.

The [automated memory test](TESTING.md#memory-release) now requires a measured decrease of
over 64 MiB within 35 seconds for each 128 MiB fixture. A `discarded: true` flag alone cannot
pass that test.

## Tabs suspended by an older version

Reload the updated extension on Chrome's Extensions page, then run **Suspend this window**
or **Suspend all windows** again. Eligible native-discarded tabs are converted to placeholders
without first loading their sites. Bulk actions keep active, pinned, and audio-playing tabs
awake and skip tabs on protected sites. Individual actions can convert pinned tabs and tabs
on protected sites.

Already-saved placeholders are skipped. Resume saved tabs before disabling, removing, or
changing the extension's ID: Chrome needs the installed extension to open its local pages.

## Check live memory

1. Keep the site suspended and allow about 30 seconds for Chrome's renderer cleanup.
2. Open Chrome's menu, then **More tools → Task manager**.
3. Compare the original site's task/process memory. The placeholder is a separate, small
   extension page; clicking **Resume page** loads the site and allocates memory again.

Chrome's tab hovercard can retain an earlier memory measurement. In Chrome 152, its
[resource collector](https://github.com/chromium/chromium/blob/152.0.7977.83/chrome/browser/ui/performance_controls/tab_resource_usage_collector.cc)
refreshed periodically and kept the old number when no new memory result was available.
Prefer live task/process measurements when checking suspension. Browser-wide totals include
other tabs and shared resources; they are not per-tab measurements.

## Automatic suspension stays awake

Automatic suspension skips a page whenever its local safety checks cannot establish
eligibility. A page can stay awake even after the selected inactivity interval.
The compact status names up to three reason categories; “other reasons” counts additional
categories, not additional tabs. The total suspended, skipped, failed, deferred, and partially
unloaded counts stay exact. “Last check” can remain visible after turning Off.

**Off** is the default. Choose 15, 30, or 60 minutes in **Automatic suspension** and allow
Chrome's optional HTTP/HTTPS page-access request. Both grants are needed. If you decline an
initial enable, the setting stays Off. If you decline an interval change, the popup restores
the last confirmed selection; a saved interval can remain paused. Manual suspension and
Resume work without page access.

If access was removed or only partly granted, **Allow page checks** requests it again from
your click. Restoring access starts a fresh inactivity interval. Off leaves existing grants
in place; Chrome's extension site-access settings can remove them. The status remains
separate from the popup's manual suspension results and protected-site errors.

For storage or scheduling errors, use the automatic **Retry** button. The status distinguishes
**Not saved** from **Saved, but paused**, while the select keeps the last confirmed choice.
An unknown preference is not confirmation that Off was saved. Turning Off cancels pending
work immediately even if saving fails. If the select shows Off while the status reports a
saved interval, an error, or an unconfirmed read, click **Turn Off** to save Off explicitly.
This also works after an initial read failure and cancels a pending enable or recovery request.
When a fault can be saved in session storage, an ordinary worker restart keeps automatic
suspension paused until you retry or choose a setting. Browser restart, extension reload,
or session loss clears that fault; if Off was never saved locally, the previous interval may
return. If neither storage area can save the fault or preference, even a worker restart can
lose the cancellation. Reopen the popup and confirm Off after storage recovers; Chrome's
extension controls can disable SuspendIt while a persistent storage problem is investigated.

Only time observed by SuspendIt counts. Enabling, changing an interval, restoring page access,
or restarting Chrome starts a fresh interval. So does a clock change or an observation gap
longer than two minutes, including after sleep. Activating, navigating, selecting, or moving
a tab resets its clock; detected work signals also restart it. Checks run on Chrome alarms
and may be delayed. Large sessions defer candidates to a later check after 32 inspections.

Active tabs in every window, pinned/highlighted tabs, audible tabs, protected sites, loading
or navigating pages, already unloaded pages, and tabs Chrome marks non-auto-discardable stay
awake. Unreadable protected-site settings or failed storage/permission checks pause automatic
work. Manual selected-tab actions still accept highlighted tabs, and individual actions keep
their deliberate override behavior.

| Status reason | Why the page stays awake |
| --- | --- |
| Editable pages | Any input, textarea, select, form, or editor signal counts, even when empty, hidden, readonly, or disabled. A search box or hidden form can therefore prevent suspension. |
| Media pages or capture signals | Playing media, fullscreen, picture-in-picture, a visible stream attachment, or granted camera/microphone permission can interrupt work if unloaded. Permission-state failures also prevent a safe result. |
| Page interaction | Focus, active interaction, user activation, a non-collapsed selection, or a canvas indicates work that may need the page. No selected text or canvas pixels are read. |
| Inaccessible frames | A blocked, cross-origin, sandboxed, loading, or changing frame prevents inspection of the whole page. Embedded objects and unknown document types also stay awake. |
| Unavailable page checks, page check limits, or changed pages | The inspection capability failed, its bounded traversal took too long or exceeded its limit, or the inspected document changed. Missing evidence never counts as a safe result. |

Checks cover accessible frames and open or author-created closed shadow roots using Chrome's
DOM API. They cannot inventory capture managed by other pages, extensions, or applications,
or prove the absence of browser-internal or application-private unsaved state. Protect sites
used for calls, screen sharing, or unsaved work, or leave automatic suspension Off. See the
[capability table](architecture.md#page-inspection-and-capability-limits) for the exact checks
and limits. These safeguards do not provide a guarantee against every loss of unsaved work.

## Unloaded before cancellation

“Unloaded before cancellation; original addresses kept” means Chrome completed native discard
before automatic suspension could safely finish the placeholder. The page is unloaded and
its original address is recoverable; selecting it may reload it directly. This is a partial
result, so it does not count as a page kept awake or a confirmed placeholder.

Turning Off, removing page access, protecting the site, activating the tab, or navigating can
cancel pending automatic work. A browser call already dispatched may finish. Chrome cannot
undo a discard or make the safety check and browser action atomic. Saving your work or
protecting its site before the automatic check avoids relying on those final call gaps.
