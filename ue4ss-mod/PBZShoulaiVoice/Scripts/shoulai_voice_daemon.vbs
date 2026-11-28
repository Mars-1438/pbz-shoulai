' Starts the voice daemon with no console window at all.
' PowerShell's -WindowStyle Hidden still creates its console first, which is
' what showed up over the game. WScript.Shell.Run with style 0 starts the
' process hidden from the very first frame.
Option Explicit

Dim fso, here, ps1, sh, cmd, i, arg
Set fso = CreateObject("Scripting.FileSystemObject")
here = fso.GetParentFolderName(WScript.ScriptFullName)
ps1 = fso.BuildPath(here, "shoulai_voice_daemon.ps1")

cmd = "powershell -NoProfile -ExecutionPolicy Bypass -File """ & ps1 & """"
For i = 0 To WScript.Arguments.Count - 1
    arg = WScript.Arguments(i)
    cmd = cmd & " """ & Replace(arg, """", """""") & """"
Next

Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = here
sh.Run cmd, 0, False
