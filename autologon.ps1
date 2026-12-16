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
$logDir = Join-Path $root 'logs'
if (-not (Test-Path -LiteralPath $logDir)) { New-Item -ItemType Directory -Force -Path $logDir | Out-Null }
$resultPath = Join-Path $logDir 'autologon_result.json'
$backupPath = Join-Path $logDir 'autologon_backup.json'
$winlogonPath = 'SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon'
$passwordLessPath = 'SOFTWARE\Microsoft\Windows NT\CurrentVersion\PasswordLess\Device'

function Test-Admin {
    $p = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
    return $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Write-ResultFile([bool]$ok, [string]$message) {
    $obj = [ordered]@{
        ok = $ok
        action = $Action
        message = $message
        time = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
    }
    try {
        $json = $obj | ConvertTo-Json -Depth 4
        [IO.File]::WriteAllText($resultPath, $json, (New-Object System.Text.UTF8Encoding($true)))
    } catch { }
}

function Show-Status {
    $auto = '(未设置)'; $user = ''; $domain = ''; $pl = ''
    try {
        $wl = Get-ItemProperty -Path "HKLM:\$winlogonPath" -ErrorAction Stop
        $auto = [string]$wl.AutoAdminLogon
        $user = [string]$wl.DefaultUserName
        $domain = [string]$wl.DefaultDomainName
    } catch { }
    try {
        $k = Get-ItemProperty -Path "HKLM:\$passwordLessPath" -ErrorAction SilentlyContinue
        if ($k -and $null -ne $k.DevicePasswordLessBuildVersion) { $pl = [string]$k.DevicePasswordLessBuildVersion }
    } catch { }
    $enabled = ($auto -eq '1' -and $user -eq $env:USERNAME -and $domain -eq $env:COMPUTERNAME)
    Write-Host '=============================================='
    Write-Host '          Windows 开机自动登录状态'
    Write-Host '=============================================='
    Write-Host ("  当前用户                 : {0}\{1}" -f $env:USERNAME, $env:COMPUTERNAME)
    Write-Host ("  AutoAdminLogon           : {0}" -f $(if ($auto) { $auto } else { '(未设置)' }))
    Write-Host ("  DefaultUserName          : {0}" -f $(if ($user) { $user } else { '(未设置)' }))
    Write-Host ("  DefaultDomainName        : {0}" -f $(if ($domain) { $domain } else { '(未设置)' }))
    Write-Host ("  DevicePasswordLessBuild  : {0}" -f $(if ($pl) { $pl } else { '(未设置)' }))
    Write-Host '----------------------------------------------'
    Write-Host ("  综合状态                 : {0}" -f $(if ($enabled) { '已开启' } else { '未开启' }))
    Write-Host '=============================================='
}

function Ensure-NativeTypes {
    if (-not ('AutoLogonCheck' -as [type])) {
        Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class AutoLogonCheck {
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
    }
    if (-not ('AutoLogonLsa' -as [type])) {
        Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class AutoLogonLsa {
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
    [DllImport("advapi32.dll")]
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
    }
}

function Prompt-WindowsPassword {
    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -AssemblyName System.Drawing
    [System.Windows.Forms.Application]::EnableVisualStyles()
    $form = New-Object System.Windows.Forms.Form
    $form.Text = '开启 Windows 开机自动登录 - 输入当前账户密码'
    $form.Size = New-Object System.Drawing.Size(470, 220)
    $form.StartPosition = 'CenterScreen'
    $form.FormBorderStyle = 'FixedDialog'
    $form.MaximizeBox = $false
    $form.MinimizeBox = $false
    $form.TopMost = $true
    $form.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 10)

    $lbl = New-Object System.Windows.Forms.Label
    $lbl.Text = "请输入当前 Windows 账户（$env:USERNAME）的登录密码：`n密码仅写入 Windows LSA 本机加密存储，不会保存到项目文件或日志。"
    $lbl.Location = New-Object System.Drawing.Point(22, 16)
    $lbl.Size = New-Object System.Drawing.Size(415, 52)
    $form.Controls.Add($lbl)

    $txt = New-Object System.Windows.Forms.TextBox
    $txt.Location = New-Object System.Drawing.Point(22, 76)
    $txt.Size = New-Object System.Drawing.Size(412, 30)
    $txt.UseSystemPasswordChar = $true
    $form.Controls.Add($txt)

    $btnOk = New-Object System.Windows.Forms.Button
    $btnOk.Text = '确定'
    $btnOk.Location = New-Object System.Drawing.Point(248, 130)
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
    $btnCancel.Location = New-Object System.Drawing.Point(346, 130)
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

function Backup-CurrentSettings {
    try {
        $wl = Get-ItemProperty -Path "HKLM:\$winlogonPath" -ErrorAction SilentlyContinue
        $plKey = Get-ItemProperty -Path "HKLM:\$passwordLessPath" -ErrorAction SilentlyContinue
        $backup = [ordered]@{
            AutoAdminLogon = if ($wl) { [string]$wl.AutoAdminLogon } else { '' }
            DefaultUserName = if ($wl) { [string]$wl.DefaultUserName } else { '' }
            DefaultDomainName = if ($wl) { [string]$wl.DefaultDomainName } else { '' }
            DevicePasswordLessBuildVersion = if ($plKey -and $null -ne $plKey.DevicePasswordLessBuildVersion) { [int]$plKey.DevicePasswordLessBuildVersion } else { 2 }
            savedAt = (Get-Date).ToString('o')
        }
        $backup | ConvertTo-Json -Depth 3 | Set-Content -LiteralPath $backupPath -Encoding UTF8
    } catch { }
}

function Invoke-Enable {
    if (-not (Test-Admin)) { throw '需要管理员权限。' }
    Ensure-NativeTypes
    $user = $env:USERNAME
    $domain = $env:COMPUTERNAME
    $pass = Prompt-WindowsPassword
    if ($null -eq $pass) { throw '未输入 Windows 登录密码，操作已取消。' }
    $code = [AutoLogonCheck]::Check($user, $domain, $pass)
    if ($code -ne 0) { throw "Windows 密码验证失败（Win32 错误码 $code），设置未修改。" }

    Backup-CurrentSettings
    $lsaCode = [AutoLogonLsa]::Store('DefaultPassword', $pass)
    if ($lsaCode -ne 0) { throw "写入 Windows LSA 加密存储失败（错误码 $lsaCode），设置未修改。" }
    $readCode = 0
    $stored = [AutoLogonLsa]::Read('DefaultPassword', [ref]$readCode)
    if ($readCode -ne 0 -or $stored -ne $pass) { throw "Windows LSA 写入后校验失败（错误码 $readCode），设置未修改。" }

    $key = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey($winlogonPath, $true)
    if (-not $key) { throw '无法打开 Winlogon 注册表项。' }
    try {
        $key.SetValue('AutoAdminLogon', '1', [Microsoft.Win32.RegistryValueKind]::String)
        $key.SetValue('DefaultUserName', $user, [Microsoft.Win32.RegistryValueKind]::String)
        $key.SetValue('DefaultDomainName', $domain, [Microsoft.Win32.RegistryValueKind]::String)
        try { $key.DeleteValue('AutoLogonCount', $false) } catch { }
        try { $key.DeleteValue('DefaultPassword', $false) } catch { }
    } finally { $key.Close() }

    # 关闭“仅允许 Windows Hello 登录”的限制，确保经典自动登录可用。
    $plKey = [Microsoft.Win32.Registry]::LocalMachine.CreateSubKey($passwordLessPath)
    if ($plKey) {
        try { $plKey.SetValue('DevicePasswordLessBuildVersion', 0, [Microsoft.Win32.RegistryValueKind]::DWord) }
        finally { $plKey.Close() }
    }
    return '已开启 Windows 开机自动登录（密码保存在本机 LSA 加密存储中）。'
}

function Invoke-Disable {
    if (-not (Test-Admin)) { throw '需要管理员权限。' }
    Ensure-NativeTypes
    $lsaCode = [AutoLogonLsa]::Delete('DefaultPassword')

    $key = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey($winlogonPath, $true)
    if (-not $key) { throw '无法打开 Winlogon 注册表项。' }
    try {
        foreach ($name in @('AutoAdminLogon', 'DefaultUserName', 'DefaultDomainName', 'DefaultPassword', 'ForceAutoLogon', 'AutoLogonCount')) {
            try { $key.DeleteValue($name, $false) } catch { }
        }
    } finally { $key.Close() }

    $restorePl = 2
    if (Test-Path -LiteralPath $backupPath) {
        try {
            $b = Get-Content -LiteralPath $backupPath -Raw -Encoding UTF8 | ConvertFrom-Json
            if ($null -ne $b.DevicePasswordLessBuildVersion) { $restorePl = [int]$b.DevicePasswordLessBuildVersion }
        } catch { }
    }
    $plKey = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey($passwordLessPath, $true)
    if ($plKey) {
        try { $plKey.SetValue('DevicePasswordLessBuildVersion', $restorePl, [Microsoft.Win32.RegistryValueKind]::DWord) }
        finally { $plKey.Close() }
    }
    $note = ''
    if ($lsaCode -ne 0) { $note = "（LSA 密钥删除返回 $lsaCode，但自动登录入口已清除）" }
    return "已关闭 Windows 开机自动登录。$note"
}

if ($Action -eq 'status') {
    Show-Status
    exit 0
}

if (-not (Test-Admin)) {
    if ($Elevated) {
        Write-ResultFile $false '未获得管理员权限，设置未修改。'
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
        Write-Host '管理员进程没有返回结果，请重试。'
        exit 1
    }
    try { $res = Get-Content -LiteralPath $resultPath -Raw -Encoding UTF8 | ConvertFrom-Json } catch {
        Write-Host '读取操作结果失败。'
        exit 1
    }
    Write-Host ''
    Write-Host ([string]$res.message)
    if ($res.ok) { Write-Host ''; Show-Status; exit 0 }
    exit 1
}

$ok = $false
$message = ''
try {
    if ($Action -eq 'enable') { $message = Invoke-Enable } else { $message = Invoke-Disable }
    $ok = $true
} catch {
    $message = '操作失败：' + $_.Exception.Message
}
if ($Elevated) { Write-ResultFile $ok $message }
Write-Host $message
if ($ok) { Show-Status; exit 0 } else { exit 1 }