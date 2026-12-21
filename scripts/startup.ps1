param([Parameter(Mandatory)][ValidateSet('install','status','stop','restart','uninstall')][string]$Action)
$ErrorActionPreference='Stop'
$root=Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $root
$user=[Security.Principal.WindowsIdentity]::GetCurrent()
$name='QoderFlash-'+$user.User.Value
$owner="Qoder DeepSeek-Flash | $root"
$eventName='Local\'+$name+'-stop'
function Get-UserSetting([string]$Key) { [Environment]::GetEnvironmentVariable($Key,'User') }
function Get-FlashHealth {
    try { Invoke-RestMethod -Uri 'http://127.0.0.1:8787/healthz' -NoProxy -MaximumRedirection 0 -TimeoutSec 2 } catch { return $null }
}
function Get-FlashTask {
    $task=Get-ScheduledTask -TaskPath '\' | Where-Object TaskName -EQ $name
    if($task -and $task.Description -ne $owner){throw 'Different installation owns task'}
    return $task
}
$task=Get-FlashTask
$health=Get-FlashHealth
if($Action -eq 'status') {
    Write-Output "Task=$($task.State) service=$($health.service) PID=$($health.pid) mode=$($health.mode) inFlight=$($health.inFlight) sessions=$($health.sessions) pending=$($health.pending)"
    if($health.service -ne 'qoder-flash' -or $task.State -ne 'Running'){exit 1}
    exit 0
}
if($Action -in 'restart','stop','uninstall'){
    if($task.State -eq 'Running'){
        if($health.sessions -gt 0 -or $health.pending -gt 0 -or $health.inFlight -gt 0){throw 'Service busy. Wait until sessions finish.'}
        $event=[Threading.EventWaitHandle]::OpenExisting($eventName)
        $event.Set() | Out-Null
        for($i=0;$i -lt 90 -and (Get-FlashTask).State -eq 'Running';$i++){Start-Sleep -Milliseconds 300}
        if((Get-FlashTask).State -eq 'Running'){throw 'Task did not exit'}
    }
    if($Action -eq 'uninstall' -and $task){Unregister-ScheduledTask -TaskPath '\' -TaskName $name -Confirm:$false}
    if($Action -ne 'restart'){exit 0}
}
if(!(Get-UserSetting 'QODER_ACCESS_TOKEN')){throw 'Missing user QODER_ACCESS_TOKEN'}
if($Action -eq 'install'){
    if(!$task -and (Get-NetTCPConnection -LocalPort 8787 -State Listen -ErrorAction SilentlyContinue)){throw 'Port in use'}
    if(!(Get-UserSetting 'QODER_LOCAL_API_KEY')){
        [Environment]::SetEnvironmentVariable('QODER_LOCAL_API_KEY',[Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32)),'User')
    }
    $source=Join-Path $PSScriptRoot 'QoderFlashHost.cs'
    $hash=(Get-FileHash -LiteralPath $source).Hash.Substring(0,16)
    $hostDir=Join-Path $root '.runtime'
    New-Item -ItemType Directory -Force -Path $hostDir | Out-Null
    $launcher=Join-Path $hostDir "QoderFlashHost-$hash.exe"
    if(!(Test-Path -LiteralPath $launcher)){
        $compiler=Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
        & $compiler /nologo /target:winexe "/out:$launcher" $source
        if($LASTEXITCODE -ne 0){throw 'Cannot compile launcher'}
    }
    $arguments='"'+(Get-Command node.exe).Source+'"'
    $cmd=New-ScheduledTaskAction -Execute $launcher -Argument $arguments -WorkingDirectory $root
    if($task -and ($task.Actions[0].Execute -ne $launcher -or $task.Actions[0].Arguments -ne $arguments)){
        if($task.State -eq 'Running'){throw 'Stop this service before upgrading its launcher'}
        Set-ScheduledTask -TaskName $name -TaskPath '\' -Action $cmd | Out-Null
    }
    if(!$task){
        $trigger=New-ScheduledTaskTrigger -AtLogOn -User $user.Name
        $principal=New-ScheduledTaskPrincipal -UserId $user.Name -LogonType Interactive -RunLevel Limited
        $settings=New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero)
        Register-ScheduledTask -TaskName $name -TaskPath '\' -Action $cmd -Trigger $trigger -Settings $settings -Principal $principal -Description $owner | Out-Null
    }
} elseif(!$task){throw 'Run npm run install:startup first'}
Start-ScheduledTask -TaskName $name -TaskPath '\'
for($i=0;$i -lt 80;$i++){
    Start-Sleep -Milliseconds 500
    $health=Get-FlashHealth
    if($health.service -eq 'qoder-flash' -and (Get-FlashTask).State -eq 'Running'){
        Write-Output "Ready http://127.0.0.1:8787/v1 PID=$($health.pid)"
        exit 0
    }
}
throw 'Start failed. Check CLI, user environment, network and port.'
