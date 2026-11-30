# Changelog

Notable changes, newest first. This log starts with the update below.

## 2026-11-30

### Added

- Use the shared Steer / Queue selector to send to a running omp session. Its native queue shows pending messages and supports removal. Stop saves the text omp returns for manual recovery.

### Changed

- Move pin, unpin and archive actions for Codex and omp sessions into the session context menu.
- Mark pinned Codex and omp sessions with a small pushpin.

### Fixed

- Show the first accepted omp prompt as the session title while a reply or tool is still running. Reopening an older unnamed session can recover its title from its saved messages.

## 2026-11-28

### Fixed

- omp sessions can change models and reasoning effort from the composer or slash commands. Help, completion and the skills picker use the active engine.

## 2026-11-27

### Added

- Start and resume omp sessions in the same chat pane as Codex. The shared sidebar shows both engines, with omp pinning, archiving and restoration.

### Changed

- Show monochrome engine icons on the left of session rows. The ChatGPT icon uses a muted gray in dark mode.
- Render Codex thought summaries as readable Markdown while they stream and when reopening history.

## 2026-11-12

### Changed

- The light theme uses an opaque white conversation background, frosted-glass sidebars that let the window material's color show through (as in Claude Code), and pale gray user messages.
- Conversation layout uses tighter paragraph and list spacing and gray inline code chips while retaining the configured Tern font and line metrics.
- Your messages appear as right-aligned gray bubbles. The Activity summary reads like a muted status line with the chevron at the end, and **Fork from here** appears when you hover over a reply.
- Sidebar and composer typography continue to follow the configured Tern font and line metrics.
- The sessions sidebar opens wider by default (about 330 px, as in Claude Code). It previously opened at about half its intended width on Retina displays. A width you set yourself is kept.
- Queued messages use OMP's compact rows above the composer, with a queue icon, single-line preview, inline controls and a shared count or paused badge. The old collapsible heading and explanatory footer are removed.

### Fixed

- The sessions and topic sidebars keep their glass look while you type in the conversation, instead of graying over whenever another pane has focus. Clicking a session hands focus straight back to the conversation without a gray flash, and the tab keeps the conversation's title instead of briefly showing "Sessions".
- Question panels use the theme's fonts for prompts, choices, custom answers and buttons, including in chats already running.
- Restored the Activity summary's transparent background and left-aligned text so it no longer appears as a full-width gray button.

## 2026-11-11

### Added

- A collapsed conversation tree shows fork points and branches. Clicking a branch opens its full chat at the fork prompt. The same tree stays visible with the current branch highlighted, including when session lists omit fork metadata. Drafts, attachments and running work stay with their sessions.

- Session rows use a single status light. Working rows share a host clock, so later-started sessions flash in phase; waiting, permission, completion and failure stay steady.
- Composer footer shows native context usage, capacity and percentage, with exact counts on hover and unknown values left blank until reported. Compatible UI reloads retain per-session estimates.

### Changed

- Opening a completed task's activity keeps individual commands folded. Open a command separately to inspect its output; reopening the activity starts with those commands folded again.
- Running command and tool groups use a small text label and trailing chevron without a full-width background. Counts remain available on hover, errors keep a warning icon, and details open on demand without an automatic live preview.
- Completed activity uses a small duration label and trailing chevron, with tool counts and error details available on hover instead of in a full-width bar.
- Completed tasks fold their progress replies, public summaries, plans and tools together, leaving the final reply expanded. Live progress stays visible, and the folded history can be reopened.
- Remove the standalone terminal-result label and redundant completion banner/toast for the currently visible conversation. Background reminders and read-aware sidebar lights remain available.

## 2026-11-10

### Added

- Session rows show compact traffic lights: flashing cyan while working, yellow while waiting for input, slow red while waiting for permission, steady green for unread completion, and fast red for unread failure. Reduced Motion keeps active lamps steady.
- Completion and failure lights clear only after interaction with that result's session and confirmation that its terminal result is visible. Background completion, returning to an old open pane, refresh and UI reload preserve unread results.
- English and Simplified Chinese interfaces, slash commands, dynamic skill selection and pinned sessions. Typography follows Tern settings.
- Native owners can connect loaded Codex conversations to the fixed Weixin Chief through the workbench's private relay, with directed messages, single-use approvals and question replies.

### Fixed

- Assistant progress and commentary stay outside collapsed command/tool blocks, preserving their chronological order.
- Reserved Weixin Chief sessions cannot be resumed or modified by desktop clients; selected-session archiving skips them when choosing a replacement. Native RPC shutdown confirms that its owned process group has exited.
- Ordinary Copy uses the native text selection; copying the complete Markdown or code/output is a separately named context-menu action.

- Folder, account and notices are centered below the composer again after Tern's Reader styles stopped applying to the Codex surface.

## 2026-10-28

### Changed

- Running turns show OMP's animated working indicator, elapsed time, and shimmering label above the message box.

## 2026-10-27

### Added

- The session TOC follows the current reading position and keeps the active heading visible. Collapsed topics stay collapsed and highlight their parent.

### Changed

- Projects open the sessions sidebar while the selected conversation loads.
- The first session list loads from the index, then refreshes in the background to update stale details and find missing sessions.
- Account details load in the background, so conversations can become usable before those details arrive.
- The TOC matches the session explorer's compact rows, muted headings and neutral selection background. Long outlines fit the card as it resizes.

### Fixed

- The TOC follows scrolling promptly, keeps the first topic highlighted at fork banners and history controls, and advances when the previous reply's prose leaves the screen. Selected rows stay fully visible above the card's bottom area, including with enlarged fonts.
- The TOC indexes discussion topics across prompts. One prompt with a long reply stays one entry, related follow-ups stay grouped, and reply sections no longer fill the card. Older saved outlines rebuild with the new rules when opened.
- Clicking a TOC heading keeps it selected until the reading position changes, including short conversations and headings that share a prompt.
- Short prompts keep their reading highlight until they leave the top of the viewport.
- Topic return buttons advance correctly when the active prompt belongs to a child heading.
- Opening a session marks its row as pending while the active highlight stays aligned with the current transcript and TOC.
- Clicking **Load more** during the initial background refresh keeps the request and uses the updated page position.
- Account replies from an old connection no longer overwrite current account details.
- Session-list replies from a previous folder or connection are ignored.
