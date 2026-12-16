$ErrorActionPreference = 'Stop'
$taskName = 'WiFiPortal-AutoLogin'
$root = $PSScriptRoot
$vbs = Join-Path $root 'run_hidden.vbs'
$wscript = Join-Path $env:SystemRoot 'System32\wscript.exe'
$user = "$env:USERDOMAIN\$env:USERNAME"

if (-not (Test-Path -LiteralPath $vbs)) { throw "找不到启动脚本：$vbs" }
$nodeCandidates = @('C:\Program Files\nodejs\node.exe', (Get-Command node -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source -ErrorAction SilentlyContinue))
$nodeExe = $nodeCandidates | Where-Object { $_ -and (Test-Path -LiteralPath $_) } | Select-Object -First 1
if (-not $nodeExe) { throw '找不到 Node.js，请先安装 Node.js 22 或更高版本。' }
$nodeVersion = & $nodeExe --version

$installed = $false
$errorMessages = @()

# 方式一：计划任务（登录桌面后延迟 10 秒触发，不弹黑框）
try {
    Import-Module ScheduledTasks -ErrorAction Stop
    $action = New-ScheduledTaskAction -Execute $wscript -Argument "//B //Nologo `"$vbs`"" -WorkingDirectory $root
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
    $trigger.Delay = 'PT10S'
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
        -ExecutionTimeLimit (New-TimeSpan -Minutes 10) -MultipleInstances IgnoreNew
    $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
    Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal `
        -Description 'WiFi 门户自动登录：开机后检查 WiFi 信号，无信号则重启一次，有信号则连接并登录认证门户。' -Force | Out-Null
    $installed = $true
    Write-Host "已安装计划任务：$taskName（用户 $user，登录后延迟 10 秒，隐藏运行）"
} catch {
    $errorMessages += "Register-ScheduledTask: $($_.Exception.Message)"
}

# 方式二：如果计划任务没有权限创建，则退回“启动”文件夹快捷方式（不需要管理员权限）
if (-not $installed) {
    try {
        $startup = [Environment]::GetFolderPath('Startup')
        $lnkPath = Join-Path $startup 'WiFiPortal-AutoLogin.lnk'
        $ws = New-Object -ComObject WScript.Shell
        $lnk = $ws.CreateShortcut($lnkPath)
        $lnk.TargetPath = $wscript
        $lnk.Arguments = "//B //Nologo `"$vbs`""
        $lnk.WorkingDirectory = $root
        $lnk.WindowStyle = 7
        $lnk.Description = 'WiFi 门户自动登录'
        $lnk.Save()
        $installed = $true
        Write-Host "已安装到开机启动文件夹：$lnkPath"
        Write-Host '（程序内置 10 秒延迟，登录桌面后会自动运行）'
    } catch {
        $errorMessages += "Startup shortcut: $($_.Exception.Message)"
    }
}

if (-not $installed) {
    throw ("安装开机自启失败：`n" + ($errorMessages -join "`n"))
}

Write-Host "Node.js: $nodeExe ($nodeVersion)"
Write-Host '安装完成。'