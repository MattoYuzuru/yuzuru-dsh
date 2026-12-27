    const React = require('react');
    const {
      createElement: h,
      Fragment,
      useCallback,
      useEffect,
      useMemo,
      useRef,
      useState,
      useSyncExternalStore,
    } = React;

    const PKG_NAME = '@local/dsh-proactive-bots';
    const NS = 'proactiveBots';
    const PANEL_ID = 'proactive-bots';
    const STYLE_ID = 'dsh-proactive-bots-styles';
    const PRIME_BOT_ID = 'bot_prime';

    const API = Object.freeze({
      BOTS: '/api/proactive-bots/bots',
      TEMPLATES: '/api/proactive-bots/templates',
      APPROVALS: '/api/proactive-bots/approvals',
      KILL_SWITCH: '/api/proactive-bots/kill-switch',
      MISSIONS: '/api/proactive-bots/missions',
      MEMORY: '/api/proactive-bots/memory',
      AUDIT: '/api/proactive-bots/audit',
      ROUTING: '/api/proactive-bots/routing',
      DELIVERIES: '/api/proactive-bots/deliveries',
      DELIVERIES_RESPOND: '/api/proactive-bots/deliveries/respond',
      SYNC: '/api/proactive-bots/sync',
      SETTINGS: '/api/proactive-bots/settings',
      CLOUD: '/api/proactive-bots/cloud',
      CHAT: '/api/proactive-bots/chat',
      CALLS: '/api/proactive-bots/calls',
      RUNTIME: '/api/proactive-bots/runtime',
      DICTATION_STATUS: '/api/proactive-bots/dictation/status',
      DICTATION_TRANSCRIBE: '/api/proactive-bots/dictation/transcribe',
      CALL_START: '/api/proactive-bots/call/start',
      CALL_AUDIO_CHUNK: '/api/proactive-bots/call/audio-chunk',
      CALL_CONTROL: '/api/proactive-bots/call/control',
      CALL_ENGINES: '/api/proactive-bots/call/engines',
      CALL_STATE: '/api/proactive-bots/call/state',
      ONBOARDING: '/api/proactive-bots/onboarding',
      VAULT: '/api/proactive-bots/vault',
      ATTACHMENTS: '/api/proactive-bots/attachments',
      LANES: '/api/proactive-bots/lanes',
      DIVE: '/api/proactive-bots/dive',
    });

    const HORIZON_LIST = Object.freeze(['H0_reactive', 'H1_watcher', 'H2_daily', 'H3_mission', 'H4_evergreen']);
    const LOCALITY_LIST = Object.freeze(['CloudAutonomous', 'HybridPreferLocal', 'LocalBound']);
    const BILLING_POLICIES = Object.freeze(['subscription_first', 'free_only', 'budget_cash_allowed', 'unrestricted']);
    const CAPABILITY_TIERS = Object.freeze(['auto', 'T0_REFLEX', 'T1_WORKER', 'T2_DEEP_REASONER', 'T3_ARCHITECT_PLANNER']);
    const RISK_TIERS = Object.freeze(['L0', 'L1', 'L2', 'L3', 'L4']);
    const AUTONOMY_MODES = Object.freeze(['autonomous', 'ask_first', 'dry_run']);
    const COMPARTMENTS = Object.freeze(['PUBLIC', 'INTERNAL', 'PERSONAL_PRIVATE', 'CONFIDENTIAL_NDA', 'SECRET_NO_MEMORY']);
    const MEMORY_LAYERS = Object.freeze(['working_core', 'episodic_run', 'procedural_skill', 'semantic_note']);
    const TRIGGER_KINDS = Object.freeze(['cron', 'interval', 'heartbeat', 'event_bus', 'condition_poll', 'one_shot']);
    const FS_MODES = Object.freeze(['none', 'read_only', 'workspace_write', 'full_home']);
    const BROWSER_MODES = Object.freeze(['none', 'local_agent_chrome', 'cloud_browser', 'hybrid']);

    // Model route options are supplied by the host (`routing.routes`) from the configured catalog.
    const DEFAULT_MODEL_OPTIONS = Object.freeze([]);

    const MASCOT_STYLES = Object.freeze([
      'auto',
      'whale',
      'orca',
      'dolphin',
      'octopus',
      'jellyfish',
      'narwhal',
      'manta',
      'puffer',
      'starfish',
      'crab',
      'shell',
    ]);

    const LEGACY_MASCOT_STYLE_MAP = Object.freeze({
      visor_gem: 'whale',
      akira_shades: 'orca',
      scholar_orb: 'octopus',
      hex_buddy: 'narwhal',
      cloud_sprite: 'jellyfish',
      star_core: 'dolphin',
    });

    const AMBIENT_THEMES = Object.freeze([
      'dsh_native',
      'abyssal_whale',
      'biolum_reef',
      'nordic_kelp',
      'pearl_sand',
    ]);

    const BREVITY_MODES = Object.freeze(['concise', 'balanced', 'detailed']);
    const TONE_MODES = Object.freeze(['warm', 'direct', 'playful', 'calm']);
    const FONT_SIZE_PRESETS = Object.freeze(['auto', '13', '15', '16', '18']);

    const DEFAULT_TTS_ENGINES = Object.freeze([
      // Display fallback catalog; the host `/call/engines` response overrides it (zero-cost browser fallback first).
      { id: 'local-qwen3-tts-voicedesign', label: 'Qwen3-TTS 1.7B VoiceDesign (Local MLX)', location: 'local', ttfaMs: 160, billing: 'LOCAL', languages: ['ru', 'en'],
        voices: ['prime_warm_male', 'akira_crisp_female', 'calm_analyst', 'friendly_companion'], defaultVoice: 'prime_warm_male' },
      { id: 'local-voxcpm2', label: 'VoxCPM 2 (Local 8-bit MLX)', location: 'local', ttfaMs: 650, billing: 'LOCAL', languages: ['ru', 'en'],
        voices: ['default', 'studio_male', 'studio_female'], defaultVoice: 'default' },
      { id: 'local-qwen3-tts-1.7b', label: 'Qwen3-TTS 1.7B CustomVoice MLX', location: 'local', ttfaMs: 280, billing: 'LOCAL', languages: ['ru', 'en'],
        voices: ['Vivian', 'Serena', 'Ryan', 'Aiden', 'Ono_Anna', 'Sohee'], defaultVoice: 'Serena' },
      { id: 'local-qwen3-tts-0.6b', label: 'Qwen3-TTS 0.6B MLX', location: 'local', ttfaMs: 220, billing: 'LOCAL', languages: ['ru', 'en'],
        voices: ['Vivian', 'Serena', 'Ryan', 'Aiden'], defaultVoice: 'Serena' },
      { id: 'local-cosyvoice3-0.5b', label: 'CosyVoice 3 (0.5B MLX)', location: 'local', ttfaMs: 300, billing: 'LOCAL', languages: ['ru', 'en'] },
      { id: 'local-silero-v5', label: 'Silero v5 (RU CPU)', location: 'local', ttfaMs: 35, billing: 'LOCAL', languages: ['ru'] },
      // Cloud TTS Engines (matching core/voice-call/tts/tts-catalog.js)
      { id: 'openai-gpt-realtime-2.1-mini', label: 'OpenAI GPT-Realtime-2.1 mini', location: 'cloud', billing: 'CASH',
        languages: ['ru', 'en'], voices: ['marin', 'cedar', 'coral', 'alloy', 'ash', 'ballad', 'echo', 'sage', 'shimmer', 'verse'], defaultVoice: 'marin' },
      { id: 'openai-gpt-4o-mini-tts', legacy: true, shutdown: '2027-01-06', label: 'OpenAI TTS (gpt-4o-mini-tts)', location: 'cloud', ttfaMs: 320, billing: 'CASH', languages: ['ru', 'en'] },
      { id: 'gemini-3.8-flash-tts', label: 'Gemini 3.8 Flash TTS', location: 'cloud', ttfaMs: 300, billing: 'CASH', languages: ['ru', 'en'],
        voices: ['Kore', 'Puck', 'Charon', 'Fenrir', 'Aoede', 'Leda', 'Orus', 'Zephyr'], defaultVoice: 'Kore' },
      { id: 'gemini-3.8-flash-lite-tts', label: 'Gemini 3.8 Flash-Lite TTS', location: 'cloud', ttfaMs: 250, billing: 'CASH', languages: ['ru', 'en'],
        voices: ['Kore', 'Puck', 'Aoede', 'Charon', 'Zephyr'], defaultVoice: 'Kore' },
      { id: 'fish-s3-pro', label: 'Fish S3 Pro', location: 'cloud', ttfaMs: 65, billing: 'CASH', languages: ['ru', 'en'] },
      { id: 'cartesia-sonic-3.6', label: 'Cartesia Sonic 3.6', location: 'cloud', ttfaMs: 70, billing: 'CASH', languages: ['ru', 'en'] },
      { id: 'inworld-tts-2-flash', label: 'Inworld TTS-2 Flash', location: 'cloud', ttfaMs: 95, billing: 'CASH', languages: ['ru', 'en'] },
      { id: 'elevenlabs-v4-turbo', label: 'ElevenLabs v4 Turbo', location: 'cloud', ttfaMs: 180, billing: 'CASH', languages: ['ru', 'en'] },
      { id: 'yandex-speechkit-v3', label: 'Yandex SpeechKit v3', location: 'cloud', ttfaMs: 220, billing: 'CASH', languages: ['ru', 'en'] },
      // Browser fallback
      { id: 'browser-webspeech', label: 'Browser Web Speech', location: 'browser', ttfaMs: 60, billing: 'LOCAL', languages: ['ru', 'en'] },
    ]);

    const DEFAULT_FAST_BRAINS = Object.freeze([]);

    const DEFAULT_DEEP_BRAINS = Object.freeze([]);

    const REACTION_FALLBACK_MAP = Object.freeze({
      acted: 'acted',
      snooze: 'snoozed',
      dismiss: 'dismissed',
      never: 'muted',
    });
