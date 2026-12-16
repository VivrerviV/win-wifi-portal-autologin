Option Explicit
Dim sh, fso, root, nodeExe, cmd
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
root = fso.GetParentFolderName(WScript.ScriptFullName)
nodeExe = "C:\Program Files\nodejs\node.exe"
If Not fso.FileExists(nodeExe) Then
    nodeExe = "node.exe"
End If
sh.CurrentDirectory = root
cmd = """" & nodeExe & """ """ & root & "\auto_login.js"""
sh.Run cmd, 0, False