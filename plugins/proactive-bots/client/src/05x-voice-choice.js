    // Pre-recorded AI samples are served by the plugin. No private utterance
    // or API key is needed to compare speakers, even on a new installation.
    let stopDotsVoiceExample = null;

    function voiceOptionLabel(t, value) {
      switch (value) {
        case 'xenia': return dotsText(t, 'Xenia', 'Ксения');
        case 'kseniya': return dotsText(t, 'Kseniya', 'Ксения · второй голос');
        case 'baya': return dotsText(t, 'Baya', 'Бая');
        case 'aidar': return dotsText(t, 'Aidar', 'Айдар');
        case 'eugene': return dotsText(t, 'Eugene', 'Евгений');
        case 'system-default': return dotsText(t, 'System default', 'Как в системе');
        case 'default': return dotsText(t, 'Default', 'По умолчанию');
        case 'prime_warm_male': return dotsText(t, 'Prime · warm', 'Prime · тёплый');
        case 'akira_crisp_female': return dotsText(t, 'Akira · clear', 'Akira · ясный');
        case 'calm_analyst': return dotsText(t, 'Calm', 'Спокойный');
        case 'friendly_companion': return dotsText(t, 'Friendly', 'Дружелюбный');
        case 'studio_male': return dotsText(t, 'Studio · male', 'Студийный · мужской');
        case 'studio_female': return dotsText(t, 'Studio · female', 'Студийный · женский');
        default: return value ? value[0].toUpperCase() + value.slice(1) : '';
      }
    }

    function DotsVoiceChoice({ store, t, engines, engineId, voice, changeVoice, chooseExample, busy, inCall,
      localOnly, forBot, inherited, pending }) {
      const say = (a, b) => dotsText(t, a, b);
      const engine = engines.find(e => e.id === engineId);
      const language = detectLocaleLang(t);
      const browser = engineId === 'browser-webspeech';
      const [examples, setExamples] = useState([]);
      const [installed, setInstalled] = useState([]);
      const [playing, setPlaying] = useState('');
      const [failed, setFailed] = useState(false);
      const player = useRef(null);

      useEffect(() => {
        if (!browser) return;
        const speech = globalThis.speechSynthesis;
        const refresh = () => {
          try {
            const voices = (speech?.getVoices?.() ?? [])
              .filter(v => v.localService && String(v.lang).toLowerCase().startsWith(language))
              .map(v => String(v.name ?? '').trim()).filter(v => v && v.length <= 120);
            setInstalled([...new Set(voices)].sort());
          } catch { setInstalled([]); }
        };
        refresh();
        speech?.addEventListener?.('voiceschanged', refresh);
        return () => speech?.removeEventListener?.('voiceschanged', refresh);
      }, [browser, language]);

      useEffect(() => {
        let alive = true;
        store.api(API.CALL_ENGINES + '?list=samples').then(r => {
          if (alive && Array.isArray(r?.examples)) setExamples(r.examples);
        }).catch(() => {});
        return () => { alive = false; };
      }, [store]);

      const stop = (current = player.current, notify = true) => {
        if (!current || player.current !== current) return;
        player.current = null;
        if (stopDotsVoiceExample === current.stop) stopDotsVoiceExample = null;
        if (current.node) {
          current.node.onended = null;
          try { current.node.stop(); } catch {}
          try { current.node.disconnect(); } catch {}
        }
        try { current.context?.close?.()?.catch?.(() => {}); } catch {}
        if (notify) setPlaying('');
      };
      useEffect(() => () => stop(player.current, false), []);
      useEffect(() => { stop(); setFailed(false); }, [engineId, voice, inCall]);

      const play = async item => {
        if (inCall) return;
        const wasPlaying = player.current?.id === item.id;
        stopDotsVoiceExample?.();
        if (wasPlaying) return;
        setFailed(false);
        const current = { id: item.id, stop: () => stop(current) };
        player.current = current;
        stopDotsVoiceExample = current.stop;
        setPlaying(item.id);
        try {
          const Audio = globalThis.AudioContext || globalThis.webkitAudioContext;
          current.context = new Audio();
          const [, data] = await Promise.all([
            current.context.resume(),
            store.api(API.CALL_ENGINES + '?sample=' + encodeURIComponent(item.id)),
          ]);
          if (player.current !== current) return;
          if (!data?.audioBase64 || data.id !== item.id || data.audioBase64.length > 70000) throw new Error();
          const bytes = Uint8Array.from(atob(data.audioBase64), c => c.charCodeAt(0));
          const decoded = await current.context.decodeAudioData(bytes.buffer);
          if (player.current !== current) return;
          const source = current.node = current.context.createBufferSource();
          source.buffer = decoded;
          source.connect(current.context.destination);
          source.onended = current.stop;
          source.start();
        } catch {
          if (player.current !== current) return;
          setFailed(true);
          stop(current);
        }
      };
      const label = name => voiceOptionLabel(t, name);
      const choices = browser ? ['system-default', ...installed] : Array.isArray(engine?.voices) ? engine.voices : [];
      const current = voice || engine?.defaultVoice || choices[0];
      const selected = examples.find(item => item.engineId === engineId && item.voice === current);
      const blocked = engine && dotsVoiceRestriction(t, engine, localOnly);
      const samples = examples.map(item => {
        const model = engines.find(e => e.id === item.engineId);
        return { item, model, reason: dotsVoiceRestriction(t, model, localOnly, item.voice) };
      }).sort((a, b) => Number(!!a.reason) - Number(!!b.reason));
      const selection = pending ? say('Save to apply', 'После сохранения')
        : inherited ? say('General setting', 'Общий голос') : say('Selected', 'Выбран');
      const needsSilero = !inCall && engines.some(e => e.id === 'local-silero-v5' && e.configured === false);
      const playButton = (item, compact = false) => {
        const isPlaying = playing === item.id;
        const action = isPlaying ? say('Stop', 'Стоп') : say('Play sample', 'Послушать образец');
        const model = engines.find(e => e.id === item.engineId);
        const title = action + ' · ' + label(item.voice) + ' · ' + (model?.label || model?.name || item.engineId);
        return h('button', { type: 'button', className: 'dots-btn dots-btn-sm dots-example-play',
          onClick: () => void play(item), 'aria-label': title, title, 'aria-pressed': isPlaying, disabled: !!inCall },
          h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', 'aria-hidden': true, fill: 'currentColor' },
            h('path', { d: isPlaying ? 'M4 4h8v8H4z' : 'M4.6 2.7v10.6L13 8z' })),
          !compact && action);
      };

      return h('div', { className: 'dots-voice-choice' },
        engineId === 'auto' ? h('div', { className: 'dots-hint' },
          say('At call start, Dots tries a fixed local voice, then system speech. Cloud voices stay off.',
            'В начале звонка Dots ищет на устройстве модель с фиксированным голосом. Если её нет, использует системную озвучку.')) : null,
        choices.length > 1 || (browser && voice && voice !== 'system-default')
          ? h('div', { className: 'dots-voice-row' },
              h('label', { className: 'dots-field' },
                h('span', { className: 'dots-label' }, say('Voice', 'Голос')),
                h('select', { className: 'dots-select', value: current, disabled: !!busy || !!blocked,
                  onChange: ev => changeVoice(ev.target.value) },
                  !choices.includes(current) && h('option', { value: current, disabled: true }, label(current) + ' · ' + t('panel.ttsNotReady')),
                  ...choices.map(v => h('option', { key: v, value: v }, label(v))))),
              selected && !inCall && playButton(selected))
          : null,
        engineId === 'local-silero-v5' ? h('div', { className:'dots-hint' },
          say('Local Russian speech. Names in other languages may be spelled out. The model is for non-commercial use.',
            'Русский голос на устройстве. Иностранные слова могут прозвучать по буквам. Модель для некоммерческого использования.')) : null,
        needsSilero ? h('details', { className: 'dots-details' },
          h('summary', null, say('Set up Russian voices on Apple Silicon', 'Как установить русские голоса на Apple Silicon')),
          h('div', { className: 'dots-details-body dots-hint' },
            h('div', null, say('Silero RU 5.6 is free for personal, non-commercial use. ',
              'Silero RU 5.6 можно бесплатно использовать в личных некоммерческих целях. '),
              h('a', { href: 'https://creativecommons.org/licenses/by-nc-sa/4.0/', target: '_blank',
                rel: 'noopener noreferrer', className: 'dots-md-link' }, 'CC BY-NC-SA 4.0')),
            h('ol', null,
              h('li', null, say('On macOS 14 or later, use Node.js 24+, Homebrew uv and uv-managed CPython 3.13.',
                'Нужны macOS 14 или новее, Node.js 24+, uv из Homebrew и CPython 3.13, установленный через uv.')),
              h('li', null, say('If you agree to the terms, open Terminal in the Dots plugin folder and run ',
                'Если вы согласны с условиями, откройте Терминал в папке плагина Dots и выполните '),
                h('code', { style: { userSelect: 'all', overflowWrap: 'anywhere' } }, 'node scripts/setup-silero.mjs --personal')),
              h('li', null, say('After the download, reopen Voice settings and choose Silero v5 · RU (CPU).',
                'После загрузки заново откройте настройки голоса и выберите Silero v5 · RU (CPU).'))),
            h('div', null, say('Setup guide in the plugin folder', 'Инструкция в папке плагина'), ' · ',
              h('code', null, 'docs/silero-setup.md')))) : null,
        engineId === 'local-qwen3-tts-voicedesign'
          ? h('div', { className: 'dots-hint' }, say('VoiceDesign may change timbre between lines. For a fixed voice try CustomVoice.',
              'В VoiceDesign тембр может меняться от фразы к фразе. Для постоянного голоса попробуйте CustomVoice.'))
          : null,
        examples.length > 0 && !inCall ? h('details', { className: 'dots-details dots-voice-examples',
          onToggle: ev => { if (!ev.currentTarget.open) stop(); } },
          h('summary', null, say('Compare voices', 'Сравнить голоса')),
          h('div', { className: 'dots-details-body' },
            h('div', { className: 'dots-hint' }, say('Samples play on this device without changing any settings.',
              'Образцы звучат на этом устройстве. Прослушивание не меняет настройки.')),
            ...samples.map(({ item, model, reason }) => {
              const name = String(model?.label || model?.name || item.engineId).replace(/\s*\(.*?\)|\s*MLX$/g, '').trim();
              const caption = dotsVoiceLocation(model) === 'cloud' ? say('Cloud', 'Облако') : say('On device', 'На устройстве');
              const choose = forBot ? say('Choose for this Dot', 'Выбрать для этого бота')
                : say('Choose as default', 'Выбрать по умолчанию');
              return h('div', { key: item.id, className: 'dots-voice-sample' }, playButton(item, true),
                h('span', null, h('b', null, label(item.voice)), h('span', { className: 'dots-hint' },
                  name + (model ? ' · ' + caption : ''))),
                reason ? h('span', { className: 'dots-hint dots-voice-limit' },
                    say('Sample only · ', 'Только образец · ') + reason.toLowerCase())
                  : selected === item ? h('span', { className: 'dots-voice-chosen' }, selection)
                  : chooseExample ? h('button', { type:'button', className:'dots-btn dots-btn-sm dots-voice-pick',
                      disabled:!!busy, 'aria-label':choose + ' · ' + label(item.voice) + ' · ' + name, title: choose,
                      onClick:() => { stop(); chooseExample(item.engineId, item.voice); } }, say('Choose', 'Выбрать'))
                  : null);
            }))) : null,
        failed ? h('div', { role: 'status', className: 'dots-hint' },
          say('Could not play this sample. Try again.', 'Запись не воспроизвелась. Попробуйте ещё раз.')) : null);
    }
