; Only the per-user installer owns the protocol. Portable copies must never
; leave a handler pointing at a removable drive or an unpacked cache directory.
!macro NSIS_HOOK_POSTINSTALL
  WriteRegStr HKCU "Software\Classes\sbp" "" "URL:SBP App"
  WriteRegStr HKCU "Software\Classes\sbp" "URL Protocol" ""
  WriteRegStr HKCU "Software\Classes\sbp\DefaultIcon" "" '"$INSTDIR\${MAINBINARYNAME}.exe",0'
  WriteRegStr HKCU "Software\Classes\sbp\shell\open\command" "" '"$INSTDIR\${MAINBINARYNAME}.exe" --import-subscription "%1"'
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ; Keep a newer installation's registration intact.
  Push $0
  ReadRegStr $0 HKCU "Software\Classes\sbp\shell\open\command" ""
  ${If} $0 == '"$INSTDIR\${MAINBINARYNAME}.exe" --import-subscription "%1"'
    DeleteRegKey HKCU "Software\Classes\sbp"
  ${EndIf}
  Pop $0
!macroend
