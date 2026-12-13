; Rondo custom NSIS installer/uninstaller hooks (ASCII-only for clean makensis inclusion)

!macro NSIS_HOOK_POSTINSTALL
  ; Repair stale HKCU audio file association command if previously registered to a now-removed path
  ; (e.g. migrating legacy per-user install under %LOCALAPPDATA%\Rondo to Program Files)
  ReadRegStr $R8 HKCU "Software\Classes\Rondo.Audio\shell\open\command" ""
  ${If} $R8 != ""
    StrCpy $R9 ""
    StrCpy $R7 $R8 1
    ${If} $R7 == '"'
      StrCpy $R6 $R8 "" 1
      ${StrLoc} $R7 $R6 '"' ">"
      ${If} $R7 != ""
        StrCpy $R9 $R6 $R7
      ${EndIf}
    ${Else}
      ${StrLoc} $R7 $R8 " " ">"
      ${If} $R7 != ""
        StrCpy $R9 $R8 $R7
      ${Else}
        StrCpy $R9 $R8
      ${EndIf}
    ${EndIf}
    ${If} $R9 != ""
    ${AndIf} $R9 != "$INSTDIR\${MAINBINARYNAME}.exe"
    ${AndIfNot} ${FileExists} "$R9"
      WriteRegStr HKCU "Software\Classes\Rondo.Audio\DefaultIcon" "" '$\"$INSTDIR\${MAINBINARYNAME}.exe$\",0'
      WriteRegStr HKCU "Software\Classes\Rondo.Audio\shell\open\command" "" '$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%1$\"'
      ReadRegStr $R7 HKCU "Software\Rondo\Capabilities" "ApplicationName"
      ${If} $R7 != ""
        WriteRegStr HKCU "Software\Rondo\Capabilities" "ApplicationIcon" '$\"$INSTDIR\${MAINBINARYNAME}.exe$\",0'
      ${EndIf}
    ${EndIf}
  ${EndIf}

  ; Notify Windows Shell to refresh shortcut/executable icons after install or upgrade
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0x0000, p 0, p 0)'
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ; Clean up Roaming\Rondo data dir and HKCU audio file associations only when user checked "deleteAppData" and not updating,
  ; and only if the registered command belongs to the uninstalled $INSTDIR (to avoid touching portable instances).
  ${If} $DeleteAppDataCheckboxState = 1
  ${AndIf} $UpdateMode <> 1
    SetShellVarContext current
    RmDir /r "$APPDATA\${PRODUCTNAME}"

    ReadRegStr $R8 HKCU "Software\Classes\Rondo.Audio\shell\open\command" ""
    ${If} $R8 != ""
      ${UnStrLoc} $R9 $R8 "$INSTDIR\" ">"
      ${If} $R9 != ""
        DeleteRegKey HKCU "Software\Classes\Rondo.Audio"
        DeleteRegKey HKCU "Software\Rondo\Capabilities"
        DeleteRegKey /ifempty HKCU "Software\Rondo"
        DeleteRegValue HKCU "Software\RegisteredApplications" "Rondo"
        DeleteRegValue HKCU "Software\Classes\.flac\OpenWithProgids" "Rondo.Audio"
        DeleteRegValue HKCU "Software\Classes\.wav\OpenWithProgids" "Rondo.Audio"
        DeleteRegValue HKCU "Software\Classes\.mp3\OpenWithProgids" "Rondo.Audio"
        DeleteRegValue HKCU "Software\Classes\.ogg\OpenWithProgids" "Rondo.Audio"
        DeleteRegValue HKCU "Software\Classes\.cue\OpenWithProgids" "Rondo.Audio"
      ${EndIf}
    ${EndIf}

    ; Clean up legacy ProgID ("Rondo Audio File") and per-app registration if owned by this $INSTDIR
    ReadRegStr $R8 HKCU "Software\Classes\Rondo Audio File\shell\open\command" ""
    ${If} $R8 != ""
      ${UnStrLoc} $R9 $R8 "$INSTDIR\" ">"
      ${If} $R9 != ""
        DeleteRegKey HKCU "Software\Classes\Rondo Audio File"
        DeleteRegValue HKCU "Software\Classes\.flac\OpenWithProgids" "Rondo Audio File"
        DeleteRegValue HKCU "Software\Classes\.wav\OpenWithProgids" "Rondo Audio File"
        DeleteRegValue HKCU "Software\Classes\.mp3\OpenWithProgids" "Rondo Audio File"
        DeleteRegValue HKCU "Software\Classes\.ogg\OpenWithProgids" "Rondo Audio File"
        DeleteRegValue HKCU "Software\Classes\.cue\OpenWithProgids" "Rondo Audio File"
      ${EndIf}
    ${EndIf}

    ReadRegStr $R8 HKCU "Software\Classes\Applications\Rondo.exe\shell\open\command" ""
    ${If} $R8 != ""
      ${UnStrLoc} $R9 $R8 "$INSTDIR\" ">"
      ${If} $R9 != ""
        DeleteRegKey HKCU "Software\Classes\Applications\Rondo.exe"
      ${EndIf}
    ${EndIf}
  ${EndIf}
!macroend
