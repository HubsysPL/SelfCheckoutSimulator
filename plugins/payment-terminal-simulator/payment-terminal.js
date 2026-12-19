/**
 * Emulator terminala płatniczego (demonstracyjny).
 *
 * Moduł w pełni lokalny i deterministyczny: nie łączy się z żadną prawdziwą
 * siecią płatniczą, operatorem ani urządzeniem i nie zawiera nazw ani logotypów
 * konkretnych operatorów. Zasady i scenariusze opisuje
 * docs/PAYMENT_TERMINAL_EMULATOR.md (HUB-340 / HUB-374).
 *
 * Obsługuje dwa tryby pracy:
 *  1. Zewnętrzny ekran terminala (/terminal?posId=...) — osobno uruchamiane
 *     urządzenie komunikujące się z kasą POS przez API serwera (Karta + BLIK).
 *  2. Wbudowany ekran terminala na kasie (fallback, gdy osobny ekran nie jest
 *     uruchomiony lub w trybie inline).
 *
 * Punkt wejścia: window.terminalEmulator.authorize(context) → Promise<result>
 *   result.status: 'APPROVED' | 'DECLINED' | 'CANCELLED' | 'ERROR'
 */
(function (global) {
    'use strict';

    const SCENARIOS = ['approve', 'decline', 'error', 'timeout', 'cancel'];
    const MODES = ['auto', 'external', 'inline'];
    const MAX_ATTEMPTS = 3;
    const TIMEOUT_MS = 45_000;

    const state = {
        scenario: 'approve',
        mode: 'auto',
        requirePinAbove: 100,
        enabled: false,
        attempts: 0,
        timeoutTimer: null
    };

    function reset() {
        state.attempts = 0;
        clearTimeout(state.timeoutTimer);
        state.timeoutTimer = null;
    }

    function isEnabled() {
        return state.enabled === true;
    }

    function setScenario(scenario) {
        state.scenario = SCENARIOS.includes(scenario) ? scenario : 'approve';
        reset();
    }

    function setMode(mode) {
        state.mode = MODES.includes(mode) ? mode : 'auto';
    }

    function setRequirePinAbove(amount) {
        const value = Number(amount);
        state.requirePinAbove = Number.isFinite(value) && value >= 0 ? value : 100;
    }

    function setEnabled(enabled) {
        state.enabled = enabled === true;
        reset();
    }

    function remainingAttempts() {
        return Math.max(0, MAX_ATTEMPTS - state.attempts);
    }

    function formatAmount(value) {
        const amount = Number(value || 0);
        return `${amount.toFixed(2)} zł`;
    }

    // Neutralna ilustracja terminala płatniczego (SVG) — bez marek operatorów.
    function terminalIllustration() {
        const keys = [];
        for (let row = 0; row < 4; row++) {
            for (let col = 0; col < 3; col++) {
                keys.push(`<rect x="${22 + col * 26}" y="${128 + row * 22}" width="19" height="15" rx="3" fill="#334155"/>`);
            }
        }
        return `
            <svg class="terminal-illustration" viewBox="0 0 120 230" role="img" aria-label="Ilustracja terminala płatniczego">
                <rect x="8" y="6" width="104" height="214" rx="16" fill="#1f2937"/>
                <rect x="18" y="16" width="84" height="76" rx="8" fill="#0f172a"/>
                <rect x="26" y="24" width="68" height="60" rx="5" fill="#1d4ed8"/>
                <rect x="34" y="36" width="44" height="7" rx="3.5" fill="#ffffff" opacity=".85"/>
                <rect x="34" y="50" width="28" height="7" rx="3.5" fill="#ffffff" opacity=".55"/>
                <rect x="34" y="64" width="18" height="7" rx="3.5" fill="#fbbf24"/>
                ${keys.join('')}
                <rect x="24" y="222" width="46" height="5" rx="2.5" fill="#475569"/>
            </svg>`;
    }

    async function checkExternalConnected(posId) {
        try {
            const res = await fetch(`/api/terminal/status?posId=${encodeURIComponent(posId || 'POS-01')}`);
            if (!res.ok) return false;
            const data = await res.json();
            return Boolean(data.connected);
        } catch (error) {
            return false;
        }
    }

    function openExternalWindow(posId) {
        const url = `/terminal?posId=${encodeURIComponent(posId || 'POS-01')}`;
        window.open(url, `terminal_${posId || 'POS-01'}`, 'width=490,height=780,menubar=no,toolbar=no,location=no');
    }

    function authorizeExternal(context) {
        const posId = (context && context.posId) || 'POS-01';
        const method = String((context && context.method) || 'KARTA').toUpperCase();
        const total = Number((context && context.total) || 0);
        const modal = document.getElementById('paymentModal');

        return new Promise(async resolve => {
            let requestId = null;
            let settled = false;
            let pollTimer = null;

            const finish = result => {
                if (settled) return;
                settled = true;
                clearTimeout(state.timeoutTimer);
                clearInterval(pollTimer);
                if (modal) {
                    modal.classList.remove('show');
                    modal.innerHTML = '';
                }
                resolve(result);
            };

            if (modal) {
                modal.innerHTML = `
                    <div class="payment-modal-content terminal-emulator" id="terminalEmulatorModal">
                        ${terminalIllustration()}
                        <div class="terminal-title" id="terminalEmulatorTitle">${method === 'BLIK' ? 'Płatność BLIK na terminalu' : 'Płatność kartą na terminalu'}</div>
                        <div class="terminal-status" id="terminalEmulatorStatus">Oczekiwanie na terminal (${posId})</div>
                        <div class="terminal-hint" id="terminalEmulatorHint">${method === 'BLIK' ? 'Wpisz kod BLIK na terminalu i zatwierdź' : 'Zbliż lub włóż kartę na terminalu'}</div>
                        <div class="terminal-amount" id="terminalEmulatorAmount">${formatAmount(total)}</div>
                        <div class="modal-buttons">
                            <button class="modal-btn" id="terminalOpenWindow" style="background:#0284c7;color:#fff">↗ Otwórz ekran terminala</button>
                            <button class="modal-btn cancel" id="terminalEmulatorCancel">✗ Anuluj</button>
                        </div>
                        <p class="terminal-note">Połączono z osobnym oknem terminala (/terminal?posId=${posId}).</p>
                    </div>`;
                modal.classList.add('show');
                document.getElementById('terminalOpenWindow')?.addEventListener('click', () => openExternalWindow(posId));
                document.getElementById('terminalEmulatorCancel')?.addEventListener('click', async () => {
                    if (requestId) {
                        try { await fetch(`/api/terminal/request/${encodeURIComponent(requestId)}/cancel`, { method: 'POST' }); } catch (e) {}
                    }
                    finish({ status: 'CANCELLED', message: 'Płatność anulowana na kasie.' });
                });
            }

            try {
                const res = await fetch('/api/terminal/request', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        posId,
                        method,
                        total,
                        saleId: context?.saleId || '',
                        scenario: state.scenario,
                        requirePinAbove: state.requirePinAbove
                    })
                });
                const payload = await res.json();
                if (!res.ok || !payload.success) {
                    finish({ status: 'ERROR', message: payload.message || 'Nie udało się wysłać płatności do terminala.' });
                    return;
                }
                requestId = payload.requestId;
            } catch (error) {
                finish({ status: 'ERROR', message: 'Brak połączenia z serwerem terminala.' });
                return;
            }

            state.timeoutTimer = setTimeout(async () => {
                if (requestId) {
                    try { await fetch(`/api/terminal/request/${encodeURIComponent(requestId)}/cancel`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message: 'Przekroczono czas oczekiwania.' }) }); } catch (e) {}
                }
                finish({ status: 'ERROR', message: 'Terminal nie odpowiedział w wyznaczonym czasie.' });
            }, TIMEOUT_MS);

            pollTimer = setInterval(async () => {
                if (settled || !requestId) return;
                try {
                    const res = await fetch(`/api/terminal/request/${encodeURIComponent(requestId)}`);
                    if (!res.ok) return;
                    const data = await res.json();
                    const reqItem = data.request;
                    if (!reqItem || reqItem.status === 'PENDING') return;
                    if (typeof playUiSound === 'function') {
                        playUiSound(reqItem.status === 'APPROVED' ? 'success' : 'error');
                    }
                    finish({ status: reqItem.status, message: reqItem.message || '' });
                } catch (e) {}
            }, 350);
        });
    }

    function buildModal(context) {
        const modal = document.getElementById('paymentModal');
        if (!modal) return null;
        const isBlik = String(context?.method || '').toUpperCase() === 'BLIK';
        const posId = (context && context.posId) || 'POS-01';
        modal.innerHTML = `
            <div class="payment-modal-content terminal-emulator" id="terminalEmulatorModal">
                ${terminalIllustration()}
                <div class="terminal-title" id="terminalEmulatorTitle">${isBlik ? 'Płatność BLIK (terminal)' : 'Płatność kartą'}</div>
                <div class="terminal-status" id="terminalEmulatorStatus">${isBlik ? 'Wpisz 6-cyfrowy kod BLIK' : 'Proszę czekać'}</div>
                <div class="terminal-hint" id="terminalEmulatorHint">${isBlik ? 'Kod: _ _ _ _ _ _' : 'Przyłóż kartę do terminala'}</div>
                <div class="terminal-amount" id="terminalEmulatorAmount">${formatAmount(context.total)}</div>
                <div class="numpad" id="terminalEmulatorNumpad"></div>
                <div class="modal-buttons">
                    <button class="modal-btn confirm" id="terminalEmulatorConfirm">✓ Potwierdź</button>
                    <button class="modal-btn cancel" id="terminalEmulatorCancel">✗ Anuluj</button>
                    <button class="modal-btn terminal-error" id="terminalEmulatorError">⚠ Symuluj błąd</button>
                </div>
                <p class="terminal-note">Symulator terminala — środowisko demonstracyjne. <a href="/terminal?posId=${encodeURIComponent(posId)}" target="_blank" rel="noopener">Otwórz osobny terminal ↗</a></p>
            </div>`;
        return modal;
    }

    function renderNumpad(value, isBlik) {
        const numpad = document.getElementById('terminalEmulatorNumpad');
        if (!numpad) return;
        numpad.innerHTML = '';
        for (let i = 1; i <= 9; i++) numpad.innerHTML += `<button class="numpad-btn" data-digit="${i}">${i}</button>`;
        numpad.innerHTML += `<button class="numpad-btn" data-digit="clear">C</button>`;
        numpad.innerHTML += `<button class="numpad-btn" data-digit="0">0</button>`;
        numpad.innerHTML += `<button class="numpad-btn" data-digit="back">⌫</button>`;
        numpad.querySelectorAll('[data-digit]').forEach(button => {
            button.addEventListener('click', () => {
                const digit = button.dataset.digit;
                if (digit === 'clear') value.value = '';
                else if (digit === 'back') value.value = value.value.slice(0, -1);
                else if (!isBlik || value.value.length < 6) value.value += digit;
                if (typeof playUiSound === 'function') playUiSound('tap');
                updateStatus(value.value, isBlik);
            });
        });
        updateStatus(value.value, isBlik);
    }

    function updateStatus(code, isBlik) {
        const status = document.getElementById('terminalEmulatorStatus');
        const hint = document.getElementById('terminalEmulatorHint');
        if (isBlik) {
            if (status) status.textContent = 'Wpisz 6-cyfrowy kod BLIK';
            if (hint) hint.textContent = code ? `Kod BLIK: ${code}` : 'Kod: _ _ _ _ _ _';
            return;
        }
        if (status) status.textContent = code ? 'Podaj PIN autoryzacyjny' : 'Płatność kartą';
        if (hint) hint.textContent = code ? 'PIN: ' + '•'.repeat(code.length) : 'Przyłóż kartę do terminala';
    }

    function authorizeInline(context) {
        const amount = Number((context && context.total) || 0);
        const method = (context && context.method) || '';
        const isBlik = String(method).toUpperCase() === 'BLIK';
        reset();

        return new Promise(resolve => {
            const modal = buildModal(context);
            if (!modal) {
                resolve({ status: 'APPROVED', message: 'Brak ekranu terminala — płatność zatwierdzona bez emulatora.' });
                return;
            }
            const code = { value: '' };
            renderNumpad(code, isBlik);
            modal.classList.add('show');

            let settled = false;
            const finish = result => {
                if (settled) return;
                settled = true;
                clearTimeout(state.timeoutTimer);
                modal.classList.remove('show');
                modal.innerHTML = '';
                resolve(result);
            };

            state.timeoutTimer = setTimeout(() => {
                finish({ status: 'ERROR', message: 'Terminal nie odpowiedział w wyznaczonym czasie.', attempts: state.attempts + 1 });
            }, TIMEOUT_MS);

            document.getElementById('terminalEmulatorConfirm').addEventListener('click', () => {
                if (isBlik && code.value.length !== 6) {
                    const hint = document.getElementById('terminalEmulatorHint');
                    if (hint) hint.textContent = 'Wpisz pełny 6-cyfrowy kod BLIK';
                    if (typeof playUiSound === 'function') playUiSound('error');
                    return;
                }
                state.attempts += 1;
                if (state.attempts > MAX_ATTEMPTS) {
                    finish({ status: 'DECLINED', message: 'Przekroczono limit prób autoryzacji.', attempts: state.attempts });
                    return;
                }
                if (state.scenario === 'decline') {
                    const status = document.getElementById('terminalEmulatorStatus');
                    const hint = document.getElementById('terminalEmulatorHint');
                    if (status) status.textContent = 'Odrzucono';
                    if (hint) hint.textContent = 'Spróbuj ponownie';
                    if (typeof playUiSound === 'function') playUiSound('error');
                    if (state.attempts >= MAX_ATTEMPTS) {
                        finish({ status: 'DECLINED', message: 'Odrzucono — przekroczono limit prób autoryzacji.', attempts: state.attempts });
                    }
                    return;
                }
                if (state.scenario === 'error') {
                    const status = document.getElementById('terminalEmulatorStatus');
                    const hint = document.getElementById('terminalEmulatorHint');
                    if (status) status.textContent = 'Błąd terminala';
                    if (hint) hint.textContent = 'Spróbuj ponownie lub zadzwoń do pomocy';
                    if (typeof playUiSound === 'function') playUiSound('error');
                    finish({ status: 'ERROR', message: 'Symulowany błąd terminala.', attempts: state.attempts });
                    return;
                }
                if (state.scenario === 'cancel') {
                    finish({ status: 'CANCELLED', message: 'Płatność anulowana na terminalu.', attempts: state.attempts });
                    return;
                }
                const status = document.getElementById('terminalEmulatorStatus');
                const hint = document.getElementById('terminalEmulatorHint');
                if (status) status.textContent = 'Płatność zakończona';
                if (hint) hint.textContent = `Zapłacono ${formatAmount(amount)} (${method})`;
                if (typeof playUiSound === 'function') playUiSound('success');
                finish({ status: 'APPROVED', message: `Zapłacono ${formatAmount(amount)} (${method}).`, attempts: state.attempts });
            });

            document.getElementById('terminalEmulatorCancel').addEventListener('click', () => {
                finish({ status: 'CANCELLED', message: 'Płatność anulowana.', attempts: state.attempts + 1 });
            });

            document.getElementById('terminalEmulatorError').addEventListener('click', () => {
                state.attempts += 1;
                if (typeof playUiSound === 'function') playUiSound('error');
                finish({ status: 'ERROR', message: 'Symulowany błąd terminala.', attempts: state.attempts });
            });
        });
    }

    /**
     * Uruchamia ścieżkę terminala i rozstrzyga wynik płatności.
     * @param {{method: string, total: number, posId?: string, saleId?: string, items?: Array}} context
     * @returns {Promise<{status: string, message?: string, attempts?: number}>}
     */
    async function authorize(context) {
        const posId = (context && context.posId) || 'POS-01';
        if (state.mode === 'external') {
            return authorizeExternal(context);
        }
        if (state.mode === 'auto') {
            const connected = await checkExternalConnected(posId);
            if (connected) return authorizeExternal(context);
        }
        return authorizeInline(context);
    }

    global.terminalEmulator = {
        SCENARIOS,
        MODES,
        MAX_ATTEMPTS,
        TIMEOUT_MS,
        isEnabled,
        setEnabled,
        setScenario,
        setMode,
        setRequirePinAbove,
        remainingAttempts,
        openExternalWindow,
        authorize,
        reset
    };
})(window);
