!include "FileFunc.nsh"
; Check both the old directory and the requested destination before NSIS removes an old version.
!macro guardLibrary DIR CALLBACK
  ${If} "${DIR}" != ""
  ${AndIf} ${FileExists} "${DIR}\*.*"
    ${Locate} "${DIR}" "/L=F /M=library.sqlite" ${CALLBACK}
  ${EndIf}
!macroend

!ifdef BUILD_UNINSTALLER
  Function un.foundLibrary
    MessageBox MB_OK|MB_ICONSTOP "安装目录包含拾图素材库或备份。请先将整个库移至其他位置并确认可用，再卸载。" /SD IDOK
    SetErrorLevel 23
    Quit
  FunctionEnd
  !macro customUnInit
    !insertmacro guardLibrary "$INSTDIR" un.foundLibrary
  !macroend
!else
  Function foundLibrary
    MessageBox MB_OK|MB_ICONSTOP "安装目录内有素材库或备份，请先将整个库移至安装目录外并确认可用。" /SD IDOK
    SetErrorLevel 23
    Quit
  FunctionEnd
  !macro customInit
    !insertmacro guardLibrary "$perUserInstallationFolder" foundLibrary
    ${If} $INSTDIR != $perUserInstallationFolder
      ${If} ${FileExists} "$INSTDIR\*.*"
        FindFirst $R6 $R7 "$INSTDIR\*.*"
        ${DoWhile} $R7 != ""
          ${If} $R7 != "."
          ${AndIf} $R7 != ".."
            FindClose $R6
            MessageBox MB_OK|MB_ICONSTOP "请为拾图选择单独的空安装目录。" /SD IDOK
            SetErrorLevel 24
            Quit
          ${EndIf}
          FindNext $R6 $R7
        ${Loop}
        FindClose $R6
      ${EndIf}
    ${EndIf}
  !macroend
!endif
