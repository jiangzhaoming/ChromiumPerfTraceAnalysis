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
- `summarize_results.js` — parses a Telemetry `results.html` into a per-story / per-metric
  table across result labels (e.g. Ganesh / Graphite / GraphiteNoDelayFlush) with deltas vs
  a baseline label. Useful for A/B runs that share one `--output-dir`.
- `Example_compositor_heavy_animation/` — a one-shot run (`trace.html` + `results.html`)
  used to validate the reproduction.

## Usage
```
# Per-frame metrics from one trace:
node frame_cpu_workload_report.js <trace.html | dir> [--json-out=out.json] [--csv-out=out.csv]
     [--top-threads=20] [--frame-start=0] [--frame-limit=N] [--etl-json=<map summary>]

# A/B summary across labels from a results.html (or its output dir):
node summarize_results.js <results.html | dir> [--metric=a,b | --all] [--baseline=Graphite]
     [--stories=<substr>] [--sort=delta|metric|story] [--csv-out=out.csv] [--json-out=out.json]
```

## Related
- To tie these frames to a Windows ETL and pull CPU stacks: `../perf_html_to_etl`.
- Generic ETL CPU analysis (no HTML trace needed, e.g. onnxruntime): `../etl`.
