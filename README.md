# PerfTraceAnalysis

Tools for analyzing performance traces on Windows, organized into three independent layers.
The **ETL layer is generic** — use it on any merged ETL (browser, **onnxruntime**, a service)
with no HTML trace. The other two layers are specific to Chromium/Edge perf tests.

```
etl/               Generic ETL CPU analysis (works standalone on ANY ETL)
                     Get-EtlProcesses.ps1 / Invoke-EtlCpuStack.ps1 / Invoke-EtlCpuProfile.ps1
                     parse_stack.js / extract_butterfly.js / compare_stacks.js
perf_html/         Perf-test HTML trace metrics (thread_total_all / thread_raster per frame)
                     trace_html.js / inspect_trace_html.js
                     frame_cpu_metrics_guide.md / frame_cpu_workload_report.js
                     batch_frame_cpu_workload_report.js / summarize_results.js
perf_html_to_etl/  Bridge: map perf HTML frames -> ETL time windows (uses both layers)
                     map_trace_html_frames_to_etl.js
```

## Which layer do I want?
- **I have an ETL and want to know where CPU went** (onnxruntime, browser, anything) →
  **`etl/`**. Start with `etl/README.md`.
- **I have a Chromium rendering-benchmark `trace.html`** and want the per-frame CPU metrics →
  **`perf_html/`**.
- **I have both a perf `trace.html` and its ETL** and want to profile a specific benchmark
  frame range in the ETL → **`perf_html_to_etl/`** (then hand off to `etl/` for stacks).

## Typical end-to-end (perf test)
1. `perf_html/frame_cpu_workload_report.js` → find the regressing metric + hot frames + hot thread.
   Use `perf_html/batch_frame_cpu_workload_report.js` first when comparing repeated runs.
2. `perf_html_to_etl/map_trace_html_frames_to_etl.js` → map those frames to an ETL window
   (and cross-check per-frame CPU against OS context-switch data).
3. `etl/Invoke-EtlCpuStack.ps1` → symbolized call stacks for that process/thread/window;
   read/compare with the `etl/` parsers.

## Requirements
- Node.js (the `.js` helpers).
- Windows Performance Toolkit `xperf` (the `etl/` PowerShell drivers).
- Symbols: local `.pdb` dir(s) and/or the public Microsoft symbol server (see `etl/README.md`).

Generated artifacts (symcaches, `*.stack.txt`, `*.etl`) are git-ignored — see `.gitignore`.

## Tests

```powershell
node --test perf_html\tests\perf_html.test.js
```
