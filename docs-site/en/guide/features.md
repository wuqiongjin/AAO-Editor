# Feature guide

This page walks through the five functional areas of the app. Button positions follow the app; the UI language can be switched in Settings.

## Projects

A **chart project** is one song: project info, audio, cover, and multiple charts (each with difficulty / level) stored together. Reopening the app returns you to the **project manager page** and its project hub, ready to continue.

**Project hub**

- **Continue**: recent projects, sortable by recently opened / recently modified / chart count / name. Click a cover to open project detail.
- **Four creation paths**: blank, duplicate, import from official chart, import from community chart. The last two need the desktop channel — see the [Bestdori community](./bestdori.md); the web version shows only the first two.
- **Duplicate**: copies audio, cover, and chart content; chart status resets to unfinished and upload records don't come along. The source picker supports search and "current / recently modified" filters; click a selected row again to deselect.

**Project detail**

- Manage every chart of the song, inspect cover and audio, and enter each chart's workspace.
- **Chart status** is derived: no upload record and not marked complete is *unfinished*; marked complete is *completed*; having an upload record is *uploaded*.
- **The chart itself is read-only once uploaded**: you can view, preview, and play it, but the note-editing entry tells you to **copy this chart** first. A copy carries no status and can be published again. **Difficulty, level and tags** can still be changed from the **Update** dialog in project detail.
- Reopening a project automatically opens the chart you last worked on (remembered per project).
- A project keeps at least one chart. Deleting a project also deletes its audio, cover, and all charts, behind a confirmation. Posts already published to the community are unaffected.

## Editing and slides

The workspace edits one chart of the current project, featuring a new compact tool rail and floating island shell for maximum canvas visibility. The top bar houses the beat snap capsule, a semi-transparent minimap sits along the canvas edge for quick viewport navigation, and the right side provides a drawer-style pattern library, note info, and playback controls.

**Note types and placement**

- Full set: single, flick, skill, left/right directional, slide, long. BPM lines and negative-BPM backflow regions are supported natively.
- Note tools are modal: pick one, then click the track to place. Single, flick, and skill replace each other; placing a directional note repeatedly on the same spot cycles its width 1→2→3 lanes.
- **Snap**: 1/1 to 1/192 presets and custom snapping — default 1/4. Placement, dragging, and pasting share the same snap; changing the snap never re-flows existing notes.
- Slides take two clicks: start node, then completion. Clicking the same beat again cancels. Dropping a directional note on a slide node splits it into two slides.

**Deep slide editing & smooth shaping**

- **Smooth curvature shaping**: dragging a slide segment defaults to smooth Bezier curvature (passing naturally through cursor and scaling proportionally near edges); hold Alt to switch back to classic triangle bow shaping. The default style is configurable in settings.
- **Same-beat node movement & neighbor-crossing reorder**: middle slide nodes on the same beat can be freely moved horizontally without locking up, and dragging a slide node past neighboring nodes automatically reorders them.
- Delete tool on a middle node turns it into a **hidden node** (the basis of SP segments); on an endpoint it removes the node.
- Delete tool on a connecting band **splits** the slide at that segment.
- Slide tool marquee, or Ctrl+E: **combine** selected endpoints into one slide.
- Mirror tool on a click or marquee: flips the whole slide across the track center by default (**left-right**). Switch to **top-bottom** in the capsule at the canvas top-left to mirror notes in time while keeping their lanes; the mode is remembered.
- Curve tool: **press and hold for about 0.2s, then drag** on empty space to use the **brush** (avoids accidental strokes; real-time sampling along the path). With a draft anchor already placed, the second click always places the endpoint at the press point. Shift+drag marquees instead.

**SP curve tool**

- 10 easing families (Sine / Quad / Cubic / Quart / Quint / Expo / Circ / Back / Elastic / Bounce) × 4 types (In / Out / In-Out / Out-In) with a graphical selector.
- Three sampling precisions: 1/16, 1/32, or 1/64 per beat, plus step endpoint interpolation.
- 18 graphical shape templates: continuous templates support sampling precision, baseline offset, envelope amplitude modulation (Fade out / Flat / Fade in), preset/freeform tuning, and smooth out sharp corners, while discrete templates keep fixed points; picking a template disables easing family / type. Double-click any parameter label to reset it to its default.
- Curve configuration is gathered into a dynamic options capsule at the top-left of the canvas (with optional pinned expansion), and you can drag slide nodes directly to stretch curves. Applying a curve to an existing slide pops up a curve apply chip on the right side of the canvas to switch live between **Replace / Along / Fill** in a single undo step (`Shift+W` also invokes it outside the curve tool).

**Pattern library**

- **Collect and browse**: select notes and press Ctrl+Shift+D to save a snippet; the dedicated drawer displays real-skin note thumbnails alongside note/beat counts.
- **Smart pasting**: click a snippet card to enter paste mode (without polluting the system clipboard), supporting "With BPM" and "Notes only" modes; ghost preview renders destination notes and dashed BPM lines in real time, avoiding redundant duplicate lines.
- **Manage and share**: snippet pinning, multi-attribute sorting (time, name, beats, notes), single/full library export (.json share envelope), conflict resolution dialog on import, and multi-selection batch actions.

**Selection, playback, markers**

- Marquee, drag, copy / paste / cut, delete, and mirror all act on the selection; undo / redo covers edits and canvas operations.
- Space plays / pauses. The workspace playback bar also supports 0.25×–2× playback speed (sharing speed and master volume with dynamic preview); with no audio, double-click the timecode and type `mm:ss` to set the chart length directly.
- Double-click the empty gutter left of the track to place a **marker**. It is pinned to a time in seconds, so BPM changes don't move it. Press Ctrl+Space to jump to the marker and play.

**Chart code**

- The toolbar's **Chart code** opens the entire chart as Bestdori-style JSON, independent of the selection. The **Note code** tool (B; Ctrl+B for the note at the cursor) looks at a single note or segment.
- Includes JSON syntax highlighting, a find & replace overlay, live validation with inline squiggly markers (plus a diagnostics popover to jump to issues), cursor line/column readout, and saved preferences for word wrap, line numbers, and font size.
- Before applying, the code is validated: it must be an array, beat 0 must hold a BPM note, lanes stay within 0–6, BPM can't be 0, directional `direction` / `width` must be valid, and so on. Errors are listed and the apply is refused.
- When several BPM notes share one beat, the code dialog groups them as a **same-beat BPM group** for editing; **Save as** exports only that group.
- Unknown fields and extension data are preserved: they are written back verbatim, so nothing drifts from the community format. Applying a full chart no longer reorders notes, and a no-op apply creates no undo entry.
- Unapplied drafts are never exported. **Save as** writes the original source text when the code hasn't been touched by canvas edits.

**Shortcuts & preferences**

- The Shortcuts page lists every function with exactly one key. Rebinding rejects conflicts, and each function can be temporarily disabled.
- Page switching: Alt+1…7 for workspace, audio, preview, assets, shortcuts, settings, etc.
- Common defaults: Space play / pause, Ctrl+Space jump to marker and play, Ctrl+Shift+D collect snippet, Ctrl+Z / Ctrl+Y undo / redo.
- Playback controls: `,` rate down and `.` rate up (step through the seven 0.25×–2× presets, stopping at the ends), `;` volume −0.05 and `'` volume +0.05 (clamped to 0–1). Works in both the workspace and the live preview; holding a key does not auto-repeat. Feedback comes from the `1×` readout and the volume slider on the playback bar. If a key was already taken in an older profile, the new function yields to "disabled" — enable it on the Shortcuts page to rebind.
- Keyboard seek: ← back and → forward (step the playback clock in seconds; factory step is 1s, each side independently 0.1–10). Works in the workspace and live preview; the first step fires on keydown, then after ~300ms it repeats every 50ms. Step sizes are on the gear next to those two shortcut rows; restoring shortcut defaults does not clear them.
- Beat snap shortcuts: factory number keys **Set to 1/N** (Bestdori mapping: `1`/`2`/`3`/`4`/`6`/`8`/`9`/`0` → 1/1, 1/2, 1/3, 1/4, 1/6, 1/8, 1/12, 1/16; `5`/`7` left free). If a digit was already taken in an older profile, the new function yields to "disabled". **Step Denser**, **Step Sparser**, and **Cycle Favorite Snaps** remain unbound by default; the cycle modal only edits the rotate list — custom 1–192 still uses the top-bar capsule.
- Note tools: F single, G flick, A skill, S left directional, D right directional, E slide, W curve, R pointer, T delete, Q mirror (left-right), K mirror (top-bottom), V paste.
- Workspace preferences: slide drag shaping style (smooth curve / triangle bow), scroll direction inversion, 3-tier time precision (0.1s / 0.01s / 0.001s), and independent SE volume control. Number fields have `+` / `−` buttons (hold to keep stepping); long dropdowns are height-capped and scrollable, and the band filter is a searchable picker.
- On macOS the shortcut table shows Ctrl as ⌘ (joined, e.g. ⌘F; physical Control still works). Left-right mirror is shown as ⌃Q and top-bottom mirror as ⌘K: ⌘Q is reserved for quitting the app, so use Control+Q for left-right mirror (⌘K / Control+K both work for top-bottom). Windows and Linux still show Ctrl.

## Preview and chart images

**Static preview**

- The chart is sliced into panels laid out horizontally and scrolled sideways; the wheel scrolls, Ctrl/⌘ + wheel zooms.
- Zoom is 30%–300% in 5% steps, default 100%. Fullscreen is available from the last toolbar slot; Esc exits.
- Markers live in the **Settings** panel: BPM marks, time marks (off / 1 / 2 / 5 / 10 s), beat lines (off / 1÷1 / 1÷2 / 1÷3 / 1÷4 / 1÷6), combo marks (every 50 combo), and mirror. Defaults: BPM and combo on, 5-second marks, whole-beat lines.

**Chart image export**

- Exports a PNG from the static preview. The filename is `<chart title>-<difficulty>-chart.png`; in the Chinese UI the suffix is `谱面图`.
- The header band is on by default and can be turned off entirely; its items are project name, chart title, difficulty + level, duration, note count, BPM, and export time, each toggleable.
- The export profile is fixed (panel size and density are decoupled from preview zoom). Above the canvas limit it first lowers density; if it still doesn't fit, the export fails with a message.
- The header band is a toggle: turn it off and you get a plain panel-only chart image.

## Simulation and video export

**Simulation playback**

- Plays like the game: scaled notes, slide/long bands matching the in-game SP green band texture, hit effects, official-style gameplay HUD, two-tier judgment text (AUTO 100% PERFECT / simulated live judgment), combo numbers, simultaneous-hit rings, and an ending results screen (`FULL COMBO!` / `ALL PERFECT!` / `CLEAR`).
- Field skin pack, AAO stage pack, and performance background are chosen independently (including custom local image backgrounds with fill modes) — **use the packs actually listed in the preview** (assets change between versions); the lane asset picker displays in a 4-column grid with live hover and focus previews.
- Background brightness is adjustable 0%–100% (default 70%), dimming the background to enhance note visibility across both live playback and video export.
- Note speed is adjustable 1–12 (default 9.5) and only affects the dynamic view.
- Speed presets run 0.25×–2×; custom input is clamped to 0.1×–4×.

**Video export**

- 1080p or 720p, fixed at 60fps.
- Format **Auto** prefers MP4 + AAC; if this machine can't encode AAC it falls back to WebM. You can also force MP4 or WebM. Forcing MP4 with only an Opus track warns that some players may not handle it.
- Audio can be disabled for a silent video.
- The song-info intro is ~6.75 seconds (7 toggleable items: cover / difficulty / title / artist / song & charter credits, etc.), followed by an ending results screen. The intro crowd sound and the ending sound can be switched off separately; BGM and key sounds are unaffected.
- The save dialog opens before export starts; long charts are encoded and written to disk incrementally to keep memory usage low. Cancelling or failing leaves no partial file behind.
- Export runs in six phases: prepare assets → mix audio → encode audio → render frames → mux the file → save the file. Audio mixing and audio encoding each have their own progress bar. It can be cancelled midway.
- Requires WebCodecs. When unsupported, the app suggests the latest Chrome / Edge or the desktop app.

## Skins and appearance

**Note skins**

- A whole-pack preset writes all six categories at once: single, flick, skill, left directional, right directional, slide.
- Each of the six can be overridden individually; the preview composes the current combination live and shows how many items differ from the preset.

**Key sound packs**

- Switch whole packs; the change applies to subsequent playback immediately, and keys already sounding pick up the new material after the next pause / replay.
- Every hit style can be previewed; directional keys are previewed at 1 / 2 / 3-note lengths.
- Key sound volume (rhythm-icon SE volume) runs 0%–100%, default 100%, and doesn't affect BGM.

**Canvas background**

- A local image, PNG / JPEG / WebP, up to 20MB; stored locally only.
- Scope: outside the track only (default — the track area keeps its original dark tone) or the full canvas (track area dimmed).
- Fit: cover (default) or contain (letterboxed).
- Opacity 0%–100%, default 55%.
- **Hide** keeps the image for one-click restore; **Clear** deletes it.

**Appearance and canvas display**

- Theme: light / dark / follow system. UI language: 简体中文 / English.
- UI scale 70%–150% (default 100%) and three UI font stacks (Geist / Microsoft YaHei / Noto Sans CJK). These affect the editor chrome only, never the chart canvas.
- Canvas display group: minimap toggle & scale (25%–200%), rhythm icon size, long-hold line opacity, simultaneous-click lines, color assist, vertical ratio, judge line offset (0%–40%), image quality (smooth / standard / HD), track color (mono / amber / cyan / vivid), line shape tiers, track line opacity, label size.
- Each group has **Restore defaults**, which resets that group only.
