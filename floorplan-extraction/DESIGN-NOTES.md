# Floorplan extraction – design notes

Status: concept only, no prototype yet. Last updated 2026-12-11.

## NEXT SESSION (agreed 2026-12-09)
**FIRST, before anything else:** remind Kieran to free up C drive space (asked 2026-12-15).

0. **Reality Capture tiles as a source** – BUILT 2026-12-11 (`slice-viewer-test/rcstream.js`),
   probe removed. Verified offline against a Potree 1.7 tileset built from Slice.las (split
   hierarchy, rotated boxes): kept points identical to a brute-force filter. **Live test 2026-12-11 (small slice cloud):**
   works. 146 tiles, 3.84 M points / 66 MB read, 1,224,086 kept, 13.8 s (about 4.8 MB/s, so
   likely download-bound: try more parallel tile fetches). Large cloud (2.3 GB source): 273 tiles,
   13.2 M points / 227 MB read (about 10% of the file), 2,076,619 kept, 41.7 s (vs 71.4 s for
   the whole LAS stream; the box was probably not identical, since 1.22 M were kept then).
   5.4 MB/s vs 33 MB/s for the single LAS download, so it's limited by the number of requests:
   parallel fetches raised 6 → 16. **With 16:** similar box, 244 tiles, 214 MB, 11.8 s
   (about 18 MB/s, 3.4× faster; about 6× faster than streaming the whole LAS).
1. Back to the **core wall-finding logic** and improve it.
   - **Short walls (user, 2026-12-11):** a wall probably can't be shorter than some length.
     Today: walls with < 0.30 m of scan are dropped *unless they touch a longer wall*, so
     fragments sitting on a long line survive. Tighten by context: keep a short piece only as
     a real return/nib (meets a wall at a corner, or links two walls); drop short pieces lying
     along or just beside a longer wall.
   - Many small segments along one line (fitted pieces + gaps) made "Not a wall" painful:
     consider clicking selects the **whole wall** (all its segments), not one piece.
   - **Grow a selection to connected short stubs (user, 2026-12-11):** when a line is
     selected for Not a wall, also pick up the short perpendicular pieces joined to its ends
     (the little returns/corners hanging off it). Probably unnecessary once the short-wall
     rule is tightened; decide after that.
2. Then decide **scope for user review**: whether and how users confirm or edit proposed /
   uncertain sections (ties to parked item 2).

## BENCHMARK SET (started 2026-12-15)
`benchmark/`: LAS slice + manual DXF pairs, scored by `benchmark/bench.py` (Python and browser
versions, all wall/angle modes). Re-run after every wall-logic change; results in
`benchmark/results/`.
- **rm5** (single room, closed polygon, straight lines, not forced 90°): straight/exact gives
  96.1% recall of all manual length (99.8% where the scan has points), 100% precision, median
  offset 3 mm (p90 5 mm), corners within 6 mm, edge angles within 0.16°. Python and browser
  identical. The only miss is a 0.56 m stretch of the top wall with no scan points at all,
  which the tool proposes rather than draws. All four modes score the same on this room.
- **35al** (multi-room 15 × 26 m, 13° wing, 0.43 m thick slice; closed room polygons, doorways
  not shown). First score (straight/exact): recall 56.0% (70% where scanned), precision 49%.
  Causes: main direction came out 2.2° off grid (average pulled by the 13° wing and clutter),
  so square walls were fitted skew and split into stacked pieces; long faces split into
  short pieces were set aside as wall-hung objects with a "wall behind" drawn in a recess.
  **Fix 1** (object rule compares scanned length of both face lines): 56.0 → 56.5%.
  **Fix 2** (main direction = strongest histogram peak, refined ±3°): recall 72.3% (89.0%
  where scanned), precision 57.4%, offset p90 13.8 → 6.2 mm, review items 171 → 124.
  rm5 unchanged; slice1 recall (scanned) 88.0 → 89.7%.
- **slice1** added as a pair (original Slice.las + manuallinework.dxf).
- **Rule (user, 2026-12-15):** don't re-run the benchmark after a change without asking;
  collect fixes and get a go first. Version output images (no overwriting).
- **Pending fixes (collected 2026-12-15, waiting for the user's go; user still adding):**
  3. No stacked lines: never two parallel lines within ~30 mm; keep best evidence
     (fitted > wall object > assumed > check > proposed).
  4. Proposals may not cross open floor (must follow walls/scan points).
  5. No duplicate or tiny proposals (same corner proposed 3×; tiny proposed/check pieces
     absorbed into their wall).
  6. Off-angle stray fitted lines that disagree with neighbours: drop or flag.
  7. Floor plan, not loose linework: drop short loose interior lines not connected to the
     outline; keep lines loose only because of scan gaps, joined as assumed/proposed.
  8. Close corners between walls at any angle (extend to intersection); rename angle modes
     "As scanned (any angle)" / "Snap near-square (±2°)" / "Force 90°".
  9. One line per wall run (absorb tiny assumed stubs into the fitted line; 118 of 181
     assumed lines in 35al v2 are < 10 cm); short pieces only survive as real returns.
  10. Flatten small projections (door sills, architraves/frames, jamb nibs, ~20 × 50 mm):
     today nothing targets them; a face offset > step_tol (15 mm) becomes its own wall with
     step returns, and the "touches a wall" loophole keeps the stubs. Rule: a bump whose
     depth and width are both small (depth vs face scatter; width small relative to the
     wall run – exact limits to derive and list) is absorbed into the wall line.
     **Tune carefully (user, 2026-12-15):** settings must be specific so a sill/frame is
     never confused with a real nib, return or column. When built, check every pair: list
     each flattened bump (position, depth, width) and eyeball them on an overlay.
  Fixes 3–10 built in the browser engine and run as v3 (2026-12-15); user eyeballing v3.
  **Fixes 11–13 built and run as v4 (2026-12-15, browser engine; engine now takes z).**
  Built thresholds (GUESSES unless noted): height bands 8 over the slice's 0.5–99.5% z range
  (skipped if under 0.10 m thick); a face is "top-only" under 0.30 cover (35al: clutter tops
  1–2/8, walls 8/8, walls behind furniture 3–4/8, curtain 4/8; a first try at 0.6 dropped real
  walls); face_tol 15 mm; top-only face dropped if a full-height parallel face is within 0.80 m
  behind it (within 0.40 m only when the band between is filled, so the other face of a wall
  doesn't count), or if a second top-only face runs alongside within 0.40 m (both edges of a
  bench/desk top); else flagged check. Fix 13: partner 0.05–0.40 m, band filled ≥ 40% → object
  top; same wall run = collinear fitted piece within 3.0 m; outline test = scan 0.4–3.0 m on
  both sides.
  **Next round (collected after v3, no re-run until the user says go):**
  11. Proposed lines are solid, not dashed (user: the dashes leave small gaps and don't
     look consistent). Tell them apart by layer and colour only. User confirmed: all
     layers solid for now, doorway gaps included.
  12. Faces that only show at the top of the slice are not walls (35al SE corner, v3).
     Walls there have points in all 8 height bands of the slice (0.47–0.91). The window
     sill/ledge front (60 mm in front of the wall), the blind line, the diagonal desk edge and
     its 1.3 m straight part only show in the top 1–2 bands (z 0.82–0.91). Rule: measure each
     face's height coverage (share of the slice's height bands with points). Under 50% with a
     full-height face behind it (parallel, overlapping, within ~0.8 m): drop it. Under 50%
     with nothing behind: flag as check, not drop (a wall behind a sofa may only show its
     top). The 50% is a GUESS with a wide margin (walls 100%, these 12–25%). The engine needs
     z passed in as well as x/y; today it gets x/y only. The slanted proposals and the
     proposals at y −19.40…−19.48 hang off these pieces and should go with them.
  13. Lone faces don't reach for walls (35al interior benches, user 2026-12-15). A low, thick
     object (bench) gave a short fitted stub plus a long proposed line out to the far wall.
     User heuristic: a real partial/dividing wall inside a room shows both faces; a single
     face meeting a long wall is unlikely to be a wall. Rule, for free-standing pieces only
     (neither end already joined to a wall, not part of the outline, so exterior walls seen
     from one side and scan-gap pieces are untouched):
     a) Look for a partner face: parallel, facing the other way, 50–400 mm away (GUESS:
        normal wall thickness range), overlapping at least half its length.
     b) No partner: no corner extensions or gap proposals from it; flag it as check.
     c) Points filling the band between the two faces mean we are seeing the object's top
        (a wall cut by the slice shows two faces with an empty middle): drop it as an object.
     Works with fix 12 (a top-only face is usually also a lone face). Slice height choice
     makes this worse, and real users will hit it.
  **Fixes 14–16 built, run as v5 on 35al only (2026-12-16), on branch `claude/fixes-14-17`;
  goes live after the user's review.** Built extras: proposed lines never cross a fitted/assumed
  line (checked again at the end); fix 14 drops all proposals leaving a check piece, incl. ones
  along it; fix 15 partner search starts just above stack tol; fix 16 opening 0.60–1.20 m.
  **Round after v5 (live test, user 2026-12-16, "silly little lines in middle of room"):**
  18. Free-standing groups, not just single faces: a free-standing object in a room came out as
     fitted + two long assumed + a possible-wall line running past it + an unwanted piece. Fix 13
     misses it because the pieces touch each other (assumed lines count as joined). Rule: find
     connected groups (fitted/assumed/objects) that touch nothing outside the group, with scan
     on all sides (inside a room). Keep only if it has a proper wall pair (two faces 70–400 mm
     apart, empty between); otherwise drop the group (top-only or filled) or mark it Assumed
     Unwanted, and remove its assumed/possible lines.
  19. "Wall behind object/furniture" lines need a wall to continue: only draw the assumed or
     possible line behind an object when a fitted wall continues past the object on at least one
     side, on the same line. Mid-room there is none, so no line.
  Needs the slice to check: ask the user for "Download point cloud slice .LAS" of that spot.
  20. See-through gaps aren't walls: a possible-wall line bridged a ~4 m gap from a joinery step to
     a wall step, while the real wall behind it was scanned right through the gap. Rule: drop a
     gap proposal when a fitted wall behind it (parallel, within ~1 m, GUESS) covers the gap —
     the scanner saw past it, so nothing stands there. (Today the open-floor check skips
     proposals that lie on a wall line.)
  Second screenshot also: curtain (wavy, tall in plan) cut into fitted/assumed/possible pieces →
  fix 18; desk edge stays Fitted Wall in the live slice, likely because a thinner slice makes a
  desk apron fill the slice height (fix 12 can't tell) → fix 18 (free-standing, no wall pair).
  21. (built, held) Reality Capture tile index read in parallel, with progress (was one index
     file at a time).
  22. Read only the tile levels we can use: the engine thins points to a 1 cm grid, so octree
     levels whose point spacing (cloud.js `spacing` / 2^level) is finer than ~5 mm (half the
     voxel) add download time but no detail. Stop the walk there. Live case: whole-floor box,
     696 tiles / 440 MB, 9.5 M points kept. Expect the deepest level(s), which hold most of the
     bytes, to drop out. Check the result looks the same before shipping.
     (built, held; user chose 2026-12-16) Rule: read down to the first level whose spacing is
     5 mm or finer, then stop. Tested on tiled copies built like Connect's: 35al sl2 every level
     63 MB / extract 5.0 s / recall 65.6 %; 3.8 mm level 23 MB / 1.4 s / 65.5 % (same drawing);
     7.7 mm level 8 MB / 0.7 s / 58.4 % (no wall points lost, ~6 m flipped to Assumed Unwanted by
     the "not connected" rule). 35al at the 5.7 mm level: 45 MB vs 173 MB, recall 64.1 vs 70.7 %,
     same cause. Threshold 5 mm is half the 1 cm engine grid (derived); coarser is parked (item 32).
  23. (user, 2026-12-17, live 1.87 M-pt classified cloud) A wall that steps out by a short return
     and runs on slightly off-angle was flagged as check (red), then "wall behind furniture" took
     it for furniture and drew a long Possible Wall line from the upper wall straight on through
     empty space (plus a cyan line). Rules: (a) a piece joined to a wall line by a return at
     its end is a step in that wall, not furniture: no "behind furniture" line for it, and not
     isolated; (b) ties to the "not connected" fix (list item 6). Needs the slice .LAS to check.
     Slice sent (thick, 0.79–1.51 m): the false line was a bench/cabinet front at x 1.70, 0.29 m
     in front of the east wall, points only in the lower 4/8 bands; the wall behind is seen
     above it. BUILT (held, branch claude/fix-23): a face that stops below the slice top, with a
     parallel fitted wall behind it (stack tol < gap ≤ top_behind_max 0.80 m) seen in a higher
     band along the same stretch, becomes an object (Assumed Unwanted) and its connectors go.
     Two faces of one wall reach the same top, so no lower bound at wall thickness. Guard for
     window sills: skip if a full-height wall continues on the same line (within run_reach).
     Run on this slice only: bench line now Assumed Unwanted, corner closure gone.
     Benchmark v6 (js straight/exact, base = main vs fix 23): recall unchanged on all four;
     precision 35al 0.708 → 0.727, sl2 0.515 → 0.527, rm5/slice1 unchanged; 35al review 70 → 60.
     Fitted → Assumed Unwanted: 35al 3.0 m, sl2 1.6 m, none on the manual lines.
  **Layers (user, 2026-12-16):** FP-FITTED-WALL "Fitted Wall" (green), FP-ASSUMED-WALL "Assumed
  Wall" (cyan), FP-POSSIBLE-WALL "Possible Wall" (magenta), FP-DOORWAY "Doorway" (yellow),
  FP-ASSUMED-UNWANTED "Assumed Unwanted" (red) = check pieces + wall-hung objects merged.
  Glazing moved to ACI 140 so it doesn't share yellow with doorways. Engine kinds unchanged.
  **Round after v4 (35al centre, user 2026-12-15; next build runs on 35al only):**
  14. Check pieces don't sprout proposals: drop proposed/doorway lines leaving a check
     (isolated) piece, unless they lie along it (fix 13 did this for lone faces only). 35al:
     door leaf at x 3.92, top-only line at y −6.89, check piece inside the recess at y −6.08.
  15. Thin free-standing pairs are objects: two faces under 70 mm apart (GUESS: thinnest real
     partition ~75 mm) → drop with their connectors. The fill test can't resolve under 80 mm
     on its 25 mm grid. 35al: 50 mm cabinet side at x 2.95–3.00 with proposals off both ends.
  16. Matching gaps on both faces of a wall are an opening: mark as doorway gap (up to ~1.2 m,
     GUESS) instead of proposing to close them. 35al: 1.0 m and 1.5 m proposals along both faces
     of the x 2.25/2.35 wall where a door stands open (swing arc at y −7.4).
  17. Furniture inside a recess (35al x 0.9–2.1, y −5.8…−6.4): slanted fronts 1–2° off grid,
     stacked near-parallel lines and proposals across the recess. Fixes 14–15 remove part;
     the rest is parked item 24 (full-height joinery).
  Score with the browser engine (fast); Python only for unported features.
- **Thresholds (user, 2026-12-15):** the user relies on Claude to pick measurement limits
  (e.g. the 30 mm) and is not cross-checking them. When building: derive each from the data
  where possible (wall-face scatter, point spacing), and keep a table here of every
  threshold with value, source/reason, and a flag where it is a guess.

## PARKED / TO REVISIT (single list – details further down)
1. **Classification doesn't affect the extension yet.** Hiding classes in the 3D Viewer
   (e.g. only wall + doors) changes nothing: the extension streams the whole original
   LAS/LAZ from the project and uses every point in the cutting box. Needs a classified
   LAS/LAZ exported to the project + a class filter while streaming (e.g. wall 202, doors 206).
2. **Hints and manual edits in Connect** – how users draw "wall here / glazing / not a wall /
   ignore", accept or reject proposals, edit lines, and keep edits for re-runs.
   **Direction (2026-12-11):** final line edits happen in CAD (the DXF carries status layers),
   so there's no line-by-line approval in Connect. Connect only takes *input that changes the
   extraction*: pick modes (ignore area = polygon of clicks, not a wall = click nearest line,
   wall here / glazing = two clicks), drawn as dashed markups, then re-run on cached points
   (no re-download). Same semantics as the Python hints. Save as a JSON file in Explorer per
   cloud and slice height. Maybe read Connect's own markups instead (needs a probe). Planned
   after the wall logic and DXF export, and only if CAD clean-up proves slow.
   **2026-12-11:** after a run the user **chooses**: export the DXF straight away (finish in CAD)
   or refine in the tool first (accept/reject proposals plus the click modes), with export
   available at any point. Mock-up: design canvas "Floorplan review tool mock-up".
   **Built (test) 2026-12-11:** "4. Review" in slice-viewer-test with **Not a wall** only:
   pick → nearest drawn line highlighted (3 parallel red markups) → Remove (Enter) / Cancel (Esc)
   → grey dashes + red cross; change list with Undo (Ctrl+Z); Re-run on cached points keeps
   removals (matched by geometry, 2 cm). Keys: 1 review, 2 not a wall. A new cut clears changes.
   Not yet tested live in Connect.
3. **Doorways** – currently left as gaps; users will want different behaviour. Gap width
   alone is not a reliable door test (a door-sized gap at x≈3.65 was wall).
   **Reminder (2026-12-11):** user to supply Australian standard door sizes (leaf widths,
   heights, frame/opening allowances; e.g. the common 720/770/820/870 × 2040 mm leaves, to be
   confirmed) so door detection can use them – as a likely-size prior combined with context
   (frame returns either side, door-height slice evidence), not as a fixed-width rule.
4. **Context over fixed distances** – remaining numeric limits to convert to context rules
   (assumed gap/corner 0.30 m, proposal reach, object 15–100 mm & ≤ 2 m, step 15 mm,
   piece-break spacing, doorway width).
5. **Corridor face question** – 1.4 m stretch at y≈−0.71 (door-height slice) classed as a
   wall-hung object: object or wall? Need a context clue to tell them apart.
6. **Browser version catch-up** – realistic (multi-segment) walls, off-grid walls, hints.
7. **LAZ speed** – decode chunks in parallel (web workers); confirm Connect download links
   allow range requests (live test with a .laz in the project). Small .laz is already in
   the project; user chose to leave the live test parked (2026-12-09).
8. **Reuse cut slices** – save a cut slice back to the project so big scans stream once.
9. ~~**COPC**~~ – CLOSED 2026-12-16 (user agreed): Reality Capture tile reading with the 5 mm level cap gives the same box-and-detail reading.
10. **Reality Capture API** – waiting on Trimble (read points/tiles inside a box).
    **Workaround found 2026-12-09:** `API.viewer.getPointClouds()` returns `{id, url}` for each
    Reality Capture cloud shown in the viewer. The URL is a signed (read-only, folder-wide,
    ~1 week) link to a **Potree 1.7** tileset `cloud.js` – readable from the extension, no
    token needed. See "Reality Capture tiles" section below. Undocumented: may change.
11. CLOSED (removed by user 2026-12-16) **Cutting box "Done"** – check whether confirming the box in the viewer matters.
12. CLOSED (done) **Export** – DXF download BUILT 2026-12-11 (R12 ASCII, metres, Python's layers/colours,
    lines at the slice's median Z; removed lines left out; validated with ezdxf). Still open:
    save back to Connect, layer names to match FXL codes (item 18).
13. **Connect may load/refresh more slowly with the custom extensions** (user observation,
    2026-12-09). Check: how many test extensions are enabled (Hello World, Slice loader test,
    Slice viewer test), whether each loads at page start, what each pulls in on load
    (Workspace API script, extract/LAS/LAZ code; laz-perf loads only on first LAZ use), and
    compare load times with them disabled.
14. CLOSED (removed by user 2026-12-16) **Before release: hide the event log** in the extension panel (keep it available for
    troubleshooting, e.g. behind a "details" toggle, but not shown by default).
15. CLOSED (removed by user 2026-12-16) **Uploads from TBC / TRW** – check which file format Trimble Business Center and Trimble
    RealWorks produce when publishing a point cloud to Connect from inside the software (LAS,
    LAZ, RWP, TZF, E57…?), and whether the extension still finds, streams and extracts it
    correctly (2026-12-09).
16. **Set Concise mode** – user was told to ask Claude to switch its replies to Concise mode
    (2026-12-11). Raise this when the user is ready.
17. CLOSED (done: readout hidden) **Production build: hide the cutting-box readout** (Slice Z / X / Y / rotation) in step 1
    and the **extraction results table** (points, time, walls, to review, objects): collapse it or
    put it behind a hover icon (2026-12-11),
    (2026-12-11). Show only the thickness, and only if users end up defining it. Related idea:
    the tool may set its **own standard thickness** inside the user's box (e.g. always extract
    about 100 mm) so performance and results are consistent.
18. **.FXL feature library integration** (2026-12-11) – linework should carry features so
    TBC applies the right layers / line styles. Options, undecided:
    (a) map FXL feature codes to our line types in Connect before running (user loads the
    .FXL, picks a code for wall / glazing / assumed / proposed…), and export with those codes;
    (b) leave mapping to TBC (it maps codes on import).
    A cheap first step for either: make export layer names configurable so they can equal
    the FXL codes.
    **Research 2026-12-11:** TBC's native route is *codes on points*: import points with a code
    column (P,N,E,Elev,Code) and run **Process Feature Codes** with the FXL; it builds
    linestrings with the FXL's layers/line styles. New lines start via a start/end control
    code or a string (instance) number on the code (e.g. WALL1, WALL2). So the export that
    carries features is a **coded-points CSV** (each wall polyline's vertices, code = user's FXL
    line code + instance number), alongside the DXF for CAD. DXF alone can't hold features;
    TBC can assign a feature to an imported linestring by hand (line properties). FXL is a
    text/XML library, so the extension could read the user's FXL to offer its line codes in
    the mapping step. **Built (test) 2026-12-11:** step 3 "TBC feature codes": Load FXL → map
    each line type to an FXL line code (pre-mapped when the feature's layer is one of our
    FP- layers; mapping remembered in the browser) → Download coded points (CSV, P,E,N,Z,Code,
    code + string number, chained polylines). Needs a TBC Process Feature Codes test.
    **To do (user):** finalise the ~5 output line types/layers and their names, and ship a
    **default .FXL** matching them, so users without their own library can use ours.
19. MERGED into 30 (same cause: the viewer holds keyboard focus; user 2026-12-16) **Enter on the first Remove** (2026-12-11) – keyboard focus stays in the viewer after a
    pick until the user has clicked in the panel once; after that the panel can pull focus
    back and Enter works. Ideas: (a) habit: turn tools on with the panel button (counts as
    that click); (b) probe `API.viewer.addIcon` – a ✓ icon placed beside the selected line in
    the viewer, if Connect reports clicks on icons, could act as an in-viewer Remove button.
    A popup button over the viewer or a fake click is not possible (browser/Connect limits).
20. CLOSED (done: "Load your selection") **Name of the step 2 button** (2026-12-11) – currently "Load point clouds" (it only fills
    the list). User floated "Process" or similar; revisit the wording, possibly with the list
    filling itself automatically so no button is needed.
21. **Clicks on empty space** (2026-12-11) – `viewer.onPicked` gives `{}` (no position) when
    the click hits no scan points. In a thin slice the floor is clipped away, so area corners
    in open floor don't register; only clicks on wall/furniture points do. Ideas: a pickable
    flat surface at slice height (e.g. a generated model via addTrimbimModel), or corners
    snapped from lines. For now the panel tells the user to click on points.
    Tried `viewer.activateTool("reset")` when a review tool turns on (2026-12-11): made line
    picking *worse* (only exact hits on points) – reverted. Whatever tool Connect had active
    before (showed a "Face" snap marker) seemed to help picks reach the scan. Worth probing
    which tool/snapTypes give snapping (ToolOptions.snapTypes; names not documented).
22. CLOSED (done: Accept / Review + Edit flow) **Panel order: review then export** (2026-12-11) – export buttons currently sit in step 3,
    so after reviewing in step 4 the user has to go back up. Decide the flow. Suggestion:
    1 Clip box · 2 Use Point Cloud · 3 Extract walls · 4 Review (optional, collapsible) ·
    5 Export (Download DXF, Save to Connect, TBC coded points) – step 5 shows as soon as
    walls are extracted, so "export straight away" is just skipping 4.
23. **Export file names** (2026-12-15) – default names (`floorplan-YYYYMMDD-HHMM.dxf`, the
    coded-points CSV) should follow the point cloud file name and/or the project name, so
    exports are easy to match to their source.
24. **Full-height joinery** (2026-12-15) – 35al SE, x 0.55–2.55: a cupboard/bench box
   200 mm off the south wall shows over the full slice height, so fix 12 can't tell it from a
   wall. The manual ignores it. Ideas: check above the slice (does it reach the ceiling?), or
   leave it to "Not a wall" in review.
25. CLOSED (user 2026-12-16: not trying to fix mirrored surfaces) **Mirrors** (2026-12-15, 35al sl2) – reflections show as ghost walls behind the mirror,
   which then trip the "inside X / behind Y" rules. User: the tool can't be expected to
   separate them. Idea for later: test a candidate face as a mirror by reflecting the points
   across it and checking they match the room in front.
26. **Class mapping / renaming** (2026-12-15) – a way to map or rename point classes (e.g.
   Trimble 202/204/206) to wall/column/door. Later; users must never have to do it.
27. **Line draw height** (2026-12-16) – the "Draw lines … below box top" control is hidden;
   lines draw 5 mm below the clip box top (was 1 mm; user 2026-12-16 saw half the lines hidden). Find a default that always shows the lines above the
   points (user: "figure out default setting that always works").
28. **Tool name vs doorways** (2026-12-16) – REMIND the user: no doorway training done yet, so
   the tool is really wall extraction. Raise renaming it (now "Floorplan Extraction") to reflect
   walls, until doorway work is done.
29. **Bring back the stats box** (2026-12-16) – REMIND the user: the results box (Points, Time,
   Walls, To review, Objects) is hidden for now (stats still in the Alpha event log).
30. **Hotkeys need a click first** (includes item 19, Enter on the first Remove) (2026-12-16) – review keys (1, Enter, Esc, Ctrl+Z) only work
   after the panel has been clicked, because the viewer holds keyboard focus. Fix so they work
   straight away; the "Keys (click this panel first)" hint is hidden (users won't follow it).
31. **Doorways from multi-height slices** (long term, user 2026-12-16) – door detection needs a
   thicker clip box covering door height and above. Run 2–3 slices at different heights: a gap in
   the wall lower down that is closed at the top slice (the head above the door), with the same
   width at 2 or more heights, suggests a doorway. Ties in with item 28 (tool name) and fix 16.
32. **Can the tile cap go coarser?** (to do, user 2026-12-16) – the Reality Capture read now stops
   at the first tile level at 5 mm or finer (3.8 mm on 35al sl2). On 35al sl2 the next level up
   (7.7 mm) cut data to 8 MB (vs 23 MB) and found the same wall points, but ~6 m of wall flipped to
   Assumed Unwanted via the "not connected" rule. Review more examples to see if ~7.7 mm is enough
   (likely tied to fixing that rule).
33. **Explain LAS 1.4 for classes** (to do later, user 2026-12-17) – live test: Unnamed.las from
   TBC came as LAS 1.2, point format 2, classes only 0/1, so the TBC classes (202 wall etc.) were
   lost: formats 0–5 hold codes 0–31 only. Give users an explanation (tooltip/help, and maybe a
   note when a 1.2–1.3 file has only 0/1) that class-based features need a LAS 1.4 export
   (point format 6+).

## Goal
Take a horizontal slice of a point cloud and digitise linework from it automatically, with
user review. Some manual input is fine for getting the slice.

## Decided
- **Faces only.** Digitise the wall faces that are visible in the scan. The tool makes no
  assumptions about wall thickness, hidden faces or unscanned rooms.
- **Assume good scan coverage.** Automatic gap filling stays modest. Areas with poor
  coverage are not resolved automatically.
- **Proposals need confirmation.** Where a closure is uncertain, the tool may propose a
  line, but nothing proposed is kept or exported until the user accepts it.
- **Doorways stay as gaps for now.** Users will want different behaviour (closed, open,
  marked as openings). **Revisit later.**
- **Trueness modes** apply to fitted lines:
  - Exact: each line's own best fit; corners where the lines intersect.
  - Best fit: snap to the building's main grid (0/90°) within a tolerance; keep clearly
    angled walls true.
  - Standardised: force every wall to 0/90° relative to the main direction.
  - Report the maximum deviation from the scan for each line so the cost of snapping is visible.

## Workflow (decided 2026-12-09)
The tool is a 3D Viewer extension. Step 1 sets the slice itself, replacing the manual
cutting-view tool:
1. **Set slice:** user clicks the floor; the tool sets a section box from floor + offset to
   floor + offset + thickness (consistent presets, e.g. +1.0 m, 100 mm), switches to a
   top-down orthographic view. Option: several floor clicks averaged, warn if uneven.
2. **Get points** for that box (route still open: TRCPS API box/Z-range query if granted;
   otherwise a matching pre-cut file from Explorer, or a viewer snapshot).
3. **Fit** wall faces automatically.
4. **Review** proposals (accept/reject/edit).
5. **Export** (DXF) and/or overlay in the viewer.
Slice parameters (floor Z, offset, thickness, XY extent) are stored with the result so it
is repeatable, and they define the API request if TRCPS read access is available.
To verify: point picking returns exact points on point clouds; section box API parameters.

## Automatic (strong scan support only)
- Fit wall faces to points.
- Bridge small collinear gaps where both sides clearly line up (limit to be tuned, ~1 m).
- Extend near-meeting lines to exact corners.
- Ignore clutter: open door leaves (short, off-angle), furniture, stray points.

## Still open
- Where the slice comes from: an exported LAS/E57 slice (accurate) or a viewer snapshot
  (all inside Connect, lower accuracy), or a Reality Capture data API if one exists.
- Where review happens: a 3D Viewer extension or a standalone page.
- Output format: DXF polylines (to match the manual workflow) and/or an overlay in Connect.
- Coverage threshold and gap limits, to be tuned on real data.

## Data source research (2026-12-08)
- 3D Viewer Workspace API can display/style point clouds but cannot return points.
- No public Reality Capture (TRCPS) read API found. All public integrations publish *into*
  TRCPS (TBC, RealWorks, FieldLink, Perspective). Tekla/Revit stream tiled data from TRCPS,
  so a read/tile service exists, but it is not documented for third parties.
- Geospatial Technology Partner Program says to request Connect API access and TRCPS
  extension access. That likely means publishing; read access is unconfirmed. Draft enquiry
  prepared for geospatial_tech_partners@trimble.com (key asks: return points? region/box
  query? callable from an extension with the user's token?).
- Standard Connect API needs a company-domain Trimble ID and a non-personal Connect licence
  (Developer Console app).
- Working route meanwhile: pre-sliced LAS uploaded to Connect Explorer, read via the Connect
  REST API.

## Processing architecture (leaning)
- Prototype/tune the algorithm in Python with Claude using attached sample files.
- Production: port to JavaScript and run in the browser inside the extension (no server,
  data stays between Trimble and the user's browser, hosting stays on GitHub Pages).
- A separate processing server only if browser capacity becomes a limit.

## Prototype v1 (2026-12-09) – `prototype/extract.py`
Run: `python extract.py Slice.las --out result --mode best|exact|ortho`
(`compare.py` scores against a manual DXF, `plot.py` draws an overlay.)

Pipeline: 1 cm downsample → local direction at two scales (60 mm and 150 mm) → main
direction → group points into 0°/90° families (looser line test) and off-grid (strict) →
per family, find wall-face offsets (histogram peaks) → split into runs at gaps > 0.30 m →
fit per trueness mode → drop short unconnected runs → join corners/T-junctions per free end
(auto ≤ 0.15 m, propose ≤ 0.60 m) → propose collinear gaps 0.30–1.50 m (0.70–1.00 m tagged
as doorway, left open) → flag lines connected to nothing (possible furniture).

Results on Slice.las vs manual DXF (best-fit mode):
- Recall 96% of scan-supported manual length; no miss longer than 0.3 m.
- Precision 86%: the extras are real faces the manual skipped (exterior face top-left,
  bench, partition stub, a dotted "ghost" streak at x≈7.66).
- Where both exist: median 5 mm apart, 90th percentile 13 mm.
- 64 lines, 26 corners joined automatically, ~34 proposals to review, 3 doorway gaps.
- Runs in about 2 s for 546k points.
- Trueness cost example: a 1.48 m face is truly 1.26° off grid; snapping it costs 42 mm.

Refinements to try next:
1. Align collinear pieces of one wall to a single shared line (pieces currently snap
   independently, giving small steps along long walls).
2. Fewer proposals: auto-accept tiny corner closures; review thresholds with the user.
3. Ghost/streak detection (dotted lines from reflections): low density along the line.
4. Furniture: lines attached to a wall but not forming room boundaries (bench case).
5. Option for which faces to keep (e.g. hide exterior faces) – user preference.

## Prototype v2 (2026-12-09)
Run: `python extract.py Slice.las --out result --walls straight|realistic --angles exact|best|ortho`

Decisions from user:
- Keep both options open: **straight walls** (one line per wall face) and **realistic walls**
  (multi-segment line following bows/kinks). Angle mode applies to straight walls.
- **Very small gaps and corners are assumed automatically** and marked as such (layer
  FP-ASSUMED), not left for confirmation. Defaults: gaps ≤ 0.30 m, corner/T extensions ≤ 0.30 m.
  Larger: proposals (gaps ≤ 1.5 m, corners ≤ 0.6 m); 0.7–1.0 m gaps tagged doorway, left open.
- Furniture: leave for now. Connect's AI classification may handle it – test later.

Changes from v1:
- Pieces of one wall face are grouped and share one fit, so no small steps along long walls.
  Pieces offset by more than 15 mm (step_tol) are treated as different walls (a step).
- Realistic mode: robust profile → Douglas–Peucker bend candidates (bow_tol 15 mm, ≥0.4 m
  apart) → continuous least-squares piecewise fit → bends kept only if they improve the
  90th-percentile fit by ≥ 2 mm.
- DXF layers: FP-FITTED, FP-ASSUMED, FP-PROPOSED, FP-DOORWAY-GAP, FP-CHECK (isolated).

Results on Slice.las (straight walls, best-fit angles): 56 walls, 20 gaps + 34 corners
assumed (6.7 m of assumed line), 19 proposals to review (was 34), 4 doorway gaps; recall
96%, precision 86%, median 5 mm from manual. Realistic mode: 5 walls get one bend each.

Finding: on the 6.7 m exterior wall the points form bands 10–20 mm apart, about 0.5–1 m
long, which looks like registration offsets between scan setups rather than a bowed wall.
Realistic mode follows whatever the scan shows, including registration error. Worth a
"registration warning" when a face shows banding like this.

## Prototype v3 – second test slice (2026-12-09)
Slice 2 (Cross-Cut-Th_0.200_m.las): large building (~70 × 70 m), 200 mm band, only 17.7k
points (much sparser), outer walls only, columns, stepped facade, big corner gaps.
v2 failed here (no corners joined). Changes:
- Gap splitting adapts to local point spacing (5× local spacing, between 0.05 and 0.15 m),
  so sparse but continuous faces are not shattered.
- Corner proposal reach scales with the walls involved: 15% of the longer wall, clamped
  0.6–1.5 m (big buildings reach further, small rooms stay tight).
- New: step returns. A free wall end facing a parallel wall offset by 15 mm–1.5 m that
  continues nearby gets a proposed (or, if tiny, assumed) return.
Results: slice 2 outline connected (9 corners assumed, 4 steps proposed, 30 proposals);
slice 1 unchanged quality (recall 96%, precision 85.5%, 26 proposals).
Not handled (by design for now): columns (isolated dots), scattered points far outside.
Colour (RGB): not used. Possible later tie-breaker for reflections/ghost points and
furniture, but unreliable alone.

## User hints (2026-12-09) – slice 3 (1208slice.las, mirrors)
Mirrors leave long gaps in walls and create whole mirrored "ghost" rooms in raw data, so
working out what is real is hard. Decision: don't auto-detect mirrors for now; use hints.
`extract.py ... --hints hints.json` with:
- `add`: rough lines ("a wall is here"). Pass 1 snaps each to the grid direction and onto
  the nearest detected wall face within 0.25 m (else scan-point median, else as drawn).
  Pass 2 snaps ends to the nearest crossing wall *or other hint* within 0.5 m.
  Output layer FP-USER-HINT; proposals along a hint are removed.
- `ignore`: polygons; points inside are removed before extraction (ghosts, fixtures).
In the Connect extension these would be drawn by the user over the slice in the viewer.
Slice 3 result: 5 hint lines, both mirror rooms closed with exact corners, 0 isolated walls,
9 proposals. Example: prototype/example-hints-slice3.json.
To do: trim hint lines where a fitted line already exists (avoid overlaps in DXF).

## Duplicate faces (2026-12-09)
Weak parallel faces within 50 mm of a stronger face, overlapped for ≥ 80% of their length,
are dropped (skirting, slight registration doubling). Strength = raw point count alongside
(not downsampled, which hides density). Slice 3 example: face at 40 mm with ~80 points
next to one with ~4,700. Slice 1 precision 85.5% → 86.7%.

## Door-height slice (doorheight.las, same building as slice 3, Z ≈ 0.60–0.70)
- Mirror walls (bottom rooms) are visible at this height without hints – mirrors sit higher.
- More furniture occlusion: the big room's walls are patchier than at 1.0 m.
- Bug fixed: step returns paired walls of different rooms (false rectangles). Now rejected
  if another parallel wall lies between, if the return/fill pieces cross a wall, or if a step
  was already proposed there.
- Cross-check of the 5 doorway-sized gaps against the 1.0 m slice:
  - 2 are open at both heights → consistent with real doors (one shows on both wall faces).
  - 1 is solid wall at 1.0 m → not a door (low-level occlusion).
  - 1 is partly open at 1.0 m → unclear.
- 7 m of wall was found only at 0.65 m.
IDEA (next): multi-height slices. Use 2–3 slices (e.g. 0.65 m and 1.0 m, set by the slice
step) and merge: a face seen at any height counts; a doorway must be open at every height
and on both faces of the wall; walls hidden by furniture or mirrors at one height are filled
from another.

## Hint types and furniture (2026-12-09, door-height slice)
Hint types (colours in sketches are only the user's convenience, not a convention):
- `add` – wall here: snapped, and now only fills parts not already drawn (no overlaps).
- `window` – glazing / sliding doors: snapped like walls, own layer FP-GLAZING, replaces
  frame fragments and proposals along it.
- `remove` – stroke over lines that are not walls (furniture, fixtures): deleted.
- `ignore` – polygon: points removed before extraction.
Snapping now also uses a wall continuing in line within 2 m, if none overlaps.

Double faces: near-equal parallel faces within 50 mm that overlap (≥ 50% of the shorter)
are merged into one, weighted by raw point count (e.g. two misaligned scans). Slice 1:
precision 86.7% → 88.5%, recall 96.1% → 95.1%.
Bug fixed: "remove" hints renumbered lines without updating the joined-ends record.

Wall behind furniture (user confirmed the furniture flags look right): for each unconnected
(furniture-like) line, look for a parallel wall line 30 mm–1 m behind it that continues
within 1.5 m on one or both sides, and is not already continuous behind it; propose the
hidden stretch. To avoid wall-thickness assumptions, the wall's open (room) side must face
the furniture – the far face of a wall faces the other room and is rejected.
Door-height result: 1 proposal (cabinet in front of the wall at y≈0.68); the slice 1 bench
correctly gets none (wall behind already detected).

(Superseded: the bottom-left offsets were a wall-hung object, see below.)

## Wall-hung objects (2026-12-09) – replaces the misalignment ideas
User: the data is accurate; assume it is right. Small offsets (20–60 mm) next to a wall are
pictures, TVs and other thin objects hanging on it – not scan misalignment.
So:
- Averaging near-parallel faces is OFF (merge_doubles=False). The "misaligned pieces"
  continuation and "front piece" rules are removed.
- New rule: a face 15–100 mm in front of a wall face, on the room side and facing the same
  room, overlapping it or continuing end to end, ≤ 2 m long, not running into a crossing
  wall → wall-hung object. It goes to layer FP-WALL-OBJECT; the wall continues behind it as
  an assumed line ("wall behind wall-hung object"). Only the part next to the wall counts
  (stops at a doorway gap); any remainder stays a wall.
- Room side: near the face the room side is empty; further out (0.3–3 m) the room has other
  walls/furniture while the outside of a cropped slice has nothing. Exterior walls of a
  slice cropped at the facade rely on the far-field test.
Door-height slice: both user-marked cases handled (bottom-left picture 52 mm, right side
60 mm, wall stops at the door jamb). Slice 1: recall 96.1%, precision 86.7%.
Remaining: the bottom-left exterior wall still has a ~20 mm offset between two wall
pieces at −2.34 and −2.32 (left as two pieces).

## User clarifications round 2 (door-height slice)
User marked 6 stretches as walls. All 5 gap cases had already been proposed by the tool
(wall behind furniture, gap 1.11 m, gap 1.37 m, gap 1.14 m, step return); the 6th
(bottom-left exterior) had been found but split. So confirming = accepting proposals –
the proposal logic is aiming at the right places. One "doorway-size" gap at x≈3.65
(y 4.0–4.85) is actually wall: gap width alone is not a reliable door test.
Hints now replace proposals they mostly run along (≥ 50%).
Open question to user: red ticks at x≈−1.45 and −1.0 on the corridor line (y≈−0.8).

## PRINCIPLE (user, 2026-12-09): use context, not fixed distances
"Too specific to use 0.X metres – you have to look at context." Rules should be based on
relationships (which space a face looks into, what a line connects to, what continues
either side) rather than hard-coded distances. Numbers should only be loose outer limits.

Applied so far:
- T-junction rule: a wall may only run into the middle of a face from the space that face
  looks into (its open side). Fixes partitions being joined through the inside of the
  corridor wall to the corridor's far face (user's red dashes). At plain corners (two ends
  meeting) both inside and outside corners are allowed.
- Open side ("which space a face looks into"): near the face the room side is empty;
  looking all the way out, a room always ends at another wall while the outside of a
  cropped slice has nothing. (A fixed 3 m look-out failed for big empty rooms.)
- Removed: the "pocket ≤ 0.6 m" rule and the "stop within 0.15 m of a face" rule.

Numeric limits still in the code that should move to context over time: assumed gap /
corner 0.30 m, proposal reach (0.6–1.5 m, 15% of wall), wall-hung object 15–100 mm and
≤ 2 m, step 15 mm, piece-break spacing factor, doorway width 0.7–1.0 m.

Question to user: the 1.4 m section of corridor face at y≈−0.71 (x −2.2 to −0.8), 40–60 mm
proud of the faces either side, is classed as a wall-hung object. Object or wall?

## Data route PROVEN (2026-12-09) – slice-loader-test extension
Inside Connect, with no Reality Capture API: Workspace API token → public /regions
(project location "australia" → https://app32.connect.trimble.com/tc/api/2.0) →
/projects/{id} rootId → /folders/{id}/items → /files/fs/{id}/downloadurl → fetch (CORS ok)
→ parse LAS in the browser → plan drawn. Slice.las (10.4 MB, 545,943 pts): download 1.7 s,
parse 0.01 s.
The project also holds LowerFloorSubset.las (2.3 GB) – candidate for slicing inside the
extension by streaming the file and keeping only points in the chosen height band.

## 3D Viewer integration PROVEN (2026-12-09) – slice-viewer-test extension
- The viewer's own cutting-box tool can define the slice: the extension receives
  `viewer.onSectionBoxChanged` (added/updated/removed). Box values are in mm; position is
  the box CENTRE (dragging one face moves it by half the size change). No "get current box"
  call, so the extension listens while open.
- Picks (`viewer.onPicked`, via an explicit "Pick point" button) come in metres and match
  the LAS coordinates directly (corner picked at −2.93, −1.98 = LAS corner).
- Extracted lines drawn with `markup.addLineMarkups` (mm) are visible over the scan, once
  drawn inside the cutting box (lines above/below the box are clipped from view).
Next: box → points. Stream the project's LAS (e.g. LowerFloorSubset.las, 2.3 GB) and keep
only points inside the box, or use a pre-cut slice file; then run extraction in the browser.

## Live in Connect (2026-12-09) – slice-viewer-test
- `slice-viewer-test/extract.js`: JavaScript port of the prototype (straight walls, best-fit
  angles; no realistic mode, off-grid walls or hints yet). Identical counts to Python on all
  four test slices; ~0.2–0.7 s per slice in Node.
- `slice-viewer-test/lasstream.js`: streams a plain LAS from the project and keeps only
  points inside the cutting box (box centre/size/rotation). Verified exact against a direct
  read; never holds the whole file in memory. LAZ not supported yet.
- Panel flow: cutting box → "Find LAS files" → choose file → "Cut slice & extract" →
  progress (bytes, points in box, rate, time left) → lines drawn over the scan.

## Notes from first live tests (2026-12-09)
- Slice.las live: read 10.4 MB in 1.2 s, kept 373k points in the box, extraction ~1 s.
- Viewer class visibility (Reality Capture classification: 200 other/outside, 201 floor,
  202 wall, 203 ceiling, 204 columns, 205 beams, 206 doors, 207 noise, 208 pipes, …,
  211 temporary) does NOT affect the extension: it streams the original LAS from Explorer.
  The RC classification probably lives in RC's copy, not the Explorer file (Slice.las was
  all class 1). If a classified LAS can be exported, add a class filter to the stream
  (format 6–10: class byte at offset 16; formats 0–5: byte 15 & 0x1F, so codes ≥ 32 need
  LAS 1.4 formats 6+).
- FULL SCAN TEST: LowerFloorSubset.las (2.3 GB, 125.9 M points) streamed and cut inside
  Connect in 71.4 s (~33 MB/s); 1.22 M points kept; extraction 0.8 s; 70 faces, 36 proposals.
  → slicing from the full scan in Connect is practical; pre-cut slices not required.
  Lines now drawn just under the box top (mid-height lines were hidden by points above).
- To check: whether the cutting box needs "Done"/confirming in the viewer – the extension
  receives every update while dragging and uses the latest box shown in the panel.

## Large scans (user decision 2026-12-09)
Plain LAS must be streamed in full (no spatial order): 20 GB ≈ 10 min at ~33 MB/s.
Preferred routes: (1) LAZ support (5–10× fewer bytes to stream; decode chunk by chunk),
(2) pre-cut slices (already work for any .las). COPC only if those fail. Also useful:
save a cut slice back to the project for reuse. RC API remains the ideal (tiles in box).

## LAZ support (2026-12-09)
- `slice-viewer-test/lazstream.js`: reads the header and the LAZ chunk table with two small
  range requests, then streams the point data and decompresses chunk by chunk with laz-perf
  (vendored, Apache-2.0), keeping only points in the box. The chunk table decoder is a port
  of LASzip's arithmetic decoder / integer compressor.
- Verified: chunk tables identical to lazrs; decoded/kept points identical to laspy, on a LAZ
  copy of Slice.las and on the user's OBJECT2.laz (LAS 1.2, format 2).
- Speed: ~1.2 M points/s decoding (Node, one core) → ~110 s for the 126 M point scan;
  decoding, not streaming, is the limit. Next: decode chunks in parallel with web workers.
- Needs Connect's download links to honour HTTP Range requests (to be confirmed live).

## UI principle (user)
Use Connect's own tools for view management (cutting box, camera presets, visibility)
rather than duplicating them in the extension panel.

## Hints and manual edits in Connect (parked item 2)
Needs thinking through before building the extension UI:
- How to draw "wall here" lines and "ignore" zones over the slice in the 3D Viewer
  (markup/picking APIs? a 2D canvas in the extension panel showing the slice?).
- How to accept/reject proposals, delete lines, move ends, and re-run with hints.
- Whether edits are kept with the slice settings so a re-run is repeatable.
- Where the edited result is stored (DXF in Explorer, markups, extension storage).

## Classification (parked – do not spend time yet)
- **User rule (2026-12-15):** classes are an optional hint only. The tool must work fully on
  unclassified data; don't rely on classification, and don't infer a class's meaning from its
  size (unclassified can be most of a file). No asking users to map classes.
- Sample `35a_34class.LAs1.4.las` (LAS 1.4, PF7, 13.67 M pts, Trimble SDE): classes 0, 202,
  204, 206; no class-name records in the header (64–255 are user-defined in LAS 1.4). Guesses
  from geometry: 202 wall (long thin vertical runs, linearity 0.99; high), 206 door (one 0.96 m
  thin piece sitting in a gap of a 202 line; high), 204 column/pilaster or jamb (9 compact
  0.2–0.7 m blobs touching walls; medium). Not confirmed by the user.
- **Plan (user, 2026-12-15):** (1) test in Connect what the tool can and can't read of the
  classes (Reality Capture tiles and LAS/LAZ from Explorer). (2) Three ways to run: no classes;
  a clearly mapped TBC upload, using its classes; mapping can't be determined → run as
  unclassified and show the user a warning. Class mapping/renaming: later (parked item 26).
- Trimble announced "One-Click AI Indoor Classification" in Connect (Nov 2026): classes
  include floors, walls, pipes, temporary structures. No accuracy data published.
- TBC's indoor classifier has Floor, Grated floor, Wall (vertical only), Ceiling, and no
  furniture class.
- **Class probe BUILT 2026-12-17 (logging only):** the Alpha event log now lists the class
  codes in the clip box (LAS/LAZ: byte 16 for formats 6–10, byte 15 & 0x1F for 0–5; Reality
  Capture: tile CLASSIFICATION attribute) plus, for Reality Capture, cloud.js `pointClassCount`
  for the whole cloud, and the LAS version/point format. Names shown: LAS standard 0–18 and
  Connect's viewer list 200–211. Offline check on 35a_34class: LAS and tiled copy both report
  0 and 202 in the same box. Live test needed: does Connect keep an uploaded LAS's classes in
  its Reality Capture tiles, and where does its AI classification put classes?
  Note: the sample's codes 202/204/206 match Connect's viewer list (wall, columns, doors).
- **Live result 2026-12-17:** Reality Capture tiles DO carry classes. Cloud of 1.87 M points:
  cloud.js pointClassCount = 202 wall 52 %, 203 ceiling 29 %, 201 floor 12 %, 211 temporary 5 %,
  0 2 %. Clip box Z 0.99–1.38 m: 202 wall 99.8 %. A TBC LAS 1.2 export (Unnamed.las) only had
  0/1 (formats 0–5 can't hold 202).
  Source of that cloud: TBC classification published straight from TBC to Trimble Reality
  Capture (TRCPS), so a TBC publish keeps classes (no LAS 1.2 limit) = the "clearly mapped" path.
  rm5 TBC-classified LAS 1.4 (user, 2026-12-17; 1.87 M pts, whole room, floor z −0.93, ceiling
  1.62): 202 wall 52 %, 203 ceiling 29 %, 201 floor 12 %, 211 temporary 5 % (z −0.9…0.5, low
  furniture), 0 2 %. The fix-23 cupboard face (x 1.70, z 0.8–1.1, ~1.8 m above floor) is 99.6 %
  202: TBC's "wall" = any vertical surface. So 202 can't prove a wall; classes only help as a
  negative (201/203/211 points aren't wall).
  rm5 test (fix-23 engine): desk-height slice, ignoring 201/203/211 removed all furniture noise
  (temporary = table, chairs, desk clutter); high slice all 202, no change. Cabinet front along the
  east wall is 202 too.
  35a_34class 2 (user's reclassified copy, "not perfect"): 0 35 %, 202 64 %, 204 0.9 %, 206 0.2 %
  (no floor/ceiling/temporary). Ignoring class 0 vs all, scored on 35al manual: found 62.7 → 59.9 %,
  matching 70.9 → 86.7 %, review 67 → 44, fitted 113 → 93 m; furniture gone, a few walls the
  classifier left as 0 lost. Idea: let classes vote on the label (0-heavy face → Assumed
  Unwanted), not delete points, so missed walls still show for review.
  **Class vote BUILT (held, branch claude/class-vote, 2026-12-17):** extract takes optional
  per-point classes. Only when some points carry Connect codes 200–211 (else ignored, report
  class_mode). After cleanup, each fitted/check face with < 50 % (class_wall_min, majority vote)
  wall/column/door points (202/204/206) → Assumed Unwanted, note "mostly not classed as wall",
  its connectors go unless along a wall. 202 never upgrades a line. Results: 35a_34class 2 found
  59.6 % (+6.2 % of manual shown red), matching 84.2 %, review 38 (all points: 62.7 % + 3.2 % red,
  70.9 %, 67). rm5 desk slice: furniture faces red; high slice unchanged. Streams return per-point
  cls (LAS/LAZ/RC); slice download now LAS 1.4 point format 6 with classes.
  banyoUpperClas (user, 2026-12-17; new building, 12.3 M pts, thin slice z 3.65–3.80, 202 91 %,
  206 3.4 %, 204 2.3 %, 211 2.4 %, 0 0.6 %): all points already clean (red 17 m). Vote: 30 faces
  red (red 25 m, fitted 174.5 → 166.2 m). Split vote (class_drop_max 0.1, GUESS, off by default):
  22 faces deleted, 8 red, red back to 17 m; the removed pieces sit on temporary/unclassified
  points (furniture).
  banyoLowerClas (10.7 M pts, z −0.22…0.05; 202 84 %, 206 9 %, 211 3 %, 0 3 %, 201 1 %): all
  points red 8 m; vote 12 faces red (16 m); split: all 12 deleted (red 7 m). Deleted: steps/
  edges classed floor (y −0.18/−0.45, x 9–10.5), temporary pieces, AND 2.5 m on the east outer
  line (x 15.04, y 2.3–4.8) classed 211 temporary through the full slice height – joinery over
  the wall or a misclassified wall (asked user). Split would delete a missed wall outright.
  User (banyo lower): the 2.5 m east stretch is a REAL wall (TBC called it temporary); the y 3.3
  piece is false. Split vote would delete a real wall, so it stays OFF (class_drop_max 0). Tried a
  guard (never delete a face that carries on any line): keeps the real wall but also the false
  piece, and halves the split's effect on banyo upper. Decision (user left it to me,
  2026-12-17): ship the plain vote (red, never delete). Only 35a_34class showed a clear gain.
  Also confirmed: a LAS 1.4 uploaded to Explorer and tiled with Connect's tile button keeps its
  classes in the Reality Capture tiles (same class counts). LAS 1.2/1.3 loses codes above 31.
- Test later: run it on the full scan, export the slice with classes, and measure how
  many points on our fitted lines are labelled Wall vs how many furniture points are.

## Sample data findings (Slice.las vs manuallinework.dxf)
- 546k points, 100 mm band at Z ≈ 0.50–0.60, building ≈ 18 × 11 m, local coordinates.
- Wall face scatter ≈ ±9 mm typical, up to ±20 mm where scans are slightly mis-registered.
- The sample is aligned to the X/Y axes; real projects in site coordinates won't be, so the
  tool must find the main direction itself.
- Manual linework: 9 room polylines, 110 segments; median 0.2° (max 0.9°) off square;
  about 25 segments under 100 mm (digitising jogs).
- About 30% of the manual line length has no points within 50 mm. That length is in
  low-coverage rooms the user would not expect the tool to resolve automatically.
- Note: the DXF sits at Z 0.67 (60 mm cut) while the LAS is a 100 mm band at about 0.55,
  so they are probably different cuts.


## Reality Capture tiles (probe, 2026-12-09)
Test cloud: "Util slice test LAS" (made from Slice.las). Findings:
- `viewer.getModels()` is empty; `viewer.getPointClouds()` gives the tileset URL
  (`…/pointclouds/<id>/tilesets/<id>/cloud.js?<SAS signature>`, `sr=d`, read-only, expires
  in about a week; Connect issues a new one on load).
- `cloud.js` (JSON served as octet-stream): version 1.7, octreeDir "data", points 527,578,
  boundingBox (cube) + tightBoundingBox, scale 1e-4, hierarchyStepSize 4,
  pointAttributes POSITION_CARTESIAN, INTENSITY, CLASSIFICATION, RGB_PACKED,
  pointClassCount.
- Coordinates match the source LAS directly (tight box = Slice.las bounds to 0.1 mm).
- Hierarchy `data/r/r.hrc`: 5 bytes per node (uint8 child mask, uint32 point count),
  breadth-first. Root 109,127 points matches r.bin size / 18.
- Tiles `data/r/r<path>.bin`, uncompressed, **18 bytes per point**: X, Y, Z uint32
  (× scale + node box min), intensity uint16, class uint8, RGB 3 bytes. (RGB_PACKED is 3 bytes
  here, not Potree's usual 4.) Missing nodes give 404.
- Every point sits in exactly one node at some level, so a full-density slice = all nodes at
  all depths whose box overlaps the cutting box. Only those tiles need downloading.
- The tileset holds 527,578 of Slice.las's 545,943 points (about 3.4% fewer). Check whether the
  converter drops near-duplicates; probably harmless after the 1 cm voxel step.
- Classification per point is in the tiles. Here everything is class 1, so this is relevant to
  parked item 1 once a classified cloud is tested.
