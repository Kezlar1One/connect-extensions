# Benchmark set: LAS slices + manual linework

Each folder is one pair used to score the wall extraction:

- `slice.las`: the point slice (ideally exported with the extension's **Download slice**, so it
  is exactly what the tool sees in Connect)
- `manual.dxf`: hand-drawn linework for the same slice (LWPOLYLINE / LINE, open or closed)
- `pair.json`: name, date, short description, the drawing style of the manual lines, and the
  mode it should be compared with (`expect`)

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
