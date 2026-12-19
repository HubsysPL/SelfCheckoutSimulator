/**
 * Moduł nagłośnienia — cykliczne komunikaty głosowe (HUB-346 / HUB-372).
 *
 * Odtwarza nagrania komunikatów sklepu (np. „kierownik sklepu proszony
 * na linię kas”, informacja o promocji, zbliżające się zamknięcie).
 * Muzyka tła została usunięta — każdy sklep może odtwarzać własne źródło w tle.
 *
 * Konfiguracja przychodzi z serwera: GET /api/announcements/config
 */
(function (global) {
    'use strict';

    const state = {
        config: {
            enabled: false,
            announcementsEnabled: false,
            announcementVolume: 0.9,
            announcementIntervalMinutes: 30,
            announcementIds: []
        },
        announcementTimer: null,
        liveTimer: null,
        lastLiveSeq: 0,
        announcementIndex: 0,
        announcements: [],
        currentAudio: null
    };

    function stopAnnouncements() {
        if (state.announcementTimer) clearInterval(state.announcementTimer);
        state.announcementTimer = null;
        if (state.liveTimer) clearInterval(state.liveTimer);
        state.liveTimer = null;
        if (state.currentAudio) {
            state.currentAudio.pause();
            state.currentAudio.src = '';
            state.currentAudio = null;
        }
    }

    function playAudioUrl(url) {
        if (!url) return;
        const audio = new Audio(url);
        audio.volume = Math.min(1, Math.max(0, state.config.announcementVolume ?? 0.9));
        audio.play().catch(() => {});
        state.currentAudio = audio;
    }

    /** Odtwarza kolejny komunikat z kolejki. */
    function playNextAnnouncement() {
        const queue = state.announcements.filter(item => state.config.announcementIds.includes(item.id));
        if (!queue.length) return;
        const item = queue[state.announcementIndex % queue.length];
        state.announcementIndex = (state.announcementIndex + 1) % Math.max(queue.length, 1);
        playAudioUrl(item.audioUrl);
    }

    async function pollLiveBroadcast() {
        if (!state.config.enabled) return;
        try {
            const res = await fetch('/api/announcements/live');
            if (!res.ok) return;
            const data = (await res.json()).data;
            if (!data || !data.seq || data.seq <= state.lastLiveSeq) return;
            if (state.lastLiveSeq === 0 && (Date.now() - data.seq) > 15_000) {
                state.lastLiveSeq = data.seq;
                return;
            }
            state.lastLiveSeq = data.seq;
            playAudioUrl(data.audioUrl);
        } catch (e) {}
    }

    function startAnnouncements() {
        stopAnnouncements();
        if (!state.config.enabled) return;
        state.liveTimer = setInterval(pollLiveBroadcast, 4000);
        if (!state.config.announcementsEnabled) return;
        const minutes = Math.max(1, Number(state.config.announcementIntervalMinutes) || 30);
        state.announcementTimer = setInterval(playNextAnnouncement, minutes * 60_000);
    }

    async function loadAnnouncements() {
        try {
            const response = await fetch('/api/announcements');
            if (!response.ok) return;
            const payload = await response.json();
            state.announcements = payload.data || [];
        } catch (error) {
            state.announcements = [];
        }
    }

    async function loadConfig() {
        try {
            const response = await fetch('/api/announcements/config');
            if (!response.ok) return;
            const payload = await response.json();
            state.config = { ...state.config, ...(payload.data || {}) };
        } catch (error) {
            // brak konfiguracji — moduł pozostaje wyłączony
        }
    }

    let firstGestureBound = false;
    function bindFirstGesture() {
        if (firstGestureBound) return;
        firstGestureBound = true;
        const unlock = () => {
            startAnnouncements();
            document.removeEventListener('pointerdown', unlock);
            document.removeEventListener('keydown', unlock);
        };
        document.addEventListener('pointerdown', unlock);
        document.addEventListener('keydown', unlock);
    }

    async function init() {
        await loadConfig();
        await loadAnnouncements();
        bindFirstGesture();
        startAnnouncements();
    }

    function setConfig(config) {
        state.config = { ...state.config, ...(config || {}) };
        startAnnouncements();
    }

    global.announcements = {
        init,
        setConfig,
        loadConfig,
        loadAnnouncements,
        playNextAnnouncement,
        startAnnouncements,
        stopAnnouncements,
        get config() { return { ...state.config }; }
    };
})(window);
