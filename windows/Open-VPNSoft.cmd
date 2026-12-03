@echo off
setlocal
set "ROUTE_JOURNEY_ROOT=%~dp0"
powershell.exe -NoProfile -Command "$ErrorActionPreference='Stop'; $url='http://127.0.0.1:17681'; function Test-Route { try { (Invoke-RestMethod ($url+'/api/state') -TimeoutSec 2).version -like '*Journey*Windows' } catch { $false } }; if (!(Test-Route)) { $exe=(Get-Command node.exe).Source; $p=Start-Process -FilePath $exe -ArgumentList 'service.cjs' -WorkingDirectory $env:ROUTE_JOURNEY_ROOT -WindowStyle Hidden -PassThru; for ($i=0; $i -lt 30; $i++) { if (Test-Route) { break }; if ($p.HasExited) { throw 'VPNSoft could not start. Check port 17681 or run node service.cjs to see the error.' }; Start-Sleep -Milliseconds 250 } }; if (!(Test-Route)) { throw 'VPNSoft did not answer on port 17681' }; Start-Process $url"
if errorlevel 1 pause
