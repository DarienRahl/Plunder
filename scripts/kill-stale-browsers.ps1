param([string]$ProfileDir = '')
$procs = Get-CimInstance Win32_Process | Where-Object {
  $_.CommandLine -and (
    $_.CommandLine -like '*playwright_chromiumdev_profile*' -or
    ($ProfileDir -ne '' -and $_.CommandLine -like "*$ProfileDir*" -and $_.Name -match 'chrome|msedge')
  )
}
foreach ($p in $procs) {
  try { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue; Write-Output ("killed " + $p.ProcessId) } catch {}
}
