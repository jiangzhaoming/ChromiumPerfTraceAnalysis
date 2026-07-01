<#
.SYNOPSIS
  Extract a symbolized CPU-sampling Stack Report from an ETL for a given
  process / thread / time window. Trace-agnostic (browser, onnxruntime, ...).
.DESCRIPTION
  Wraps `xperf -symbols -a stack -butterfly`. The Stack Report (HTML) it writes can
  be read with the parse_stack.js / extract_butterfly.js / compare_stacks.js helpers
  in this folder.

  Symbols: pass local .pdb dir(s) with -SymbolPath (e.g. an anaheim-win32-syms dump,
  or an onnxruntime build's symbols). The public Microsoft symbol server is added for
  OS modules unless -NoSymbolServer. Modules without a PDB (e.g. Intel GPU UMD
  igd10um64xe.dll) show as ***unknown*** but still attribute by module.

  NOTE: the FIRST symbolized run builds a .symcache from each PDB. A large PDB
  (e.g. msedge.dll.pdb ~5-6 GB) can take several minutes once; later runs are seconds.
.PARAMETER StartUs / EndUs
  Optional time window in MICROSECONDS from ETL start (same base xperf -a dumper/profile use).
  Omit to profile the whole trace. Use Get-EtlProcesses.ps1 for process lifetimes,
  or Invoke-EtlCpuProfile.ps1 -Util to find hot intervals.
.EXAMPLE
  # Whole onnxruntime process, symbols from a build output dir, then parse:
  .\Invoke-EtlCpuStack.ps1 -Etl run.etl -ProcessName onnxruntime -SymbolPath C:\ort\build\syms -Parse
.EXAMPLE
  # One thread of one process over a stable window:
  .\Invoke-EtlCpuStack.ps1 -Etl rendering.desktop_0.etl -ProcessId 5536 -ThreadId 8864 `
      -StartUs 54714202 -EndUs 56046936 -SymbolPath C:\syms\anaheim-win32-syms -Parse
#>
param(
  [Parameter(Mandatory)][string]$Etl,
  [string]$Out,
  [int[]]$ProcessId,
  [int[]]$ThreadId,
  [string[]]$ProcessName,
  [double]$StartUs,
  [double]$EndUs,
  [string[]]$SymbolPath = @(),
  [string]$SymCache = (Join-Path $env:TEMP 'EtlSymCache'),
  [switch]$NoSymbolServer,
  [int]$MinHits = 1,
  [string]$Xperf,
  [switch]$Parse
)
. "$PSScriptRoot\EtlCommon.ps1"
if (-not (Test-Path $Etl)) { throw "ETL not found: $Etl" }
$xperf = Resolve-Xperf $Xperf
if (-not $Out) {
  $base = [IO.Path]::GetFileNameWithoutExtension($Etl)
  $tag = @()
  if ($ProcessId)   { $tag += "pid$($ProcessId -join '_')" }
  if ($ThreadId)    { $tag += "tid$($ThreadId -join '_')" }
  if ($ProcessName) { $tag += "proc$($ProcessName -join '_')" }
  if ($PSBoundParameters.ContainsKey('StartUs')) { $tag += "$([long]$StartUs)-$([long]$EndUs)" }
  $suffix = if ($tag) { '_' + ($tag -join '_') } else { '' }
  $Out = Join-Path (Get-Location) "$base$suffix.stack.txt"
}
$symPath = Set-EtlSymbolEnv -SymbolPath $SymbolPath -SymCache $SymCache -NoSymbolServer:$NoSymbolServer
Write-Host "[symbols] _NT_SYMCACHE_PATH=$SymCache"
Write-Host "[symbols] _NT_SYMBOL_PATH=$symPath"

$xargs = @('-i', $Etl, '-o', $Out, '-symbols', '-a', 'stack', '-butterfly', $MinHits)
foreach ($p in $ProcessId)   { $xargs += @('-pid', "$p") }
foreach ($t in $ThreadId)    { $xargs += @('-tid', "$t") }
foreach ($n in $ProcessName) { $xargs += @('-process', $n) }
if ($PSBoundParameters.ContainsKey('StartUs')) {
  $lo = [long][math]::Floor($StartUs)
  $hi = if ($PSBoundParameters.ContainsKey('EndUs')) { [long][math]::Ceiling($EndUs) } else { $lo + 1 }
  $xargs += @('-range', "$lo", "$hi")
}
Write-Host "[xperf] $xperf $($xargs -join ' ')"
$sw = [Diagnostics.Stopwatch]::StartNew()
& $xperf @xargs
$code = $LASTEXITCODE
Write-Host "[xperf] exit=$code elapsedSec=$([math]::Round($sw.Elapsed.TotalSeconds,1))"
if ($code -ne 0) { throw "xperf failed ($code)" }
Write-Host "[out] $Out ($((Get-Item $Out).Length) bytes)"

if ($Parse) {
  $parser = Join-Path $PSScriptRoot 'parse_stack.js'
  $node = Get-Command node -ErrorAction SilentlyContinue
  if ($node -and (Test-Path $parser)) { & $node.Source $parser $Out $Out } else { Write-Warning "node or parse_stack.js not found; open $Out manually." }
}
Get-Item $Out
