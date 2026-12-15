# Working notes for Claude

This repo holds Trimble Connect extensions (hosted on GitHub Pages) and the floorplan
extraction work. Read this first in every session.

## How to work with the user
- **Check unclear language.** If the user's wording is ambiguous (e.g. "reminder" vs
  "later problem", which item a sketch colour refers to), ask before acting rather than
  guessing.
- **Prompt the user on parked items.** The single list is at the top of
  `floorplan-extraction/DESIGN-NOTES.md` under "PARKED / TO REVISIT".
  - Raise an item when the current work touches it (e.g. classification, doorways, hints).
  - At natural checkpoints (start/end of a session, before starting a new piece of work),
    give a short list of the open parked items and ask which matter now.
  - When the user says "park this", "remind me", "later problem" or similar, add it to that
    one list.
- **Context over fixed distances.** Prefer rules based on relationships (which space a face
  looks into, what continues either side) over hard-coded metre values.
- **Use Connect's own tools** for view management (clip box, camera, visibility); don't
  duplicate them in extension panels.
- **Assume the user's data is accurate.** Small offsets near walls are usually real objects
  (pictures, TVs), not scan misalignment.
- **Use Connect's own names** in the UI and when talking to the user: "clip box" (not
  cutting/section box), and so on, even if the user uses other words in conversation.
- **Panel text:** no small explanatory text under controls unless it's an error; put
  explanations behind a hover/? tooltip.
- **Thresholds are yours to justify.** The user doesn't cross-check measurement limits. Derive
  them from the data where possible (face scatter, point spacing) and list each one, with its
  reason, in the design notes; flag guesses.
- **Benchmark runs need a go.** Collect fixes, then ask before re-running the benchmark.
  Version output files instead of overwriting.
- **Runs cover only the latest example** (user, 2026-12-15): after a build, run only the
  most recently discussed example data, not the whole benchmark, unless asked.
- **Faces only.** Digitise wall faces that are visible; no wall-thickness assumptions.

## Repo map
- `hello-world/` – first test project extension.
- `slice-loader-test/` – project extension: reads a LAS from the project and draws it.
- `slice-viewer-test/` – 3D Viewer extension: clip box → read points from a Reality Capture
  cloud in the viewer (`rcstream.js`, Potree tiles) or stream LAS/LAZ from Explorer →
  extract walls in the browser (`extract.js`) → draw lines over the scan.
- `floorplan-extraction/prototype/` – Python reference implementation (`extract.py`),
  comparison (`compare.py`) and plotting (`plot.py`).
- `floorplan-extraction/DESIGN-NOTES.md` – decisions, findings, parked list.

## Publishing
Push to `main`; GitHub Pages serves `https://kezlar1one.github.io/connect-extensions/…`.
Manifest URLs are listed in `README.md`.
When changing a `slice-viewer-test` script, bump the `?v=` stamp on its `<script>` tag in
`index.html` so browsers don't keep the cached copy (GitHub Pages caches for ~10 min).
