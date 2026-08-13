# Frame CPU Metrics Guide

This guide explains these two Chromium rendering metrics from the trace itself:

- `thread_total_all_cpu_time_per_frame`
- `thread_raster_cpu_time_per_frame`

The key stance throughout this document is:

- `trace.html` is the source of truth
- the local script only reproduces what the trace already means

## 1. Metric Definition First

The cleanest way to understand these metrics is to break the name into four parts:

- `all` or `raster`
- `cpu_time`
- `per_frame`
- the final average across all selected frames

### 1.1 What `all` Means

`thread_total_all_cpu_time_per_frame` uses Chromium's `total_all` category.

In Chromium source, `total_all` matches every thread name with the regular expression `/.*/`.

So `all` means:

- every thread in the trace model
- not only browser threads
- not only GPU threads
- not only renderer threads

In practice, rendering benchmark traces are browser-focused, so this still mostly reflects rendering work. But the definition itself is broader: if a thread is present in the trace model and has overlapping top-level slices, it belongs to `all`.

### 1.2 What `raster` Means

`thread_raster_cpu_time_per_frame` uses Chromium's `raster` category.

In Chromium source, `raster` matches thread names using these rules:

- thread name matches `/CompositorTileWorker/`
- thread name matches `/^ThreadPoolForegroundWorker$/`

So `raster` means:

- only raster-worker threads
- selection by thread name, not by event name
- selection by thread name, not by process type alone

This is why a slice contributes to `raster` only if it runs on a raster thread. A graphics-related event on some other thread does not become raster work just because the event title looks relevant.

### 1.3 What `per_frame` Means

`per_frame` means per displayed frame interval.

It does not mean:

- per produced frame
- per `DirectRenderer::DrawFrame`
- per `SwapBuffers`
- per pipeline stage

For desktop Viz traces like the ones in this workspace, a frame is the interval between two consecutive `BenchmarkInstrumentation::DisplayRenderingStats` markers inside the selected interaction.

If the relevant presentation timestamps are:

- `t0`
- `t1`
- `t2`
- `t3`

then the metric frames are:

- frame 0 = `[t0, t1)`
- frame 1 = `[t1, t2)`
- frame 2 = `[t2, t3)`

So for this metric, one frame begins at one `DisplayRenderingStats` marker and ends at the next one.

For Chromium in general, the frame-segmentation helper also supports other platform-specific presentation events. But for the desktop traces discussed here, `BenchmarkInstrumentation::DisplayRenderingStats` is the frame boundary that matters.

### 1.4 FPS from the same frame ranges

The same frame intervals give a run-level frame rate without a second frame definition:

```text
FPS = selected frame interval count * 1,000,000
      / sum(selected frame durations in microseconds)
```

For `N` consecutive `DisplayRenderingStats` markers, there are `N - 1` frame
intervals. Equivalently, for one contiguous segment:

```text
FPS = (N - 1) * 1,000,000 / (last marker timestamp - first marker timestamp)
```

Use the actual frame ranges rather than dividing all `N` markers by the whole
interaction duration. The first and last display marker can fall inside the
interaction boundaries, so the latter calculation has a boundary/off-by-one
bias. For multiple eligible interaction segments, sum the interval counts and
durations across segments.

### 1.5 What `cpu_time` Means

`cpu_time` is trace-derived thread CPU time, not OS scheduler runtime.

Chromium computes it with:

- `thread.getCpuTimeForRange(frameRange)`

The underlying thread-model code does two important things:

- it sums only top-level slices on a thread
- if a slice only partially overlaps the frame range, it attributes only the proportional part that overlaps the frame

In the Catapult trace model, the counted quantity is `slice.cpuDuration`.

In the raw `trace.html` payload we decode locally, the same information appears as the per-slice thread duration field that the local scripts read as `tdur`.

So for one top-level slice `S` and one frame `F`, the contribution is:

$$
contribution(F, S) = cpuDuration(S) \times \frac{overlap(F, S)}{duration(S)}
$$

So `cpu_time` means:

- top-level trace-slice CPU time
- clipped proportionally to the part of the slice inside the frame interval
- derived from the trace, not from ETL and not from OS scheduling samples

Nested slices do not add extra CPU on top of their parent here. Chromium sums over top-level slices only.

### 1.5 Putting The Full Metric Together

For one frame:

- `thread_total_all_cpu_time_per_frame` = sum of frame contributions from all top-level slices on all threads in scope
- `thread_raster_cpu_time_per_frame` = sum of frame contributions from top-level slices on raster threads only

For the final reported benchmark value:

- compute the per-frame value for every selected display frame
- average those per-frame values across the selected frames

The metric is therefore a frame average, not one large sum over the whole interaction.

### 1.6 Important Consequences

- `all` is broader than browser/GPU/renderer-only accounting
- `raster` is determined by thread name, not by event name
- `per_frame` means display frames, not produced frames
- `cpu_time` is approximated from top-level trace slices, not measured from the OS scheduler
- nested child slices are not counted separately from their top-level parent

## 2. How To See The Metric Directly In `trace.html`

The metric is defined by the trace. The script is only a mechanical reproduction of that definition.

### 2.1 Find The Workload Window First

Chromium's rendering metric operates inside Telemetry interaction or animation segments.

In Chromium source, `rendering_metric.html` starts from Telemetry interaction-record segments exposed as:

- `chromeHelper.telemetryHelper.irSegments`
- fallback: `chromeHelper.telemetryHelper.animationSegments`

Here `irSegments` means Telemetry interaction-record segments. `IR` stands for interaction record.

At a high level, Telemetry builds `irSegments` like this:

- scan the trace for interaction ranges whose names match `Interaction.<label>`
- each matching interaction range becomes a workload segment candidate
- if the interaction is a `Gesture_*` record, use the overlapping `SyntheticGestureController::running` range instead
- keep the resulting interaction-record segments as the workload windows for the rendering metric

`irSegments` is plural on purpose. A trace can contain multiple interaction records, and Chromium's rendering metric can build frame segments across all eligible interaction-record windows.

For the `compositor_heavy_animation` traces in this workspace, that generic `irSegments` rule happens to yield a concrete raw-trace instance with the interaction pair:

- begin: `Interaction.ToughAnimation` with `ph = 'b'`
- end: `Interaction.ToughAnimation` with `ph = 'e'`

So the first manual step in `trace.html` is:

1. locate the `Interaction.ToughAnimation` begin and end markers, because in this story they are the raw events behind the selected `irSegments` entry
2. ignore frames outside that range

Only frames inside that workload window are part of the metric.

So:

- `irSegments` is the set of Telemetry interaction-record workload windows used by the metric
- this particular story exposes `Interaction.ToughAnimation` as one concrete `irSegments` instance in the raw trace
- that story-specific mark is useful for manual inspection, and the local helper can now discover it through the same generic `Interaction.*` rule

### 2.2 Find The Frame Boundaries

Inside the interaction range, search for:

- event name: `BenchmarkInstrumentation::DisplayRenderingStats`

For desktop Viz traces, you should see these on:

- process: `GPU Process`
- thread: `VizCompositorThread`

Each adjacent pair defines one metric frame.

So if you want to inspect frame `i`, the time range is:

- begin = timestamp of `DisplayRenderingStats[i]`
- end = timestamp of `DisplayRenderingStats[i + 1]`

This is the answer to "what marks the begin and end of a frame?" for these metrics in the desktop traces we are analyzing.

### 2.3 What Does Not Define The Frame

These events are useful for pipeline analysis, but they are not the frame definition used by this metric:

- `DirectRenderer::DrawFrame`
- `Graphics.Pipeline`
- `SkiaRenderer::SwapBuffers`

Those events help explain how work was produced. The metric itself is based on displayed frame intervals.

## 3. What Contributes To `cpu_time` In A Frame

The answer is broader than many people expect.

### 3.1 There Is No Small Whitelist Of Event Names

For these metrics, Chromium does not say "only count `Graphics.Pipeline`" or "only count `DrawFrame`".

Instead, a frame's `cpu_time` receives contribution from:

- every top-level slice on every counted thread
- whose wall-time interval overlaps the frame interval

So the contributing events are defined by overlap and thread scope, not by a short fixed list of event titles.

### 3.2 Contribution Rule

For each top-level slice:

- if it lies entirely inside the frame interval, its full `cpuDuration` contributes
- if it crosses the frame boundary, only the overlapping fraction contributes
- if it does not overlap the frame interval, it contributes nothing

Example:

- a slice with `duration = 9 ms`
- `cpuDuration = 3 ms`
- only `3 ms` of wall-time falls inside the frame

then its contribution to that frame is:

$$
3 \times \frac{3}{9} = 1 \text{ ms}
$$

### 3.3 Difference Between `all` And `raster`

For the same frame interval:

- `all` adds contributions from every thread in the trace model
- `raster` adds contributions only from raster-worker threads

That means the difference between the two metrics is entirely the thread-category filter, not a different frame definition.

### 3.4 Practical Reading In The Viewer

When a specific frame looks hot, inspect the same time interval across threads in `trace.html`.

What you should look for:

- top-level slices overlapping that frame interval
- which threads those slices run on
- whether those thread names belong to `raster` or only to `all`

That is the trace-side explanation of the metric value for that frame.

## 4. Why `trace.html` Is The Source Of Truth

Chromium's benchmark result comes from the trace model built from the trace, not from our local script and not from ETL.

That is why the right mental model is:

- `trace.html` plus Chromium's metric definition is the ground truth
- `results.html` is the reported output of that ground truth
- our script is a reproduction of the same logic for offline analysis

This also explains why ETL is useful but secondary:

- ETL gives an OS-side runtime view
- these benchmark metrics are trace-side metrics

## 5. Our Script Reproduces The Metric From `trace.html`

The local helper script is:

- `frame_cpu_workload_report.js`

Its role is not to redefine the metric. Its role is to reproduce the metric from `trace.html` so we can inspect per-frame workload directly.

The current implementation now matches Catapult's first-choice workload selection: it auto-discovers Telemetry interaction-record segments from raw `Interaction.*` trace markers, and it still accepts `--interaction=<name>` as a manual override.

One remaining limitation is that Catapult can fall back to `animationSegments` when there are no interaction records, while this raw-trace helper does not currently reconstruct that user-model fallback.

### 5.1 What The Script Reproduces

From `trace.html`, the script reconstructs:

- the interaction-record workload segments used for the workload
- the display frame intervals used by the benchmark
- top-level slice CPU contribution into each frame interval
- the `all` and `raster` thread scopes
- the average values reported as the two benchmark metrics

### 5.2 Why We Trust The Reproduction

We verified the reproduction against a one-shot run containing both:

- `trace.html`
- `results.html`

For that run, `results.html` stores these raw metric values:

- `thread_total_all_cpu_time_per_frame = 5.1965`
- `thread_raster_cpu_time_per_frame = 0.4269`

The script reproduces from the matching `trace.html`:

- `thread_total_all_cpu_time_per_frame = 5.196473968247807`
- `thread_raster_cpu_time_per_frame = 0.42688374252700356`

These values match the stored `results.html` values after normal rounding:

- `5.196473968... -> 5.1965`
- `0.426883742... -> 0.4269`

That match is the evidence that the script is following the benchmark definition rather than inventing a different one.

## 6. How The Script Gathers Per-Frame Workload From `trace.html`

Once the metric definition is clear, the script's workload extraction becomes straightforward.

### 6.1 Step 1: Decode `trace.html`

The script reads the `viewer-data` payload from `trace.html`, gunzips it, and works from the decoded trace events.

### 6.2 Step 2: Find The Workload Interval

The script scans the decoded raw trace for Telemetry interaction records whose names match `Interaction.*` and uses those ranges as the workload segments.

This is the raw-trace reconstruction of Catapult's first-choice `irSegments` path rather than a story-specific default.

In these `compositor_heavy_animation` traces, that generic `irSegments` logic discovers the `Interaction.ToughAnimation` range as the workload window.

If an interaction name starts with `Gesture_` and overlapping `SyntheticGestureController::running` ranges exist, the script uses those gesture ranges instead of the raw interaction range, matching Catapult's gesture handling.

The script still exposes `--interaction=<name>` as a manual override.

The remaining gap is Catapult's `animationSegments` fallback: when a trace has no Telemetry interaction records, Catapult can still use user-model animation segments, while this raw-trace helper currently stops and asks for an explicit marker.

### 6.3 Step 3: Build Display Frame Intervals

Inside that workload interval, it collects consecutive:

- `BenchmarkInstrumentation::DisplayRenderingStats`

timestamps on:

- `GPU Process`
- `VizCompositorThread`

Those adjacent timestamps define the per-frame rows.

### 6.4 Step 4: Build Top-Level Slice CPU Contributions

For each thread, the script walks top-level `ph = 'X'` slices with CPU duration data and computes their contribution into each frame interval using the same proportional-overlap rule described earlier.

### 6.5 Step 5: Bucket Into `all` And `raster`

For each frame interval:

- `all` sums every thread's top-level slice contribution
- `raster` sums only threads whose names match the raster patterns

### 6.6 Step 6: Emit Per-Frame Workload Rows

The script then emits per-frame rows such as:

- `frameIndex`
- `frameStartUs`
- `frameEndUs`
- `frameDurationMs`
- `traceHtmlTotalAllMs`
- `traceHtmlRasterMs`

Those rows are the per-frame workload list.

They are useful because they let you do two things immediately:

- identify the hottest frames numerically
- jump back into the same frame interval in `trace.html` and inspect the contributing slices

## 7. Recommended Workflow

1. Start from `results.html` only to identify which metric is high.
2. Go to `trace.html`, not to the script output, to inspect the workload region and frame boundaries.
3. Use the story's workload interval marker plus consecutive `DisplayRenderingStats` events to identify specific frames. For `compositor_heavy_animation`, the visible raw-trace marker is `Interaction.ToughAnimation`, and the helper script now discovers it through the generic Telemetry interaction-record rule.
4. Inspect overlapping top-level slices on the threads that matter for `all` or `raster`.
5. Use `frame_cpu_workload_report.js` to reproduce the benchmark values and rank hot frames faster.
6. Use the script's per-frame rows as an index back into `trace.html`, not as a replacement for `trace.html`.

## Appendix A: Chromium Source Evidence

This appendix is only here to anchor the definitions above in Chromium source.

### A.1 Benchmark Entry Point

- `tools/perf/benchmarks/rendering.py`

What it proves:

- the rendering benchmark requests `renderingMetric`

Reference:

- <https://source.chromium.org/chromium/chromium/src/+/main:tools/perf/benchmarks/rendering.py>

### A.2 Rendering Metric Entry Point

- `third_party/catapult/tracing/tracing/metrics/rendering/rendering_metric.html`

What it proves:

- Chromium computes frame segments from Telemetry workload segments
- Chromium starts from `irSegments` and falls back to `animationSegments`
- Chromium emits `thread_${category}_cpu_time_per_frame`
- Chromium uses `thread.getCpuTimeForRange(segment.boundsRange)` for those histograms

Reference:

- <https://source.chromium.org/chromium/chromium/src/+/main:third_party/catapult/tracing/tracing/metrics/rendering/rendering_metric.html>

### A.3 Frame Definition

- `third_party/catapult/tracing/tracing/metrics/rendering/frame_segment_filter.html`

What it proves:

- frame segments come from display presentation events
- desktop and Viz traces use `BenchmarkInstrumentation::DisplayRenderingStats`
- the metric uses adjacent presentation events as frame boundaries

Reference:

- <https://source.chromium.org/chromium/chromium/src/+/main:third_party/catapult/tracing/tracing/metrics/rendering/frame_segment_filter.html>

### A.4 Category Definitions

- `third_party/catapult/tracing/tracing/metrics/rendering/cpu_utilization.html`

What it proves:

- `total_all` is defined by `/.*/`
- `raster` is defined by `/CompositorTileWorker/` and `/^ThreadPoolForegroundWorker$/`
- the file explicitly says the CPU usage is approximated from top-level trace events and does not come from the OS
- the histogram value is the average across frame segments

Reference:

- <https://source.chromium.org/chromium/chromium/src/+/main:third_party/catapult/tracing/tracing/metrics/rendering/cpu_utilization.html>

### A.5 CPU-Time Semantics

- `third_party/catapult/tracing/tracing/model/thread.html`
- `third_party/catapult/tracing/tracing/model/thread_test.html`

What they prove:

- `getCpuTimeForRange(range)` is implemented as top-level-slice `cpuDuration` summed over the range
- partial overlap is attributed proportionally
- Chromium's own unit test demonstrates overlap attribution with `1/2` of one slice plus `1/3` of another slice

References:

- <https://source.chromium.org/chromium/chromium/src/+/main:third_party/catapult/tracing/tracing/model/thread.html>
- <https://source.chromium.org/chromium/chromium/src/+/main:third_party/catapult/tracing/tracing/model/thread_test.html>

### A.6 Metric Test Coverage

- `third_party/catapult/tracing/tracing/metrics/rendering/cpu_utilization_test.html`

What it proves:

- Chromium tests the histogram name `thread_total_all_cpu_time_per_frame`
- Chromium tests that the metric value is the average over the selected frame segments

Reference:

- <https://source.chromium.org/chromium/chromium/src/+/main:third_party/catapult/tracing/tracing/metrics/rendering/cpu_utilization_test.html>

## Bottom Line

If another developer only remembers four facts, they should remember these:

- `all` means every thread in the trace model
- `raster` means only `CompositorTileWorker*` and `ThreadPoolForegroundWorker`
- `per_frame` means the interval between consecutive display presentation markers, not draw calls
- `cpu_time` is top-level trace-slice CPU time, apportioned by overlap with the frame interval