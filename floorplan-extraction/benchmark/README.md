# Benchmark set: LAS slices + manual linework

Each folder is one pair used to score the wall extraction:

- `slice.las`: the point slice (ideally exported with the extension's **Download slice**, so it
  is exactly what the tool sees in Connect)
- `manual.dxf`: hand-drawn linework for the same slice (LWPOLYLINE / LINE, open or closed)
- `pair.json`: name, date, short description, the drawing style of the manual lines, and the
  mode it should be compared with (`expect`)

Slices over ~90 MB can't go in git: put them in the project files and set `slice_external`
in `pair.json` (35al does this). Large pairs are slow in Python (35al ≈ 7.5 min per mode), so
use `--modes straight/exact` for quick checks.

Run all pairs (Python prototype + browser `extract.js` under Node):

```
pip install -r ../prototype/requirements.txt
python bench.py            # print the table
python bench.py --save     # also write results/<date>.json
python bench.py rm5        # one pair
```

Metrics are explained at the top of `bench.py`. Tolerance is 25 mm by default (`--tol`).
Re-run after every change to the wall logic and compare with the last file in `results/`.

| Pair | Added | What it is | Manual style |
|---|---|---|---|
| rm5 | 2026-12-15 | Single room ~3.0 × 3.55 m, Z 1.07–1.22 m, 281k pts | Closed polygon, straight lines, corners not forced to 90° |
| 35al | 2026-12-15 | Multi-room ~15 × 26 m, off-grid walls, Z 0.47–0.91 m (thick), 9.6 M pts | Closed room polygons, not forced 90°, doorways not shown, only some rooms drawn |
| 35al-sl2 | 2026-12-15 | 35al north wing ~5.4 × 17.8 m, mirrored walls, Z 0.59–0.77 m, 3.5 M pts (slice in project files) | Partial: only lines the user was confident of; precision not meaningful |
