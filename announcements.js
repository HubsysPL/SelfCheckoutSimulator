/**
 * Moduł nagłośnienia (HUB-346).
 *
 * Dwa elementy:
 *  1. Muzyka — generowana proceduralnie w Web Audio (własna, bez plików
 *     zewnętrznych, więc nie wymaga licencji; administrator może wgrać własne
 *     pliki CC w panelu). Wariant dobierany do pory dnia, dnia tygodnia
 *     i okazji świątecznych.
 *  2. Komunikaty — cykliczne odtwarzanie nagrań (np. „kierownik sklepu
 *     proszony na linię kas”, informacja o promocji, zbliżające się zamknięcie).
 *
 * Konfiguracja przychodzi z serwera: GET /api/announcements/config
 */
(function (global) {
    'use strict';

    // --- Warianty muzyki: skala, tempo, barwa ---
    // gain to amplituda tonu przed pomnożeniem przez musicVolume — wartości
    // poniżej ~0.1 były praktycznie niesłyszalne (HUB-358).
    const MUSIC_VARIANTS = {
        morning:   { label: 'Poranek',     scale: [0, 2, 4, 7, 9],        tempo: 0.62, wave: 'sine',     gain: 0.16 },
        daytime:   { label: 'Dzień',       scale: [0, 2, 4, 5, 7, 9],     tempo: 0.52, wave: 'triangle', gain: 0.15 },
        evening:   { label: 'Wieczór',     scale: [0, 3, 5, 7, 10],       tempo: 0.42, wave: 'sine',     gain: 0.14 },
        holiday:   { label: 'Świąteczny',  scale: [0, 2, 4, 5, 7, 9, 11], tempo: 0.46, wave: 'triangle', gain: 0.17 },
        festive:   { label: 'Sylwester',   scale: [0, 2, 4, 6, 7, 9, 11], tempo: 0.56, wave: 'square',   gain: 0.12 }
    };

    // Interwał między kolejnymi tonami (ms) — ton trwa przez cały interwał,
    // dzięki czemu muzyka płynnie przechodzi z dźwięku do dźwięku.
    const musicInterval = variant => Math.round(1000 / (variant.tempo || 0.5)) * 2;

    const state = {
        config: {
            enabled: false,
            music: true,
            musicMode: 'generated',
            musicTrackUrl: '',
            musicVariant: 'auto',
            musicVolume: 0.5,
            announcementsEnabled: false,
            announcementVolume: 0.9,
            announcementIntervalMinutes: 30,
            announcementIds: []
        },
        audioContext: null,
        musicTimer: null,
        musicStep: 0,
        trackAudio: null,
        announcementTimer: null,
        announcementIndex: 0,
        announcements: [],
        currentAudio: null
    };

    function isHoliday(date) {
        const month = date.getMonth() + 1;
        const day = date.getDate();
        if (month === 12 && day >= 24) return 'holiday';
        if (month === 1 && day <= 2) return 'festive';
        if (month === 10 && day === 31) return 'holiday';
        if (month === 2 && day === 14) return 'holiday';
        if (month === 9 && day === 1) return 'holiday';
        if (month === 12 && day === 6) return 'holiday';
        return null;
    }

    function resolveVariant(date = new Date()) {
        const configured = state.config.musicVariant;
        if (configured && configured !== 'auto' && MUSIC_VARIANTS[configured]) return configured;
        const holiday = isHoliday(date);
        if (holiday) return holiday;
        const hour = date.getHours();
        if (hour >= 6 && hour < 12) return 'morning';
        if (hour >= 12 && hour < 17) return 'daytime';
        return 'evening';
    }

    function getContext() {
        const Ctor = global.AudioContext || global.webkitAudioContext;
        if (!Ctor) return null;
        if (!state.audioContext) state.audioContext = new Ctor();
        return state.audioContext;
    }

    /** Odtwarza pojedynczy ton muzyki tła (akord: tonika + kwinta). */
    function playMusicStep(variant) {
        const ctx = getContext();
        if (!ctx) return;
        if (ctx.state === 'suspended') ctx.resume().catch(() => {});
        const now = ctx.currentTime + 0.02;
        const duration = musicInterval(variant) / 1000;
        const note = variant.scale[state.musicStep % variant.scale.length];
        const frequency = 220 * Math.pow(2, note / 12);
        const peak = Math.max(0.02, variant.gain * (state.config.musicVolume ?? 0.5));
        const filter = ctx.createBiquadFilter();
        filter.type = 'lowpass';
        filter.frequency.value = 2200;
        filter.connect(ctx.destination);

        // Dwa głosy: tonika i kwinta — daje pełniejszy, mniej „metaliczny” dźwięk.
        [1, 1.5].forEach((ratio, index) => {
            const oscillator = ctx.createOscillator();
            const gain = ctx.createGain();
            oscillator.type = variant.wave;
            oscillator.frequency.value = frequency * ratio;
            const voicePeak = peak * (index === 0 ? 1 : 0.45);
            gain.gain.setValueAtTime(0.0001, now);
            gain.gain.exponentialRampToValueAtTime(voicePeak, now + 0.12);
            gain.gain.setValueAtTime(voicePeak, now + duration * 0.55);
            gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);
            oscillator.connect(gain);
            gain.connect(filter);
            oscillator.start(now);
            oscillator.stop(now + duration + 0.05);
        });
        state.musicStep += 1;
    }

    function startMusic() {
        stopMusic();
        if (!state.config.enabled || !state.config.music) return;
        // Web Audio startuje dopiero po interakcji użytkownika — inaczej kontekst
        // jest wstrzymany (suspended) i nic nie słychać (HUB-346).
        const ctx = getContext();
        if (ctx && ctx.state === 'suspended') ctx.resume().catch(() => {});
        // Tryb pliku: muzyka wgrana przez administratora odtwarzana w pętli (HUB-358).
        if (state.config.musicMode === 'file' && state.config.musicTrackUrl) {
            startTrackLoop();
            return;
        }
        const variant = MUSIC_VARIANTS[resolveVariant()] || MUSIC_VARIANTS.daytime;
        playMusicStep(variant);
        state.musicTimer = setInterval(() => {
            if (!state.config.enabled || !state.config.music) { stopMusic(); return; }
            playMusicStep(MUSIC_VARIANTS[resolveVariant()] || variant);
        }, musicInterval(variant));
    }

    /** Odtwarza wgrany plik muzyki w pętli (zastępuje ton generowany). */
    function startTrackLoop() {
        stopTrack();
        const audio = new Audio(state.config.musicTrackUrl);
        audio.loop = true;
        audio.volume = Math.min(1, Math.max(0, state.config.musicVolume ?? 0.5));
        audio.play().catch(error => console.error('Muzyka tła:', error.message));
        state.trackAudio = audio;
    }

    function stopTrack() {
        if (state.trackAudio) {
            state.trackAudio.pause();
            state.trackAudio.src = '';
            state.trackAudio = null;
        }
    }

    function stopMusic() {
        if (state.musicTimer) clearInterval(state.musicTimer);
        state.musicTimer = null;
        stopTrack();
    }

    function stopAnnouncements() {
        if (state.announcementTimer) clearInterval(state.announcementTimer);
        state.announcementTimer = null;
    }

    /** Odtwarza kolejny komunikat z kolejki. */
    function playNextAnnouncement() {
        const queue = state.announcements.filter(item => state.config.announcementIds.includes(item.id));
        if (!queue.length) return;
        const item = queue[state.announcementIndex % queue.length];
        state.announcementIndex = (state.announcementIndex + 1) % Math.max(queue.length, 1);
        if (!item.audioUrl) return;
        const audio = new Audio(item.audioUrl);
        audio.volume = Math.min(1, Math.max(0, state.config.announcementVolume ?? 0.9));
        audio.play().catch(() => {});
        state.currentAudio = audio;
    }

    function startAnnouncements() {
        stopAnnouncements();
        if (!state.config.enabled || !state.config.announcementsEnabled) return;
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
            const ctx = getContext();
            if (ctx && ctx.state === 'suspended') ctx.resume().catch(() => {});
            startMusic();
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
        // Kontekst audio wymaga gestu użytkownika — jeśli jest już aktywny, startujemy od razu.
        const ctx = getContext();
        if (ctx && ctx.state === 'running') {
            startMusic();
            startAnnouncements();
        }
    }

    function setConfig(config) {
        state.config = { ...state.config, ...(config || {}) };
        const ctx = getContext();
        if (ctx && ctx.state === 'suspended') ctx.resume().catch(() => {});
        startMusic();
        startAnnouncements();
    }

    global.announcements = {
        MUSIC_VARIANTS,
        init,
        setConfig,
        loadConfig,
        loadAnnouncements,
        playNextAnnouncement,
        stopMusic,
        stopAnnouncements,
        resolveVariant,
        get config() { return { ...state.config }; }
    };
})(window);
