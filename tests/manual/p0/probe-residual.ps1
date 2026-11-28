# Resolve the repo root from this script so no absolute path is baked in.
$Root = (Resolve-Path (Join-Path $PSScriptRoot '../../..')).Path

Start-Sleep -Milliseconds 1500
foreach ($c in @('TA','TB','TC')) {
  foreach ($pre in @('pid','pidc')) {
    foreach ($t in @('B','C','D')) {
      $f = Join-Path $Root ('traces/p02-' + $c + '/' + $pre + '.' + $t)
      if (Test-Path $f) {
        $id = [int]((Get-Content $f -Raw).Trim())
        $p = Get-Process -Id $id -ErrorAction SilentlyContinue
        if ($p) { Write-Output ($c + '/' + $pre + '.' + $t + ' pid=' + $id + ' RESIDUAL') }
        else { Write-Output ($c + '/' + $pre + '.' + $t + ' pid=' + $id + ' CLEAN') }
      }
    }
  }
}
Write-Output '---CHECK-DONE---'