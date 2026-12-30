; NSIS installer for Junction (built in CI from an MSYS2 tree).
;
; Installs into its own directory with its own Start Menu entry and
; uninstaller, deliberately NOT registering .kicad_* file associations:
; it lives alongside a stock KiCad install and must not capture its files.
;
; An install or an upgrade never leaves parts of two versions behind:
;
;   1. everything is unpacked beside the installed version, in $INSTDIR\.update-new
;   2. the new kicad-cli.exe is started there once
;   3. once no program of Junction runs any more, the installed files move to $INSTDIR\.update-old ("bin" first)
;      and the new ones move in ("bin" last); these are renames, so they take no time and no room
;   4. .update-new, now empty, is removed: that is what says "finished"
;   5. registry, shortcuts, and .update-old is deleted
;
; A failure before step 4 puts the old files back, and a run that was killed is put right by the next one (Recover).
;
; The uninstaller removes what the installer put there (CONTENTS) and nothing else. It moves all of it out of the way
; before it deletes any of it, so a Junction that is open stays whole.
;
; The installers up to 2.4.4 unpacked straight over the installed files. A file in use can't be written, and NSIS then
; asks Abort/Retry/Ignore, which a silent install answers with Ignore: it skipped the file, went on and ended with
; exit code 0, with the old and the new version mixed.
;
; Command line:
;   /S         silent
;   /UPDATE    Junction updates itself: only the progress window, which closes by itself, and Junction is not started.
;              It wins over /S. Junction passes both, because an older installer knows only /S.
;   /D=folder  where to; has to be the last one, without quotes
;
; Exit codes:
;   0  installed
;   1  cancelled by the person
;   2  failed for another reason
;   3  Junction is still open (or another copy of this installer is running), nothing changed
;   4  could not be put in place, the old version is back
;   5  the new version does not start on this computer, nothing changed
;   6  the new files could not be written, as a rule because the disk is full, nothing changed
;
; The uninstaller has the same ones, with 2 also for a folder without a Junction. But uninstall.exe goes on in a copy of
; itself and ends at once with 0. For the exit code, start a copy of it from another folder with /S _?=folder (the
; folder comes last, without quotes).

!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "FileFunc.nsh"
!include "WordFunc.nsh"

!ifndef VERSION
  !define VERSION "10.99"
!endif
!ifndef STAGEDIR
  !define STAGEDIR "stage"
!endif

; What an installer of Junction puts into the folder, beside uninstall.exe, "bin" first. The uninstaller removes only
; these, so a name stays here when later versions no longer have it.
!ifndef CONTENTS
  !define CONTENTS "bin share"
!endif

; Prints what the stage folder has and CONTENTS lacks, and ends the build if there is something.
!ifdef NSIS_WIN32_MAKENSIS
  !system `dir /b /a "${STAGEDIR}" | findstr /l /x /v /i "${CONTENTS}"` = 1
!else
  !system `ls -A "${STAGEDIR}" | grep -vxE "$(echo ${CONTENTS} | tr ' ' '|')"; [ $? = 1 ]` = 0
!endif

; A 32-bit program sees another part of the registry, where it would not find the Junction that is installed.
!if ${NSIS_PTR_SIZE} <> 8
  !warning "This NSIS makes a 32-bit installer. Releases need the 64-bit one of MSYS2."
!endif

; How long to wait, in seconds. test-installer.ps1 builds with shorter ones.
!ifndef WAIT_UPDATE
  !define WAIT_UPDATE 120     ; for Junction to close, when it started this update itself
!endif
!ifndef WAIT_SILENT
  !define WAIT_SILENT 60      ; the same with /S
!endif
!ifndef WAIT_BY_HAND
  !define WAIT_BY_HAND 5      ; the same before the person is asked to close it
!endif
!ifndef WAIT_SCANNER
  !define WAIT_SCANNER 20     ; for a virus scanner to let go of files that were just written
!endif
!ifndef WAIT_TRIAL
  !define WAIT_TRIAL 120      ; for the first start of the new version
!endif

Name "Junction ${VERSION}"
OutFile "Junction-${VERSION}-windows-x64.exe"
Unicode true
InstallDir "$PROGRAMFILES64\Junction"
InstallDirRegKey HKLM "Software\KiCad Collaborative" "InstallDir"
RequestExecutionLevel admin
SetCompressor /SOLID lzma

; A file that can't be written ends the install. (By default it can be skipped, see above.)
AllowSkipFiles off

Var Update      ; 1 with /UPDATE
Var Patience    ; how long this run waits for Junction to close, in seconds
Var Entry       ; what WaitForClose moves out of the way ("" = nothing)
Var From        ; for Move and Drop
Var To
Var Link        ; for Drop: a link to another folder that could not be removed
Var Moving      ; 1 while the installed files are being moved: then Fail has to put them back
Var Code        ; exit code and reason, for Fail
Var Why
Var Installed   ; 1 once everything is done

!define NEW "$INSTDIR\.update-new"
!define OLD "$INSTDIR\.update-old"

!define UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\KiCadCollaborative"

!define MUI_ABORTWARNING
!define MUI_PAGE_CUSTOMFUNCTION_PRE SkipInUpdate
!insertmacro MUI_PAGE_WELCOME
!define MUI_PAGE_CUSTOMFUNCTION_PRE SkipInUpdate
!insertmacro MUI_PAGE_DIRECTORY
!define MUI_PAGE_CUSTOMFUNCTION_SHOW ShowProgress
!define MUI_PAGE_CUSTOMFUNCTION_LEAVE LeaveProgress
!insertmacro MUI_PAGE_INSTFILES
; Through Explorer: started from here it would run with administrator rights.
!define MUI_FINISHPAGE_RUN "$WINDIR\explorer.exe"
!define MUI_FINISHPAGE_RUN_PARAMETERS "$\"$INSTDIR\bin\junction.exe$\""
!define MUI_PAGE_CUSTOMFUNCTION_PRE SkipInUpdate
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"

; The line above the progress bar says what is going on. File names only go to the list behind "Show details".
!macro Step TEXT
  SetDetailsPrint both
  DetailPrint "${TEXT}"
  SetDetailsPrint listonly
!macroend
!define Step "!insertmacro Step"

; Calls one of the functions that the uninstaller has as well, see Both.
!macro CallHere NAME
  !ifdef __UNINSTALL__
    Call un.${NAME}
  !else
    Call ${NAME}
  !endif
!macroend

; Renames a file or a folder; the error flag says that it did not work.
!macro Move FROM TO
  StrCpy $From "${FROM}"
  StrCpy $To "${TO}"
  !insertmacro CallHere Move
!macroend
!define Move "!insertmacro Move"

; Deletes a folder; the error flag says that some of it is still there.
!macro Drop FOLDER
  StrCpy $From "${FOLDER}"
  !insertmacro CallHere Drop
!macroend
!define Drop "!insertmacro Drop"

; Ends the install, see Fail.
!macro Fail CODE WHY
  StrCpy $Code ${CODE}
  StrCpy $Why "${WHY}"
  !insertmacro CallHere Fail
!macroend
!define Fail "!insertmacro Fail"


Section "Junction" SecJunction
  ${If} $Update = 1
    ; The window is up and stays. From here on this only means that questions answer themselves, NSIS's own included.
    SetSilent silent
  ${EndIf}

  ${Step} "Preparing..."
  ClearErrors
  SetOutPath "$INSTDIR"
  ${If} ${Errors}
    ${Fail} 6 "The folder $INSTDIR could not be made."
  ${EndIf}

  Call Recover
  Call CheckFolder
  Call CheckRoom

  ${IfNot} ${Silent}
    ; The person is here: ask now, not after a minute of unpacking.
    StrCpy $Entry ""
    Call WaitForClose
  ${EndIf}

  ${Step} "Unpacking Junction ${VERSION}..."
  Call MakeNew
  SetOutPath "${NEW}"
  File /r "${STAGEDIR}\*.*"
  ClearErrors
  WriteUninstaller "${NEW}\uninstall.exe"
  ${If} ${Errors}
    ${Fail} 6 "The new files could not be written. Is the disk full? Nothing was changed."
  ${EndIf}

  Call TryNew

  ; Out of .update-new: a folder that a program stands in can't be moved. Shortcuts take this as their start folder.
  SetOutPath "$INSTDIR"

  Call Flush
  Call Swap

  ; The new version is in place, whatever happens from here on. An old bin\kicad.exe, from when the project manager
  ; still had that name, went with the old "bin".
  ${Step} "Finishing..."
  WriteRegStr HKLM "Software\KiCad Collaborative" "InstallDir" "$INSTDIR"

  ; Register the kicad-collab:// URL scheme (the web "Open in Junction" button) to launch the project manager with the
  ; link.
  WriteRegStr HKCR "kicad-collab" "" "URL:Junction Protocol"
  WriteRegStr HKCR "kicad-collab" "URL Protocol" ""
  WriteRegStr HKCR "kicad-collab\DefaultIcon" "" "$INSTDIR\bin\junction.exe,0"
  WriteRegStr HKCR "kicad-collab\shell\open\command" "" '"$INSTDIR\bin\junction.exe" "%1"'

  ; Upgrading from the old name: drop its Start Menu folder.
  ${Drop} "$SMPROGRAMS\KiCad Collaborative"
  CreateDirectory "$SMPROGRAMS\Junction"
  CreateShortcut "$SMPROGRAMS\Junction\Junction.lnk" "$INSTDIR\bin\junction.exe"
  CreateShortcut "$SMPROGRAMS\Junction\Uninstall.lnk" "$INSTDIR\uninstall.exe"

  WriteRegStr HKLM "${UNINSTALL_KEY}" "DisplayName" "Junction ${VERSION}"
  WriteRegStr HKLM "${UNINSTALL_KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKLM "${UNINSTALL_KEY}" "UninstallString" '"$INSTDIR\uninstall.exe"'
  WriteRegStr HKLM "${UNINSTALL_KEY}" "DisplayIcon" "$INSTDIR\bin\junction.exe"
  WriteRegDWORD HKLM "${UNINSTALL_KEY}" "NoModify" 1
  WriteRegDWORD HKLM "${UNINSTALL_KEY}" "NoRepair" 1

  ; What something still has open stays until the next install. (Not /REBOOTOK: that deletes by name when Windows starts
  ; again, and by then a killed install may have put the only good version there.)
  ${Drop} "${OLD}"

  ${Step} "Junction ${VERSION} is installed."
  StrCpy $Installed 1
SectionEnd


Function .onInit
  StrCpy $Patience ${WAIT_BY_HAND}

  ${If} ${Silent}
    StrCpy $Patience ${WAIT_SILENT}
  ${EndIf}

  ${GetParameters} $0
  ClearErrors
  ${GetOptions} $0 "/UPDATE" $1

  ${IfNot} ${Errors}
    StrCpy $Update 1
    StrCpy $Patience ${WAIT_UPDATE}
    SetSilent normal
    SetAutoClose true
  ${EndIf}

  Call OneAtATime
FunctionEnd


Function SkipInUpdate
  ${If} $Update = 1
    Abort
  ${EndIf}
FunctionEnd


Function ShowProgress
  ${If} $Update = 1
    !insertmacro MUI_HEADER_TEXT "Updating Junction to ${VERSION}" "This window closes by itself when it is done."
  ${EndIf}
FunctionEnd


; Also called when the install stopped at a file that could not be written.
Function LeaveProgress
  ${If} $Installed <> 1
    Call .onInstFailed

    ${If} ${Silent}
      Quit
    ${EndIf}
  ${EndIf}
FunctionEnd


Function .onInstFailed
  ${If} $Code == ""
    StrCpy $Code 6
    SetErrorLevel 6
    SetDetailsPrint none      ; the reason stays on the screen
    Call DropNew
  ${EndIf}
FunctionEnd


; What has one of these names is replaced as a whole, so it has to be Junction's.
Function CheckFolder
  ReadRegStr $0 HKLM "Software\KiCad Collaborative" "InstallDir"

  ${If} $0 == $INSTDIR
  ${OrIf} $INSTDIR == "$PROGRAMFILES64\Junction"
  ${OrIf} ${FileExists} "$INSTDIR\bin\junction.exe"
    Return
  ${EndIf}

  StrCpy $1 1
  StrCpy $3 ""

  ${Do}
    ${WordFind} "${CONTENTS} uninstall.exe" " " "E+$1" $2

    ${If} ${Errors}
      ${ExitDo}
    ${ElseIf} ${FileExists} "$INSTDIR\$2"
      StrCpy $3 "$3$\r$\n$2"
    ${EndIf}

    IntOp $1 $1 + 1
  ${Loop}

  ${If} $3 != ""
    ${IfNot} ${Cmd} `MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION|MB_DEFBUTTON2 "The folder $INSTDIR already has these, \
        and they do not look like Junction's:$\r$\n$3$\r$\n$\r$\nInstalling here deletes them. Go on?" \
        /SD IDCANCEL IDOK`
      ${Fail} 2 "The folder $INSTDIR belongs to another program. Nothing was changed."
    ${EndIf}
  ${EndIf}
FunctionEnd


; Room for the new files, and once more for NSIS itself: with solid compression it first writes everything it unpacks to
; one file in the temporary folder.
Function CheckRoom
  SectionGetSize ${SecJunction} $0
  IntOp $0 $0 / 1024
  IntOp $0 $0 + 50

  System::Call 'kernel32::GetVolumePathName(t "$INSTDIR", t .r1, i ${NSIS_MAX_STRLEN})'
  System::Call 'kernel32::GetVolumePathName(t "$TEMP", t .r2, i ${NSIS_MAX_STRLEN})'

  ${If} $1 == $2
    IntOp $0 $0 * 2
  ${Else}
    StrCpy $3 $2
    Call CheckDisk
  ${EndIf}

  StrCpy $3 $1
  Call CheckDisk
FunctionEnd


; Are $0 MB free on the disk $3?
Function CheckDisk
  System::Call 'kernel32::GetDiskFreeSpaceEx(t "$3", *l .r4, p 0, p 0) i .r5'

  ${If} $5 = 0
    Return      ; it does not say: then unpacking has to find out
  ${EndIf}

  System::Int64Op $4 / 1048576
  Pop $4

  ${If} $4 < $0
    ${Fail} 6 "There is not enough room on the disk $3. Installing Junction needs $0 MB, and $4 MB are free. \
        Nothing was changed."
  ${EndIf}
FunctionEnd


; Makes .update-new. What is in it is started with administrator rights, so nobody else may put anything there. In
; Program Files that is so by itself; anywhere else the folder gets the same rights, and it has to be a new one.
Function MakeNew
  StrLen $0 "$PROGRAMFILES64\"
  StrCpy $0 $INSTDIR $0

  ${If} $0 == "$PROGRAMFILES64\"
    Return
  ${EndIf}

  ; Everything for administrators and Windows, read and start for users, and nothing from the folder above (P).
  StrCpy $0 "D:P(A;OICI;FA;;;BA)(A;OICI;FA;;;SY)(A;OICI;0x1200a9;;;BU)"
  System::Call 'advapi32::ConvertStringSecurityDescriptorToSecurityDescriptor(t r0, i 1, *p .r1, p 0) i .r0'

  ${If} $0 <> 0
    System::Call '*(p 24, p r1, p 0) p .r2'      ; SECURITY_ATTRIBUTES: the size and a flag take as much room as p
    System::Call 'kernel32::CreateDirectory(t "${NEW}", p r2) i .r0'
    System::Free $2
    System::Call 'kernel32::LocalFree(p r1)'
  ${EndIf}

  ${If} $0 = 0
    ${Fail} 6 "The folder ${NEW} could not be made."
  ${EndIf}
FunctionEnd


; Starts the new version once, while the old one is still untouched: it could need a newer Windows, or lack a DLL.
Function TryNew
  ${Step} "Trying the new version..."
  SetOutPath "${NEW}\bin"      ; and not in $INSTDIR, where others may be able to put a DLL

  ; Its settings stay out of the person's folder. Put back afterwards: the last page can start Junction from here.
  InitPluginsDir
  CreateDirectory "$PLUGINSDIR\trial"
  ReadEnvStr $3 "KICAD_CONFIG_HOME"
  ReadEnvStr $4 "KICAD_CACHE_HOME"
  System::Call 'kernel32::SetEnvironmentVariable(t "KICAD_CONFIG_HOME", t "$PLUGINSDIR\trial")'
  System::Call 'kernel32::SetEnvironmentVariable(t "KICAD_CACHE_HOME", t "$PLUGINSDIR\trial")'

  ; Three times, because a virus scanner may still hold a file that was written a moment ago.
  ${For} $2 1 3
    nsExec::ExecToStack /TIMEOUT=${WAIT_TRIAL}000 '"${NEW}\bin\kicad-cli.exe" version'
    Pop $0      ; its exit code, "error" when it can't be started, or "timeout"
    Pop $1      ; what it printed
    DetailPrint "kicad-cli version: $0 $1"

    ${If} $0 == "0"
    ${OrIf} $0 == "timeout"
      ${ExitFor}
    ${EndIf}

    Sleep 1000
  ${Next}

  ${If} $3 == ""
    System::Call 'kernel32::SetEnvironmentVariable(t "KICAD_CONFIG_HOME", p 0)'
  ${Else}
    System::Call 'kernel32::SetEnvironmentVariable(t "KICAD_CONFIG_HOME", t "$3")'
  ${EndIf}

  ${If} $4 == ""
    System::Call 'kernel32::SetEnvironmentVariable(t "KICAD_CACHE_HOME", p 0)'
  ${Else}
    System::Call 'kernel32::SetEnvironmentVariable(t "KICAD_CACHE_HOME", t "$4")'
  ${EndIf}

  ${If} $0 != "0"
    ${Fail} 5 "Junction ${VERSION} does not start on this computer ($0). Nothing was changed."
  ${EndIf}
FunctionEnd


; The new files have to be on the disk before the old ones go: after a power cut, files that Windows had not written yet
; are there with the right size and nothing in them.
Function Flush
  System::Call 'kernel32::GetVolumePathName(t "$INSTDIR", t .r0, i ${NSIS_MAX_STRLEN})'
  StrCpy $1 $0 1 1

  ${If} $1 == ":"
    StrCpy $0 $0 2
    ; GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, OPEN_EXISTING
    System::Call 'kernel32::CreateFile(t "\\.\$0", i 0x40000000, i 3, p 0, i 3, i 0, p 0) p .r1'

    ${If} $1 <> -1
      System::Call 'kernel32::FlushFileBuffers(p r1)'
      System::Call 'kernel32::CloseHandle(p r1)'
    ${EndIf}
  ${EndIf}
FunctionEnd


; The installed files to .update-old, the ones in .update-new in their place. "bin" goes first and comes last, so that
; nobody can start a half of it. What the new version adds is noted in .update-old\.added, for PutBack.
; Files and folders that this version does not have are left alone.
Function Swap
  ${Step} "Putting the new version in place..."
  CreateDirectory "${OLD}\.added"
  StrCpy $Moving 1

  ; The names first: a folder can't be deleted (should this fail) while a listing of it is open.
  StrCpy $2 0
  FindFirst $1 $Entry "${NEW}\*.*"

  ${DoWhile} $Entry != ""
    ${If} $Entry != "."
    ${AndIf} $Entry != ".."
    ${AndIf} $Entry != "bin"
      Push $Entry
      IntOp $2 $2 + 1
    ${EndIf}

    FindNext $1 $Entry
  ${Loop}

  FindClose $1
  StrCpy $Entry "bin"
  Call TakeOut

  ${DoWhile} $2 > 0
    Pop $Entry
    Call TakeOut
    IntOp $2 $2 - 1
  ${Loop}

  ${Step} "Putting the new version in place..."

  ${Do}
    Push "${NEW}"
    Call NextEntry
    Pop $2

    ${If} $2 == ""
      StrCpy $2 "bin"
    ${EndIf}

    ${Move} "${NEW}\$2" "$INSTDIR\$2"

    ${If} ${Errors}
      ${Fail} 4 "The new version could not be put in place: $2 is in use. The old version is back."
    ${EndIf}
  ${LoopUntil} $2 == "bin"

  RMDir "${NEW}"
  StrCpy $Moving 0
FunctionEnd


Function TakeOut
  ${If} ${FileExists} "$INSTDIR\$Entry"
    Call WaitForClose
  ${Else}
    CreateDirectory "${OLD}\.added\$Entry"
  ${EndIf}
FunctionEnd


; What the uninstaller needs as well. NSIS wants its own copy of these functions there, with "un." before the name.
!macro Both un

; Not two of them at the same time, whether they install or remove: they work in the same folder.
Function ${un}OneAtATime
  System::Call 'kernel32::CreateMutex(p 0, i 0, t "Global\JunctionInstaller") p .r0 ?e'
  Pop $0

  ${If} $0 = 183      ; ERROR_ALREADY_EXISTS
  ${OrIf} $0 = 5      ; ERROR_ACCESS_DENIED: the same, but another account made it
    ${If} $Update <> 1
      MessageBox MB_OK|MB_ICONEXCLAMATION "Junction is already being installed or removed. Look for its window." \
          /SD IDOK
    ${EndIf}

    SetErrorLevel 3
    Abort
  ${EndIf}
FunctionEnd


; Ends the run with $Code and tells $Why, with everything as it was before.
Function ${un}Fail
  ${If} $Moving = 1
    Call ${un}PutBack

    ${If} ${Errors}
      StrCpy $Code 2
      StrCpy $Why "Some files of Junction are in use and could not be put back in their place yet. Restart Windows and \
          run this program again."
    ${EndIf}
  ${EndIf}

  Call ${un}DropNew
  SetErrorLevel $Code
  SetDetailsPrint both
  DetailPrint "$Why"

  ${If} ${Silent}
    Quit
  ${EndIf}

  MessageBox MB_OK|MB_ICONSTOP "$Why"
  Abort "$Why"
FunctionEnd


; $From to $To. Tried again for a while: a virus scanner keeps new files open for a moment, and then Windows refuses to
; rename them and the folder they are in.
Function ${un}Move
  Push $0
  StrCpy $0 0

  ${Do}
    ClearErrors
    Rename "$From" "$To"

    ${IfNot} ${Errors}
      ${ExitDo}
    ${EndIf}

    IntOp $0 $0 + 1

    ${If} $0 > ${WAIT_SCANNER}
      SetErrors
      ${ExitDo}
    ${EndIf}

    Sleep 1000
  ${Loop}

  Pop $0
FunctionEnd


; In: a folder, on the stack. Out: the name of something in it that is not "bin", or "".
; Asked again after every move, because a listing that is being changed can skip entries.
Function ${un}NextEntry
  Exch $0
  Push $1
  Push $2
  FindFirst $1 $2 "$0\*.*"

  ${DoWhile} $2 != ""
    ${If} $2 != "."
    ${AndIf} $2 != ".."
    ${AndIf} $2 != "bin"
    ${AndIf} $2 != ".added"
      ${ExitDo}
    ${EndIf}

    FindNext $1 $2
  ${Loop}

  FindClose $1
  StrCpy $0 $2
  Pop $2
  Pop $1
  Exch $0
FunctionEnd


; What a run that was killed left behind.
Function ${un}Recover
  ${If} ${FileExists} "${OLD}\*.*"
    Push "${NEW}"
    Call ${un}NextEntry
    Pop $0

    ${If} $0 == ""
    ${AndIfNot} ${FileExists} "${NEW}\bin"
    ${AndIf} ${FileExists} "$INSTDIR\bin\*.*"
      ; Everything had been moved in: what is left is to delete the old version.
      ${Drop} "${OLD}"

      ${If} ${Errors}
        ${Fail} 3 "Another program is using files of an earlier version of Junction. Restart Windows and try again."
      ${EndIf}
    ${Else}
      Call ${un}PutBack

      ${If} ${Errors}
        ${Fail} 2 "An earlier install was interrupted, and its files are in use. Restart Windows and try again."
      ${EndIf}
    ${EndIf}
  ${EndIf}

  ${Drop} "${NEW}"

  ${If} ${Errors}
    ${Fail} 3 "Another program is using files that an earlier install left behind. Restart Windows and try again."
  ${EndIf}
FunctionEnd


; Comes back when no program of the installed Junction runs any more. With an $Entry it also moves that one to
; .update-old, which Windows refuses as long as anything in it is open.
Function ${un}WaitForClose
  StrCpy $5 0       ; seconds waited
  StrCpy $6 ""      ; what we wait for

  ${Do}
    Call ${un}FindRunning

    ${If} $0 == ""
      ${If} $Entry == ""
        Return
      ${EndIf}

      ClearErrors
      Rename "$INSTDIR\$Entry" "${OLD}\$Entry"

      ${IfNot} ${Errors}
        Return
      ${EndIf}

      StrCpy $0 "a program that uses $INSTDIR\$Entry"
    ${EndIf}

    ${If} $6 != $0
      StrCpy $6 $0
      ${Step} "Waiting for Junction to close. Still open: $6"
    ${EndIf}

    ${If} $5 >= $Patience
      ${IfNot} ${Cmd} `MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "Junction is still open. Save your work and close \
          all of its windows, then choose Retry.$\r$\n$\r$\nStill open: $6" /SD IDCANCEL IDRETRY`
        ${Fail} 3 "Junction is still open ($6). Nothing was changed."
      ${EndIf}

      StrCpy $5 0
    ${EndIf}

    Sleep 1000
    IntOp $5 $5 + 1
  ${Loop}
FunctionEnd


; Out: $0 = a program in "bin" that is running, or "". The file of a running program can't be opened for writing.
Function ${un}FindRunning
  Push $1
  Push $2
  FindFirst $1 $0 "$INSTDIR\bin\*.exe"

  ${DoWhile} $0 != ""
    ClearErrors
    FileOpen $2 "$INSTDIR\bin\$0" a

    ${If} ${Errors}
      ${ExitDo}
    ${EndIf}

    FileClose $2
    FindNext $1 $0
  ${Loop}

  FindClose $1
  Pop $2
  Pop $1
FunctionEnd


; Undoes the moves from wherever they stopped; the error flag says that something could not be moved. Then both folders
; stay as they are, and the next run tries again. (Asking for ${Errors} clears the flag, so it is set again.)
Function ${un}PutBack
  ${Step} "Putting the old version back..."
  CreateDirectory "${NEW}"

  ; What is in place of something in .update-old, or noted in .added, is new.
  ${If} ${FileExists} "$INSTDIR\bin"
    ${If} ${FileExists} "${OLD}\bin"
    ${OrIf} ${FileExists} "${OLD}\.added\bin"
      ${Move} "$INSTDIR\bin" "${NEW}\bin"

      ${If} ${Errors}
        SetErrors
        Return
      ${EndIf}
    ${EndIf}
  ${EndIf}

  RMDir "${OLD}\.added\bin"

  ${Do}
    Push "${OLD}\.added"
    Call ${un}NextEntry
    Pop $0

    ${If} $0 == ""
      ${ExitDo}
    ${EndIf}

    ${If} ${FileExists} "$INSTDIR\$0"
      ${Move} "$INSTDIR\$0" "${NEW}\$0"

      ${If} ${Errors}
        SetErrors
        Return
      ${EndIf}
    ${EndIf}

    RMDir "${OLD}\.added\$0"
  ${Loop}

  RMDir "${OLD}\.added"

  ${Do}
    Push "${OLD}"
    Call ${un}NextEntry
    Pop $0

    ${If} $0 == ""
      ${IfNot} ${FileExists} "${OLD}\bin"
        ${ExitDo}
      ${EndIf}

      StrCpy $0 "bin"
    ${ElseIf} ${FileExists} "$INSTDIR\$0"
      ${Move} "$INSTDIR\$0" "${NEW}\$0"

      ${If} ${Errors}
        SetErrors
        Return
      ${EndIf}
    ${EndIf}

    ${Move} "${OLD}\$0" "$INSTDIR\$0"

    ${If} ${Errors}
      SetErrors
      Return
    ${EndIf}
  ${Loop}

  ClearErrors
  RMDir "${OLD}"
FunctionEnd


; Deletes the folder $From; the error flag says that some of it is still there.
Function ${un}Drop
  Push $0

  ${For} $0 0 ${WAIT_SCANNER}
    StrCpy $Link ""
    Push $From
    Call ${un}Unlink

    ${If} $Link == ""
      RMDir /r "$From"
    ${EndIf}

    ${IfNot} ${FileExists} "$From\*.*"
      ClearErrors
      ${ExitFor}
    ${EndIf}

    SetErrors
    Sleep 1000
  ${Next}

  Pop $0
FunctionEnd


; Takes the links to other folders (junctions) out of a folder: RMDir /r would delete what is there, for example the
; libraries of an installed KiCad that somebody linked to from "share". In: the folder, on the stack.
Function ${un}Unlink
  Exch $0
  Push $1
  Push $2
  ${GetFileAttributes} "$0" "REPARSE_POINT" $1

  ${If} $1 = 1
    System::Call 'kernel32::RemoveDirectory(t r0) i .r1'

    ${If} $1 = 0
      StrCpy $Link $0
    ${EndIf}
  ${Else}
    FindFirst $1 $2 "$0\*.*"

    ${DoWhile} $2 != ""
      ${If} $2 != "."
      ${AndIf} $2 != ".."
      ${AndIf} ${FileExists} "$0\$2\*.*"
        Push "$0\$2"
        Call ${un}Unlink
      ${EndIf}

      FindNext $1 $2
    ${Loop}

    FindClose $1
  ${EndIf}

  Pop $2
  Pop $1
  Pop $0
FunctionEnd


; Deletes what this run unpacked. Not when the old version could not be put back: the next run needs it to see that.
Function ${un}DropNew
  SetOutPath "$TEMP"

  ${IfNot} ${FileExists} "${OLD}\*.*"
    ${Drop} "${NEW}"
    RMDir "$INSTDIR"      ; goes only when it is empty: this was the first install
  ${EndIf}
FunctionEnd

!macroend
!insertmacro Both ""
!insertmacro Both "un."


Function un.onInit
  StrCpy $Patience ${WAIT_BY_HAND}

  ${If} ${Silent}
    StrCpy $Patience ${WAIT_SILENT}
  ${EndIf}

  Call un.OneAtATime

  ; uninstall.exe can have been copied to any folder.
  ReadRegStr $0 HKLM "Software\KiCad Collaborative" "InstallDir"

  ${If} $0 != $INSTDIR
  ${AndIfNot} ${FileExists} "$INSTDIR\bin\junction.exe"
  ${AndIfNot} ${FileExists} "$INSTDIR\.update-*"
    MessageBox MB_OK|MB_ICONSTOP "There is no Junction in the folder $INSTDIR. Nothing was removed." /SD IDOK
    SetErrorLevel 2
    Abort
  ${EndIf}
FunctionEnd


Section "Uninstall"
  ${Step} "Preparing..."
  Call un.Recover

  ; Out of the way first. Until all of it is there, a failure puts it back, and after a kill the next installer does.
  CreateDirectory "${OLD}"
  StrCpy $Moving 1
  StrCpy $2 1

  ${Do}
    ${WordFind} "${CONTENTS} " " " "E+$2" $Entry

    ${If} ${Errors}
      ${ExitDo}
    ${ElseIf} ${FileExists} "$INSTDIR\$Entry"
      Call un.WaitForClose
    ${EndIf}

    IntOp $2 $2 + 1
  ${Loop}

  ; Under this name nobody puts it back any more.
  ${Step} "Removing Junction ${VERSION}..."
  ${Move} "${OLD}" "${NEW}"

  ${If} ${Errors}
    ${Fail} 3 "Another program is using files of Junction. Restart Windows and try again. Nothing was removed."
  ${EndIf}

  StrCpy $Moving 0
  ${Drop} "${NEW}"

  ${If} ${Errors}
    ${Fail} 3 "Another program is using files of Junction, so some of them are still there. Restart Windows and \
        uninstall Junction again."
  ${EndIf}

  ; These belong to the Junction that was installed last. When that is one in another folder, it keeps them.
  ReadRegStr $0 HKLM "Software\KiCad Collaborative" "InstallDir"

  ${IfNot} ${FileExists} "$0\bin\junction.exe"
    ${Drop} "$SMPROGRAMS\Junction"
    DeleteRegKey HKLM "${UNINSTALL_KEY}"
    DeleteRegKey HKCR "kicad-collab"
    DeleteRegKey HKLM "Software\KiCad Collaborative"
  ${EndIf}

  ; The folder goes only when it is empty. For a moment something else can still be reading uninstall.exe.
  SetOutPath "$TEMP"

  ${For} $1 1 10
    Delete "$INSTDIR\uninstall.exe"
    RMDir "$INSTDIR"

    ${IfNot} ${FileExists} "$INSTDIR\*.*"
      ${ExitFor}
    ${EndIf}

    Sleep 200
  ${Next}

  ${If} ${FileExists} "$INSTDIR\*.*"
    ${Step} "Junction is removed. $INSTDIR still has other files."
  ${Else}
    ${Step} "Junction is removed."
  ${EndIf}
SectionEnd
