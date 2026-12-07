; Kurulum/güncelleme bittikten sonra Windows'a simgelerin değiştiğini bildirir; masaüstü ve Başlat
; menüsü kısayollarındaki eski logo (simge önbelleği) kendiliğinden yenilenir.
!macro NSIS_HOOK_POSTINSTALL
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!macroend
