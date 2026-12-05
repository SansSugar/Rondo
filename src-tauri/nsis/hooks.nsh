; Rondo custom NSIS installer/uninstaller hooks (ASCII-only for clean makensis inclusion)

!macro NSIS_HOOK_POSTINSTALL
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
  ${EndIf}
!macroend
