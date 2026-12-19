Attribute VB_Name = "OtherDocs"
' Another document of the project, opened from this one at a passage: a .docx on this computer
' (or where this document itself is), opened in this Word, or the window it already has. It is
' only opened and read: nothing in it is changed or saved here.
Option Explicit

Private Const ERR_OTHER As Long = vbObjectError + 720

Private Declare PtrSafe Function CreateFileW Lib "kernel32" (ByVal path As LongPtr, ByVal access As Long, _
    ByVal share As Long, ByVal security As LongPtr, ByVal creation As Long, ByVal flags As Long, _
    ByVal template As LongPtr) As LongPtr
Private Declare PtrSafe Function CloseHandle Lib "kernel32" (ByVal handle As LongPtr) As Long

' Opens the document at `path`, or shows the one already open. {"already":..,"readOnly":..}
Public Function OpenOther(ByVal d As Document, ByVal path As String) As String
    Dim other As Document
    Dim already As Boolean
    Dim inUse As Boolean
    Dim alerts As WdAlertLevel
    Dim security As MsoAutomationSecurity
    Dim message As String
    CheckPath d, path
    Set other = OpenDocAt(path)
    already = Not other Is Nothing
    If Not already Then
        If LCase$(Left$(path, 8)) <> "https://" Then
            If Not FileThere(path) Then Fail "The file is no longer at " & path
            inUse = Not CanWrite(path)
        End If
        alerts = Application.DisplayAlerts
        security = Application.AutomationSecurity
        On Error GoTo NotOpened
        ' No question may stop Word here (Clew waits for the answer), and no macro may run. Two
        ' questions come even with alerts off: for a file in use elsewhere (so it is opened
        ' read-only outright) and for a password (the wrong one given here gets it refused).
        Application.DisplayAlerts = wdAlertsNone
        Application.AutomationSecurity = msoAutomationSecurityForceDisable
        Set other = Documents.Open(FileName:=path, ConfirmConversions:=False, ReadOnly:=inUse, _
            AddToRecentFiles:=False, PasswordDocument:="-", Visible:=True)
        Application.AutomationSecurity = security
        Application.DisplayAlerts = alerts
        On Error GoTo 0
        If other Is Nothing Then Fail "Word did not open the document."
    End If
    ShowDoc other
    OpenOther = "{""already"":" & IIf(already, "true", "false") & _
        ",""readOnly"":" & IIf(inUse Or other.ReadOnly, "true", "false") & "}"
    Exit Function
NotOpened:
    message = Err.Description
    Application.AutomationSecurity = security
    Application.DisplayAlerts = alerts
    Fail "Word did not open the document: " & message
End Function

' The .docx in the folder this document is in, for yaqatw to offer: their names, nothing read from
' them. "null" for a document not saved yet. One in the cloud has no folder to list here.
Public Function FilesBeside(ByVal d As Document) As String
    Const MOST As Long = 500
    Dim folder As Object
    Dim f As Object
    Dim files() As String
    Dim list As String
    Dim n As Long
    If Len(d.Path) = 0 Then
        FilesBeside = "null"
        Exit Function
    End If
    If LCase$(Left$(d.Path, 4)) = "http" Then
        FilesBeside = "{""folder"":"""",""web"":true,""files"":[]}"
        Exit Function
    End If
    Set folder = CreateObject("Scripting.FileSystemObject").GetFolder(d.Path)
    ReDim files(0 To MOST - 1)
    For Each f In folder.Files
        ' Not the small file Word keeps beside an open one.
        If LCase$(Right$(f.Name, 5)) = ".docx" And Left$(f.Name, 2) <> "~$" Then
            files(n) = "{""name"":" & JsonStr(f.Name) & ",""path"":" & JsonStr(f.Path) & _
                ",""open"":" & IIf(OpenDocAt(f.Path) Is Nothing, "false", "true") & _
                ",""current"":" & IIf(StrComp(f.Path, d.FullName, vbTextCompare) = 0, "true", "false") & "}"
            n = n + 1
            If n = MOST Then Exit For
        End If
    Next f
    If n > 0 Then
        ReDim Preserve files(0 To n - 1)
        list = Join(files, ",")
    End If
    FilesBeside = "{""folder"":" & JsonStr(folder.Name) & ",""files"":[" & list & "]}"
End Function

' The document an operation is about: `d`, or the open one at `path` when a path is given.
Public Function TargetDoc(ByVal d As Document, ByVal path As String) As Document
    If Len(path) = 0 Then
        Set TargetDoc = d
        Exit Function
    End If
    Set TargetDoc = OpenDocAt(path)
    If TargetDoc Is Nothing Then Fail "The other document is not open."
End Function

' Its window in front of Word's others, not minimized.
Public Sub ShowDoc(ByVal d As Document)
    On Error Resume Next
    If d.ActiveWindow.WindowState = wdWindowStateMinimize Then d.ActiveWindow.WindowState = wdWindowStateNormal
    d.Activate
End Sub

Private Function OpenDocAt(ByVal path As String) As Document
    Dim o As Document
    For Each o In Documents
        If StrComp(o.FullName, path, vbTextCompare) = 0 Then
            Set OpenDocAt = o
            Exit Function
        End If
    Next o
End Function

' Only .docx, which holds no macros; and only on a drive of this computer, or on the server this
' document came from: Word would otherwise sign in to whatever server a path names.
Private Sub CheckPath(ByVal d As Document, ByVal path As String)
    If LCase$(Right$(path, 5)) <> ".docx" Then Fail "Only .docx documents are opened from here."
    If InStr(1, path, "..", vbBinaryCompare) > 0 Then Fail "That is not a document's full path."
    If IsDrivePath(path) Then Exit Sub
    If Len(ServerOf(path)) = 0 Or ServerOf(path) <> ServerOf(d.FullName) Then
        Fail "Only documents on this computer, or where this one is, are opened from here."
    End If
End Sub

Private Function IsDrivePath(ByVal path As String) As Boolean
    IsDrivePath = (path Like "[A-Za-z]:\*")
End Function

' "https://host" of an address, "\\host" of a network path, else "".
Private Function ServerOf(ByVal path As String) As String
    Dim p As Long
    Dim s As String
    s = LCase$(path)
    If Left$(s, 8) = "https://" Then
        p = InStr(9, s, "/")
    ElseIf Left$(s, 2) = "\\" And Mid$(s, 3, 1) <> "?" And Mid$(s, 3, 1) <> "." Then
        p = InStr(3, s, "\")
    End If
    If p > 0 Then ServerOf = Left$(s, p - 1)
End Function

Private Function FileThere(ByVal path As String) As Boolean
    ' Not Dir: it reads only the system's own letters, so a name in another script is not found.
    On Error Resume Next
    FileThere = CreateObject("Scripting.FileSystemObject").FileExists(path)
End Function

' Whether the file can be had as Word takes it to edit: no other program writing to it. Opened and
' closed at once, nothing read or written.
Private Function CanWrite(ByVal path As String) As Boolean
    Const READ_AND_WRITE As Long = &HC0000000
    Const SHARE_READ As Long = 1
    Const OPEN_EXISTING As Long = 3
    Dim handle As LongPtr
    handle = CreateFileW(StrPtr(path), READ_AND_WRITE, SHARE_READ, 0, OPEN_EXISTING, 0, 0)
    If handle = -1 Then Exit Function
    CloseHandle handle
    CanWrite = True
End Function

Private Sub Fail(ByVal message As String)
    Err.Raise ERR_OTHER, "OtherDocs", message
End Sub
