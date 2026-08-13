# perf-test HTML trace analysis (Chromium rendering metrics)

Reproduce and inspect the Chromium **rendering** benchmark metrics directly from a perf-test
`trace.html` — specifically:
- `thread_total_all_cpu_time_per_frame`
- `thread_raster_cpu_time_per_frame`
- `frames_per_second`, computed from the same selected display-frame ranges:
  `frame interval count / sum(frame durations)`.

## Contents
- `trace_html.js` — shared `trace.html` decoder used by both the HTML metric and
  HTML-to-ETL tools. It decodes every `viewer-data` block and selects the block
  with the largest `traceEvents` array.
- `inspect_trace_html.js` — list embedded blocks, inspect selected metadata, and
  optionally extract the complete selected trace JSON.
- `frame_cpu_metrics_guide.md` (+ `.html`) — how these metrics are defined and how to read
  them straight from `trace.html` (frame boundaries, thread categories, per-frame CPU).
  `trace.html` is the source of truth; the script only reproduces its meaning.
- `frame_cpu_workload_report.js` — decodes `trace.html`, reconstructs the interaction /
  display-frame segments, and emits per-frame `total_all`/`raster` plus a top-thread
  breakdown, reproducing the benchmark's reported numbers.
- `batch_frame_cpu_workload_report.js` — recursively process repeated
  `trace.html` runs, aggregate the three rendering metrics, and emit idempotent
  labeled JSONL records for A/B comparison.
- `summarize_results.js` — summarize Telemetry results across labels (e.g. Ganesh / Graphite
  / GraphiteNoDelayFlush) with **mean±std** and delta% vs a baseline. Reads either a
  `results.html` or a `.jsonl` metrics store, and can `--append-jsonl` raw per-(metric,story,
  label,values) records from a `results.html` into a store. Use `--label` when
  separate executions contain the same benchmark-path diagnostic label.
- `Example_compositor_heavy_animation/` — a one-shot run (`trace.html` + `results.html`)
  used to validate the reproduction.

## Usage
```
# Inspect or extract the full trace payload:
node inspect_trace_html.js <trace.html | dir>
     [--json] [--json-out=trace-info.json]
     [--extract-full-trace=full-trace.json]

# Per-frame metrics from one trace:
node frame_cpu_workload_report.js <trace.html | dir> [--json-out=out.json] [--csv-out=out.csv]
     [--top-threads=20] [--frame-start=0] [--frame-limit=N] [--etl-json=<map summary>]
     [--append-jsonl=fps_runs.jsonl --label=Graphite --story=compositor_heavy_animation]

# Aggregate every trace.html below an execution directory:
node batch_frame_cpu_workload_report.js <trace-root>
     --label=Graphite --story=mix_blend_mode_animation_screen
     [--json-out=batch.json] [--append-jsonl=trace_metrics.jsonl]

# A/B summary across labels from a results.html, its output dir, or a .jsonl store:
node summarize_results.js <results.html | dir | store.jsonl> [--metric=a,b | --all]
     [--label=Graphite] [--baseline=Graphite] [--stories=<substr>]
     [--sort=delta|metric|story]
     [--csv-out=out.csv] [--json-out=out.json]

# Per-story accumulation (extract one story's records, then delete its results.html):
node summarize_results.js <story_results.html>
     --append-jsonl=store.jsonl --label=Graphite --quiet
```

`--append-jsonl` on `frame_cpu_workload_report.js` appends one
`frames_per_second` sample per trace using the common
`{metric,story,label,unit,values}` schema. It also records the source trace and
replaces an existing FPS row for that same trace, so reruns are idempotent.

`--append-jsonl` on `batch_frame_cpu_workload_report.js` replaces the three
records for the same source root, label, and story, so repeated batch analysis
is also idempotent.

## Tests

```powershell
node --test tests\perf_html.test.js
```

## Related
- To tie these frames to a Windows ETL and pull CPU stacks: `../perf_html_to_etl`.
- Generic ETL CPU analysis (no HTML trace needed, e.g. onnxruntime): `../etl`.
