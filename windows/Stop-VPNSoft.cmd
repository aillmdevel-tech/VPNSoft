@echo off
powershell.exe -NoProfile -Command "$ErrorActionPreference='Stop'; $url='http://127.0.0.1:17681'; try { $state=Invoke-RestMethod ($url+'/api/state') -TimeoutSec 2 } catch { exit 0 }; if($state.version -notlike '*Journey*Windows'){ throw 'Unexpected service on port 17681' }; Invoke-RestMethod ($url+'/api/action') -Method Post -ContentType 'application/json' -Headers @{'Origin'=$url;'X-Route-Client'='Journey'} -Body (@{action='shutdown'}|ConvertTo-Json -Compress) -TimeoutSec 8 | Out-Null"
if errorlevel 1 pause
