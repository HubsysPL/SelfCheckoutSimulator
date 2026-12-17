# Plan: emulator terminala płatniczego

> Moduł **demonstracyjny** do symulacji przepływu płatności w kasie samoobsługowej.
> Nie łączy się z żadną prawdziwą siecią płatniczą, operatorem ani urządzeniem
> fiskalnym i nie udaje konkretnego terminala.

## 1. Cel i zakres

Emulator pozwala przejść przez scenariusze płatności w kasie samoobsługowej:

- **płatność zakończona sukcesem** — potwierdzenie transakcji,
- **anulowanie przez klienta** — wyjście z płatności bez transakcji,
- **błąd transakcji** — symulowane niepowodzenie (np. odrzucenie, timeout),
- **przekroczenie limitu prób** — zgodnie z założeniami z rozdziału 5.

Zakres **wyklucza** emulację protokołów, szyfrowania, komunikacji z operatorem
i jakiegokolwiek dostępu do prawdziwych środków płatniczych. Moduł ma charakter
w pełni lokalny i deterministyczny.

## 2. Punkt integracji

Obecnie wybór metody płatności i zatwierdzenie transakcji dzieje się w `scripts-js.js`:

```
showPaymentModal()      → wybór GOTÓWKA / KARTA / BLIK
processPayment(method)  → wyliczenie wyceny (POST /api/transaction/quote)
                        → POST /api/transaction
                        → showReceipt(...)
```

Emulator wchodzi **pomiędzy** te dwa kroki: po wycenie, przed zatwierdzeniem
transakcji. Dzięki temu:

- nie zmienia się kontrakt API (`/api/transaction/quote`, `/api/transaction`),
- nie trzeba zmieniać panelu admina ani raportów,
- wyłączenie emulatora przywraca dotychczasowe zachowanie.

Proponowany przepływ:

```
processPayment(method)
  └─ wycena (bez zmian)
  └─ paymentResult = await terminalEmulator.authorize({ method, total, items, quote })
       ├─ 'APPROVED' → POST /api/transaction → showReceipt()
       ├─ 'DECLINED' → komunikat o odrzuceniu, bez transakcji
       ├─ 'CANCELLED'→ powrót do wyboru metody, bez transakcji
       └─ 'ERROR'    → komunikat o błędzie, bez transakcji
```

## 3. Architektura modułu

Nowy plik `payment-terminal.js` (moduł ES, ładowany przez `index.html` obok
`scripts-js.js`) udostępnia jedną globalną funkcję:

```js
window.terminalEmulator = {
  isEnabled(),          // czy emulator ma być używany (ustawienie z panelu admina)
  authorize(context),   // Promise<result> — rozstrzyga: APPROVED | DECLINED | CANCELLED | ERROR
  reset(),              // wyczyszczenie stanu między transakcjami
};
```

Zasady:

- **Jeden punkt wejścia** — reszta aplikacji nie wie, czy odpowiada terminal, czy nie.
- **Brak zależności od operatora** — moduł nie odwołuje się do żadnej zewnętrznej
  biblioteki ani hosta; to czysty JS w przeglądarce.
- **Deterministyczność** — wynik zależy od jawnego scenariusza, nie losowości
  (opcjonalnie tryb „losowy" z ziarnem podanym przez administratora).
- **Neutralne nazwy** — `terminal`, `kart` zamiast nazw operatorów; brak logotypów,
  oznaczeń certyfikatów i formatów komunikatów kopiowanych z prawdziwych terminali.

## 4. Scenariusze

| Scenariusz | Opis | Efekt w POS |
| :--- | :--- | :--- |
| `approve` | Akceptacja po weryfikacji PIN-u | Transakcja zapisana, paragon |
| `decline` | Odrzucenie transakcji | Komunikat, brak transakcji, powrót do wyboru |
| `error` | Błąd techniczny | Komunikat o błędzie, brak transakcji |
| `timeout` | Brak reakcji | Powrót do wyboru metody po limicie czasu |
| `cancel` | Klient anuluje | Powrót do wyboru metody |

Scenariusz wybiera administrator w panelu admina (ustawienie `paymentTerminalScenario`,
domyślnie `approve`). Do czasu wdrożenia modułu ustawienie nie istnieje i
`terminalEmulator` jest nieobecny — kod płatności sprawdza jego obecność i używa
dotychczasowej ścieżki.

## 5. Limity i zabezpieczenia

- **Limit prób:** maksymalnie 3 próby w obrębie jednej transakcji; po przekroczeniu
  płatność jest odrzucana i wymagane jest ponowne wybranie metody.
- **Limit czasu:** 30 s na odpowiedź terminala; po przekroczeniu odpowiedź jest traktowana
  jako `timeout` (bez zapisu transakcji).
- **Brak danych wrażliwych:** moduł nie zapisuje PIN-ów ani danych kart; w komunikatach
  pojawiają się wyłącznie kwoty i status operacji.
- **Audyt:** zdarzenia emulatora (`started`, `approved`, `declined`, `cancelled`, `error`)
  trafiają do istniejącego logu audytu serwera przez `POST /api/transaction` — bez
  nowego typu danych wrażliwych.

## 6. UI ekranu terminala

Emulator pokazuje na ekranie POS (nie w osobnym oknie) prostą, neutralną kartę:

- nagłówek: „Terminal płatniczy (symulator)",
- kwota do zapłaty,
- komunikat statusu (prośba o PIN, akceptacja, odrzucenie),
- pole PIN-u z numpadem (tak jak w panelu admina),
- przyciski: Potwierdź / Anuluj / Symuluj błąd.

Styl ma być zgodny z resztą POS (duże przyciski, kontrast, dźwięk `tap` z HUB-344),
nie kopiować wyglądu konkretnego urządzenia.

## 7. Kolejność wdrożenia

1. **Dokumentacja (HUB-340)** — ten plan, aktualizacja `docs/ROADMAP.md`.
2. **Kręgosłupt** — `payment-terminal.js` z logiką scenariuszy i brakiem integracji z POS.
3. **Integracja (HUB-339)** — `processPayment()` wywołuje `terminalEmulator.authorize()`,
   gdy moduł jest obecny i włączony; obsługa `DECLINED` / `CANCELLED` / `ERROR`.
4. **Ustawienia** — przełącznik „Emulator terminala" i wybór scenariusza w panelu admina
   (razem z HUB-336, aby nie mnożyć osobnych kart ustawień).
5. **Testy** — test jednostkowy logiki scenariuszy + test integracyjny w `tests/server-release.test.js`
   (scenariusz `decline` nie może utworzyć transakcji).

## 8. Ryzyka i ograniczenia

- **Pozorne podobieństwo:** użytkownik może uznać emulator za prawdziwy terminal — dlatego
  etykiety zawsze zawierają słowo „symulator", a komunikaty są jednoznacznie
  demonstracyjne.
- **Rozbieżność z prawdziwym terminalem:** emulator upraszcza proces (jedno PIN,
  brak 3-D Secure, brak kontaktu z operatorem) — nie służy do testowania integracji
  z prawdziwym sprzętem.
- **Regresje w płatności:** zmiana w `processPayment()` dotyczy ścieżki krytycznej —
  dlatego tryb wyłączony musi zachowywać dotychczasowe zachowanie, a testy
  obejmują oba warianty.

## 9. Kryteria akceptacji (HUB-339)

- `decline`, `error`, `timeout` i `cancel` **nie tworzą** transakcji w serwerze.
- `approve` tworzy transakcję dokładnie tak jak dotychczasowa ścieżka.
- Wyłączenie emulatora w ustawieniach przywraca dotychczasowe zachowanie.
- Interfejs terminala jest obsługiwany dotykowo (przyciski ≥ 64 px) i komunikaty
  są czytelne z dystansu.
- Moduł nie zawiera nazw, logotypów ani komunikatów konkretnego operatora.
