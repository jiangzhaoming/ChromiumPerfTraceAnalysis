# perf-test HTML trace analysis (Chromium rendering metrics)

Reproduce and inspect the Chromium **rendering** benchmark metrics directly from a perf-test
`trace.html` — specifically:
- `thread_total_all_cpu_time_per_frame`
- `thread_raster_cpu_time_per_frame`
- `frames_per_second`, computed from the same selected display-frame ranges:
  `frame interval count / sum(frame durations)`.

## Contents
- `frame_cpu_metrics_guide.md` (+ `.html`) — how these metrics are defined and how to read
  them straight from `trace.html` (frame boundaries, thread categories, per-frame CPU).
  `trace.html` is the source of truth; the script only reproduces its meaning.
- `frame_cpu_workload_report.js` — decodes `trace.html`, reconstructs the interaction /
  display-frame segments, and emits per-frame `total_all`/`raster` plus a top-thread
  breakdown, reproducing the benchmark's reported numbers.
- `summarize_results.js` — summarize Telemetry results across labels (e.g. Ganesh / Graphite
  / GraphiteNoDelayFlush) with **mean±std** and delta% vs a baseline. Reads either a
  `results.html` or a `.jsonl` metrics store, and can `--append-jsonl` raw per-(metric,story,
  label,values) records from a `results.html` into a store — so a harness can extract each
  story then delete the big `results.html` artifacts and aggregate mean/std at the end.
- `Example_compositor_heavy_animation/` — a one-shot run (`trace.html` + `results.html`)
  used to validate the reproduction.

## Usage
```
# Per-frame metrics from one trace:
node frame_cpu_workload_report.js <trace.html | dir> [--json-out=out.json] [--csv-out=out.csv]
     [--top-threads=20] [--frame-start=0] [--frame-limit=N] [--etl-json=<map summary>]
     [--append-jsonl=fps_runs.jsonl --label=Graphite --story=compositor_heavy_animation]

# A/B summary across labels from a results.html, its output dir, or a .jsonl store:
node summarize_results.js <results.html | dir | store.jsonl> [--metric=a,b | --all]
     [--baseline=Graphite] [--stories=<substr>] [--sort=delta|metric|story]
     [--csv-out=out.csv] [--json-out=out.json]

# Per-story accumulation (extract one story's records, then delete its results.html):
node summarize_results.js <story_results.html> --append-jsonl=store.jsonl --quiet
```

`--append-jsonl` on `frame_cpu_workload_report.js` appends one
`frames_per_second` sample per trace using the common
`{metric,story,label,unit,values}` schema. It also records the source trace and
replaces an existing FPS row for that same trace, so reruns are idempotent.

## Related
- To tie these frames to a Windows ETL and pull CPU stacks: `../perf_html_to_etl`.
- Generic ETL CPU analysis (no HTML trace needed, e.g. onnxruntime): `../etl`.
