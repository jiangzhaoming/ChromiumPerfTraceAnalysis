# perf HTML trace → ETL mapping (bridge)

Connects a **Chromium/Edge perf-test HTML trace** (`trace.html`) to a **Windows ETL**
captured during the same run, so you can turn a specific benchmark *frame range* into an
ETL *time window* and then pull symbolized CPU stacks with `../etl`.

This layer is perf-test-specific (it depends on `Interaction.*` markers and
`BenchmarkInstrumentation::DisplayRenderingStats` frame boundaries). For metric semantics
see `../perf_html`; for the generic ETL tooling see `../etl`.

## Tool
`map_trace_html_frames_to_etl.js` — aligns trace.html frames to the ETL clock via renderer
process-launch anchors, and (with `--etl-cpu`) computes per-frame CPU from ETL
context-switch data as an OS-scheduler cross-check of the trace.html metric.

```
node map_trace_html_frames_to_etl.js <trace.html> --etl=<etl> [--etl-cpu] [--etl-cpu-jobs=6]
     [--frame-start=N] [--frame-limit=M] [--json]
```

## Critical gotcha: pick the trace that matches the ETL
A perf run emits several `trace*.html` (one per story iteration), each with a distinct
`--user-data-dir=...tmpXXXX`, but the **ETL often contains only ONE iteration's processes**.
Confirm which one, then pass that trace:
```powershell
..\etl\Get-EtlProcesses.ps1 -Etl <etl> -NameLike msedge   # find the single browser instance's tmpXXXX
```
`map_trace_html_frames_to_etl.js` pairs automatically by user-data-dir and prints
`pairReason: trace user-data-dir match`. If it prints `tracedThreadCount=0` or a huge
alignment uncertainty, you paired the wrong trace.html (its thread IDs aren't in the ETL).

## What the JSON gives you
- `selectedEtlPair` → GPU/browser/renderer **OS pids**.
- `timeAlignment.methods` → clock offsets; `renderer-launch-time-ticks` and
  `start-process-with-access` should agree to tens of ms.
- `etlPerFrameCpuMetrics.rows[i].frameStart/EndEtlSec` → per-frame ETL windows; average
  `totalAllMs` to compare against the trace.html metric for the same frames.

## Then: stacks via ../etl
Chrome thread IDs == OS thread IDs on Windows, so read a thread's tid from the trace's
`thread_name` metadata (e.g. GPU-process `CrGpuMain`), then:
```powershell
..\etl\Invoke-EtlCpuStack.ps1 -Etl <etl> -ProcessId <gpuPid> -ThreadId <CrGpuMain tid> `
    -StartUs <lo> -EndUs <hi> -SymbolPath <...\anaheim-win32-syms> -Parse
```
(`<lo>/<hi>` = `frameStartEtlSec/​frameEndEtlSec` × 1e6.)
