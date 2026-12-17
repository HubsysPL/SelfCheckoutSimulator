# Plan projektu

## Kierunek

Self Checkout Simulator ma pozostać neutralnym, konfigurowalnym środowiskiem demonstracyjnym. Nie integruje się z żadną siecią handlową, prawdziwym terminalem płatniczym ani urządzeniem fiskalnym. Działa na Windows i Linux.

## Najbliższe prace

- Utrzymać poprawne podliczanie koszyka po stronie serwera. Przed wyborem płatności kasa pobiera wycenę; transakcja jest odrzucana do ponownego potwierdzenia, jeśli cena zmieniła się od wyświetlenia sumy.
- Na symulowanym paragonie pokazywać dla każdej pozycji ilość, cenę jednostkową i wartość wiersza, a także sumę oraz podsumowanie VAT/PTU. Realizowane: paragon w układzie e-paragonu (kolumny Nazwa/PTU/Ilość/Cena/Wartość, grupy podatkowe A–D, suma PTU i suma PLN, rozbicie płatności, numer kasy i transakcji, kod paragonu).
- Przy zeskanowanej karcie lojalnościowej umieszczać jej numer na paragonie i pokazywać łączną oszczędność względem cen katalogowych.
- Dokończyć weryfikację aktualizacji, statusów poszczególnych kas, etapów i procentu postępu. Kasa kończy aktywną sprzedaż przed przejściem w tryb aktualizacji.
- Utrzymać czytelny numer wersji oraz objaśnienia ustawień, komunikatów głosowych i konfiguracji kolejnych kas. Realizowane: karta z adresami serwera w sieci (adres, panel admina, kasa) z automatycznym uzupełnianiem komend dla kolejnych kas oraz krótkie dźwięki interfejsu (klikanie, wybór opcji) z przełącznikiem w Ustawieniach.
- Sprawdzić pakowanie aplikacji i ikonę w AppImage oraz przygotować komplet testów przed kolejnym wydaniem.

## Obsługa jednego sklepu i wielu kas

Najpierw wspieramy jeden konfigurowalny sklep z wieloma POS-ami. Każda kasa ma własny identyfikator i łączy się z serwerem sklepu. W docelowym wdrożeniu serwer może działać na osobnym komputerze lub VM, a kasa i panel administratora łączą się przez VPN, np. WireGuard. Architektura sieci wielu sklepów może powstać później.

Dostęp pracowników opiera się na indywidualnych PIN-ach i rolach RBAC: kasjer, kierownik i administrator. Przy produktach z ograniczeniem wieku pracownik potwierdza kontrolę swoim PIN-em; potwierdzenie jest przypisane do kasy i pozycji sprzedaży.

Panel administracyjny ma zarządzać wieloma kasami, pokazywać ich dostępność i stan oraz pozwalać rozpocząć aktualizację wybranych lub wszystkich kas. Aktualizacja ma widoczne etapy, pasek procentowy i oczekuje na zamknięcie aktywnego paragonu. Raporty dobowe można przeglądać i eksportować.

## Sprzedaż i dokumenty demonstracyjne

- Produkty mają jednostkę miary i przypisaną stawkę VAT 0%, 5%, 8% lub 23%; sklep może ustawić stawkę domyślną.
- Symulowany paragon może zawierać NIP nabywcy, numer transakcji, rozbicie netto/PTU/brutto według stawek oraz jednoznaczny dopisek, że nie jest dokumentem fiskalnym.
- Kody QR mogą przenosić identyfikator i skrót danych symulowanej transakcji. Format wzorowany na przykładzie użytkownika ma być opisany jako format demonstracyjny, bez podszywania się pod kod prawdziwej sieci.
- Kupony i promocje są częścią konfigurowalnego katalogu symulatora.
- Komunikaty głosowe mają osobne nagrania oraz konfigurację zdarzenia, które je odtwarza.
- E-paragony można rozważyć później jako eksport lub lokalny plik; wysyłka wymagałaby osobnego, konfigurowalnego kanału.
- Moduł nagłośnień: muzyka w tle generowana proceduralnie (wariant do pory dnia i okazji: święta, Nowy Rok, Wielkanoc, Halloween, Walentynki, 1 września, Mikołajki) oraz cykliczne komunikaty (np. kierownik proszony na linię kas, informacja o promocji, zbliżające się zamknięcie). Własne nagrania administrator wgrywa w panelu admina.
- Serwer jest centralnym repozytorium transakcji ze wszystkich kas: zapisuje kod paragonu, pozycje, NIP nabywcy i rozbicie VAT, a panel administratora udostępnia listę transakcji z filtrami (kasa, zakres dat, kod paragonu), eksportem CSV i szczegółami. To źródło danych dla przyszłych e-paragonów.

## Moduły dodatkowe i wtyczki — etap późniejszy

Wtyczki nie muszą być dostępne w pierwszym wydaniu. Docelowo panel administratora powinien umożliwiać przeglądanie katalogu wtyczek, instalowanie, włączanie/wyłączanie i konfigurację modułów. Przed publikacją katalogu należy ustalić format manifestu, uprawnienia, zgodność wersji, podpisywanie paczek oraz sposób aktualizacji i usuwania.

Pierwszym kandydatem jest emulator terminala płatniczego do demonstracji przebiegu płatności, anulowania i błędów. Ma działać wyłącznie symulacyjnie i być niezależny od prawdziwych operatorów oraz urządzeń. Marka Ingenico może służyć jako ogólna inspiracja funkcjonalna, ale interfejs i grafika powinny pozostać neutralne. Szczegółowy plan wdrożenia (punkt integracji, scenariusze, limity, kryteria akceptacji) opisuje [docs/PAYMENT_TERMINAL_EMULATOR.md](PAYMENT_TERMINAL_EMULATOR.md).

## Założenia bezpieczeństwa

- Nie przechowujemy PIN-ów w postaci jawnej; role ograniczają dostęp do operacji administracyjnych.
- Kasy sieciowe powinny łączyć się przez VPN, a dostęp do serwera należy ograniczyć do interfejsu VPN.
- Aktualizacje są uruchamiane jawnie przez administratora i raportowane przez każdą kasę.
- Wszystkie płatności, paragony, produkty, raporty i terminale pozostają symulowane.
