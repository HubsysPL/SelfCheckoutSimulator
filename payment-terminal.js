/**
 * Emulator terminala płatniczego (demonstracyjny).
 *
 * Moduł w pełni lokalny i deterministyczny: nie łączy się z żadną prawdziwą
 * siecią płatniczą, operatorem ani urządzeniem i nie zawiera nazw ani logotypów
 * konkretnych operatorów. Zasady i scenariusze opisuje
 * docs/PAYMENT_TERMINAL_EMULATOR.md (HUB-340).
 *
 * Punkt wejścia: window.terminalEmulator.authorize(context) → Promise<result>
 *   result.status: 'APPROVED' | 'DECLINED' | 'CANCELLED' | 'ERROR'
 */
(function (global) {
    'use strict';

    const SCENARIOS = ['approve', 'decline', 'error', 'timeout', 'cancel'];
    const MAX_ATTEMPTS = 3;
    const TIMEOUT_MS = 30_000;

    const state = {
        scenario: 'approve',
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

    function buildModal(context) {
        const modal = document.getElementById('paymentModal');
        if (!modal) return null;
        modal.innerHTML = `
            <div class="payment-modal-content" id="terminalEmulatorModal">
                <h3>Terminal płatniczy (symulator)</h3>
                <p class="small text-muted mb-2" style="color:#666;">Środowisko demonstracyjne — żadne prawdziwe urządzenie płatnicze nie jest obsługiwane.</p>
                <div style="font-size:2rem;font-weight:800;text-align:center;margin:10px 0;" id="terminalEmulatorAmount">${formatAmount(context.total)}</div>
                <div id="terminalEmulatorStatus" style="text-align:center;color:#666;margin-bottom:12px;">Podaj PIN autoryzacyjny</div>
                <div class="numpad" id="terminalEmulatorNumpad"></div>
                <div class="modal-buttons">
                    <button class="modal-btn confirm" id="terminalEmulatorConfirm">✓ Potwierdź</button>
                    <button class="modal-btn cancel" id="terminalEmulatorCancel">✗ Anuluj</button>
                    <button class="modal-btn" id="terminalEmulatorError" style="background:#e31e24;color:#fff;">⚠ Symuluj błąd</button>
                </div>
            </div>`;
        return modal;
    }

    function renderNumpad(value) {
        const numpad = document.getElementById('terminalEmulatorNumpad');
        const status = document.getElementById('terminalEmulatorStatus');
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
                else value.value += digit;
                if (typeof playUiSound === 'function') playUiSound('tap');
                updateStatus(value.value);
            });
        });
        if (status) status.textContent = value.value ? 'PIN: ' + '•'.repeat(value.value.length) : 'Podaj PIN autoryzacyjny';
    }

    function updateStatus(pin) {
        const status = document.getElementById('terminalEmulatorStatus');
        if (!status) return;
        status.textContent = pin ? `PIN: ${'•'.repeat(pin.length)}` : 'Podaj PIN autoryzacyjny';
    }

    /**
     * Uruchamia ścieżkę terminala i rozstrzyga wynik płatności.
     * @param {{method: string, total: number, items?: Array}} context
     * @returns {Promise<{status: string, message?: string, attempts?: number}>}
     */
    function authorize(context) {
        const amount = Number((context && context.total) || 0);
        const method = (context && context.method) || '';
        reset();

        return new Promise(resolve => {
            const modal = buildModal(context);
            if (!modal) {
                resolve({ status: 'APPROVED', message: 'Brak ekranu terminala — płatność zatwierdzona bez emulatora.' });
                return;
            }
            const pin = { value: '' };
            renderNumpad(pin);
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
                state.attempts += 1;
                if (state.attempts > MAX_ATTEMPTS) {
                    finish({ status: 'DECLINED', message: 'Przekroczono limit prób autoryzacji.', attempts: state.attempts });
                    return;
                }
                if (state.scenario === 'decline') {
                    const status = document.getElementById('terminalEmulatorStatus');
                    if (status) status.textContent = 'Odrzucono — spróbuj ponownie';
                    if (typeof playUiSound === 'function') playUiSound('error');
                    if (state.attempts >= MAX_ATTEMPTS) {
                        finish({ status: 'DECLINED', message: 'Odrzucono — przekroczono limit prób autoryzacji.', attempts: state.attempts });
                    }
                    return;
                }
                if (state.scenario === 'error') {
                    if (typeof playUiSound === 'function') playUiSound('error');
                    finish({ status: 'ERROR', message: 'Symulowany błąd terminala.', attempts: state.attempts });
                    return;
                }
                if (state.scenario === 'cancel') {
                    finish({ status: 'CANCELLED', message: 'Płatność anulowana na terminalu.', attempts: state.attempts });
                    return;
                }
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

    global.terminalEmulator = {
        SCENARIOS,
        MAX_ATTEMPTS,
        TIMEOUT_MS,
        isEnabled,
        setEnabled,
        setScenario,
        remainingAttempts,
        authorize,
        reset
    };
})(window);
