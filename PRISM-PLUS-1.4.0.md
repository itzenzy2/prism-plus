# Prism Plus 1.4.0 for Windows

This release upgrades Prism Plus 1.3.3 in place. It keeps the same app identity, profile, browser integration and executable name. Building the installer does not run it. Finish or pause running downloads and exit Prism Plus before installing.

## Download recovery

- For a paused or failed HTTP download, open **Refresh download address** from the row menu. You can paste a replacement link or choose **Refresh in browser**. The latter opens the referring page when available. With the Prism extension connected, click the same download again within two minutes and keep the dialog open.
- Browser refresh matches the filename and either the download origin or referring page origin. The site must allow session sharing under your browser capture settings. If the name or site changes, use the manual option. Headers and cookies are limited to what the extension supplies.
- Prism checks the size and available validators before replacing the link. A missing or changed stored ETag stops the refresh. Old credentials are cleared on a manual cross-origin change. Unrelated browser downloads continue through normal capture.
- **Details** offers recovery controls for failed HTTP downloads. Connection and HTTP auto changes apply to that item. HTTP/2 auto allows HTTP/1.1 when the server requires it.
- **Details > HTTP log** shows up to 100 recent records per download, newest first. These include hosts, redirects, response codes, ranges and selected response headers. They are kept in memory.

## Connections and video

- Learned server limits survive restarts until their original expiry. Workers share a cookie jar only within a transfer.
- **Settings > Video & streams > MP4 fast start** controls the extra pass to relocate MP4 metadata. It defaults to off.
- On Windows a failed Chromium cookie database read is skipped for the rest of the session. Changing the browser selection or restarting allows another attempt. Cookies supplied by the extension still work.

## When done

Choose **When done** on the status bar while downloads are active or queued. Sleep and shutdown are one-time actions with a 30-second countdown and a Cancel button. A failed, paused or removed item disarms the action. The queue scheduler retains its own settings.

## Torrents

- Set upload limits, default piece order and a seed ratio under **Settings > Connection > Torrents**. Zero upload limit means unlimited. Zero seed ratio stops at download completion. A ratio of 100% means upload as many bytes as the selected files contain.
- Open **Details > Files and limits** on an unfinished torrent to change its selection, upload limit, ratio or order. The existing speed control sets its download limit. Unchecking a file leaves data already on disk.
- Default order prioritizes the first and last pieces of each file. Sequential order requests the earliest available selected pieces. Peers can deliver pieces out of order.
- A torrent with an unmet seed target stays active and can delay the When done action. Set its ratio to zero to finish without further seeding.

## List state

The sidebar view, status filter, search and scroll position are saved in session storage. A new session follows the configured start view.
