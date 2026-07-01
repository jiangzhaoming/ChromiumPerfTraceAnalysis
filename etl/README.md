# ETL CPU analysis (generic)

Trace-agnostic tooling to answer **"where did CPU go in this ETL?"** for *any* merged
Windows ETL — a browser run, an **onnxruntime** inference, a service, etc. Nothing here
needs a Chromium HTML trace. (For the perf-test HTML-trace metric + HTML→ETL mapping, see
`../perf_html` and `../perf_html_to_etl`.)

## What you get
- **Process discovery** — which pids exist and their lifetimes (to pick a `-range`).
- **Symbolized CPU-sampling call stacks** for a process / thread / time window.
- **CPU-by-function / CPU-over-time** summaries.
- **Report parsing + A/B diff** of two runs.

## Prerequisites
- **xperf** from the Windows Performance Toolkit (auto-found at
  `C:\Program Files\WPTInternal\xperf.exe` or the Windows Kits path; or pass `-Xperf`).
- **A CPU-sampled, merged ETL.** Symbol decoding requires the trace to have the
  `PROC_THREAD+LOADER` kernel flags and to have been **merged on the capture machine**
  (`xperf -d out.etl` / `wpr -stop out.etl`). Unmerged traces won't symbolize.
- **Symbols**: local `.pdb` dir(s) via `-SymbolPath` (e.g. an `anaheim-win32-syms` dump,
  or an onnxruntime build's symbols) and/or the public Microsoft symbol server (added by
  default for OS modules). Modules with no PDB (e.g. the Intel GPU UMD `igd10um64xe.dll`)
  appear as `***unknown***` but still attribute by module.

## Tools
| File | Purpose |
| --- | --- |
| `Get-EtlProcesses.ps1` | List processes (pid, StartUs/EndUs lifetime, cmdline). `xperf -a process`. |
| `Invoke-EtlCpuProfile.ps1` | CPU-over-time (`-Util`) to find hot regions, or symbolized CPU-by-function (`-Detail`). `xperf -a profile`. |
| `Invoke-EtlCpuStack.ps1` | Symbolized **Stack Report** for pid/tid/process + time range. `xperf -symbols -a stack -butterfly`. |
| `parse_stack.js` | Print a Stack Report's top modules + functions (exclusive/self and inclusive). |
| `extract_butterfly.js` | Callers (`<--`) and callees (`-->`) of a given symbol, from a Stack Report. |
| `compare_stacks.js` | Per-module / per-function **delta** between two Stack Reports (A/B). |

## Workflow

### 1. Find the process
```powershell
.\Get-EtlProcesses.ps1 -Etl .\run.etl -NameLike onnxruntime | Format-Table
```
Note the `ProcessId` and `StartUs`/`EndUs` (microseconds from ETL start). The whole
process is usually what you want; a specific `-ThreadId` is only needed when one thread
dominates (obtain TIDs from WPA, the app's own logging, or by first profiling the whole
process). `-a process` does not list threads.

### 2. (Optional) Find a hot time window
```powershell
.\Invoke-EtlCpuProfile.ps1 -Etl .\run.etl -Util 1     # CPU utilization per 1s bucket (no symbols)
```
Pick a `[StartUs,EndUs]` window over the busy region. Omit the range to analyze the whole run.

### 3. Symbolized call stacks
```powershell
# Whole process, symbols from a build dir, then auto-parse the report:
.\Invoke-EtlCpuStack.ps1 -Etl .\run.etl -ProcessName onnxruntime `
    -SymbolPath C:\ort\build\Release\syms -Parse

# One thread over a window (e.g. a browser GPU main thread):
.\Invoke-EtlCpuStack.ps1 -Etl .\rendering.desktop_0.etl -ProcessId 5536 -ThreadId 8864 `
    -StartUs 54714202 -EndUs 56046936 -SymbolPath C:\syms\anaheim-win32-syms -Parse
```
Notes:
- `-range` is in **microseconds** from ETL start (same base as `-a dumper`/`-a profile`).
- The **first** symbolized run builds a `.symcache` from each PDB; a large PDB
  (`msedge.dll.pdb` ~5–6 GB) can take minutes **once**, then seconds. Reuse one
  `-SymCache <dir>` across runs. Keep the symcache **out of the repo**.
- `-butterfly <MinHits>` (default 1) produces the full report incl. the caller/callee
  butterfly. Samples ≈ ms-scale at 1 kHz sampling — use **relatively**, and anchor
  absolute magnitude with `-a profile`/context-switch data if needed.

### 4. Read / compare the report
```powershell
node parse_stack.js run_procOnnxruntime.stack.txt "ORT inference"
node extract_butterfly.js run.stack.txt "Ort::"            # who calls / is called by a symbol
node compare_stacks.js baseline.stack.txt candidate.stack.txt   # A/B delta (self CPU by module+function)
```
`parse_stack.js` sections: **Modules by EXCLUSIVE hits** (self CPU per module),
**Functions by EXCLUSIVE hits** (self CPU — where time is actually spent), and
**Functions by UNI-INCLUSIVE hits** (the dominant call path).

## Example applications
- **onnxruntime**: which kernels/ops dominate CPU (`onnxruntime.dll!...`), MLAS/threadpool
  overhead, provider glue; A/B two model builds or EP configs with `compare_stacks.js`.
- **Browser**: GPU-process present/submit cost, renderer main-thread hotspots, a specific
  worker thread over a window; compare two feature configs (as in `../` FINDINGS).

## Capturing an amenable ETL (quick reference)
Use WPR/xperf with CPU sampling and stack walking, then merge on the same machine:
```
xperf -on PROC_THREAD+LOADER+PROFILE -stackwalk Profile
# ... run the workload ...
xperf -stop -d C:\out\run.etl      # -d merges (required for symbol resolution)
```
(Or a `wpr -start CPU -start ...` / `wpr -stop run.etl` profile.) The exact providers depend
on what you're measuring; the key requirements for these tools are **SampledProfile + stacks**
and a **merged** ETL.
