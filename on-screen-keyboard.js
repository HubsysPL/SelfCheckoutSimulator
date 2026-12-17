/**
 * Klawiatura ekranowa (HUB-343).
 *
 * POS ma być projektowany pod ekrany dotykowe, dlatego każde pole, w które
 * klient musi wpisać wartość (NIP nabywcy, PIN pracownika, PIN systemowy),
 * musi mieć obsługę dotykową. Moduł udostępnia jeden numpad modalny:
 *
 *   window.onScreenKeyboard.open({
 *     target: 'buyerNipInput',   // id elementu <input>
 *     title: 'NIP nabywcy',
 *     digitsOnly: true,
 *     maxLength: 10,
 *     onSubmit: value => { ... },
 *     onCancel: () => { ... }
 *   });
 */
(function (global) {
    'use strict';

    const KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'clear', '0', 'back'];

    let modal = null;
    let input = null;
    let options = null;

    function close(result, value) {
        if (!modal) return;
        modal.remove();
        modal = null;
        input = null;
        const current = options || {};
        options = null;
        if (result === 'submit' && typeof current.onSubmit === 'function') current.onSubmit(value);
        if (result === 'cancel' && typeof current.onCancel === 'function') current.onCancel();
    }

    function currentValue() {
        return input ? (input.value || '') : '';
    }

    function setValue(value) {
        if (!input) return;
        input.value = value;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        if (options && typeof options.onChange === 'function') options.onChange(value);
        updateDisplay();
    }

    function press(key) {
        if (!input) return;
        const max = options && options.maxLength ? options.maxLength : 32;
        let value = currentValue();
        if (key === 'clear') value = '';
        else if (key === 'back') value = value.slice(0, -1);
        else if (value.length < max) value += key;
        setValue(value);
        if (typeof playUiSound === 'function') playUiSound(key === 'clear' ? 'remove' : 'tap');
    }

    function build() {
        modal = document.createElement('div');
        modal.className = 'weight-modal show';
        modal.style.zIndex = '10050';
        modal.innerHTML = `
            <div class="weight-modal-content" style="max-width: 460px;">
                <h3 id="oskTitle"></h3>
                <div id="oskValue" style="font-family: ui-monospace, Menlo, Consolas, monospace; font-size: 2.2rem; font-weight: 700; text-align: center; letter-spacing: 0.12em; min-height: 58px; padding: 8px 12px; margin: 12px 0; border: 2px solid #d5d9de; border-radius: 14px; background: #f6f7f9;">&mdash;</div>
                <div class="numpad" id="oskNumpad"></div>
                <div class="modal-buttons">
                    <button type="button" class="modal-btn confirm" id="oskOk">✓ OK</button>
                    <button type="button" class="modal-btn cancel" id="oskCancel">✗ Anuluj</button>
                </div>
            </div>`;
        document.body.appendChild(modal);

        const numpad = modal.querySelector('#oskNumpad');
        numpad.innerHTML = '';
        for (const key of KEYS) {
            const label = key === 'clear' ? 'C' : key === 'back' ? '⌫' : key;
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'numpad-btn';
            button.textContent = label;
            button.addEventListener('click', () => press(key));
            numpad.appendChild(button);
        }
        modal.querySelector('#oskOk').addEventListener('click', () => {
            if (typeof playUiSound === 'function') playUiSound('select');
            close('submit', currentValue());
        });
        modal.querySelector('#oskCancel').addEventListener('click', () => {
            if (typeof playUiSound === 'function') playUiSound('remove');
            close('cancel', currentValue());
        });
    }

    function updateDisplay() {
        if (!modal) return;
        const value = currentValue();
        const display = modal.querySelector('#oskValue');
        if (display) display.textContent = value ? '•'.repeat(value.length) : '—';
    }

    function open(config) {
        const settings = config || {};
        const target = typeof settings.target === 'string'
            ? document.getElementById(settings.target)
            : settings.target;
        if (!target) return false;

        if (modal) close('cancel', currentValue());
        input = target;
        options = settings;
        build();
        modal.querySelector('#oskTitle').textContent = settings.title || 'Wprowadź wartość';
        input.readOnly = true;
        setValue(settings.value !== undefined ? String(settings.value) : (input.value || ''));
        updateDisplay();
        if (settings.digitsOnly === false) {
            // tryb alfanumeryczny: cyfry + litery w dodatkowym rzędzie
            const row = document.createElement('div');
            row.className = 'numpad';
            row.style.gridTemplateColumns = 'repeat(9, 1fr)';
            row.style.marginTop = '8px';
            'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').forEach(letter => {
                const button = document.createElement('button');
                button.type = 'button';
                button.className = 'numpad-btn';
                button.style.fontSize = '1rem';
                button.style.padding = '10px';
                button.textContent = letter;
                button.addEventListener('click', () => press(letter));
                row.appendChild(button);
            });
            modal.querySelector('#oskNumpad').parentNode.insertBefore(row, modal.querySelector('.modal-buttons'));
        }
        return true;
    }

    function closeIfOpen() {
        if (modal) close('cancel', currentValue());
    }

    global.onScreenKeyboard = {
        open,
        close: closeIfOpen,
        isOpen: () => !!modal
    };
})(window);
