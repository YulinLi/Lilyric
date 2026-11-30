Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
On Error Resume Next
shell.Environment("Process").Remove "ELECTRON_RUN_AS_NODE"
On Error GoTo 0
dir = fso.GetParentFolderName(WScript.ScriptFullName)
electronExe = fso.BuildPath(dir, "node_modules\electron\dist\electron.exe")
shell.CurrentDirectory = dir
If fso.FileExists(electronExe) Then
  shell.Run Chr(34) & electronExe & Chr(34) & " .", 0, False
Else
  shell.Run "cmd /c npm start", 1, False
End If
