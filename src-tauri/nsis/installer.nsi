Unicode true
ManifestDPIAware true
; Add in `dpiAwareness` `PerMonitorV2` to manifest for Windows 10 1607+ (note this should not affect lower versions since they should be able to ignore this and pick up `dpiAware` `true` set by `ManifestDPIAware true`)
; Currently undocumented on NSIS's website but is in the Docs folder of source tree, see
; https://github.com/kichik/nsis/blob/5fc0b87b819a9eec006df4967d08e522ddd651c9/Docs/src/attributes.but#L286-L300
; https://github.com/tauri-apps/tauri/pull/10106
ManifestDPIAwareness PerMonitorV2

!if "{{compression}}" == "none"
  SetCompress off
!else
  ; Set the compression algorithm. We default to LZMA.
  SetCompressor /SOLID "{{compression}}"
!endif

; Keep above !include to stay ahead of any plugin command
; see https://github.com/tauri-apps/tauri/pull/15422#discussion_r3289239624
{{#if signed_plugins_path}}
!addplugindir "{{signed_plugins_path}}"
{{/if}}

!include MUI2.nsh
!include FileFunc.nsh
!include x64.nsh
!include WordFunc.nsh
!include "utils.nsh"
!include "FileAssociation.nsh"
!include "Win\COM.nsh"
!include "Win\Propkey.nsh"
!include "Win\RestartManager.nsh"
!include "StrFunc.nsh"
${StrCase}
${StrLoc}
${UnStrLoc}

{{#if installer_hooks}}
!include "{{installer_hooks}}"
{{/if}}

!define WEBVIEW2APPGUID "{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"

!define MANUFACTURER "{{manufacturer}}"
!define PRODUCTNAME "{{product_name}}"
!define VERSION "{{version}}"
!define VERSIONWITHBUILD "{{version_with_build}}"
!define HOMEPAGE "{{homepage}}"
!define INSTALLMODE "{{install_mode}}"
!define LICENSE "{{license}}"
!define INSTALLERICON "{{installer_icon}}"
!define SIDEBARIMAGE "{{sidebar_image}}"
!define HEADERIMAGE "{{header_image}}"
!define UNINSTALLERICON "{{uninstaller_icon}}"
!define UNINSTALLERHEADERIMAGE "{{uninstaller_header_image}}"
!define MAINBINARYNAME "{{main_binary_name}}"
!define MAINBINARYSRCPATH "{{main_binary_path}}"
!define BUNDLEID "{{bundle_id}}"
!define COPYRIGHT "{{copyright}}"
!define OUTFILE "{{out_file}}"
!define ARCH "{{arch}}"
!define ADDITIONALPLUGINSPATH "{{additional_plugins_path}}"
!define ALLOWDOWNGRADES "{{allow_downgrades}}"
!define DISPLAYLANGUAGESELECTOR "{{display_language_selector}}"
!define INSTALLWEBVIEW2MODE "{{install_webview2_mode}}"
!define WEBVIEW2INSTALLERARGS "{{webview2_installer_args}}"
!define WEBVIEW2BOOTSTRAPPERPATH "{{webview2_bootstrapper_path}}"
!define WEBVIEW2INSTALLERPATH "{{webview2_installer_path}}"
!define MINIMUMWEBVIEW2VERSION "{{minimum_webview2_version}}"
!define UNINSTKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\${PRODUCTNAME}"
!define MANUKEY "Software\${MANUFACTURER}"
!define MANUPRODUCTKEY "${MANUKEY}\${PRODUCTNAME}"
!define UNINSTALLERSIGNCOMMAND "{{uninstaller_sign_cmd}}"
!define ESTIMATEDSIZE "{{estimated_size}}"
!define STARTMENUFOLDER "{{start_menu_folder}}"

Var PassiveMode
Var UpdateMode
Var NoShortcutMode
Var WixMode
Var OldMainBinaryName
Var PortableMode
Var AllUsersMode
Var ElevatedRelaunch
Var StandardRadio
Var PortableRadio
Var PortableInstDir
Var ReinstallVersionCmp
Var ExistingInstallUseHKCU

Name "${PRODUCTNAME}"
BrandingText "${COPYRIGHT}"
OutFile "${OUTFILE}"

; We don't actually use this value as default install path,
; it's just for nsis to append the product name folder in the directory selector
; https://nsis.sourceforge.io/Reference/InstallDir
!define PLACEHOLDER_INSTALL_DIR "placeholder\${PRODUCTNAME}"
InstallDir "${PLACEHOLDER_INSTALL_DIR}"

VIProductVersion "${VERSIONWITHBUILD}"
VIAddVersionKey "ProductName" "${PRODUCTNAME}"
VIAddVersionKey "FileDescription" "${PRODUCTNAME}"
VIAddVersionKey "LegalCopyright" "${COPYRIGHT}"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "ProductVersion" "${VERSION}"

# additional plugins
!addplugindir "${ADDITIONALPLUGINSPATH}"

; Uninstaller signing command
!if "${UNINSTALLERSIGNCOMMAND}" != ""
  !uninstfinalize '${UNINSTALLERSIGNCOMMAND}'
!endif

; Handle install mode, `perUser`, `perMachine` or `both`
!if "${INSTALLMODE}" == "perMachine"
  RequestExecutionLevel admin
!endif

!if "${INSTALLMODE}" == "currentUser"
  RequestExecutionLevel user
!endif

!if "${INSTALLMODE}" == "both"
  ; 默认普通权限启动以实现便携版零 UAC，仅在选择“标准安装”时按需 runas 提权
  RequestExecutionLevel user
!endif

; Installer icon
!if "${INSTALLERICON}" != ""
  !define MUI_ICON "${INSTALLERICON}"
!endif

; Installer sidebar image
!if "${SIDEBARIMAGE}" != ""
  !define MUI_WELCOMEFINISHPAGE_BITMAP "${SIDEBARIMAGE}"
!endif

; Enable header images for installer and uninstaller pages when either image is configured.
!if "${HEADERIMAGE}" != ""
  !define MUI_HEADERIMAGE
!else if "${UNINSTALLERHEADERIMAGE}" != ""
  !define MUI_HEADERIMAGE
!endif

; Installer header image
!if "${HEADERIMAGE}" != ""
  !define MUI_HEADERIMAGE_BITMAP "${HEADERIMAGE}"
!endif

; Uninstaller header image
!if "${UNINSTALLERHEADERIMAGE}" != ""
  !define MUI_HEADERIMAGE_UNBITMAP "${UNINSTALLERHEADERIMAGE}"
!endif

; Uninstaller icon
!if "${UNINSTALLERICON}" != ""
  !define MUI_UNICON "${UNINSTALLERICON}"
!endif

; Define registry key to store installer language
!define MUI_LANGDLL_REGISTRY_ROOT "HKCU"
!define MUI_LANGDLL_REGISTRY_KEY "${MANUPRODUCTKEY}"
!define MUI_LANGDLL_REGISTRY_VALUENAME "Installer Language"

; Installer pages, must be ordered as they appear
!define MUI_ABORTWARNING
!define MUI_ABORTWARNING_CANCEL_DEFAULT

; 1. Welcome Page
!define MUI_WELCOMEPAGE_TITLE "$(welcomeTitle)"
!define MUI_WELCOMEPAGE_TITLE_3LINES
!define MUI_WELCOMEPAGE_TEXT "$(welcomeText)"
!define MUI_PAGE_CUSTOMFUNCTION_PRE SkipIfPassiveOrElevated
!define MUI_PAGE_CUSTOMFUNCTION_SHOW RondoWelcomePageShow
!insertmacro MUI_PAGE_WELCOME

; 2. License Page (if defined)
!if "${LICENSE}" != ""
  !define MUI_PAGE_CUSTOMFUNCTION_PRE SkipIfPassive
  !insertmacro MUI_PAGE_LICENSE "${LICENSE}"
!endif

; 3. Choose Standard vs Portable installation mode
Page custom PageInstallType PageLeaveInstallType
Function PageInstallType
  ${If} $PassiveMode = 1
  ${OrIf} $UpdateMode = 1
    Abort
  ${EndIf}
  ; 仅在提权重启首次进入时跳过，清零后允许在目录页点击“上一步”返回重选
  ${If} $ElevatedRelaunch = 1
    StrCpy $ElevatedRelaunch 0
    Abort
  ${EndIf}

  !insertmacro MUI_HEADER_TEXT "$(installTypeHeaderTitle)" "$(installTypeHeaderSubTitle)"

  nsDialogs::Create 1018
  Pop $R4
  ${IfThen} $(^RTL) = 1 ${|} nsDialogs::SetRTL $(^RTL) ${|}

  ${NSD_CreateLabel} 0 0 100% 18u "$(installTypePrompt)"
  Pop $R0

  ${NSD_CreateRadioButton} 16u 26u -16u 12u "$(installTypeStandard)"
  Pop $StandardRadio
  ${NSD_CreateLabel} 28u 40u -16u 22u "$(installTypeStandardDesc)"
  Pop $R0

  ${NSD_CreateRadioButton} 16u 70u -16u 12u "$(installTypePortable)"
  Pop $PortableRadio
  ${NSD_CreateLabel} 28u 84u -16u 22u "$(installTypePortableDesc)"
  Pop $R0

  ${If} $PortableMode = 1
    SendMessage $PortableRadio ${BM_SETCHECK} ${BST_CHECKED} 0
    ${NSD_SetFocus} $PortableRadio
  ${Else}
    SendMessage $StandardRadio ${BM_SETCHECK} ${BST_CHECKED} 0
    ${NSD_SetFocus} $StandardRadio
  ${EndIf}

  nsDialogs::Show
FunctionEnd

Function PageLeaveInstallType
  ${NSD_GetState} $PortableRadio $R0
  ${If} $R0 == ${BST_CHECKED}
    StrCpy $PortableMode 1
    StrCpy $AllUsersMode 0
    SetShellVarContext current
    ${If} $PortableInstDir != ""
      StrCpy $INSTDIR $PortableInstDir
    ${Else}
      ; 便携版默认避开 Program Files，防止运行期无权限写入 data 目录
      StrCpy $INSTDIR "$DESKTOP\${PRODUCTNAME}"
    ${EndIf}
    Return
  ${EndIf}

  ${If} $PortableMode = 1
    StrCpy $PortableInstDir $INSTDIR
  ${EndIf}

  UserInfo::GetAccountType
  Pop $R1
  ${If} $R1 != "Admin"
    ; Windows 不支持进程原地提权，选“标准安装”时按需通过 runas 重启自身
    System::Call 'shell32::ShellExecuteW(p $HWNDPARENT, w "runas", w "$EXEPATH", w "/ALLUSERS /ELEVATED", w "", i 1) i .R2'
    ${If} $R2 > 32
      Quit
    ${EndIf}
    Abort
  ${EndIf}

  StrCpy $PortableMode 0
  StrCpy $AllUsersMode 1
  SetShellVarContext all
  Call SetDefaultAllUsersInstDir
  Call RestorePreviousInstallLocation
FunctionEnd

; 4. Custom page to ask user if he wants to reinstall/uninstall
;    only if a previous installation was detected
Var ReinstallPageCheck
Page custom PageReinstall PageLeaveReinstall
Function PageReinstall
  ${IfThen} $PortableMode = 1 ${|} Abort ${|}

  ; Uninstall previous WiX installation if exists.
  ;
  ; A WiX installer stores the installation info in registry
  ; using a UUID and so we have to loop through all keys under
  ; `HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall`
  ; and check if `DisplayName` and `Publisher` keys match ${PRODUCTNAME} and ${MANUFACTURER}
  ;
  ; This has a potential issue that there maybe another installation that matches
  ; our ${PRODUCTNAME} and ${MANUFACTURER} but wasn't installed by our WiX installer,
  ; however, this should be fine since the user will have to confirm the uninstallation
  ; and they can chose to abort it if doesn't make sense.
  StrCpy $0 0
  wix_loop:
    EnumRegKey $1 HKLM "SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall" $0
    StrCmp $1 "" wix_loop_done ; Exit loop if there is no more keys to loop on
    IntOp $0 $0 + 1
    ReadRegStr $R0 HKLM "SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\$1" "DisplayName"
    ReadRegStr $R1 HKLM "SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\$1" "Publisher"
    StrCmp "$R0$R1" "${PRODUCTNAME}${MANUFACTURER}" 0 wix_loop
    ReadRegStr $R0 HKLM "SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\$1" "UninstallString"
    ${StrCase} $R1 $R0 "L"
    ${StrLoc} $R0 $R1 "msiexec" ">"
    StrCmp $R0 0 0 wix_loop_done
    StrCpy $WixMode 1
    StrCpy $R6 "SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\$1"
    Goto compare_version
  wix_loop_done:

  ; Check if there is an existing installation (prefer current SHCTX, fallback to HKCU when in AllUsers mode for legacy per-user installs)
  StrCpy $ExistingInstallUseHKCU 0
  ReadRegStr $R0 SHCTX "${UNINSTKEY}" ""
  ReadRegStr $R1 SHCTX "${UNINSTKEY}" "UninstallString"
  ${If} "$R0$R1" == ""
    ${If} $AllUsersMode = 1
      ReadRegStr $R0 HKCU "${UNINSTKEY}" ""
      ReadRegStr $R1 HKCU "${UNINSTKEY}" "UninstallString"
      ${If} "$R0$R1" != ""
        StrCpy $ExistingInstallUseHKCU 1
      ${EndIf}
    ${EndIf}
  ${EndIf}
  ${IfThen} "$R0$R1" == "" ${|} Abort ${|}

  ; Compare this installar version with the existing installation
  ; and modify the messages presented to the user accordingly
  compare_version:
  StrCpy $R4 "$(older)"
  ${If} $WixMode = 1
    ReadRegStr $R0 HKLM "$R6" "DisplayVersion"
  ${ElseIf} $ExistingInstallUseHKCU = 1
    ReadRegStr $R0 HKCU "${UNINSTKEY}" "DisplayVersion"
  ${Else}
    ReadRegStr $R0 SHCTX "${UNINSTKEY}" "DisplayVersion"
  ${EndIf}
  ${IfThen} $R0 == "" ${|} StrCpy $R4 "$(unknown)" ${|}

  nsis_tauri_utils::SemverCompare "${VERSION}" $R0
  Pop $R0
  StrCpy $ReinstallVersionCmp $R0
  ; Reinstalling the same version
  ${If} $ReinstallVersionCmp = 0
    StrCpy $R1 "$(alreadyInstalledLong)"
    StrCpy $R2 "$(addOrReinstall)"
    StrCpy $R3 "$(uninstallApp)"
    !insertmacro MUI_HEADER_TEXT "$(alreadyInstalled)" "$(chooseMaintenanceOption)"
  ; Upgrading
  ${ElseIf} $ReinstallVersionCmp = 1
    StrCpy $R1 "$(olderOrUnknownVersionInstalled)"
    StrCpy $R2 "$(uninstallBeforeInstalling)"
    StrCpy $R3 "$(dontUninstall)"
    !insertmacro MUI_HEADER_TEXT "$(alreadyInstalled)" "$(choowHowToInstall)"
  ; Downgrading
  ${ElseIf} $ReinstallVersionCmp = -1
    StrCpy $R1 "$(newerVersionInstalled)"
    StrCpy $R2 "$(uninstallBeforeInstalling)"
    !if "${ALLOWDOWNGRADES}" == "true"
      StrCpy $R3 "$(dontUninstall)"
    !else
      StrCpy $R3 "$(dontUninstallDowngrade)"
    !endif
    !insertmacro MUI_HEADER_TEXT "$(alreadyInstalled)" "$(choowHowToInstall)"
  ${Else}
    Abort
  ${EndIf}

  ; Skip showing the page if passive
  ;
  ; Note that we don't call this earlier at the beginning
  ; of this function because we need to populate some variables
  ; related to current installed version if detected and whether
  ; we are downgrading or not.
  ${If} $PassiveMode = 1
    Call PageLeaveReinstall
  ${Else}
    nsDialogs::Create 1018
    Pop $R4
    ${IfThen} $(^RTL) = 1 ${|} nsDialogs::SetRTL $(^RTL) ${|}

    ${NSD_CreateLabel} 0 0 100% 24u $R1
    Pop $R1

    ${NSD_CreateRadioButton} 30u 48u -30u 12u $R2
    Pop $R2
    ${NSD_OnClick} $R2 PageReinstallUpdateSelection

    ${NSD_CreateRadioButton} 30u 70u -30u 12u $R3
    Pop $R3
    ; Disable this radio button if downgrading and downgrades are disabled
    !if "${ALLOWDOWNGRADES}" == "false"
      ${IfThen} $ReinstallVersionCmp = -1 ${|} EnableWindow $R3 0 ${|}
    !endif
    ${NSD_OnClick} $R3 PageReinstallUpdateSelection

    ; Check the first radio button if this the first time
    ; we enter this page or if the second button wasn't
    ; selected the last time we were on this page
    ${If} $ReinstallPageCheck <> 2
      SendMessage $R2 ${BM_SETCHECK} ${BST_CHECKED} 0
    ${Else}
      SendMessage $R3 ${BM_SETCHECK} ${BST_CHECKED} 0
    ${EndIf}

    ${NSD_SetFocus} $R2
    nsDialogs::Show
  ${EndIf}
FunctionEnd
Function PageReinstallUpdateSelection
  ${NSD_GetState} $R2 $R1
  ${If} $R1 == ${BST_CHECKED}
    StrCpy $ReinstallPageCheck 1
  ${Else}
    StrCpy $ReinstallPageCheck 2
  ${EndIf}
FunctionEnd
Function PageLeaveReinstall
  ${NSD_GetState} $R2 $R1
  StrCpy $R7 0

  ; If migrating from Wix, always uninstall
  ${If} $WixMode = 1
    Goto reinst_uninstall
  ${EndIf}

  ; 跨范围升级（旧版 HKCU 每用户安装 -> 新版 AllUsers 标准安装）时强制先卸载旧实例，避免“已安装的应用”双份并存
  ${If} $UpdateMode = 1
    ${If} $AllUsersMode = 1
    ${AndIf} $ExistingInstallUseHKCU = 1
      StrCpy $R7 1
      Goto reinst_uninstall
    ${EndIf}
    Goto reinst_done
  ${EndIf}

  ; $ReinstallVersionCmp holds whether same(0)/upgrading(1)/downgrading(-1) version
  ; $R1 holds the radio buttons state:
  ;   1 => first choice was selected
  ;   0 => second choice was selected
  ${If} $ReinstallVersionCmp = 0 ; Same version, proceed
    ${If} $R1 = 1              ; User chose to add/reinstall
      ${If} $AllUsersMode = 1
      ${AndIf} $ExistingInstallUseHKCU = 1
        StrCpy $R7 1
        Goto reinst_uninstall
      ${EndIf}
      Goto reinst_done
    ${Else}                    ; User chose to uninstall
      Goto reinst_uninstall
    ${EndIf}
  ${ElseIf} $ReinstallVersionCmp = 1 ; Upgrading
    ${If} $R1 = 1              ; User chose to uninstall
      Goto reinst_uninstall
    ${Else}
      ${If} $AllUsersMode = 1
      ${AndIf} $ExistingInstallUseHKCU = 1
        StrCpy $R7 1
        Goto reinst_uninstall
      ${EndIf}
      Goto reinst_done         ; User chose NOT to uninstall
    ${EndIf}
  ${ElseIf} $ReinstallVersionCmp = -1 ; Downgrading
    ${If} $R1 = 1              ; User chose to uninstall
      Goto reinst_uninstall
    ${Else}
      ${If} $AllUsersMode = 1
      ${AndIf} $ExistingInstallUseHKCU = 1
        StrCpy $R7 1
        Goto reinst_uninstall
      ${EndIf}
      Goto reinst_done         ; User chose NOT to uninstall
    ${EndIf}
  ${EndIf}

  reinst_uninstall:
    HideWindow
    ClearErrors
    StrCpy $4 $INSTDIR

    ${If} $WixMode = 1
      ReadRegStr $R1 HKLM "$R6" "UninstallString"
      ExecWait '$R1' $0
    ${Else}
      ${If} $ExistingInstallUseHKCU = 1
        ReadRegStr $4 HKCU "${MANUPRODUCTKEY}" ""
        ${If} $4 == ""
          ReadRegStr $4 HKCU "Software\rondo\${PRODUCTNAME}" ""
        ${EndIf}
        ReadRegStr $R1 HKCU "${UNINSTKEY}" "UninstallString"
      ${Else}
        ReadRegStr $4 SHCTX "${MANUPRODUCTKEY}" ""
        ${If} $4 == ""
          ReadRegStr $4 SHCTX "Software\rondo\${PRODUCTNAME}" ""
        ${EndIf}
        ReadRegStr $R1 SHCTX "${UNINSTKEY}" "UninstallString"
      ${EndIf}
      ${If} $4 == ""
        StrCpy $4 $INSTDIR
      ${EndIf}
      ${If} $UpdateMode = 1
      ${OrIf} $R7 = 1
        StrCpy $R1 "$R1 /UPDATE" ; append /UPDATE to preserve user settings
      ${EndIf}
      ${If} $PassiveMode = 1
      ${OrIf} $R7 = 1
        StrCpy $R1 "$R1 /P" ; append /P for unattended migration uninstall
      ${EndIf}
      StrCpy $R1 "$R1 _?=$4" ; append uninstall directory
      ExecWait '$R1' $0
    ${EndIf}

    BringToFront

    ${IfThen} ${Errors} ${|} StrCpy $0 2 ${|} ; ExecWait failed, set fake exit code

    ${If} $0 <> 0
    ${OrIf} ${FileExists} "$4\${MAINBINARYNAME}.exe"
      ; User cancelled wix uninstaller? return to select un/reinstall page
      ${If} $WixMode = 1
      ${AndIf} $0 = 1602
        Abort
      ${EndIf}

      ; User cancelled NSIS uninstaller? return to select un/reinstall page
      ${If} $0 = 1
        Abort
      ${EndIf}

      ; Other errors? show generic error message and return to select un/reinstall page
      MessageBox MB_ICONEXCLAMATION "$(unableToUninstall)"
      Abort
    ${EndIf}

    ; The NSIS uninstaller was run in place (`_?=`), so it cannot delete itself
    ; and the install directory, clean them up here once the uninstall succeeded
    ; https://nsis.sourceforge.io/Docs/Chapter3.html#:~:text=path%20contains%20spaces.-,3.2.3%20Examples,-installer.exe%20/NCRC
    ${If} $WixMode = 0
    ${AndIf} $4 != ""
      Delete "$4\uninstall.exe"
      RMDir "$4"
    ${EndIf}

    ; 同版本维护页仅在选择“卸载 Rondo”且非跨范围迁移时直接退出向导
    ${If} $ReinstallVersionCmp = 0
    ${AndIf} $WixMode = 0
    ${AndIf} $R7 <> 1
      Quit
    ${EndIf}
  reinst_done:
FunctionEnd

; 5. Choose install directory page
!define MUI_DIRECTORYPAGE_TEXT_TOP "$(directoryTextTop)"
!define MUI_PAGE_CUSTOMFUNCTION_PRE SkipIfPassive
!insertmacro MUI_PAGE_DIRECTORY

; 6. Start menu shortcut page
Var AppStartMenuFolder
!if "${STARTMENUFOLDER}" != ""
  !define MUI_PAGE_CUSTOMFUNCTION_PRE SkipIfPassiveOrPortable
  !define MUI_STARTMENUPAGE_DEFAULTFOLDER "${STARTMENUFOLDER}"
!else
  !define MUI_PAGE_CUSTOMFUNCTION_PRE Skip
!endif
!insertmacro MUI_PAGE_STARTMENU Application $AppStartMenuFolder

; 7. Installation page
!define MUI_INSTFILESPAGE_FINISHHEADER_TEXT "$(instFinishHeaderTitle)"
!define MUI_INSTFILESPAGE_FINISHHEADER_SUBTEXT "$(instFinishHeaderSubTitle)"
!insertmacro MUI_PAGE_INSTFILES

; 8. Finish page
!define MUI_FINISHPAGE_TITLE "$(finishTitle)"
!define MUI_FINISHPAGE_TITLE_3LINES
!define MUI_FINISHPAGE_TEXT "$(finishText)"
!define MUI_FINISHPAGE_RUN_TEXT "$(finishRunText)"
;
; Don't auto jump to finish page after installation page,
; because the installation page has useful info that can be used debug any issues with the installer.
!define MUI_FINISHPAGE_NOAUTOCLOSE
; Use show readme button in the finish page as a button create a desktop shortcut
!define MUI_FINISHPAGE_SHOWREADME
!define MUI_FINISHPAGE_SHOWREADME_TEXT "$(createDesktop)"
!define MUI_FINISHPAGE_SHOWREADME_FUNCTION CreateOrUpdateDesktopShortcut
; Show run app after installation.
!define MUI_FINISHPAGE_RUN
!define MUI_FINISHPAGE_RUN_FUNCTION RunMainBinary
!define MUI_PAGE_CUSTOMFUNCTION_PRE SkipIfPassive
!define MUI_PAGE_CUSTOMFUNCTION_SHOW RondoFinishPageShow
!insertmacro MUI_PAGE_FINISH

Function RunMainBinary
  nsis_tauri_utils::RunAsUser "$INSTDIR\${MAINBINARYNAME}.exe" ""
FunctionEnd

; Uninstaller Pages
; 1. Confirm uninstall page
Var DeleteAppDataCheckbox
Var DeleteAppDataCheckboxState
!define /ifndef WS_EX_LAYOUTRTL         0x00400000
!define MUI_PAGE_CUSTOMFUNCTION_SHOW un.ConfirmShow
Function un.ConfirmShow ; Add add a `Delete app data` check box
  ; $1 inner dialog HWND
  ; $2 window DPI
  ; $3 style
  ; $4 x
  ; $5 y
  ; $6 width
  ; $7 height
  FindWindow $1 "#32770" "" $HWNDPARENT ; Find inner dialog
  System::Call "user32::GetDpiForWindow(p r1) i .r2"
  ${If} $(^RTL) = 1
    StrCpy $3 "${__NSD_CheckBox_EXSTYLE} | ${WS_EX_LAYOUTRTL}"
    IntOp $4 50 * $2
  ${Else}
    StrCpy $3 "${__NSD_CheckBox_EXSTYLE}"
    IntOp $4 0 * $2
  ${EndIf}
  IntOp $5 100 * $2
  IntOp $6 400 * $2
  IntOp $7 25 * $2
  IntOp $4 $4 / 96
  IntOp $5 $5 / 96
  IntOp $6 $6 / 96
  IntOp $7 $7 / 96
  System::Call 'user32::CreateWindowEx(i r3, w "${__NSD_CheckBox_CLASS}", w "$(deleteAppData)", i ${__NSD_CheckBox_STYLE}, i r4, i r5, i r6, i r7, p r1, i0, i0, i0) i .s'
  Pop $DeleteAppDataCheckbox
  SendMessage $HWNDPARENT ${WM_GETFONT} 0 0 $1
  SendMessage $DeleteAppDataCheckbox ${WM_SETFONT} $1 1
FunctionEnd
!define MUI_PAGE_CUSTOMFUNCTION_LEAVE un.ConfirmLeave
Function un.ConfirmLeave
  SendMessage $DeleteAppDataCheckbox ${BM_GETCHECK} 0 0 $DeleteAppDataCheckboxState
FunctionEnd
!define MUI_PAGE_CUSTOMFUNCTION_PRE un.SkipIfPassive
!define MUI_UNCONFIRMPAGE_TEXT_TOP "$(unConfirmTextTop)"
!insertmacro MUI_UNPAGE_CONFIRM

; 2. Uninstalling Page
!insertmacro MUI_UNPAGE_INSTFILES

;Languages
{{#each languages}}
!insertmacro MUI_LANGUAGE "{{this}}"
{{/each}}
!insertmacro MUI_RESERVEFILE_LANGDLL
{{#each language_files}}
  !include "{{this}}"
{{/each}}

SetFont /LANG=${LANG_SIMPCHINESE} "Microsoft YaHei UI" 9
SetFont /LANG=${LANG_ENGLISH} "Segoe UI" 9

Function .onInit
  ; 精确校验无值开关返回值为空串，避免 GetOptions 将 "/PORTABLE" 误匹配为 "/P" 的参数值 "ORTABLE"
  StrCpy $PassiveMode 0
  ${GetOptions} $CMDLINE "/P" $R0
  ${IfNot} ${Errors}
  ${AndIf} $R0 == ""
    StrCpy $PassiveMode 1
  ${EndIf}

  StrCpy $NoShortcutMode 0
  ${GetOptions} $CMDLINE "/NS" $R0
  ${IfNot} ${Errors}
  ${AndIf} $R0 == ""
    StrCpy $NoShortcutMode 1
  ${EndIf}

  StrCpy $UpdateMode 0
  ${GetOptions} $CMDLINE "/UPDATE" $R0
  ${IfNot} ${Errors}
  ${AndIf} $R0 == ""
    StrCpy $UpdateMode 1
  ${EndIf}

  StrCpy $PortableMode 0
  ${GetOptions} $CMDLINE "/PORTABLE" $R0
  ${IfNot} ${Errors}
  ${AndIf} $R0 == ""
    StrCpy $PortableMode 1
  ${EndIf}

  StrCpy $AllUsersMode 0
  ${GetOptions} $CMDLINE "/ALLUSERS" $R0
  ${IfNot} ${Errors}
  ${AndIf} $R0 == ""
    StrCpy $AllUsersMode 1
  ${EndIf}

  StrCpy $ElevatedRelaunch 0
  ${GetOptions} $CMDLINE "/ELEVATED" $R0
  ${IfNot} ${Errors}
  ${AndIf} $R0 == ""
    StrCpy $ElevatedRelaunch 1
  ${EndIf}

  !if "${DISPLAYLANGUAGESELECTOR}" == "true"
    !insertmacro MUI_LANGDLL_DISPLAY
  !endif

  !insertmacro SetContext

  !if "${INSTALLMODE}" != "both"
    ${If} $INSTDIR == "${PLACEHOLDER_INSTALL_DIR}"
      ; Set default install location
      !if "${INSTALLMODE}" == "perMachine"
        ${If} ${RunningX64}
          !if "${ARCH}" == "x64"
            StrCpy $INSTDIR "$PROGRAMFILES64\${PRODUCTNAME}"
          !else if "${ARCH}" == "arm64"
            StrCpy $INSTDIR "$PROGRAMFILES64\${PRODUCTNAME}"
          !else
            StrCpy $INSTDIR "$PROGRAMFILES\${PRODUCTNAME}"
          !endif
        ${Else}
          StrCpy $INSTDIR "$PROGRAMFILES\${PRODUCTNAME}"
        ${EndIf}
      !else if "${INSTALLMODE}" == "currentUser"
        StrCpy $INSTDIR "$LOCALAPPDATA\${PRODUCTNAME}"
      !endif

      Call RestorePreviousInstallLocation
    ${EndIf}
  !endif


  !if "${INSTALLMODE}" == "both"
    ${If} $PortableMode = 1
      SetShellVarContext current
      ${If} $INSTDIR == "${PLACEHOLDER_INSTALL_DIR}"
        StrCpy $INSTDIR "$DESKTOP\${PRODUCTNAME}"
      ${EndIf}
    ${ElseIf} $AllUsersMode = 1
      UserInfo::GetAccountType
      Pop $R1
      ${If} $R1 != "Admin"
      ${AndIf} $ElevatedRelaunch <> 1
        Call RelaunchElevatedAllUsers
        Quit
      ${EndIf}
      SetShellVarContext all
      ${If} $INSTDIR == "${PLACEHOLDER_INSTALL_DIR}"
        Call SetDefaultAllUsersInstDir
        Call RestorePreviousInstallLocation
      ${EndIf}
    ${ElseIf} $UpdateMode = 1
      ; 静默更新未显式指定模式时，按已注册的卸载项判定当前用户或所有用户安装
      ReadRegStr $R0 HKCU "${UNINSTKEY}" "UninstallString"
      ReadRegStr $R1 HKLM "${UNINSTKEY}" "UninstallString"
      ${If} $R0 == ""
      ${AndIf} $R1 != ""
        StrCpy $AllUsersMode 1
        UserInfo::GetAccountType
        Pop $R2
        ${If} $R2 != "Admin"
        ${AndIf} $ElevatedRelaunch <> 1
          Call RelaunchElevatedAllUsers
          Quit
        ${EndIf}
        SetShellVarContext all
        ${If} $INSTDIR == "${PLACEHOLDER_INSTALL_DIR}"
          Call SetDefaultAllUsersInstDir
          Call RestorePreviousInstallLocation
        ${EndIf}
      ${Else}
        SetShellVarContext current
        ${If} $INSTDIR == "${PLACEHOLDER_INSTALL_DIR}"
          StrCpy $INSTDIR "$LOCALAPPDATA\${PRODUCTNAME}"
          Call RestorePreviousInstallLocation
        ${EndIf}
      ${EndIf}
    ${Else}
      SetShellVarContext current
      ${If} $INSTDIR == "${PLACEHOLDER_INSTALL_DIR}"
        StrCpy $INSTDIR "$LOCALAPPDATA\${PRODUCTNAME}"
        Call RestorePreviousInstallLocation
      ${EndIf}
    ${EndIf}
  !else
    ${If} $PortableMode = 1
    ${AndIf} $INSTDIR == "${PLACEHOLDER_INSTALL_DIR}"
      StrCpy $INSTDIR "$DESKTOP\${PRODUCTNAME}"
    ${EndIf}
  !endif

  ; Abort downgrades if they are disabled, in the modes that skip the reinstall page choice:
  ; silent, passive and update
  !if "${ALLOWDOWNGRADES}" == "false"
  ${If} $PortableMode <> 1
  ${If} ${Silent}
  ${OrIf} $PassiveMode = 1
  ${OrIf} $UpdateMode = 1
    ReadRegStr $R0 SHCTX "${UNINSTKEY}" "DisplayVersion"
    nsis_tauri_utils::SemverCompare "${VERSION}" $R0
    Pop $R0
    ; If downgrading
    ${If} $R0 = -1
      ${If} ${Silent}
        System::Call 'kernel32::AttachConsole(i -1)i.r0'
        ${If} $0 <> 0
          System::Call 'kernel32::GetStdHandle(i -11)i.r0'
          System::call 'kernel32::SetConsoleTextAttribute(i r0, i 0x0004)' ; set red color
          FileWrite $0 "$(silentDowngrades)"
        ${EndIf}
      ${Else}
        MessageBox MB_ICONSTOP "$(silentDowngrades)"
      ${EndIf}
      Abort
    ${EndIf}
  ${EndIf}
  ${EndIf}
  !endif
FunctionEnd

Section WebView2
  ; Check if Webview2 is already installed and skip this section
  ${If} ${RunningX64}
    ReadRegStr $4 HKLM "SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\${WEBVIEW2APPGUID}" "pv"
  ${Else}
    ReadRegStr $4 HKLM "SOFTWARE\Microsoft\EdgeUpdate\Clients\${WEBVIEW2APPGUID}" "pv"
  ${EndIf}
  ${If} $4 == ""
    ReadRegStr $4 HKCU "SOFTWARE\Microsoft\EdgeUpdate\Clients\${WEBVIEW2APPGUID}" "pv"
  ${EndIf}

  ${If} $4 == ""
    ; Webview2 installation
    ;
    ; Skip if updating
    ${If} $UpdateMode <> 1
      !if "${INSTALLWEBVIEW2MODE}" == "downloadBootstrapper"
        Delete "$TEMP\MicrosoftEdgeWebview2Setup.exe"
        DetailPrint "$(webview2Downloading)"
        NSISdl::download "https://go.microsoft.com/fwlink/p/?LinkId=2124703" "$TEMP\MicrosoftEdgeWebview2Setup.exe"
        Pop $0
        ${If} $0 == "success"
          DetailPrint "$(webview2DownloadSuccess)"
        ${Else}
          DetailPrint "$(webview2DownloadError)"
          Abort "$(webview2AbortError)"
        ${EndIf}
        StrCpy $6 "$TEMP\MicrosoftEdgeWebview2Setup.exe"
        Goto install_webview2
      !endif

      !if "${INSTALLWEBVIEW2MODE}" == "embedBootstrapper"
        Delete "$TEMP\MicrosoftEdgeWebview2Setup.exe"
        File "/oname=$TEMP\MicrosoftEdgeWebview2Setup.exe" "${WEBVIEW2BOOTSTRAPPERPATH}"
        DetailPrint "$(installingWebview2)"
        StrCpy $6 "$TEMP\MicrosoftEdgeWebview2Setup.exe"
        Goto install_webview2
      !endif

      !if "${INSTALLWEBVIEW2MODE}" == "offlineInstaller"
        Delete "$TEMP\MicrosoftEdgeWebView2RuntimeInstaller.exe"
        File "/oname=$TEMP\MicrosoftEdgeWebView2RuntimeInstaller.exe" "${WEBVIEW2INSTALLERPATH}"
        DetailPrint "$(installingWebview2)"
        StrCpy $6 "$TEMP\MicrosoftEdgeWebView2RuntimeInstaller.exe"
        Goto install_webview2
      !endif

      Goto webview2_done

      install_webview2:
        DetailPrint "$(installingWebview2)"
        ; $6 holds the path to the webview2 installer
        ExecWait "$6 ${WEBVIEW2INSTALLERARGS} /install" $1
        ${If} $1 = 0
          DetailPrint "$(webview2InstallSuccess)"
        ${Else}
          DetailPrint "$(webview2InstallError)"
          Abort "$(webview2AbortError)"
        ${EndIf}
      webview2_done:
    ${EndIf}
  ${Else}
    !if "${MINIMUMWEBVIEW2VERSION}" != ""
      ${VersionCompare} "${MINIMUMWEBVIEW2VERSION}" "$4" $R0
      ${If} $R0 = 1
        update_webview:
          DetailPrint "$(installingWebview2)"
          ${If} ${RunningX64}
            ReadRegStr $R1 HKLM "SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate" "path"
          ${Else}
            ReadRegStr $R1 HKLM "SOFTWARE\Microsoft\EdgeUpdate" "path"
          ${EndIf}
          ${If} $R1 == ""
            ReadRegStr $R1 HKCU "SOFTWARE\Microsoft\EdgeUpdate" "path"
          ${EndIf}
          ${If} $R1 != ""
            ; Chromium updater docs: https://source.chromium.org/chromium/chromium/src/+/main:docs/updater/user_manual.md
            ; Modified from "HKEY_LOCAL_MACHINE\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\Microsoft EdgeWebView\ModifyPath"
            ExecWait `"$R1" /install appguid=${WEBVIEW2APPGUID}&needsadmin=true` $1
            ${If} $1 = 0
              DetailPrint "$(webview2InstallSuccess)"
            ${Else}
              MessageBox MB_ICONEXCLAMATION|MB_ABORTRETRYIGNORE "$(webview2InstallError)" IDIGNORE ignore IDRETRY update_webview
              Quit
              ignore:
            ${EndIf}
          ${EndIf}
      ${EndIf}
    !endif
  ${EndIf}
SectionEnd

Section Install
  SetOutPath $INSTDIR

  !ifmacrodef NSIS_HOOK_PREINSTALL
    !insertmacro NSIS_HOOK_PREINSTALL
  !endif

  !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"

  ; Copy main executable
  File "${MAINBINARYSRCPATH}"

  ; Copy resources
  {{#each resources_dirs}}
    CreateDirectory "$INSTDIR\\{{this}}"
  {{/each}}
  {{#each resources}}
    File /a "/oname={{this.[1]}}" "{{no-escape @key}}"
  {{/each}}

  ; Copy external binaries
  {{#each binaries}}
    File /a "/oname={{this}}" "{{no-escape @key}}"
  {{/each}}

  ${If} $PortableMode = 1
    FileOpen $R0 "$INSTDIR\.portable" w
    FileClose $R0
    CreateDirectory "$INSTDIR\data"
  ${Else}
  ; Create file associations
  {{#each file_associations as |association| ~}}
    {{#each association.ext as |ext| ~}}
       !insertmacro APP_ASSOCIATE "{{ext}}" "{{or association.name ext}}" "{{association-description association.description ext}}" "$INSTDIR\${MAINBINARYNAME}.exe,0" "Open with ${PRODUCTNAME}" "$INSTDIR\${MAINBINARYNAME}.exe $\"%1$\""
    {{/each}}
  {{/each}}

  ; Register deep links
  {{#each deep_link_protocols as |protocol| ~}}
    WriteRegStr SHCTX "Software\Classes\\{{protocol}}" "URL Protocol" ""
    WriteRegStr SHCTX "Software\Classes\\{{protocol}}" "" "URL:${BUNDLEID} protocol"
    WriteRegStr SHCTX "Software\Classes\\{{protocol}}\DefaultIcon" "" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\",0"
    WriteRegStr SHCTX "Software\Classes\\{{protocol}}\shell\open\command" "" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%1$\""
  {{/each}}

  ; Create uninstaller
  WriteUninstaller "$INSTDIR\uninstall.exe"

  ; Save $INSTDIR in registry for future installations
  WriteRegStr SHCTX "${MANUPRODUCTKEY}" "" $INSTDIR

  !if "${INSTALLMODE}" == "both"
    ${If} $AllUsersMode = 1
      WriteRegStr SHCTX "${UNINSTKEY}" "AllUsers" 1
    ${Else}
      WriteRegStr SHCTX "${UNINSTKEY}" "CurrentUser" 1
    ${EndIf}
  !endif

  ; Remove old main binary if it doesn't match new main binary name
  ReadRegStr $OldMainBinaryName SHCTX "${UNINSTKEY}" "MainBinaryName"
  ${If} $OldMainBinaryName != ""
  ${AndIf} $OldMainBinaryName != "${MAINBINARYNAME}.exe"
    Delete "$INSTDIR\$OldMainBinaryName"
  ${EndIf}

  ; Save current MAINBINARYNAME for future updates
  WriteRegStr SHCTX "${UNINSTKEY}" "MainBinaryName" "${MAINBINARYNAME}.exe"

  ; Registry information for add/remove programs
  WriteRegStr SHCTX "${UNINSTKEY}" "DisplayName" "${PRODUCTNAME}"
  WriteRegStr SHCTX "${UNINSTKEY}" "DisplayIcon" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\""
  WriteRegStr SHCTX "${UNINSTKEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr SHCTX "${UNINSTKEY}" "Publisher" "${MANUFACTURER}"
  WriteRegStr SHCTX "${UNINSTKEY}" "InstallLocation" "$\"$INSTDIR$\""
  WriteRegStr SHCTX "${UNINSTKEY}" "UninstallString" "$\"$INSTDIR\uninstall.exe$\""
  WriteRegDWORD SHCTX "${UNINSTKEY}" "NoModify" "1"
  WriteRegDWORD SHCTX "${UNINSTKEY}" "NoRepair" "1"

  ${GetSize} "$INSTDIR" "/M=uninstall.exe /S=0K /G=0" $0 $1 $2
  IntOp $0 $0 + ${ESTIMATEDSIZE}
  IntFmt $0 "0x%08X" $0
  WriteRegDWORD SHCTX "${UNINSTKEY}" "EstimatedSize" "$0"

  !if "${HOMEPAGE}" != ""
    WriteRegStr SHCTX "${UNINSTKEY}" "URLInfoAbout" "${HOMEPAGE}"
    WriteRegStr SHCTX "${UNINSTKEY}" "URLUpdateInfo" "${HOMEPAGE}"
    WriteRegStr SHCTX "${UNINSTKEY}" "HelpLink" "${HOMEPAGE}"
  !endif

  ; Create start menu shortcut
  !insertmacro MUI_STARTMENU_WRITE_BEGIN Application
    Call CreateOrUpdateStartMenuShortcut
  !insertmacro MUI_STARTMENU_WRITE_END

  ; Create desktop shortcut for silent and passive installers
  ; because finish page will be skipped
  ${If} $PassiveMode = 1
  ${OrIf} ${Silent}
    Call CreateOrUpdateDesktopShortcut
  ${EndIf}

  !ifmacrodef NSIS_HOOK_POSTINSTALL
    !insertmacro NSIS_HOOK_POSTINSTALL
  !endif
  ${EndIf}

  ; Auto close this page for passive mode or updating
  ${If} $PassiveMode = 1
  ${OrIf} $UpdateMode = 1
    SetAutoClose true
  ${EndIf}
SectionEnd

Function .onInstSuccess
  ; Check for `/R` flag only in silent and passive installers because
  ; GUI installer has a toggle for the user to (re)start the app
  ${If} $PassiveMode = 1
  ${OrIf} ${Silent}
    ${GetOptions} $CMDLINE "/R" $R0
    ${IfNot} ${Errors}
    ${AndIf} $R0 == ""
      ${GetOptions} $CMDLINE "/ARGS" $R0
      nsis_tauri_utils::RunAsUser "$INSTDIR\${MAINBINARYNAME}.exe" "$R0"
    ${EndIf}
  ${EndIf}
FunctionEnd

Function un.onInit
  !insertmacro SetContext

  StrCpy $PassiveMode 0
  ${GetOptions} $CMDLINE "/P" $R0
  ${IfNot} ${Errors}
  ${AndIf} $R0 == ""
    StrCpy $PassiveMode 1
  ${EndIf}

  StrCpy $UpdateMode 0
  ${GetOptions} $CMDLINE "/UPDATE" $R0
  ${IfNot} ${Errors}
  ${AndIf} $R0 == ""
    StrCpy $UpdateMode 1
  ${EndIf}

  !if "${INSTALLMODE}" == "both"
    StrCpy $ElevatedRelaunch 0
    ${GetOptions} $CMDLINE "/ELEVATED" $R0
    ${IfNot} ${Errors}
    ${AndIf} $R0 == ""
      StrCpy $ElevatedRelaunch 1
    ${EndIf}

    StrCpy $AllUsersMode 0
    ReadRegStr $R0 HKLM "${MANUPRODUCTKEY}" ""
    ReadRegStr $R1 HKCU "${UNINSTKEY}" "UninstallString"
    ReadRegStr $R2 HKLM "${UNINSTKEY}" "UninstallString"
    ${If} $R2 != ""
    ${AndIf} $R0 == $INSTDIR
      StrCpy $AllUsersMode 1
    ${ElseIf} $R1 == ""
    ${AndIf} $R2 != ""
      StrCpy $AllUsersMode 1
    ${EndIf}

    ${If} $AllUsersMode = 1
      UserInfo::GetAccountType
      Pop $R3
      ${If} $R3 != "Admin"
      ${AndIf} $ElevatedRelaunch <> 1
        StrCpy $R9 "/ELEVATED"
        ${IfThen} $PassiveMode = 1 ${|} StrCpy $R9 "$R9 /P" ${|}
        ${IfThen} $UpdateMode = 1  ${|} StrCpy $R9 "$R9 /UPDATE" ${|}
        ; NSIS 卸载器启动时会将自身复制到 %TEMP%\~nsu*.tmp 并以 _?=$INSTDIR 重启，
        ; 此处必须优先提权原安装目录下的 uninstall.exe（而非 $EXEPATH 临时副本），
        ; 否则提权后因缺失 _?= 会将 $INSTDIR 误判为 %TEMP%\~nsu*.tmp 且无法删除真实文件
        ${If} ${FileExists} "$INSTDIR\uninstall.exe"
          System::Call 'shell32::ShellExecuteW(p 0, w "runas", w "$INSTDIR\uninstall.exe", w "$R9", w "", i 1) i .R4'
        ${Else}
          StrCpy $R9 "$R9 _?=$INSTDIR"
          System::Call 'shell32::ShellExecuteW(p 0, w "runas", w "$EXEPATH", w "$R9", w "", i 1) i .R4'
        ${EndIf}
        Quit
      ${EndIf}
      SetShellVarContext all
    ${Else}
      SetShellVarContext current
    ${EndIf}
  !endif

  !insertmacro MUI_UNGETLANGUAGE
FunctionEnd

Section Uninstall

  !ifmacrodef NSIS_HOOK_PREUNINSTALL
    !insertmacro NSIS_HOOK_PREUNINSTALL
  !endif

  !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"

  ; Delete the app directory and its content from disk
  ; Copy main executable
  Delete "$INSTDIR\${MAINBINARYNAME}.exe"

  ; Delete resources
  {{#each resources}}
    Delete "$INSTDIR\\{{this.[1]}}"
  {{/each}}

  ; Delete external binaries
  {{#each binaries}}
    Delete "$INSTDIR\\{{this}}"
  {{/each}}

  ; Delete app associations
  {{#each file_associations as |association| ~}}
    {{#each association.ext as |ext| ~}}
      !insertmacro APP_UNASSOCIATE "{{ext}}" "{{or association.name ext}}"
    {{/each}}
  {{/each}}

  ; Delete deep links
  {{#each deep_link_protocols as |protocol| ~}}
    ReadRegStr $R7 SHCTX "Software\Classes\\{{protocol}}\shell\open\command" ""
    ${If} $R7 == "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%1$\""
      DeleteRegKey SHCTX "Software\Classes\\{{protocol}}"
    ${EndIf}
  {{/each}}


  ; Delete uninstaller
  Delete "$INSTDIR\uninstall.exe"

  {{#each resources_ancestors}}
  RMDir /REBOOTOK "$INSTDIR\\{{this}}"
  {{/each}}
  RMDir "$INSTDIR"

  ; Remove shortcuts if not updating
  ${If} $UpdateMode <> 1
    !insertmacro DeleteAppUserModelId

    ; Remove start menu shortcut
    !insertmacro MUI_STARTMENU_GETFOLDER Application $AppStartMenuFolder
    !insertmacro IsShortcutTarget "$SMPROGRAMS\$AppStartMenuFolder\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
    Pop $0
    ${If} $0 = 1
      !insertmacro UnpinShortcut "$SMPROGRAMS\$AppStartMenuFolder\${PRODUCTNAME}.lnk"
      Delete "$SMPROGRAMS\$AppStartMenuFolder\${PRODUCTNAME}.lnk"
      RMDir "$SMPROGRAMS\$AppStartMenuFolder"
    ${EndIf}
    !insertmacro IsShortcutTarget "$SMPROGRAMS\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
    Pop $0
    ${If} $0 = 1
      !insertmacro UnpinShortcut "$SMPROGRAMS\${PRODUCTNAME}.lnk"
      Delete "$SMPROGRAMS\${PRODUCTNAME}.lnk"
    ${EndIf}

    ; Remove desktop shortcuts
    !insertmacro IsShortcutTarget "$DESKTOP\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
    Pop $0
    ${If} $0 = 1
      !insertmacro UnpinShortcut "$DESKTOP\${PRODUCTNAME}.lnk"
      Delete "$DESKTOP\${PRODUCTNAME}.lnk"
    ${EndIf}
  ${EndIf}

  ; Remove registry information for add/remove programs
  !if "${INSTALLMODE}" == "both"
    DeleteRegKey SHCTX "${UNINSTKEY}"
  !else if "${INSTALLMODE}" == "perMachine"
    DeleteRegKey HKLM "${UNINSTKEY}"
  !else
    DeleteRegKey HKCU "${UNINSTKEY}"
  !endif

  ; Removes the Autostart entry for ${PRODUCTNAME} from the HKCU Run key if it exists.
  ; This ensures the program does not launch automatically after uninstallation if it exists.
  ; If it doesn't exist, it does nothing.
  ; We do this when not updating (to preserve the registry value on updates)
  ${If} $UpdateMode <> 1
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${PRODUCTNAME}"
  ${EndIf}

  ; Delete app data if the checkbox is selected
  ; and if not updating
  ${If} $DeleteAppDataCheckboxState = 1
  ${AndIf} $UpdateMode <> 1
    ; Clear the install location $INSTDIR from registry
    DeleteRegKey SHCTX "${MANUPRODUCTKEY}"
    DeleteRegKey /ifempty SHCTX "${MANUKEY}"
    DeleteRegKey SHCTX "Software\rondo\${PRODUCTNAME}"
    DeleteRegKey /ifempty SHCTX "Software\rondo"

    ; Clear the install language from registry
    DeleteRegValue HKCU "${MANUPRODUCTKEY}" "Installer Language"
    DeleteRegKey /ifempty HKCU "${MANUPRODUCTKEY}"
    DeleteRegKey /ifempty HKCU "${MANUKEY}"
    DeleteRegValue HKCU "Software\rondo\${PRODUCTNAME}" "Installer Language"
    DeleteRegKey /ifempty HKCU "Software\rondo\${PRODUCTNAME}"
    DeleteRegKey /ifempty HKCU "Software\rondo"

    SetShellVarContext current
    RmDir /r "$APPDATA\${BUNDLEID}"
    RmDir /r "$LOCALAPPDATA\${BUNDLEID}"
  ${EndIf}

  !ifmacrodef NSIS_HOOK_POSTUNINSTALL
    !insertmacro NSIS_HOOK_POSTUNINSTALL
  !endif

  ; Auto close if passive mode or updating
  ${If} $PassiveMode = 1
  ${OrIf} $UpdateMode = 1
    SetAutoClose true
  ${EndIf}
SectionEnd

Function RestorePreviousInstallLocation
  ReadRegStr $4 SHCTX "${MANUPRODUCTKEY}" ""
  ${If} $4 == ""
    ReadRegStr $4 SHCTX "Software\rondo\${PRODUCTNAME}" ""
  ${EndIf}
  ${If} $4 == ""
    ReadRegStr $4 SHCTX "${UNINSTKEY}" "InstallLocation"
    ${If} $4 != ""
      StrCpy $5 $4 1
      ${If} $5 == '"'
        StrCpy $4 $4 "" 1
        StrCpy $5 $4 1 -1
        ${If} $5 == '"'
          StrCpy $4 $4 -1
        ${EndIf}
      ${EndIf}
    ${EndIf}
  ${EndIf}
  ${If} $4 != ""
    StrCpy $INSTDIR $4
  ${EndIf}
FunctionEnd

Function Skip
  Abort
FunctionEnd

Function RelaunchElevatedAllUsers
  StrCpy $R9 "/ALLUSERS /ELEVATED"
  ${IfThen} $PassiveMode = 1    ${|} StrCpy $R9 "$R9 /P" ${|}
  ${IfThen} $UpdateMode = 1     ${|} StrCpy $R9 "$R9 /UPDATE" ${|}
  ${IfThen} $NoShortcutMode = 1 ${|} StrCpy $R9 "$R9 /NS" ${|}
  ${GetOptions} $CMDLINE "/R" $R8
  ${IfNot} ${Errors}
  ${AndIf} $R8 == ""
    StrCpy $R9 "$R9 /R"
  ${EndIf}
  ${GetOptions} $CMDLINE "/ARGS" $R8
  ${IfNot} ${Errors}
  ${AndIf} $R8 != ""
    StrCpy $R9 '$R9 /ARGS="$R8"'
  ${EndIf}
  ; NSIS 规范要求 /D= 必须位于命令行末尾且不带引号
  ${If} $INSTDIR != "${PLACEHOLDER_INSTALL_DIR}"
  ${AndIf} $INSTDIR != ""
    StrCpy $R9 "$R9 /D=$INSTDIR"
  ${EndIf}

  ; 通过 ShellExecuteExW(SEE_MASK_NOCLOSEPROCESS) 提权：
  ; UAC 被取消时返回错误码 1223 供接力脚本回拉原程序；静默/更新模式等待提权子进程结束并透传真实退出码
  !if ${NSIS_PTR_SIZE} == 8
    StrCpy $R5 112
  !else
    StrCpy $R5 60
  !endif
  System::Call '*(i R5, i 0x40, p 0, w "runas", w "$EXEPATH", w "$R9", p 0, i 1, p 0, p 0, p 0, p 0, i 0, p 0, p 0) p .R7'
  System::Call 'shell32::ShellExecuteExW(p R7) i .R8'
  System::Call '*$R7(i, i, p, p, p, p, p, i, p, p, p, p, i, p, p .R6)'
  System::Free $R7

  ${If} $R8 = 0
    SetErrorLevel 1223
  ${ElseIf} $R6 P<> 0
    ${If} $PassiveMode = 1
    ${OrIf} $UpdateMode = 1
      System::Call 'kernel32::WaitForSingleObject(p R6, i -1)'
      System::Call 'kernel32::GetExitCodeProcess(p R6, *i .R5)'
      SetErrorLevel $R5
    ${EndIf}
    System::Call 'kernel32::CloseHandle(p R6)'
  ${EndIf}
FunctionEnd

Function SetDefaultAllUsersInstDir
  ${If} ${RunningX64}
    !if "${ARCH}" == "x64"
      StrCpy $INSTDIR "$PROGRAMFILES64\${PRODUCTNAME}"
    !else if "${ARCH}" == "arm64"
      StrCpy $INSTDIR "$PROGRAMFILES64\${PRODUCTNAME}"
    !else
      StrCpy $INSTDIR "$PROGRAMFILES\${PRODUCTNAME}"
    !endif
  ${Else}
    StrCpy $INSTDIR "$PROGRAMFILES\${PRODUCTNAME}"
  ${EndIf}
FunctionEnd

Function SkipIfPassive
  ${IfThen} $PassiveMode = 1  ${|} Abort ${|}
FunctionEnd

Function SkipIfPassiveOrElevated
  ${IfThen} $PassiveMode = 1       ${|} Abort ${|}
  ${IfThen} $ElevatedRelaunch = 1  ${|} Abort ${|}
FunctionEnd

Function SkipIfPassiveOrPortable
  ${IfThen} $PassiveMode = 1  ${|} Abort ${|}
  ${IfThen} $PortableMode = 1 ${|} Abort ${|}
FunctionEnd
Function un.SkipIfPassive
  ${IfThen} $PassiveMode = 1  ${|} Abort ${|}
FunctionEnd

Function CreateOrUpdateStartMenuShortcut
  ; We used to use product name as MAINBINARYNAME
  ; migrate old shortcuts to target the new MAINBINARYNAME
  StrCpy $R0 0

  !insertmacro IsShortcutTarget "$SMPROGRAMS\$AppStartMenuFolder\${PRODUCTNAME}.lnk" "$INSTDIR\$OldMainBinaryName"
  Pop $0
  ${If} $0 = 1
    !insertmacro SetShortcutTarget "$SMPROGRAMS\$AppStartMenuFolder\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
    StrCpy $R0 1
  ${EndIf}

  !insertmacro IsShortcutTarget "$SMPROGRAMS\${PRODUCTNAME}.lnk" "$INSTDIR\$OldMainBinaryName"
  Pop $0
  ${If} $0 = 1
    !insertmacro SetShortcutTarget "$SMPROGRAMS\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
    StrCpy $R0 1
  ${EndIf}

  ${If} $R0 = 1
    Return
  ${EndIf}

  ; Skip creating shortcut if in update mode or no shortcut mode
  ; but always create if migrating from wix
  ${If} $WixMode = 0
    ${If} $UpdateMode = 1
    ${OrIf} $NoShortcutMode = 1
      Return
    ${EndIf}
  ${EndIf}

  !if "${STARTMENUFOLDER}" != ""
    CreateDirectory "$SMPROGRAMS\$AppStartMenuFolder"
    CreateShortcut "$SMPROGRAMS\$AppStartMenuFolder\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
    !insertmacro SetLnkAppUserModelId "$SMPROGRAMS\$AppStartMenuFolder\${PRODUCTNAME}.lnk"
  !else
    CreateShortcut "$SMPROGRAMS\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
    !insertmacro SetLnkAppUserModelId "$SMPROGRAMS\${PRODUCTNAME}.lnk"
  !endif
FunctionEnd

Function CreateOrUpdateDesktopShortcut
  ; We used to use product name as MAINBINARYNAME
  ; migrate old shortcuts to target the new MAINBINARYNAME
  !insertmacro IsShortcutTarget "$DESKTOP\${PRODUCTNAME}.lnk" "$INSTDIR\$OldMainBinaryName"
  Pop $0
  ${If} $0 = 1
    !insertmacro SetShortcutTarget "$DESKTOP\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
    Return
  ${EndIf}

  ; Skip creating shortcut if in update mode or no shortcut mode
  ; but always create if migrating from wix
  ${If} $WixMode = 0
    ${If} $UpdateMode = 1
    ${OrIf} $NoShortcutMode = 1
      Return
    ${EndIf}
  ${EndIf}

  CreateShortcut "$DESKTOP\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
  !insertmacro SetLnkAppUserModelId "$DESKTOP\${PRODUCTNAME}.lnk"
FunctionEnd
Var RondoTitleFont

Function RondoStyleFullWindowPage
  ; 参数 (栈顶): 图片控件 HWND，输出新 HBITMAP (0 表示沿用原句柄)
  Exch $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5
  Push $6
  Push $7
  Push $8
  Push $9
  Push $R0
  Push $R1
  Push $R2
  Push $R3

  StrCpy $R0 0
  ${If} $0 P<> 0
    ; 获取当前 DPI 与字体下的图像控件精确物理像素宽高
    System::Call '*(i 0, i 0, i 0, i 0) p .r1'
    System::Call 'user32::GetClientRect(p r0, p r1)'
    System::Call '*$1(i, i, i .r2, i .r3)'
    System::Free $1

    ${If} $2 > 0
    ${AndIf} $3 > 0
    ${AndIf} ${FileExists} "$PLUGINSDIR\modern-wizard.bmp"
      System::Call '*(i 1, p 0, i 0, i 0) p .r4'
      System::Call 'gdiplus::GdiplusStartup(*p .r5, p r4, p 0) i .r6'
      System::Free $4

      ${If} $6 = 0
        System::Call 'gdiplus::GdipLoadImageFromFile(w "$PLUGINSDIR\modern-wizard.bmp", *p .r7) i .r6'
        ${If} $6 = 0
          ; PixelFormat32bppPARGB = 0x26200A
          System::Call 'gdiplus::GdipCreateBitmapFromScan0(i r2, i r3, i 0, i 0x26200A, p 0, *p .r8) i .r6'
          ${If} $6 = 0
            System::Call 'gdiplus::GdipGetImageGraphicsContext(p r8, *p .r9) i .r6'
            ${If} $6 = 0
              ; 背景严格填充侧边图底色 0xFFF0F1F5，并按 656:1256 原比例居中重采样，防止比例失真
              System::Call 'gdiplus::GdipGraphicsClear(p r9, i 0xFFF0F1F5)'
              System::Call 'gdiplus::GdipSetInterpolationMode(p r9, i 7)'
              System::Call 'gdiplus::GdipSetSmoothingMode(p r9, i 4)'
              System::Call 'gdiplus::GdipSetPixelOffsetMode(p r9, i 4)'

              IntOp $R1 $2 * 1256
              IntOp $R1 $R1 / 656
              IntOp $R2 $3 - $R1
              IntOp $R2 $R2 / 2

              System::Call 'gdiplus::GdipDrawImageRectI(p r9, p r7, i 0, i R2, i r2, i R1)'
              System::Call 'gdiplus::GdipDeleteGraphics(p r9)'

              System::Call 'gdiplus::GdipCreateHBITMAPFromBitmap(p r8, *p .R0, i 0xFFF0F1F5) i .r6'
              ${If} $6 = 0
              ${AndIf} $R0 P<> 0
                SendMessage $0 ${STM_SETIMAGE} ${IMAGE_BITMAP} $R0 $R3
                ${If} $R3 P<> 0
                ${AndIf} $R3 P<> $R0
                  System::Call 'gdi32::DeleteObject(p R3)'
                ${EndIf}
              ${Else}
                StrCpy $R0 0
              ${EndIf}
            ${EndIf}
            System::Call 'gdiplus::GdipDisposeImage(p r8)'
          ${EndIf}
          System::Call 'gdiplus::GdipDisposeImage(p r7)'
        ${EndIf}
        System::Call 'gdiplus::GdiplusShutdown(p r5)'
      ${EndIf}
    ${EndIf}
  ${EndIf}

  ; 将结果 $R0 暂存到 $0 后恢复栈与寄存器
  StrCpy $0 $R0
  Pop $R3
  Pop $R2
  Pop $R1
  Pop $R0
  Pop $9
  Pop $8
  Pop $7
  Pop $6
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Exch $0
FunctionEnd

Function RondoWelcomePageShow
  Push $0
  Push $mui.WelcomePage.Image
  Call RondoStyleFullWindowPage
  Pop $0
  ${If} $0 P<> 0
    StrCpy $mui.WelcomePage.Image.Bitmap $0
  ${EndIf}

  ${If} $RondoTitleFont == ""
    CreateFont $RondoTitleFont "$(^Font)" "15" "600"
  ${EndIf}
  SendMessage $mui.WelcomePage.Title ${WM_SETFONT} $RondoTitleFont 1
  SetCtlColors $mui.WelcomePage.Title "0F172A" "${MUI_BGCOLOR}"
  SetCtlColors $mui.WelcomePage.Text "475569" "${MUI_BGCOLOR}"
  Pop $0
FunctionEnd

Function RondoFinishPageShow
  Push $0
  Push $mui.FinishPage.Image
  Call RondoStyleFullWindowPage
  Pop $0
  ${If} $0 P<> 0
    StrCpy $mui.FinishPage.Image.Bitmap $0
  ${EndIf}

  ${If} $RondoTitleFont == ""
    CreateFont $RondoTitleFont "$(^Font)" "15" "600"
  ${EndIf}
  SendMessage $mui.FinishPage.Title ${WM_SETFONT} $RondoTitleFont 1
  SetCtlColors $mui.FinishPage.Title "0F172A" "${MUI_BGCOLOR}"
  SetCtlColors $mui.FinishPage.Text "475569" "${MUI_BGCOLOR}"
  ${If} $PortableMode = 1
    SendMessage $mui.FinishPage.ShowReadme ${BM_SETCHECK} ${BST_UNCHECKED} 0
  ${EndIf}
  Pop $0
FunctionEnd
