param(
    [ValidateSet('enable', 'disable', 'status')]
    [string]$Action = 'status',
    [switch]$Elevated
)
$ErrorActionPreference = 'Stop'
try {
    [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
    $OutputEncoding = [Console]::OutputEncoding
} catch { }

$root = $PSScriptRoot
$settingsPath = Join-Path $root 'switch_settings.json'
$passwordFile = Join-Path $root 'windows_password.dat'
$resultPath = Join-Path $root 'last_result.json'
$logPath = Join-Path $root 'switch.log'

$defaultSettings = [ordered]@{
    taskName = 'WiFiPortal-AutoLogin'
    installScript = 'install_task.ps1'
    originalDevicePasswordLessBuildVersion = 2
}
$settings = $defaultSettings
if (Test-Path -LiteralPath $settingsPath) {
    try {
        $loaded = Get-Content -LiteralPath $settingsPath -Raw -Encoding UTF8 | ConvertFrom-Json
        foreach ($k in @($defaultSettings.Keys)) {
            if ($null -ne $loaded.$k -and [string]$loaded.$k -ne '') { $settings[$k] = $loaded.$k }
        }
    } catch { }
}
$taskName = [string]$settings.taskName
$installScript = Join-Path $root ([string]$settings.installScript)
$originalPasswordLess = [int]$settings.originalDevicePasswordLessBuildVersion
$startupLnk = Join-Path ([Environment]::GetFolderPath('Startup')) 'WiFiPortal-AutoLogin.lnk'

function Write-SwitchLog([string]$message) {
    try {
        $line = '[{0}] {1}' -f (Get-Date).ToString('yyyy-MM-dd HH:mm:ss'), $message
        Add-Content -LiteralPath $logPath -Value $line -Encoding UTF8
    } catch { }
}

function Test-Admin {
    $p = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
    return $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Get-StatusInfo {
    $winOn = $false
    $winUser = ''
    $winAuto = ''
    try {
        $wl = Get-ItemProperty -Path 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon' -ErrorAction Stop
        $winAuto = [string]$wl.AutoAdminLogon
        $winUser = [string]$wl.DefaultUserName
        $winOn = ((($winAuto -eq '1') -and ($winUser -eq $env:USERNAME) -and ([string]$wl.DefaultDomainName -eq $env:COMPUTERNAME)))
    } catch { }

    $taskExists = $false
    $taskState = 'Missing'
    $taskEnabled = $false
    try {
        $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
        if ($task) {
            $taskExists = $true
            $taskState = [string]$task.State
            $taskEnabled = ($taskState -ne 'Disabled')
        }
    } catch { }

    $shortcutExists = Test-Path -LiteralPath $startupLnk
    $taskOn = ($taskEnabled -or $shortcutExists)
    $taskLabel = '未安装'
    if ($taskExists) {
        if ($taskEnabled) {
            $taskLabel = "已启用（$taskState）"
        } elseif ($shortcutExists) {
            $taskLabel = '已禁用（仍有启动快捷方式）'
        } else {
            $taskLabel = '已禁用'
        }
    } elseif ($shortcutExists) {
        $taskLabel = '已启用（启动文件夹快捷方式）'
    }

    $pwdSaved = Test-Path -LiteralPath $passwordFile
    $overall = '部分开启'
    if ($winOn -and $taskOn) { $overall = '已开启' }
    elseif ((-not $winOn) -and (-not $taskOn)) { $overall = '已关闭' }

    return [ordered]@{
        winOn = $winOn
        winAuto = $winAuto
        winUser = $winUser
        taskExists = $taskExists
        taskOn = $taskOn
        taskState = $taskState
        taskLabel = $taskLabel
        shortcutExists = $shortcutExists
        pwdSaved = $pwdSaved
        overall = $overall
    }
}

function Show-Status($info) {
    $winLabel = '已关闭'
    if ($info.winOn) { $winLabel = '已开启' }
    $pwdLabel = '未保存'
    if ($info.pwdSaved) { $pwdLabel = '已保存（DPAPI 加密）' }
    Write-Host '=============================================='
    Write-Host '       WiFi 门户自动登录 一键开关当前状态'
    Write-Host '=============================================='
    Write-Host ("  Windows 开机自动登录 : {0}" -f $winLabel)
    Write-Host ("  开机自动联网计划任务 : {0}" -f $info.taskLabel)
    Write-Host ("  Windows 登录密码保存 : {0}" -f $pwdLabel)
    Write-Host '----------------------------------------------'
    Write-Host ("  综合状态             : {0}" -f $info.overall)
    Write-Host '=============================================='
}

function Write-Result([bool]$ok, [string]$action, [string]$message) {
    $st = Get-StatusInfo
    $obj = [ordered]@{
        ok = $ok
        action = $action
        message = $message
        time = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
        winOn = $st.winOn
        taskLabel = $st.taskLabel
        overall = $st.overall
    }
    try {
        $json = $obj | ConvertTo-Json -Depth 5
        [IO.File]::WriteAllText($resultPath, $json, (New-Object System.Text.UTF8Encoding($true)))
    } catch { }
    Write-SwitchLog ("action={0} ok={1} message={2}" -f $action, $ok, $message)
}

# ---------------- 本机密码与系统 API ----------------
function Read-SavedPassword {
    if (-not (Test-Path -LiteralPath $passwordFile)) { return $null }
    try {
        Add-Type -AssemblyName System.Security
        $bytes = [IO.File]::ReadAllBytes($passwordFile)
        $plain = [System.Security.Cryptography.ProtectedData]::Unprotect(
            $bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
        return [Text.Encoding]::UTF8.GetString($plain)
    } catch { return $null }
}

function Save-SavedPassword([string]$password) {
    Add-Type -AssemblyName System.Security
    $bytes = [Text.Encoding]::UTF8.GetBytes($password)
    $blob = [System.Security.Cryptography.ProtectedData]::Protect(
        $bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
    [IO.File]::WriteAllBytes($passwordFile, $blob)
}

function Ensure-NativeTypes {
    if (-not ('SwitchLogonCheck' -as [type])) {
        $logonSrc = @'
using System;
using System.Runtime.InteropServices;
public static class SwitchLogonCheck {
    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool LogonUser(string user, string domain, string password, int logonType, int provider, out IntPtr token);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CloseHandle(IntPtr handle);
    public static int Check(string user, string domain, string password) {
        IntPtr token;
        bool ok = LogonUser(user, domain, password, 2, 0, out token);
        int err = Marshal.GetLastWin32Error();
        if (ok) { CloseHandle(token); return 0; }
        return err;
    }
}
'@
        Add-Type -TypeDefinition $logonSrc
    }
    if (-not ('SwitchLsa' -as [type])) {
        $lsaSrc = @'
using System;
using System.Runtime.InteropServices;
public static class SwitchLsa {
    [StructLayout(LayoutKind.Sequential)]
    struct LSA_UNICODE_STRING {
        public ushort Length;
        public ushort MaximumLength;
        public IntPtr Buffer;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct LSA_OBJECT_ATTRIBUTES {
        public int Length;
        public IntPtr RootDirectory;
        public IntPtr ObjectName;
        public uint Attributes;
        public IntPtr SecurityDescriptor;
        public IntPtr SecurityQualityOfService;
    }
    [DllImport("advapi32.dll")]
    static extern uint LsaOpenPolicy(IntPtr systemName, ref LSA_OBJECT_ATTRIBUTES attrs, uint desiredAccess, out IntPtr policyHandle);
    [DllImport("advapi32.dll", EntryPoint = "LsaStorePrivateData")]
    static extern uint LsaStorePrivateData(IntPtr policyHandle, ref LSA_UNICODE_STRING keyName, ref LSA_UNICODE_STRING privateData);
    [DllImport("advapi32.dll", EntryPoint = "LsaStorePrivateData")]
    static extern uint LsaStorePrivateDataDelete(IntPtr policyHandle, ref LSA_UNICODE_STRING keyName, IntPtr privateData);
    [DllImport("advapi32.dll")]
    static extern uint LsaRetrievePrivateData(IntPtr policyHandle, ref LSA_UNICODE_STRING keyName, out IntPtr privateData);
    [DllImport("advapi32.dll")]
    static extern uint LsaFreeMemory(IntPtr buffer);
    [DllImport("advapi32.dll")]
    static extern uint LsaClose(IntPtr handle);
    [DllImport("advapi32.dll")]
    static extern uint LsaNtStatusToWinError(uint status);

    static LSA_UNICODE_STRING MakeString(string text, out IntPtr buffer) {
        LSA_UNICODE_STRING s = new LSA_UNICODE_STRING();
        buffer = Marshal.StringToHGlobalUni(text);
        s.Buffer = buffer;
        s.Length = (ushort)(text.Length * 2);
        s.MaximumLength = (ushort)(s.Length + 2);
        return s;
    }

    public static int Store(string name, string value) {
        IntPtr policy = IntPtr.Zero;
        IntPtr keyBuf = IntPtr.Zero;
        IntPtr valBuf = IntPtr.Zero;
        try {
            LSA_OBJECT_ATTRIBUTES attrs = new LSA_OBJECT_ATTRIBUTES();
            attrs.Length = Marshal.SizeOf(typeof(LSA_OBJECT_ATTRIBUTES));
            uint status = LsaOpenPolicy(IntPtr.Zero, ref attrs, 0x00000020u | 0x00000001u, out policy);
            if (status != 0) return (int)LsaNtStatusToWinError(status);
            LSA_UNICODE_STRING k = MakeString(name, out keyBuf);
            LSA_UNICODE_STRING v = MakeString(value, out valBuf);
            status = LsaStorePrivateData(policy, ref k, ref v);
            if (status != 0) return (int)LsaNtStatusToWinError(status);
            return 0;
        } finally {
            if (keyBuf != IntPtr.Zero) Marshal.FreeHGlobal(keyBuf);
            if (valBuf != IntPtr.Zero) Marshal.FreeHGlobal(valBuf);
            if (policy != IntPtr.Zero) LsaClose(policy);
        }
    }

    public static int Delete(string name) {
        IntPtr policy = IntPtr.Zero;
        IntPtr keyBuf = IntPtr.Zero;
        try {
            LSA_OBJECT_ATTRIBUTES attrs = new LSA_OBJECT_ATTRIBUTES();
            attrs.Length = Marshal.SizeOf(typeof(LSA_OBJECT_ATTRIBUTES));
            uint status = LsaOpenPolicy(IntPtr.Zero, ref attrs, 0x00000020u | 0x00000001u, out policy);
            if (status != 0) return (int)LsaNtStatusToWinError(status);
            LSA_UNICODE_STRING k = MakeString(name, out keyBuf);
            status = LsaStorePrivateDataDelete(policy, ref k, IntPtr.Zero);
            if (status != 0) return (int)LsaNtStatusToWinError(status);
            return 0;
        } finally {
            if (keyBuf != IntPtr.Zero) Marshal.FreeHGlobal(keyBuf);
            if (policy != IntPtr.Zero) LsaClose(policy);
        }
    }

    public static string Read(string name, out int code) {
        IntPtr policy = IntPtr.Zero;
        IntPtr keyBuf = IntPtr.Zero;
        IntPtr dataPtr = IntPtr.Zero;
        code = -1;
        try {
            LSA_OBJECT_ATTRIBUTES attrs = new LSA_OBJECT_ATTRIBUTES();
            attrs.Length = Marshal.SizeOf(typeof(LSA_OBJECT_ATTRIBUTES));
            uint status = LsaOpenPolicy(IntPtr.Zero, ref attrs, 0x00000001u | 0x00000004u, out policy);
            if (status != 0) { code = (int)LsaNtStatusToWinError(status); return null; }
            LSA_UNICODE_STRING k = MakeString(name, out keyBuf);
            status = LsaRetrievePrivateData(policy, ref k, out dataPtr);
            if (status != 0) { code = (int)LsaNtStatusToWinError(status); return null; }
            LSA_UNICODE_STRING data = (LSA_UNICODE_STRING)Marshal.PtrToStructure(dataPtr, typeof(LSA_UNICODE_STRING));
            string value = Marshal.PtrToStringUni(data.Buffer, data.Length / 2);
            code = 0;
            return value;
        } finally {
            if (keyBuf != IntPtr.Zero) Marshal.FreeHGlobal(keyBuf);
            if (dataPtr != IntPtr.Zero) LsaFreeMemory(dataPtr);
            if (policy != IntPtr.Zero) LsaClose(policy);
        }
    }
}
'@
        Add-Type -TypeDefinition $lsaSrc
    }
}

function Prompt-WindowsPassword {
    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -AssemblyName System.Drawing
    [System.Windows.Forms.Application]::EnableVisualStyles()
    $form = New-Object System.Windows.Forms.Form
    $form.Text = 'WiFi 自动登录一键开关 - 输入 Windows 密码'
    $form.Size = New-Object System.Drawing.Size(470, 215)
    $form.StartPosition = 'CenterScreen'
    $form.FormBorderStyle = 'FixedDialog'
    $form.MaximizeBox = $false
    $form.MinimizeBox = $false
    $form.TopMost = $true
    $form.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 10)

    $lbl = New-Object System.Windows.Forms.Label
    $lbl.Text = "请输入当前 Windows 账户（$env:USERNAME）的登录密码：`n密码仅保存在本机（DPAPI 加密），用于开启开机自动登录。"
    $lbl.Location = New-Object System.Drawing.Point(22, 18)
    $lbl.Size = New-Object System.Drawing.Size(415, 48)
    $form.Controls.Add($lbl)

    $txt = New-Object System.Windows.Forms.TextBox
    $txt.Location = New-Object System.Drawing.Point(22, 74)
    $txt.Size = New-Object System.Drawing.Size(415, 30)
    $txt.UseSystemPasswordChar = $true
    $form.Controls.Add($txt)

    $btnOk = New-Object System.Windows.Forms.Button
    $btnOk.Text = '确定'
    $btnOk.Location = New-Object System.Drawing.Point(248, 126)
    $btnOk.Size = New-Object System.Drawing.Size(88, 32)
    $btnOk.Add_Click({
        if ([string]::IsNullOrEmpty($txt.Text)) {
            [System.Windows.Forms.MessageBox]::Show('密码不能为空。', '提示', 'OK', 'Warning') | Out-Null
            return
        }
        $form.DialogResult = [System.Windows.Forms.DialogResult]::OK
        $form.Close()
    })
    $form.Controls.Add($btnOk)

    $btnCancel = New-Object System.Windows.Forms.Button
    $btnCancel.Text = '取消'
    $btnCancel.Location = New-Object System.Drawing.Point(348, 126)
    $btnCancel.Size = New-Object System.Drawing.Size(88, 32)
    $btnCancel.Add_Click({
        $form.DialogResult = [System.Windows.Forms.DialogResult]::Cancel
        $form.Close()
    })
    $form.Controls.Add($btnCancel)
    $form.AcceptButton = $btnOk
    $form.CancelButton = $btnCancel
    $form.Add_Shown({ $txt.Focus() })

    $res = $form.ShowDialog()
    if ($res -eq [System.Windows.Forms.DialogResult]::OK) { return $txt.Text }
    return $null
}

function Get-WindowsPasswordForEnable {
    Ensure-NativeTypes
    $user = $env:USERNAME
    $domain = $env:COMPUTERNAME
    $pass = Read-SavedPassword
    if ($pass) {
        $code = [SwitchLogonCheck]::Check($user, $domain, $pass)
        if ($code -eq 0) { return $pass }
    }
    $pass = Prompt-WindowsPassword
    if ($null -eq $pass) { throw '未输入 Windows 登录密码，操作已取消（设置未修改）。' }
    $code = [SwitchLogonCheck]::Check($user, $domain, $pass)
    if ($code -ne 0) { throw "Windows 密码验证失败（Win32 错误码 $code），设置未修改。" }
    try { Save-SavedPassword $pass } catch { }
    return $pass
}

# ---------------- 开启 / 关闭 ----------------
function Invoke-Enable {
    if (-not (Test-Path -LiteralPath (Join-Path $root 'auto_login.js'))) {
        throw "找不到主程序：$(Join-Path $root 'auto_login.js')"
    }
    Ensure-NativeTypes
    $user = $env:USERNAME
    $domain = $env:COMPUTERNAME
    $pass = Get-WindowsPasswordForEnable

    $lsaCode = [SwitchLsa]::Store('DefaultPassword', $pass)
    if ($lsaCode -ne 0) { throw "写入 Windows LSA 加密密码失败（错误码 $lsaCode），设置未修改。" }
    $readCode = 0
    $storedPass = [SwitchLsa]::Read('DefaultPassword', [ref]$readCode)
    if ($readCode -ne 0 -or $storedPass -ne $pass) { throw "Windows LSA 密码写入后校验失败（错误码 $readCode），设置未修改。" }

    $winlogonPath = 'SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon'
    $key = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey($winlogonPath, $true)
    if (-not $key) { throw '无法打开 Winlogon 注册表项。' }
    try {
        $key.SetValue('AutoAdminLogon', '1', [Microsoft.Win32.RegistryValueKind]::String)
        $key.SetValue('DefaultUserName', $user, [Microsoft.Win32.RegistryValueKind]::String)
        $key.SetValue('DefaultDomainName', $domain, [Microsoft.Win32.RegistryValueKind]::String)
        try { $key.DeleteValue('AutoLogonCount', $false) } catch { }
        try { $key.DeleteValue('DefaultPassword', $false) } catch { }
    } finally { $key.Close() }

    $plKey = [Microsoft.Win32.Registry]::LocalMachine.CreateSubKey('SOFTWARE\Microsoft\Windows NT\CurrentVersion\PasswordLess\Device')
    if ($plKey) {
        try { $plKey.SetValue('DevicePasswordLessBuildVersion', 0, [Microsoft.Win32.RegistryValueKind]::DWord) }
        finally { $plKey.Close() }
    }

    Import-Module ScheduledTasks -ErrorAction Stop
    $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    $shortcutExists = Test-Path -LiteralPath $startupLnk
    if (-not $task -and -not $shortcutExists) {
        if (-not (Test-Path -LiteralPath $installScript)) { throw "计划任务不存在，且找不到安装脚本：$installScript" }
        try { & $installScript *> $null } catch { throw "自动安装开机任务失败：$($_.Exception.Message)" }
        $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
        $shortcutExists = Test-Path -LiteralPath $startupLnk
    }
    if ($task -and [string]$task.State -eq 'Disabled') {
        Enable-ScheduledTask -TaskName $taskName | Out-Null
    }
    if (-not $task -and -not $shortcutExists) { throw '计划任务安装失败。' }

    $st = Get-StatusInfo
    if (-not $st.winOn -or -not $st.taskOn) { throw "开启后校验未通过（当前状态：$($st.overall)）。" }
    return "已开启：Windows 开机自动登录已恢复，开机任务 $taskName 已启用。"
}

function Invoke-Disable {
    Import-Module ScheduledTasks -ErrorAction SilentlyContinue
    $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    if ($task -and [string]$task.State -ne 'Disabled') {
        Disable-ScheduledTask -TaskName $taskName | Out-Null
    }

    # 如果曾由安装脚本创建过“启动”文件夹快捷方式，也一并移除。
    if (Test-Path -LiteralPath $startupLnk) {
        try { Remove-Item -LiteralPath $startupLnk -Force } catch { }
    }

    Ensure-NativeTypes
    $lsaCode = [SwitchLsa]::Delete('DefaultPassword')

    $winlogonPath = 'SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon'
    $key = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey($winlogonPath, $true)
    if (-not $key) { throw '无法打开 Winlogon 注册表项。' }
    try {
        foreach ($name in @('AutoAdminLogon', 'DefaultUserName', 'DefaultDomainName', 'DefaultPassword', 'ForceAutoLogon', 'AutoLogonCount')) {
            try { $key.DeleteValue($name, $false) } catch { }
        }
    } finally { $key.Close() }

    $restorePl = $originalPasswordLess
    $autologonBackup = Join-Path $root 'logs\autologon_backup.json'
    if (Test-Path -LiteralPath $autologonBackup) {
        try {
            $b = Get-Content -LiteralPath $autologonBackup -Raw -Encoding UTF8 | ConvertFrom-Json
            if ($null -ne $b.DevicePasswordLessBuildVersion) { $restorePl = [int]$b.DevicePasswordLessBuildVersion }
        } catch { }
    }
    $plKey = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey('SOFTWARE\Microsoft\Windows NT\CurrentVersion\PasswordLess\Device', $true)
    if ($plKey) {
        try { $plKey.SetValue('DevicePasswordLessBuildVersion', $restorePl, [Microsoft.Win32.RegistryValueKind]::DWord) }
        finally { $plKey.Close() }
    }

    $st = Get-StatusInfo
    if ($st.winOn -or $st.taskOn) { throw "关闭后校验未通过（当前状态：$($st.overall)）。" }
    $note = ''
    if ($lsaCode -ne 0) { $note = "（LSA 密钥删除返回 $lsaCode，但自动登录入口已清除）" }
    return "已关闭：Windows 开机自动登录已关闭，开机任务 $taskName 已禁用。$note"
}

# ---------------- 入口 ----------------
if ($Action -eq 'status') {
    Show-Status (Get-StatusInfo)
    exit 0
}

$isAdmin = Test-Admin
if (-not $isAdmin) {
    if ($Elevated) {
        Write-Result $false $Action '未获得管理员权限，设置未修改。'
        exit 1
    }
    Remove-Item -LiteralPath $resultPath -Force -ErrorAction SilentlyContinue
    $psExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $argLine = "-NoProfile -STA -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$PSCommandPath`" -Action $Action -Elevated"
    try {
        Start-Process -FilePath $psExe -Verb RunAs -ArgumentList $argLine -Wait | Out-Null
    } catch {
        Write-Host '未获得管理员授权，操作已取消，设置未修改。'
        exit 1
    }
    if (-not (Test-Path -LiteralPath $resultPath)) {
        Write-Host '管理员进程没有返回结果，请重新尝试。'
        exit 1
    }
    try {
        $res = Get-Content -LiteralPath $resultPath -Raw -Encoding UTF8 | ConvertFrom-Json
    } catch {
        Write-Host '读取操作结果失败。'
        exit 1
    }
    Write-Host ''
    Write-Host ([string]$res.message)
    if ($res.ok) {
        Write-Host ''
        Show-Status (Get-StatusInfo)
        exit 0
    }
    exit 1
}

$ok = $false
$message = ''
try {
    if ($Action -eq 'enable') {
        $message = Invoke-Enable
    } else {
        $message = Invoke-Disable
    }
    $ok = $true
} catch {
    $message = '操作失败：' + $_.Exception.Message
}
Write-Result $ok $Action $message
if ($ok) { exit 0 } else { exit 1 }