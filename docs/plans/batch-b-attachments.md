# Batch B — attachments

Status: implemented 2026-12-07 (option B). Full gallery/caption parity (A) is
not done.

Batch B decides how much of the official attachment surface to absorb. It is
a product decision first: our current entry is a compact Photos/Files menu,
while the new iOS composer shows a media panel with gallery/camera, a
selection count and caption. The plan rule is the same as Batch A: review,
refine into small steps, then verify in the dev loop.

## Current App

`AgentInput`:

- the composer's `+` opens a glass menu with **Photos** and **Files**;
- Photos uses the image picker; Files uses the document picker;
- selected images/files appear as 56×56 thumbnails above the input, with a
  remove control; images are shown from their base64 data, other files use the
  document glyph + name;
- there is no camera entry, no multi-select count, no caption field, no
  full-screen gallery grid, and no drag/drop on wide layouts.

Desktop (`ComposerAttachmentPreviews` / `Composer`) is the wide reference: a
native file input, one compact attachment row with image/video/file variants,
remove/open controls, and notes. It is not a phone gallery.

The new iOS client is the phone reference: the composer's attach sheet is a
media panel with gallery/camera, selection count and a caption, not a
two-row menu.

## Options

| Option | What it adds | Cost | Risk |
| --- | --- | --- | --- |
| A — full panel | Gallery grid, camera, multi-select with count, caption, previews | High | Photo permissions, EXIF/privacy, upload size, panel layout on phone/wide |
| B — compact plus camera/count | Keep the glass menu, add Camera and a selection count, keep the existing thumbnails | Medium | Camera permission/denial, count badge geometry |
| C — keep compact | No product change; record the deliberate difference | Low | Does not match the new iOS composer's attachment affordance |

## Recommendation

**B** for this batch:

1. keep the compact Photos/Files menu as the fast path;
2. add a third **Camera** row on native, using the existing camera permission;
3. show a small count on the composer's attach control when attachments are
   selected, and keep the current thumbnails/remove control;
4. do not build the full gallery grid or caption yet — they are the expensive
   part and need a native reference capture to get right;
5. on wide/web, keep the Desktop-shaped file picker and previews; do not force
   the phone panel onto the wide layout.

A is only justified if the product needs the exact App Store attachment flow
(gallery, count, caption) rather than a fast attach affordance. C is a
legitimate product choice but leaves the new-iOS parity gap visible.

## Steps if B is accepted

1. Add the Camera row to the existing glass menu; gate it on native camera
   availability and keep the permission-denied state explainable.
2. Add a count badge/selection text to the attach control and previews; keep
   the current 56×56 thumbnail rhythm.
3. Verify Photos multi-select still returns the same attachment shape; do not
   add a caption field in this step.
4. Web/iOS verification: menu rows, camera row visibility/denial, count with
   multiple selections, remove one/remove all, and the wide file picker.

Implemented 2026-12-07:

- the attach menu has a native **Camera** row between Photos and Files;
  `useImagePicker` now requests camera permission and returns the same
  attachment shape as the library picker;
- the composer's `+` shows a small selection count when attachments exist;
- a sent non-image attachment renders in the user bubble as a file card
  (icon, name, size), not as a broken image; supported images keep their
  thumbnail. This matches the CLI's new delivery shape (images inline, other
  files by path);
- the full gallery grid and caption remain out of scope.

Verified: `yarn typecheck`; web chat-surface test still opens the Photos/Files
menu and asserts the camera row is absent on web; the dev message fixture
renders a PNG and a PDF card (`message-file-attachment`); iOS `chat-surface`
asserts Photos, Camera and Files in the menu, and the dev page screenshot
shows the file card. The count badge is implemented but has no automated
image-selection fixture yet.

## Acceptance

- `attach-camera` testID on native; existing `attach-photos` / `attach-files`
  stay.
- Web test asserts the wide menu/previews do not show a phone-only camera row.
- iOS Maestro opens the attach menu, asserts the count with two images, removes
  one, and captures the screenshot.
- No upload/protocol change; attachments keep the existing base64 shape.

## Open question

Do we need the official gallery grid and caption, or is the fast attach menu
plus camera the product choice? The default in this plan is **B**, not full
parity.
