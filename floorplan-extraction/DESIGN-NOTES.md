# Floorplan extraction – design notes

Status: concept only, no prototype yet. Last updated 2026-12-08.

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
