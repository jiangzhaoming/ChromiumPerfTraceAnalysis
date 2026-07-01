<#
.SYNOPSIS
  List processes (pid, lifetime, command line) in an ETL. Trace-agnostic.
.DESCRIPTION
  Wraps `xperf -a process -withcmdline`. Use it to discover which process/pid to
  profile in any ETL (browser, onnxruntime, a service, ...), and each process's
  lifetime in microseconds so you can pick a -range for the stack/profile drivers.
.EXAMPLE
  .\Get-EtlProcesses.ps1 -Etl .\run.etl -NameLike onnxruntime
.EXAMPLE
  .\Get-EtlProcesses.ps1 -Etl .\rendering.desktop_0.etl -NameLike msedge | Format-Table
#>
param(
  [Parameter(Mandatory)][string]$Etl,
  [string]$NameLike,
  [string]$Xperf
)
. "$PSScriptRoot\EtlCommon.ps1"
if (-not (Test-Path $Etl)) { throw "ETL not found: $Etl" }
$xperf = Resolve-Xperf $Xperf
Write-Verbose "xperf: $xperf"
$raw = & $xperf -i $Etl -a process -withcmdline 2>$null
$rows = $raw | ConvertFrom-XperfProcessList
if ($NameLike) { $rows = $rows | Where-Object { $_.Name -like "*$NameLike*" } }
$rows | Sort-Object StartUs
