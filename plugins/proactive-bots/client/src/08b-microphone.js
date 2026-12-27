    // Audio input preferences are local to this browser. Never send device IDs
    // or labels through Dots settings, call controls, telemetry or transcripts.
    const CALL_MIC_KEY = 'dots.call.microphone.v1';

    function readCallMicrophone(env = globalThis) {
      try { return env.localStorage?.getItem(CALL_MIC_KEY) || ''; } catch { return ''; }
    }

    function saveCallMicrophone(id, env = globalThis) {
      try {
        if (id) env.localStorage?.setItem(CALL_MIC_KEY, id);
        else env.localStorage?.removeItem(CALL_MIC_KEY);
      } catch {} // Private browsing may disable storage. Live switching still works.
    }

    async function listCallMicrophones(media) {
      if (!media?.enumerateDevices) return null;
      try {
        const inputs = new Map();
        let systemDefault = '';
        for (const { kind, deviceId, groupId, label } of await media.enumerateDevices()) {
          if (kind !== 'audioinput' || !deviceId) continue;
          if (deviceId === 'default') {
            // Two physical headsets may expose the same name on the default
            // alias. Compare its group locally, never persist or display it.
            systemDefault = groupId ? JSON.stringify([groupId, label || '']) : label || 'default';
            continue;
          }
          inputs.set(deviceId, { id: deviceId, label: label || '' });
        }
        return { inputs: [...inputs.values()], systemDefault: systemDefault || inputs.keys().next().value || '' };
      } catch {
        return null;
      }
    }

    function CallInputSelect({ t, inputs, selected, onChange, activeLabel }) {
      const title = dotsText(t, 'Microphone', 'Микрофон');
      const system = dotsText(t, 'System default', 'Как в системе');
      const missing = selected && !inputs.some(input => input.id === selected);
      return h('select', {
        className: 'dots-select', 'aria-label': title, title: activeLabel || title, value: selected,
        style: { minWidth: 0, flex: 1, textOverflow: 'ellipsis' },
        onChange: event => onChange(event.target.value),
      },
        h('option', { value: '' }, !selected && activeLabel ? system + ' · ' + activeLabel : system),
        missing ? h('option', { value: selected, disabled: true },
          activeLabel || dotsText(t, 'Saved microphone', 'Сохранённый микрофон')) : null,
        ...inputs.map(({ id, label }, index) => {
          const unique = label && !inputs.some(other => other.id !== id && other.label === label);
          return h('option', { key: id, value: id }, unique ? label : (label || title) + ' ' + (index + 1));
        }));
    }

    function CallMicrophonePreference({ t }) {
      const [selected, setSelected] = useState(() => readCallMicrophone());
      const [inputs, setInputs] = useState([]);
      const [request, setRequest] = useState('idle');
      const refreshRef = useRef(null);
      const stopProbe = useRef(null);
      const media = globalThis.navigator?.mediaDevices;
      useEffect(() => {
        let version = 0;
        const refresh = async () => {
          const ticket = ++version;
          const list = await listCallMicrophones(media);
          if (ticket === version && list) setInputs(list.inputs);
        };
        refreshRef.current = refresh;
        void refresh();
        media?.addEventListener?.('devicechange', refresh);
        return () => {
          version++;
          refreshRef.current = null;
          stopProbe.current?.();
          media?.removeEventListener?.('devicechange', refresh);
        };
      }, [media]);

      // A settings render never activates the microphone. If device names are
      // hidden, the user can explicitly authorize a short, unrecorded probe.
      const reveal = async () => {
        setRequest('pending');
        try {
          const stream = await media.getUserMedia({ audio: true, video: false });
          stopProbe.current = () => {
            stopProbe.current = null;
            for (const track of stream.getTracks()) {
              try { track.stop(); } catch {}
            }
          };
          for (const track of stream.getTracks()) track.enabled = false;
          await refreshRef.current?.();
          if (refreshRef.current) setRequest('done');
        } catch {
          if (refreshRef.current) setRequest('failed');
        } finally {
          stopProbe.current?.();
        }
      };
      return h('div', { className: 'dots-field' },
        h('span', { className: 'dots-label' }, dotsText(t, 'Microphone for future calls', 'Микрофон для следующих звонков')),
        h(CallInputSelect, { t, inputs, selected, onChange: id => {
          setSelected(id);
          saveCallMicrophone(id);
        } }),
        h('span', { className: 'dots-hint' }, dotsText(t,
          'The microphone choice is saved immediately on this device.',
          'Выбор микрофона сразу сохраняется на этом устройстве.')),
        media?.getUserMedia && media?.enumerateDevices && !inputs.some(input => input.label)
          ? h('button', { type: 'button', className: 'dots-btn dots-btn-sm', disabled: request === 'pending', onClick: reveal },
              dotsText(t, 'Allow microphone access to show devices', 'Разрешить доступ к микрофону и показать устройства'))
          : null,
        request === 'failed' || !media?.getUserMedia
          ? h('span', { role: 'status', className: 'dots-hint' },
              dotsText(t, 'Check microphone permissions.', 'Проверьте доступ к микрофону.')) : null);
    }

    function CallMicrophoneControl({ t, mic, onSelect, onRetry }) {
      const status = {
        pending: dotsText(t, 'Connecting microphone…', 'Подключаю микрофон…'),
        denied: dotsText(t, 'Allow microphone access, then retry.', 'Разрешите доступ к микрофону и повторите попытку.'),
        missing: dotsText(t, 'Microphone disconnected. Reconnect or select another.', 'Микрофон отключён. Подключите его или выберите другой.'),
        unavailable: t('call.micUnavailable'),
        interrupted: dotsText(t, 'Microphone paused by system.', 'Система приостановила микрофон.'),
      }[mic.status];
      return h('div', { style: { width: '100%', maxWidth: 360 } },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
          h(SmallIcon, { kind: mic.status === 'ready' ? 'mic' : 'mic-off', size: 14 }),
          h(CallInputSelect, { t, ...mic, onChange: onSelect }),
          status && mic.status !== 'pending'
            ? h('button', { type: 'button', className: 'dots-btn dots-btn-sm', onClick: onRetry },
                dotsText(t, 'Retry', 'Повторить')) : null),
        status ? h('div', { role: 'status', className: 'dots-hint', style: { marginTop: 4 } }, status) : null);
    }
