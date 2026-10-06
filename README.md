# SuspendIt

[![CI](https://github.com/viseshrp/suspendit/actions/workflows/ci.yml/badge.svg)](https://github.com/viseshrp/suspendit/actions/workflows/ci.yml)

Suspend individual tabs, Chrome tab groups, a window, or every window. Optional automatic
suspension checks eligible tabs after 15, 30, or 60 minutes of observed inactivity.
An English-only popup, context menus, and no runtime dependencies.

SuspendIt unloads each site and replaces it with a small local page. The original address and
title stay available, and **Resume page** brings the site back. The placeholder also unloads
while in the background. Manual actions work without website access. Automatic suspension
starts Off and requests optional HTTP/HTTPS access for local safety checks. There are no
runtime frameworks.

Chrome can retain an empty renderer briefly before returning its memory to the operating
system. Tests require measured memory release; see [memory troubleshooting](docs/troubleshooting.md).

<p>
  <img src="docs/screenshots/popup-light.png" width="310" alt="SuspendIt popup in the light theme" />
  <img src="docs/screenshots/popup-dark.png" width="310" alt="SuspendIt popup in the dark theme" />
</p>

<img src="docs/screenshots/suspended-light.png" width="720" alt="Yellow suspended-page placeholder with a Resume page button" />

## Install

1. Run `pnpm install --frozen-lockfile` and `pnpm build` with Node.js 22+ and pnpm 10.
2. Open Chrome's Extensions page and enable **Developer mode**.
3. Choose **Load unpacked**, then select `.output/chrome-mv3`.
4. Pin SuspendIt from Chrome's Extensions menu.

CI also produces a `suspendit-extension` ZIP artifact. Extract the ZIP before loading it unpacked.
Requires Chrome 120 or newer.

## Use

- Click the moon beside a tab to suspend it. Search by page title, URL, or group name.
- Collapse windows or groups with their chevrons. Search expands matching sections; clearing it restores your collapsed sections.
- Use a group's or window's **Suspend** button, **Suspend selected tabs**, or **Suspend all windows**. **Suspend selected tabs** applies to the tabs highlighted in the popup's window (Ctrl- or Shift-click tabs to highlight several). These actions apply to the entire group, window, or selection even while searching.
- Click the shield beside a tab to protect its site from bulk actions, and click it again to remove protection. A site is the exact hostname: `https://Docs.Example.com:8443/edit` and `http://docs.example.com/view` share `docs.example.com`, while `other.example.com` stays separate. Local files and browser pages have no shield.
- Expand **Protected sites** at the top of the tab list to see every protected site and remove one, even after its tabs close. The list stays on this device across popup closes and browser restarts.
- Right-click a web page, link, image, selection, or the SuspendIt toolbar icon and choose **Suspend this tab** or **Suspend selected tabs**. Chrome 150 and newer also show both in the tab strip's right-click menu. With two items, Chrome groups them under **SuspendIt** in page and tab-strip menus.
- Select a suspended tab and click **Resume page**, or click its title in the popup, to load the original page again.

Search and bulk controls stay visible while the tab list scrolls. Site icons come from Chrome.
Live updates retain existing rows, focus, and scroll position. Browser tests cover 500 and
1,000 tabs; see the [performance checks](docs/TESTING.md#large-tab-sessions).

Bulk actions, including **Suspend selected tabs** in context menus, keep active tabs in every
window, pinned tabs, audio-playing tabs, and tabs on protected sites awake. An individual action,
from the moon button or **Suspend this tab**, can suspend a pinned, audio-playing, or
protected-site tab. For an active tab, SuspendIt
selects a nearby existing awake tab in the same window before requesting native discard.
If no awake neighbor exists, that action is unavailable. Browser-internal pages are skipped.

Suspension reloads the page when you return; unsaved in-page state can be lost. Chrome may
refuse an individual discard. Popup results report suspended, skipped, and failed counts;
tabs on protected sites count as skipped.
Previously native-discarded tabs can be suspended again to convert them without loading their sites.
Resume saved tabs before removing the extension.
A failed context-menu action places **!** on the toolbar icon; hover over it for the reason.
Changing protection never reloads or resumes a suspended tab. Chrome cannot undo a discard,
so a tab whose site becomes protected while a bulk action is unloading it keeps its address,
reloads when selected, and counts as failed for a manual action. Automatic status reports
native discard without a confirmed placeholder separately.

If SuspendIt cannot read protected sites, or the saved list is unreadable, bulk actions suspend
nothing and the popup footer explains why. If a protection change cannot be saved, the site
keeps its previous setting. The popup reports the failure and pauses its bulk buttons until it
reads the list again, for example after **Retry**. Context-menu bulk actions and a reopened
popup use the last saved list. **Clear saved sites** appears when the saved list is unreadable.
Individual suspension and Resume keep working.

### Automatic suspension

1. Choose **15 minutes**, **30 minutes**, or **60 minutes** in the popup's **Automatic
   suspension** control. **Off** is the default.
2. Allow Chrome's requested website access for local page checks. If you decline, the last
   confirmed preference remains; an initial enable stays Off. **Allow page checks** restores
   access for a saved interval that is paused.
3. Read the automatic status beside the setting. It distinguishes waiting for fresh inactivity,
   checking tabs, skipped pages, and errors. Choose **Off** to stop pending automatic work.

The preference stays on this device across popup closes and browser restarts. Chrome may
retain page-access grants after Off; remove them in the extension's site-access settings.
If settings or scheduling fail, the automatic **Retry** button attempts recovery. A failed
save keeps the last confirmed selection and reports the error. If the select shows Off while
the status reports a saved interval, an error, or an unconfirmed read, use **Turn Off** to
save Off explicitly.
An unsaved Off can be lost after a browser restart or extension reload, which clears session
faults. If the fault also cannot be saved in session storage, even a worker restart can restore
the last saved interval. See [save-failure guidance](docs/troubleshooting.md#automatic-suspension-stays-awake).

Automatic suspension uses the same protected-site list and bulk safeguards. It also keeps
highlighted tabs, loading or navigating pages, already unloaded tabs, and tabs Chrome marks
non-auto-discardable awake. Local page checks skip inputs and editors even when empty, plus
observable media/interaction and pages that cannot be inspected completely. Work inside
inaccessible frames keeps the entire tab awake.

Only observed inactivity counts. Enabling, changing an interval, restoring access, restarting
Chrome, or recovering from sleep or uncertain timing starts a fresh interval. Alarms can be
delayed, and large sessions defer candidates to later checks. Off cancels pending automatic
work, but a browser call already dispatched may finish. If Chrome has already unloaded a
page, its address is kept and the status reports the partial result.

Page checks cannot detect every private unsaved state or capture managed by another page,
extension, or application. Protect sites used for calls, screen sharing, or unsaved work, or
leave automatic suspension Off. Read the [checks and limits](docs/architecture.md#page-inspection-and-capability-limits)
and [automatic troubleshooting](docs/troubleshooting.md#automatic-suspension-stays-awake).

## Project structure

| Path | Purpose |
| --- | --- |
| `entrypoints/background/` | Shared native discard requests, context menus, site protection, inactivity scheduling, and bounded page checks |
| `entrypoints/popup/` | Tab controls, protected sites, automatic setting/status, written in HTML/CSS/TypeScript |
| `entrypoints/suspended/` | Lightweight local placeholder and Resume button |
| `entrypoints/shared/` | Tab/site rules, automatic schemas and fixed status text, theme, and reused utility functions |
| `public/icon/` | SVG source and PNGs at 16, 19, 32, 38, 48, 96, and 128 pixels |
| `scripts/`, `tests/`, `.github/workflows/` | Build verification, browser tests, CI and releases |

## Development

Requires Node.js 22+ and pnpm 10.

```sh
pnpm install --frozen-lockfile
pnpm dev
```

```sh
pnpm build       # .output/chrome-mv3
pnpm quality     # TypeScript and Biome
pnpm test        # Unit/integration tests with coverage
pnpm test:e2e    # Production extension in isolated Chromium
pnpm package    # Verified installation ZIP in .output
```

Install the test browser once with `pnpm exec playwright install chromium`.
Run `pnpm icons:generate` to regenerate PNGs from the icon design.
Smoke and package checks report shipped JavaScript and ZIP sizes without enforcing size limits.

See [testing](docs/TESTING.md), [architecture](docs/architecture.md), [privacy](docs/PRIVACY_POLICY.md),
[memory troubleshooting](docs/troubleshooting.md), and [reused foundations](docs/reuse.md).

## CI and releases

CI checks types/lint, unit/integration coverage, the actual extension in Chromium, manifest
permissions, and package contents. Successful `main` builds upload the extension ZIP. Coverage
reports are always available as CI artifacts; Codecov upload runs if `CODECOV_TOKEN` is configured.
Browser artifacts include light/dark screenshots, logs, and the 500/1,000-tab benchmark report.

Push a tag such as `v1.0.0` to create a draft GitHub release. Publishing that draft runs the
checks again, derives the manifest version from the tag, and attaches the installation ZIP.
This follows TabMD/nufftabs' release flow. Chrome Web Store submission remains a separate action.

MIT licensed. See [LICENSE](LICENSE).
