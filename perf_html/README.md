# perf-test HTML trace analysis (Chromium rendering metrics)

Reproduce and inspect the Chromium **rendering** benchmark metrics directly from a perf-test
`trace.html` — specifically:
- `thread_total_all_cpu_time_per_frame`
- `thread_raster_cpu_time_per_frame`

## Contents
- `frame_cpu_metrics_guide.md` (+ `.html`) — how these metrics are defined and how to read
  them straight from `trace.html` (frame boundaries, thread categories, per-frame CPU).
  `trace.html` is the source of truth; the script only reproduces its meaning.
- `frame_cpu_workload_report.js` — decodes `trace.html`, reconstructs the interaction /
  display-frame segments, and emits per-frame `total_all`/`raster` plus a top-thread
  breakdown, reproducing the benchmark's reported numbers.
- `Example_compositor_heavy_animation/` — a one-shot run (`trace.html` + `results.html`)
  used to validate the reproduction.

## Usage
```
node frame_cpu_workload_report.js <trace.html | dir> [--json-out=out.json] [--csv-out=out.csv]
     [--top-threads=20] [--frame-start=0] [--frame-limit=N] [--etl-json=<map summary>]
```

## Related
- To tie these frames to a Windows ETL and pull CPU stacks: `../perf_html_to_etl`.
- Generic ETL CPU analysis (no HTML trace needed, e.g. onnxruntime): `../etl`.
