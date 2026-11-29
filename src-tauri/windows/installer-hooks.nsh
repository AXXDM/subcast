; NSIS installer hooks (bundle > windows > nsis > installerHooks in
; tauri.windows.conf.json), included into Tauri's own installer template.
;
; Why this exists:
; From Tauri CLI 2.12 (tauri-apps/tauri#14479), CheckIfAppIsRunning uses the
; Windows Restart Manager (RmGetList + RmShutdown) with no wait or retry.
; Two things cause RmShutdown to abort with "Failed to kill SubCast"
; (tauri-apps/tauri#16277):
;   1. In-app updates launch this installer with /P /UPDATE /R and immediately
;      call std::process::exit(0), so subcast.exe may still be exiting when
;      CheckIfAppIsRunning runs.
;   2. Right after subcast.exe exits, antivirus scanners (Defender, 360,
;      Huorong, etc.) or Windows compatibility services briefly open
;      $INSTDIR\subcast.exe. Restart Manager treats any open handle as a
;      blocker and cannot shut down protected system/security services.
;
; NSIS_HOOK_PREINSTALL runs right before CheckIfAppIsRunning. We poll every
; 250 ms until subcast.exe is neither locked nor held by Restart Manager, so
; CheckIfAppIsRunning sees zero processes and skips RmShutdown.
; - In update mode ($UpdateMode = 1): wait up to 20 s (80 x 250 ms).
; - In manual install mode ($UpdateMode <> 1): if the exe stays locked for
;   5 s (20 x 250 ms), SubCast is genuinely still open — stop waiting so
;   Tauri's standard prompt asks the user to close it. If the exe is unlocked
;   but briefly held by a scanner, wait up to 10 s (40 x 250 ms).

!macro NSIS_HOOK_PREINSTALL
  Push $0
  Push $1
  Push $2
  Push $3
  Push $R5
  Push $R6
  Push $R7
  Push $R8
  Push $R9

  StrCpy $R9 0 ; total polls so far
  StrCpy $R7 0 ; consecutive polls where the exe cannot be opened for append
  StrCpy $R5 40 ; max total polls (10 s for manual install)
  ${If} $UpdateMode = 1
    StrCpy $R5 80 ; 20 s for in-app updates
  ${EndIf}

  subcast_wait_poll:
    IfFileExists "$INSTDIR\${MAINBINARYNAME}.exe" 0 subcast_wait_done

    ClearErrors
    ; Append mode tests writability without truncating or modifying the file.
    FileOpen $R8 "$INSTDIR\${MAINBINARYNAME}.exe" a
    IfErrors subcast_wait_locked
    FileClose $R8
    StrCpy $R7 0

    ; Exe is unlocked (SubCast has exited). Check if any scanner/service still holds a handle.
    !insertmacro RestartManager_StartSession $R6
    ${If} $R6 == ""
      Goto subcast_wait_done
    ${EndIf}

    !insertmacro RestartManager_RegisterFile $R6 "$INSTDIR\${MAINBINARYNAME}.exe"
    ${If} $0 <> 0
      !insertmacro RestartManager_EndSession $R6
      Goto subcast_wait_done
    ${EndIf}

    System::Call 'RSTRTMGR::RmGetList(p R6, *i .r1, *i .r2, p 0, *i .r3) i .r0'
    Push $0
    !insertmacro RestartManager_EndSession $R6
    Pop $0

    ; ERROR_SUCCESS (0): nobody holds the file, Tauri's CheckIfAppIsRunning will pass.
    ${If} $0 = 0
      Goto subcast_wait_done
    ${EndIf}
    Goto subcast_wait_next

  subcast_wait_locked:
    IntOp $R7 $R7 + 1
    ; Outside update mode, if the exe stays locked for 5 s, let Tauri prompt the user.
    ${If} $UpdateMode <> 1
    ${AndIf} $R7 >= 20
      Goto subcast_wait_done
    ${EndIf}

  subcast_wait_next:
    ${If} $R9 = 0
      DetailPrint "Waiting for ${PRODUCTNAME} to close..."
    ${EndIf}
    IntOp $R9 $R9 + 1
    ${If} $R9 >= $R5
      Goto subcast_wait_done
    ${EndIf}
    Sleep 250
    Goto subcast_wait_poll

  subcast_wait_done:
  Pop $R9
  Pop $R8
  Pop $R7
  Pop $R6
  Pop $R5
  Pop $3
  Pop $2
  Pop $1
  Pop $0
!macroend
