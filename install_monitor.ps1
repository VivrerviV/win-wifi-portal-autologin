$ErrorActionPreference = 'Stop'
$taskName = 'WiFiPortal-Monitor'
$root = $PSScriptRoot
$script = Join-Path $root 'monitor_daemon.py'
$monitorJs = Join-Path $root 'monitor.js'
$user = "$env:USERDOMAIN\$env:USERNAME"

if (-not (Test-Path -LiteralPath $script)) { throw "找不到监控脚本：$script" }

$pyCandidates = @()
foreach ($pattern in @(
    (Join-Path $env:ProgramFiles 'Python*\pythonw.exe'),
    $(if (${env:ProgramFiles(x86)}) { Join-Path ${env:ProgramFiles(x86)} 'Python*\pythonw.exe' })
)) {
    if (-not $pattern) { continue }
    try {
        Get-ChildItem -Path $pattern -ErrorAction SilentlyContinue | ForEach-Object { $pyCandidates += $_.FullName }
    } catch { }
}
$pyCmd = Get-Command pythonw -ErrorAction SilentlyContinue | Select-Object -First 1
if ($pyCmd) { $pyCandidates += $pyCmd.Source }
$pyCandidates = $pyCandidates | Where-Object { $_ -and (Test-Path -LiteralPath $_) } | Select-Object -Unique
$pythonw = $pyCandidates | Select-Object -First 1
if (-not $pythonw) { throw '找不到 Python 图形解释器 pythonw.exe，请先安装 Python 3 并加入 PATH。' }
$pythonExe = Join-Path (Split-Path $pythonw -Parent) 'python.exe'
if (Test-Path -LiteralPath $pythonExe) {
    $pyVersion = (& $pythonExe --version 2>&1 | Out-String).Trim()
} else {
    $pyVersion = 'pythonw'
}

# 停掉旧任务和旧监控进程，确保加载最新代码。
try {
    $existing = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    if ($existing -and $existing.State -eq 'Running') {
        Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
        Start-Sleep -Milliseconds 600
    }
} catch {}
$pidFile = Join-Path $root 'monitor.pid'
if (Test-Path -LiteralPath $pidFile) {
    $oldPid = 0
    try { $oldPid = [int](Get-Content -LiteralPath $pidFile -ErrorAction SilentlyContinue | Select-Object -First 1) } catch {}
    if ($oldPid -gt 0) {
        $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$oldPid" -ErrorAction SilentlyContinue
        if ($proc -and ($proc.CommandLine -like "*$script*" -or $proc.CommandLine -like "*$monitorJs*")) {
            Stop-Process -Id $oldPid -Force -ErrorAction SilentlyContinue
            Start-Sleep -Milliseconds 500
        }
    }
}

Import-Module ScheduledTasks -ErrorAction Stop
$action = New-ScheduledTaskAction -Execute $pythonw -Argument "`"$script`"" -WorkingDirectory $root
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$trigger.Delay = 'PT30S'
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
    -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew `
    -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal `
    -Description 'WiFi 门户后台监控：定时检测外网，掉线或需要重新认证时自动回连目标 WiFi 并登录认证门户。' -Force | Out-Null
Write-Host "已安装计划任务：$taskName（用户 $user，登录后延迟 30 秒，pythonw 隐藏运行，异常退出 1 分钟后自动重启）"

Start-ScheduledTask -TaskName $taskName
Start-Sleep -Seconds 3
$monPid = 0
try { $monPid = [int](Get-Content -LiteralPath $pidFile -ErrorAction SilentlyContinue | Select-Object -First 1) } catch {}
$alive = $false
if ($monPid -gt 0) { $alive = [bool](Get-Process -Id $monPid -ErrorAction SilentlyContinue) }
Write-Host "任务状态：$((Get-ScheduledTask -TaskName $taskName).State)；监控进程：$(if ($alive) { "运行中（PID $monPid）" } else { '未启动，请检查 logs\monitor.log' })"
Write-Host "Python: $pythonw ($pyVersion)"
Write-Host '安装并启动完成。可运行 monitor_status.cmd 查看运行状态。'