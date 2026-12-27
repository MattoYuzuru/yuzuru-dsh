    // -------------------------------------------------------------------------
    // Live Full-Duplex Voice Call Overlay (`shell.overlay` + 60fps Canvas Orb)
    // -------------------------------------------------------------------------

    function VoiceOrb({ state, micLevel, botLevel, store, theme }) {
      const canvasRef = useRef(null);
      const levelRef = useRef({ mic: 0, bot: 0, state: 'idle' });
      const colorsRef = useRef({
        idle: '#2563eb',
        speaking: '#10b981',
        warn: '#f59e0b',
        muted: '#64748b',
      });
      levelRef.current.state = state;
      if (!store?.onCallLevels) {
        levelRef.current.mic = micLevel || 0;
        levelRef.current.bot = botLevel || 0;
      }

      useEffect(() => {
        if (typeof store?.onCallLevels !== 'function') return;
        return store.onCallLevels((levels) => {
          levelRef.current.mic = levels?.micLevel || 0;
          levelRef.current.bot = levels?.botLevel || 0;
        });
      }, [store]);

      const LOGICAL_W = 184;
      const LOGICAL_H = 148;

      useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas || typeof canvas.getContext !== 'function') return;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;

        const resolveTokenColor = (varName, fallback) => {
          try {
            const val = getComputedStyle(canvas).getPropertyValue(varName).trim();
            return val || fallback;
          } catch {
            return fallback;
          }
        };

        const refreshPaletteAndDpr = () => {
          const dpr = (typeof window !== 'undefined' && Number(window.devicePixelRatio) > 0)
            ? Math.min(3, Number(window.devicePixelRatio))
            : 1;
          const physW = Math.round(LOGICAL_W * dpr);
          const physH = Math.round(LOGICAL_H * dpr);
          if (canvas.width !== physW) canvas.width = physW;
          if (canvas.height !== physH) canvas.height = physH;
          if (typeof ctx.setTransform === 'function') {
            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
          }
          colorsRef.current = {
            idle: resolveTokenColor('--dots-accent', '#2563eb'),
            speaking: resolveTokenColor('--dsw-alias-state-success-primary', '#10b981'),
            warn: resolveTokenColor('--dsw-alias-state-warn-primary', '#f59e0b'),
            muted: resolveTokenColor('--dsw-alias-label-tertiary', '#64748b'),
          };
        };

        refreshPaletteAndDpr();

        let observer = null;
        if (typeof MutationObserver === 'function') {
          observer = new MutationObserver(refreshPaletteAndDpr);
          const themeHost = canvas.closest?.('[data-dots-theme]');
          if (themeHost) observer.observe(themeHost, { attributes: true, attributeFilter: ['data-dots-theme', 'class', 'style'] });
          if (typeof document !== 'undefined' && document.documentElement) {
            observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-dots-theme', 'class', 'style'] });
          }
        }
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
          window.addEventListener('resize', refreshPaletteAndDpr);
        }

        const reducedMotion = typeof window !== 'undefined'
          && typeof window.matchMedia === 'function'
          && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

        let rafId = null;
        let phase = 0;

        const draw = () => {
          const w = LOGICAL_W;
          const hgt = LOGICAL_H;
          const cx = w / 2;
          const cy = hgt / 2;
          ctx.clearRect(0, 0, w, hgt);

          const st = levelRef.current.state;
          const amp = st === 'speaking'
            ? Math.max(0.2, Math.min(1, levelRef.current.bot))
            : (st === 'muted' || st === 'hold' ? 0.03 : Math.max(0.08, Math.min(1, levelRef.current.mic)));

          const palette = colorsRef.current;
          let color = palette.idle;
          if (st === 'speaking') color = palette.speaking;
          else if (st === 'deep_running' || st === 'prewarming') color = palette.warn;
          else if (st === 'muted' || st === 'hold') color = palette.muted;

          phase += reducedMotion ? 0 : (0.04 + amp * 0.075);
          const baseR = 26;
          const maxOuter = 66; // strictly < 74 = 148 / 2 so rings NEVER clip!

          // Soft bioluminescent radial ambient halo
          if (typeof ctx.createRadialGradient === 'function') {
            const glow = ctx.createRadialGradient(cx, cy, baseR * 0.35, cx, cy, maxOuter);
            glow.addColorStop(0, color);
            glow.addColorStop(1, 'transparent');
            ctx.save?.();
            ctx.globalAlpha = 0.16 + amp * 0.18;
            ctx.fillStyle = glow;
            ctx.beginPath();
            ctx.arc(cx, cy, maxOuter, 0, Math.PI * 2);
            ctx.fill();
            ctx.restore?.();
          }

          // Harmonic Retina ocean-wave rings
          for (let ring = 3; ring >= 1; ring--) {
            const pulse = reducedMotion ? 0 : Math.sin(phase - ring * 0.85) * 3.2;
            const radius = Math.min(maxOuter, baseR + ring * 8.5 + amp * (7.5 * ring) + pulse);
            ctx.beginPath();
            for (let a = 0; a <= 48; a++) {
              const theta = (a / 48) * Math.PI * 2;
              const harmonic = reducedMotion ? 0 : Math.sin(theta * 3 + phase * 1.4 + ring) * (1.2 + amp * 2.2);
              const rr = Math.min(maxOuter, Math.max(10, radius + harmonic));
              const px = cx + Math.cos(theta) * rr;
              const py = cy + Math.sin(theta) * rr;
              if (a === 0) ctx.moveTo(px, py);
              else ctx.lineTo(px, py);
            }
            ctx.closePath?.();
            ctx.strokeStyle = color;
            ctx.globalAlpha = Math.max(0.1, 0.36 - ring * 0.08);
            ctx.lineWidth = ring === 1 ? 1.8 : 1.25;
            ctx.stroke();
          }

          // Outer translucent pearl core
          ctx.beginPath();
          ctx.arc(cx, cy, Math.min(maxOuter - 8, baseR + amp * 6), 0, Math.PI * 2);
          ctx.fillStyle = color;
          ctx.globalAlpha = 0.22 + amp * 0.22;
          ctx.fill();

          // Inner luminous core
          ctx.beginPath();
          ctx.arc(cx, cy, baseR * 0.78 + amp * 3.5, 0, Math.PI * 2);
          ctx.fillStyle = color;
          ctx.globalAlpha = 0.92;
          ctx.fill();

          // 5 fluid inner audio waveform bars
          ctx.globalAlpha = 0.96;
          ctx.strokeStyle = '#ffffff';
          ctx.lineWidth = 2.1;
          ctx.lineCap = 'round';
          for (let i = -2; i <= 2; i++) {
            const bx = cx + i * 5.8;
            const wave = reducedMotion ? 0.5 : (0.5 + 0.5 * Math.sin(phase * 1.85 + i * 1.05));
            const bh = 4.5 + amp * 17 * wave;
            ctx.beginPath();
            ctx.moveTo(bx, cy - bh / 2);
            ctx.lineTo(bx, cy + bh / 2);
            ctx.stroke();
          }
          ctx.globalAlpha = 1;

          if (!reducedMotion && typeof requestAnimationFrame === 'function') {
            rafId = requestAnimationFrame(draw);
          }
        };

        draw();
        return () => {
          observer?.disconnect?.();
          if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
            window.removeEventListener('resize', refreshPaletteAndDpr);
          }
          if (rafId !== null && typeof cancelAnimationFrame === 'function') {
            cancelAnimationFrame(rafId);
          }
        };
      }, [theme]);

      return h('canvas', {
        ref: canvasRef,
        style: { width: 'auto', height: 'clamp(54px, 13vh, 118px)', display: 'block' },
        'aria-hidden': 'true',
      });
    }

    function CallTranscript({ call, store, t }) {
      const listRef = useRef(null);
      const [nowMs, setNowMs] = useState(() => Date.now());
      const runningLanes = (call.deepLanes ?? []).filter(l => (l.status ?? l.state) === 'running');

      const lastItem = call.transcript[call.transcript.length - 1];
      const lastTextLen = String(lastItem?.text ?? '').length + String(lastItem?.interruptedTail ?? '').length;

      useEffect(() => {
        if (listRef.current) {
          listRef.current.scrollTop = listRef.current.scrollHeight;
        }
      }, [call.transcript.length, lastTextLen, runningLanes.length]);

      // Live 1s client ticker so Deep Research timer smoothly increments (1s, 2s, 3s...) without ever sticking at 0s!
      useEffect(() => {
        if (runningLanes.length === 0) return;
        setNowMs(Date.now());
        const id = setInterval(() => setNowMs(Date.now()), 1000);
        return () => clearInterval(id);
      }, [runningLanes.length]);

      const maxElapsed = runningLanes.reduce((acc, l) => {
        const fromBackend = Number(l.elapsedSec) || 0;
        const fromStart = l.startedAtMs ? Math.max(0, Math.floor((nowMs - Number(l.startedAtMs)) / 1000)) : 0;
        return Math.max(acc, fromBackend, fromStart);
      }, 0);
      const primaryLaneLabel = runningLanes[0]?.label || '';

      return h('div', { ref: listRef, className: 'dots-call-transcript' },
        call.transcript.length === 0 && runningLanes.length === 0
          ? h('div', { className: 'dots-empty', style: { margin: 'auto 0' } },
              h('div', { className: 'dots-hint' }, t('call.transcriptEmpty')),
              h('div', { className: 'dots-hint', style: { maxWidth: 270, textAlign: 'center' } },
                dotsText(t, 'Try “Save this in chat” or “End the call”.', 'Скажите «Сохрани это в чат» или «Заверши звонок».')))
          : null,

        ...call.transcript.map((item) => {
          if (item.role === 'user') {
            return h('div', { key: item.id, className: 'dots-bubble dots-bubble-user' },
              h('div', { className: item.isPartial ? 'dots-partial-text' : '' }, item.text));
          }
          if (item.role === 'amendment') {
            return h('div', { key: item.id, className: 'dots-bubble dots-bubble-amendment' },
              h('div', { className: 'dots-card-head' },
                h('span', { style: { fontWeight: 600, fontSize: 11.5, display: 'inline-flex', alignItems: 'center', gap: 5 } },
                  h(SmallIcon, { kind: 'sparkles', size: 12 }),
                  t('call.amendmentTitle')),
                item.queued
                  ? h('button', {
                      type: 'button',
                      className: 'dots-btn dots-btn-primary dots-btn-sm',
                      onClick: () => void store.sendCallControl('speak_amendment', { amendmentId: item.amendmentId }),
                    }, h(SmallIcon, { kind: 'volume', size: 12 }), t('call.speakAmendment'))
                  : null),
              item.text ? h('div', null, renderSafeInlineMarkdown(item.text)) : null,
              item.visualCard
                ? (typeof item.visualCard === 'string'
                    ? h(RichMarkdownWithVisuals, { text: item.visualCard })
                    : h(DshVisualRenderer, { spec: item.visualCard }))
                : null);
          }
          return h('div', { key: item.id, className: 'dots-bubble dots-bubble-bot' },
            h('div', null,
              h('span', null, item.text),
              item.interruptedTail
                ? h(Fragment, null,
                    ' ',
                    h('span', { className: 'dots-interrupted-tail' }, item.interruptedTail),
                    ' ',
                    h(Badge, { tone: 'warn' }, t('call.interruptedTag')))
                : null));
        }),

        runningLanes.length > 0
          ? h('div', { className: 'dots-deep-pill' },
              h('span', { className: 'dots-dot is-paused dots-pulse-dot' }),
              h('span', null, tpl(t('call.deepLanesPill'), { count: runningLanes.length, sec: Math.round(maxElapsed) })),
              primaryLaneLabel ? h('span', { className: 'dots-hint', style:{ overflowWrap:'anywhere' } }, `· ${primaryLaneLabel}`) : null,
              h('button', { type:'button', className:'dots-btn dots-btn-sm',
                onClick:async () => {
                  const receipt = await store.sendCallControl('cancel_work');
                  if (!receipt?.ok) store.showToast(dotsText(t, 'Cancellation failed', 'Не удалось остановить задачу'), 'error');
                } }, dotsText(t, 'Stop tasks', 'Остановить задачи')))
          : null,

        ...(call.queuedAmendments ?? []).filter((qa) => !call.transcript.some(
          item => item.role === 'amendment' && item.queued && item.amendmentId === qa.id,
        )).map(qa => h('div', { key: qa.id, className: 'dots-bubble dots-bubble-amendment' },
          h('div', { className: 'dots-card-head' },
            h('span', { style: { fontWeight: 600, fontSize: 11.5 } }, t('call.amendmentTitle')),
            h('button', {
              type: 'button',
              className: 'dots-btn dots-btn-primary dots-btn-sm',
              onClick: () => void store.sendCallControl('speak_amendment', { amendmentId: qa.id }),
            }, h(SmallIcon, { kind: 'volume', size: 12 }), t('call.speakAmendment'))),
          qa.text ? h('div', { className: 'dots-hint' }, qa.text) : null)),
      );
    }

    function CallVoicePicker({ t, call, engine, onSelect }) {
      const browser = engine?.id === 'browser-webspeech';
      const [installed, setInstalled] = useState([]);
      useEffect(() => {
        if (!browser) return;
        const speech = globalThis.speechSynthesis;
        const refresh = () => {
          try {
            const language = call.language || detectLocaleLang(t);
            const names = (speech?.getVoices?.() ?? [])
              .filter(v => v.localService && String(v.lang).toLowerCase().startsWith(language))
              .map(v => String(v.name ?? '').trim()).filter(name => name && name.length <= 120);
            setInstalled([...new Set(names)].sort());
          } catch { setInstalled([]); }
        };
        refresh();
        speech?.addEventListener?.('voiceschanged', refresh);
        return () => speech?.removeEventListener?.('voiceschanged', refresh);
      }, [browser, call.language, t]);
      const choices = browser ? ['system-default', ...installed] : (engine?.voices ?? []);
      if (!engine || choices.length < 2) return null;
      const value = choices.includes(call.actualVoice) ? call.actualVoice : (engine.defaultVoice ?? choices[0]);
      return h('label', { className: 'dots-field' },
        h('span', { className: 'dots-label' }, dotsText(t, 'Voice for this Dot', 'Голос этого бота')),
        h('select', {
          className: 'dots-select', value, disabled: !call.callId,
          onChange: event => onSelect(engine.id, event.target.value),
        }, ...choices.map(name => h('option', { key: name, value: name },
          name === 'system-default' ? dotsText(t, 'Automatic', 'Автоматически') : name))));
    }

    // Call summaries are references. A click sets an editable reply in this
    // Dot's composer, never an automatic task or an external message.
    function DotsVoiceFollowup({ store, t, message, onDraft }) {
      if (!message?.id || !message.botId || !message.text?.trim() || message.metadata?.localOnly ||
          message.metadata?.source === 'deepdive' || message.callMeta?.private) return null;
      const reply = text => {
        if (store.state.selectedBotId && store.state.selectedBotId !== message.botId) return;
        const quote = message.text.slice(0, 480).replace(/[\uD800-\uDBFF]$/u, '');
        store.setReplyTarget(message.botId, { messageId: message.id, quote, role: 'call_summary', isSelection: false });
        onDraft?.(text);
      };
      return h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 5, justifyContent: 'flex-end' } },
        h('button', { type:'button', className:'dots-btn dots-btn-sm', onClick: () => reply('') },
          dotsText(t, 'Reply to call', 'Ответить на итог')),
        onDraft ? h('button', { type:'button', className:'dots-btn dots-btn-sm',
          onClick: () => reply(dotsText(t,
            'Turn the call decisions into next steps. Separate open questions and flag missing owners or dates.',
            'Составь план по итогам звонка. Выдели открытые вопросы и отметь, где мы не договорились об ответственных или сроках.')) },
          dotsText(t, 'Draft next steps', 'Наметить шаги')) : null,
        onDraft && message.callMeta?.unfinished ? h('button', { type:'button', className:'dots-btn dots-btn-sm',
          onClick: () => reply(dotsText(t,
            'Revisit the unfinished request. Explain what is known, what remains unclear and how to verify it. Do not repeat actions or start tools.',
            'Вернёмся к незавершённому запросу. Что уже известно, что осталось неясным и как это проверить? Не повторяй действия и не запускай инструменты.')) },
          dotsText(t, 'Revisit request', 'Вернуться к вопросу')) : null);
    }

    function VoiceCallOverlay({ store, t }) {
      const snap = useStore(store);
      t = resolveDotsTranslator(store, t);
      const call = snap.call;

      const [elapsedSec, setElapsedSec] = useState(0);
      const [voiceMenuOpen, setVoiceMenuOpen] = useState(false);
      const [brainMenuOpen, setBrainMenuOpen] = useState(false);
      const [stackInfoOpen, setStackInfoOpen] = useState(false);
      const [fallbackText, setFallbackText] = useState('');
      const [longPauses, setLongPauses] = useState(false);
      const [hasFloor, setHasFloor] = useState(false);
      const [sharing, setSharing] = useState(false);
      const interruptRef = useRef(null);
      const voiceIdentity = useRef(null);
      const inputChoice = useRef();
      const [playbackMs, setPlaybackMs] = useState(null);
      const [soundIssue, setSoundIssue] = useState(false);
      const [awaitingStt, setAwaitingStt] = useState([]);
      const [mic, setMic] = useState({ inputs: [], selected: '', status: 'pending' });

      const playbackRef = useRef(null);
      const pipelineRef = useRef(null);
      const dockRef = useRef(null);
      const stackRef = useRef(null);
      const lastPlayedTurnIdRef = useRef(null);
      const partialInFlightRef = useRef(false);
      const abortedTurnIdsRef = useRef(new Set());
      const dropTurn = id => {
        if (!id) return;
        const stale = abortedTurnIdsRef.current;
        stale.add(id);
        if (stale.size > 64) stale.delete(stale.values().next().value);
      };
      const windowSpeech = useRef(null);
      const liveWindow = typeof useDiveLiveWindow === 'function' ? useDiveLiveWindow({
        store, call,
        stopAudio:() => {
          const id = windowSpeech.current;
          if (!id) return;
          windowSpeech.current = null;
          dropTurn(id);
          // A normal reply can be queued behind a still-audible window
          // answer. Stop the shared queue while any window audio remains.
          if (lastPlayedTurnIdRef.current === id || playbackRef.current?.hasWindowSpeech?.()) {
            playbackRef.current?.stopImmediate({ discardQueue:true });
            lastPlayedTurnIdRef.current = null;
          }
        },
      }) : null;
      const liveWindowRef = useRef(null);
      liveWindowRef.current = liveWindow;
      const changeChannelRef = useRef(null);
      const handleUiRequestRef = useRef(null);

      useEffect(() => {
        abortedTurnIdsRef.current.clear();
        lastPlayedTurnIdRef.current = null;
        setMic({ inputs: [], selected: '', status: 'pending' });
        setFallbackText('');
        setHasFloor(false);
        setSharing(false);
        setAwaitingStt([]);
        voiceIdentity.current = null;
        inputChoice.current = undefined;
        setPlaybackMs(null);
        setSoundIssue(false);
        setVoiceMenuOpen(false);
        setBrainMenuOpen(false);
        setStackInfoOpen(false);
      }, [call.callId]);

      useDismissibleLayer(voiceMenuOpen || brainMenuOpen, dockRef, () => {
        setVoiceMenuOpen(false);
        setBrainMenuOpen(false);
      });
      useDismissibleLayer(stackInfoOpen, stackRef, () => setStackInfoOpen(false));

      // Call duration timer
      useEffect(() => {
        if (!call.active || !call.startedAtMs) {
          setElapsedSec(0);
          return;
        }
        const tick = () => setElapsedSec(Math.max(0, Math.floor((Date.now() - call.startedAtMs) / 1000)));
        tick();
        const id = setInterval(tick, 1000);
        return () => clearInterval(id);
      }, [call.active, call.startedAtMs]);

      // Audio pipeline + playback engine lifecycle tied to call.active
      useEffect(() => {
        if (!call.active || !call.callId || call.voiceInChat) return;

        let disposed = false;
        const isCurrent = () => !disposed && store.state.call.active && !store.state.call.voiceInChat && call.callId === store.state.call.callId;
        partialInFlightRef.current = false;
        lastPlayedTurnIdRef.current = null;
        abortedTurnIdsRef.current.clear();
        let playbackSeq, recognizing;
        const playback = new CallPlaybackEngine({
          onPlaybackIssue: (receipt, { browserVoice } = {}) => {
            if (!isCurrent()) return;
            // Web Speech has a separate local-voice retry control.
            if (!browserVoice) setSoundIssue(true);
            if (store.state.call.state === 'speaking') {
              store.applyFrame({ type:'call.state', payload:{ callId:call.callId, state:'listening' } });
            }
            void store.sendCallControl('playback_ended', { ...receipt, failed:true });
          },
          onVoiceOutput: receipt => {
            if (!isCurrent()) return;
            setPlaybackMs(receipt.startedMs ?? null);
            if (receipt.startedMs != null) setSoundIssue(false);
            void store.sendCallControl('voice_output', receipt);
          },
          onVoiceResult: result => {
            if (!isCurrent()) return;
            if (result.ok && result.voice) {
              store.setState(prev => ({ ...prev, call: { ...prev.call, actualVoice:result.voice,
                mappedVoice:result.mapped, voiceLocked:true, ttsUnavailable:false } }));
            } else if (!result.ok) {
              store.applyFrame({id:0,type:'call.tts.unavailable',payload:{callId:call.callId}});
            }
            void store.sendCallControl('browser_voice_result', result);
          },
          onSpeakingChange: (speaking, endedTurnId, meta) => {
            if (!isCurrent()) return;
            pipelineRef.current?.setBotSpeaking(speaking, meta);
            if (!speaking && !disposed && store.state.call.active) {
              if (store.state.call.state === 'speaking') {
                store.applyFrame({ id: 0, type: 'call.state', payload: { callId: call.callId, state: 'listening' } });
              }
              const tid = endedTurnId || lastPlayedTurnIdRef.current;
              if (tid && !meta?.interrupted) {
                void store.sendCallControl('playback_ended', { turnId: tid, playbackSeq });
              }
            }
          },
        });
        // A round trip through chat recreates Web Audio, but must not pick a
        // new system voice when the OS changes its enumeration order.
        playback.restoreSpeechIdentity?.(voiceIdentity.current, call.resumeVoiceEpoch);
        playbackRef.current = playback;

        let errorToastId = null;
        let lastLevels = 0;
        let lastMic = 0;
        let lastBot = 0;
        const showAudioError = () => {
          if (!isCurrent()) return;
          store.showToast(dotsText(store.t || t,
            'Could not process your speech. Try again or type a message.',
            'Не удалось обработать речь. Повторите или напишите сообщение.'), 'error');
          errorToastId = store.state.toast?.id;
        };
        // A clause can arrive after the previous playback queue drained. Keep
        // the heard offset for that gap, never borrow one from another turn.
        const interrupt = incomingId => {
          if (!isCurrent()) return;
          const pos = playback.stopImmediate();
          const turnId = incomingId || pos.turnId || lastPlayedTurnIdRef.current;
          if (!turnId || abortedTurnIdsRef.current.has(turnId)) return;
          dropTurn(turnId);
          void store.sendCallControl('barge_in', {
            turnId,
            spokenCharOffset: pos.turnId === turnId ? pos.spokenCharOffset : 0,
            ...(pos.turnId === turnId ? { spokenText: pos.spokenText, unspokenTail: pos.unspokenTail } : {}),
          });
        };
        interruptRef.current = interrupt;
        let speechSeq = call.lastSpeechSeq || 0;
        const pipeline = new CallAudioPipeline({
          playbackEngine: playback,
          deviceId: inputChoice.current,
          onMicrophoneChange: next => {
            if (isCurrent()) setMic(next);
          },
          onMicLevel: (lvl) => {
            if (!isCurrent()) return;
            // Keep VAD at full resolution without rerendering every Dots view at 31 Hz.
            const now = Date.now();
            if (now - lastLevels < 80 && (lvl || !lastMic)) return;
            const bot = playback.getLevel();
            if (lvl === lastMic && bot === lastBot) return;
            lastMic = lvl;
            lastBot = bot;
            lastLevels = now;
            store.setCallLevels(lvl, bot);
          },
          onBargeIn: () => interrupt(),
          onSpeechChange: active => {
            if (!isCurrent()) return;
            setHasFloor(active);
            if (active && playback._waitingForVoices.length) interrupt();
            if (!store.state.call.onHold) {
              void store.sendCallControl?.('speech_activity', { active, seq: ++speechSeq });
            }
          },
          onSegment: (seg) => {
            if (!isCurrent()) return;
            const live = store.state.call;
            if (live.muted || (live.onHold && !live.pttActive)) return;
            const pushToTalk = Boolean(live.onHold && live.pttActive);
            if (seg.isPartial) {
              if (partialInFlightRef.current) return;
              partialInFlightRef.current = true;
              void store.sendCallAudioChunk({
                turnId: seg.turnId,
                seq: seg.seq,
                isPartial: true,
                pushToTalk,
                audioBase64: seg.audioBase64,
              }).then(result => {
                if (isCurrent() && result?.text) pipeline.segmenter.acceptPartial(seg.turnId, seg.seq, result.text);
              }).catch(() => {}).finally(() => {
                if (isCurrent()) partialInFlightRef.current = false;
              });
              return;
            }
            setPlaybackMs(null);
            if (!pushToTalk) playback.noteEndpoint?.(seg.turnId, seg.endpointAt, seg.endpointMs);
            recognizing = seg.turnId;
            setAwaitingStt(ids => [...ids, seg.turnId]);
            void store.sendCallAudioChunk({
              turnId: seg.turnId,
              seq: seg.seq,
              isPartial: false,
              pushToTalk,
              audioBase64: seg.audioBase64,
            }).then(result => {
              if (result?.ok === false || result?.error) showAudioError();
              if (isCurrent()) handleUiRequestRef.current?.(result);
              if (isCurrent() && (result?.filtered || result?.text === '' || result?.ignored)) {
                // Remove only this turn's stale partial, never a later final.
                store.setState(prev => ({ ...prev, call: { ...prev.call,
                  transcript: prev.call.transcript.filter(item => !(item.isPartial && item.turnId === seg.turnId)),
                  state: prev.call.state === 'prewarming' ? 'listening' : prev.call.state,
                } }));
              }
            }).catch(showAudioError).finally(() => {
              if (recognizing === seg.turnId) recognizing = null;
              if (isCurrent()) setAwaitingStt(ids => ids.filter(id => id !== seg.turnId));
            });
          },
        });
        pipeline.segmenter.turnCounter = call.lastVoiceTurn || 0;
        pipeline.segmenter.longPauses = longPauses;
        pipeline.segmenter.manualEndpoint = Boolean(call.onHold);
        pipelineRef.current = pipeline;

        const offTts = store.onTtsChunk((chunk, markPlaying) => {
          if (!isCurrent()) return;
          if (chunk?.visual && !liveWindowRef.current?.acceptsSpeech()) return;
          if (playback.acceptsPacket?.(chunk) === false) return;
          // Drop stale in-flight TTS chunks belonging to a turn already interrupted via barge-in!
          if (chunk?.turnId && abortedTurnIdsRef.current.has(chunk.turnId)) return;
          // Space enables only the input. The server stops synthesis on hold.
          if (store.state.call.onHold) {
            dropTurn(chunk?.turnId);
            return;
          }
          if ((chunk?.voiceEpoch ?? 0) < (store.state.call.resumeVoiceEpoch ?? 0)) return;
          if (recognizing === chunk?.turnId || (recognizing && store.state.call.transcript?.some(
            row => row.turnId === recognizing && row.role === 'user' && !row.isPartial,
          ))) recognizing = null;
          if (pipeline.hasFloor || recognizing) {
            interrupt(chunk?.turnId);
            return;
          }
          markPlaying?.();
          if (!store.state.call.voiceLocked && chunk?.engineId !== 'browser-webspeech') {
            store.setState(prev => ({ ...prev, call: { ...prev.call, voiceLocked: true } }));
          }
          playbackSeq = chunk?.playbackSeq;
          if (chunk?.visual) windowSpeech.current = chunk.turnId;
          if (chunk?.turnId) lastPlayedTurnIdRef.current = chunk.turnId;
          playback.enqueueChunk({ ...chunk, engineId: chunk?.engineId || store.state.call.ttsEngineId });
        });
        const offCard = store.onDeepCard(card => {
          if (!isCurrent()) return;
          if (!store.state.call.onHold && !pipeline.hasFloor && card?.action === 'speak_now') playback.playAmendmentChime();
        });

        pipeline.setMuted(call.muted);
        pipeline.setHold(call.onHold && !call.pttActive);
        void pipeline.start().catch(() => {});

        // A page can freeze before React runs passive effect cleanup. Let
        // the owner close the graph and any pending capture synchronously.
        const release = (id = call.callId) => {
          if (disposed || id !== call.callId) return;
          disposed = true;
          if (store.releaseCallAudio === release) store.releaseCallAudio = null;
          partialInFlightRef.current = false;
          abortedTurnIdsRef.current.clear();
          offTts();
          offCard();
          interruptRef.current = null;
          playbackRef.current = null;
          pipelineRef.current = null;
          if (store.state.call.callId === call.callId && store.state.call.voiceInChat) {
            voiceIdentity.current = playback.speechIdentity?.() ?? null;
            // A private browser may not persist the live microphone choice.
            inputChoice.current = pipeline.deviceId;
            store.setState(prev => ({ ...prev, call: { ...prev.call, lastVoiceTurn: pipeline.segmenter.turnCounter,
              lastSpeechSeq: speechSeq } }));
          }
          void pipeline.dispose();
          playback.dispose();
          if (errorToastId && store.state.toast?.id === errorToastId) store.dismissToast();
        };
        store.releaseCallAudio = release;
        return release;
      }, [call.active, call.callId, call.voiceInChat]);

      // Sync mute & hold state to audio pipeline (and stop playback immediately on Hold!)
      useEffect(() => {
        if (pipelineRef.current) {
          pipelineRef.current.segmenter.manualEndpoint = Boolean(call.onHold);
          pipelineRef.current.segmenter.longPauses = longPauses;
        }
        const holdEffective = Boolean(call.onHold && !call.pttActive);
        if (holdEffective) {
          // Apply a new hold before lifting mute, even in a single render.
          pipelineRef.current?.setHold(true);
          dropTurn(lastPlayedTurnIdRef.current);
          playbackRef.current?.stopImmediate();
        }
        pipelineRef.current?.setMuted(call.muted);
        if (!holdEffective) pipelineRef.current?.setHold(false);
      }, [call.callId, call.muted, call.onHold, call.pttActive, longPauses]);

      // Only a confirmed hold may open input while Space is down.
      const holdReady = !call.holdControl || call.holdControl.phase === 'confirmed';
      // Release PTT even when focus moves to an input or leaves the window.
      useEffect(() => {
        if (!call.active || !call.callId || call.voiceInChat || !call.onHold || !holdReady || call.muted || call.minimized || typeof window === 'undefined') return;
        const press = e => {
          const live = store.state.call;
          const tag = e.target?.tagName?.toLowerCase();
          if (e.code !== 'Space' || e.repeat || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey
            || ['input', 'textarea', 'select', 'button'].includes(tag) || e.target?.isContentEditable
            || live.callId !== call.callId || !live.active || live.minimized || live.voiceInChat || live.changingChannel
            || !live.onHold || (live.holdControl && live.holdControl.phase !== 'confirmed') || live.muted || live.pttActive) return;
          e.preventDefault();
          store.setState(prev => ({ ...prev, call: { ...prev.call, pttActive: true, state: 'listening' } }));
          pipelineRef.current?.setHold(false);
        };
        const release = e => {
          const live = store.state.call;
          if (live.callId !== call.callId || !live.pttActive || (e?.type === 'keyup' && e.code !== 'Space')) return;
          if (e?.type === 'keyup') e.preventDefault();
          // Only a deliberate Space release submits buffered speech. Blur and
          // minimization discard unfinished audio and turn off capture.
          pipelineRef.current?.setHold(live.onHold, { flush: e?.type === 'keyup' && !live.muted });
          store.setState(prev => ({ ...prev, call: { ...prev.call, pttActive: false,
            state: live.muted ? 'muted' : live.onHold ? 'hold' : 'listening' } }));
        };
        window.addEventListener('keydown', press);
        window.addEventListener('keyup', release);
        window.addEventListener('blur', release);
        return () => {
          window.removeEventListener('keydown', press);
          window.removeEventListener('keyup', release);
          window.removeEventListener('blur', release);
          release();
        };
      }, [call.active, call.callId, call.minimized, call.onHold, holdReady, call.muted, call.voiceInChat]);

      if (!call.active) return null;

      const { theme } = applyDotsAppearanceStyle({ ...snap.settings, ...(snap.previewAppearance ?? {}) });
      const inputOff = ['missing', 'denied', 'unavailable', 'interrupted'].includes(mic.status);
      const stateLabel = call.muted || !holdReady ? t('call.state.muted')
        : call.onHold && !call.pttActive ? t('call.state.hold')
        : hasFloor && !inputOff ? dotsText(t, 'Listening to you', 'Слушаю вас') : inputOff && call.state === 'listening'
        ? dotsText(t, 'Text only', 'Только текст')
        : t(`call.state.${call.state || 'listening'}`);
      const timerStr = formatDurationSec(elapsedSec);

      const transcribing = awaitingStt.some(id => !call.transcript?.some(row =>
        row.turnId === id && row.role === 'user' && !row.isPartial));
      const windowStatus = liveWindow?.view ? h(DotsDiveLiveStatus, { live:liveWindow, t,
        compact:!!(call.minimized || call.voiceInChat) }) : null;
      const pauseCapture = (action, extra) => {
        if (store.state.call.callId !== call.callId) return;
        if (action === 'mute') pipelineRef.current?.setMuted(true);
        if (action === 'hold') pipelineRef.current?.setHold(true);
        void liveWindow?.stop('paused');
        setSharing(false);
        if (action === 'hangup') return store.endCall();
        return store.sendCallControl(action, extra);
      };
      const muteTitle = call.muteControl?.phase === 'pending' && !call.muteControl.target
        ? dotsText(t, 'Keep microphone off', 'Оставить микрофон выключенным')
        : call.muted ? t('call.unmute') : t('call.mute');
      const exitPtt = call.muted ? dotsText(t, 'Exit PTT', 'Выйти из PTT')
        : dotsText(t, 'Exit PTT and listen continuously', 'Выйти из PTT и включить постоянный микрофон');
      const holdTitle = call.holdControl?.phase === 'pending' && !call.holdControl.target
        ? dotsText(t, 'Keep PTT on', 'Оставить PTT включённым') : call.onHold ? exitPtt : t('call.hold');
      const inputStatus = ['mute','hold'].map(action => {
        const request = call[action + 'Control'];
        if (!request || request.phase === 'confirmed') return null;
        const mute = action === 'mute';
        const label = mute ? t(request.target ? 'call.mute' : 'call.unmute')
          : request.target ? dotsText(t, 'Enable PTT', 'Включить PTT') : exitPtt;
        return h('div', { key:action, role:'status', className:'dots-hint', style:{ paddingInline:12 } },
          request.phase === 'pending'
            ? dotsText(t, 'Waiting for confirmation', 'Жду подтверждения') + ' · ' + label
            : h(Fragment, null,
                dotsText(t, 'No confirmation. Microphone off.', 'Нет подтверждения. Микрофон выключен.'), ' ',
                h('button', { type:'button', className:'dots-btn dots-btn-sm',
                  onClick:() => void pauseCapture(action, { [mute ? 'muted' : 'held']:request.target }) },
                  dotsText(t, 'Retry', 'Повторить') + ' · ' + label)));
      });
      const changeChannel = async toChat => {
        if (!call.callId || store.state.call.callId !== call.callId || store.state.call.changingChannel) return;
        if (toChat) void liveWindow?.stop('paused');
        // Close capture synchronously, including a pending permission request.
        // A failed handoff must never reopen the microphone by itself.
        store.setState(prev => ({ ...prev, call: { ...prev.call, voiceInChat: true,
          minimized: true, changingChannel: true, pttActive: false } }));
        setHasFloor(false);
        setSharing(false);
        setSoundIssue(false);
        // A spoken handoff parks the call before the segment finally handler.
        // Never keep a pending STT flag across an audio epoch (including
        // when delivery of the final transcript event was interrupted).
        setAwaitingStt([]);
        setPlaybackMs(null);
        if (toChat) {
          void pipelineRef.current?.dispose();
          playbackRef.current?.stopImmediate();
        }
        const res = await store.sendCallControl(toChat ? 'chat_handoff' : 'resume_voice');
        if (store.state.call.callId !== call.callId) return;
        const failed = !res?.ok || (toChat && !res.delivered);
        const parked = toChat || failed;
        store.setState(prev => ({ ...prev, call: { ...prev.call, voiceInChat: parked,
          minimized: parked, changingChannel: false, handoffFailed: failed && toChat,
          state: prev.call.state === 'speaking' ? 'listening' : prev.call.state,
          resumeVoiceEpoch: res?.voiceEpoch ?? prev.call.resumeVoiceEpoch } }));
        if (failed) store.showToast(dotsText(t,
          'Could not switch. The microphone stays off. Try again.',
          'Не удалось переключиться. Микрофон выключен. Попробуйте ещё раз.'), 'error');
        if (toChat && !failed) {
          store.selectBot(call.botId);
          if (res.restricted) store.showToast(dotsText(t, 'Microphone off. Private conversation kept out of chat.',
            'Микрофон выключен. Частные реплики остались за пределами чата.'));
        }
      };

      const handleUiRequest = result => {
        if (result?.failed && result.turnId) {
          // A provider can terminate after audio has already reached the client.
          // Cancel only that turn, without reporting a user interruption.
          if (lastPlayedTurnIdRef.current === result.turnId) playbackRef.current?.stopImmediate();
          dropTurn(result.turnId);
          return;
        }
        if (result?.uiRequest === 'chat_handoff') void changeChannelRef.current?.(true);
        if (result?.uiRequest === 'review_window') {
          if (typeof DotsDiveShare !== 'function') {
            store.showToast(dotsText(t, 'Window sharing is unavailable.', 'Не удалось открыть выбор окна.'), 'error');
            return;
          }
          store.setCallMinimized(false);
          if (!liveWindowRef.current?.busy()) setSharing('once');
        }
      };
      changeChannelRef.current = changeChannel;
      handleUiRequestRef.current = handleUiRequest;
      if (call.voiceInChat) {
        return h('div', { className:'dots-overlay dots-call-pill', 'data-dots-theme':theme, role:'region',
          'aria-label':dotsText(t, 'Call in chat', 'Звонок в чате'), style:{ flexWrap:'wrap', maxWidth:'calc(100vw - 24px)' } },
          windowStatus,
          h('span', { className:'dots-hint', role:'status' }, call.botName, ' · ',
            dotsText(t, 'Mic off', 'Микрофон выкл.')),
          call.handoffFailed ? h('button', { type:'button', className:'dots-btn dots-btn-sm',
            disabled:call.changingChannel, onClick:() => void changeChannel(true) },
            dotsText(t, 'Retry chat', 'В чат ещё раз')) : null,
          h('button', { type:'button', className:'dots-btn dots-btn-sm dots-btn-primary',
            disabled:call.changingChannel, onClick:() => void changeChannel(false) },
            dotsText(t, 'Resume call', 'Вернуться в звонок')),
          h('button', { type:'button', className:'dots-icon-btn dots-icon-btn-xs is-danger',
            title:t('call.hangup'), 'aria-label':t('call.hangup'), onClick:() => void pauseCapture('hangup') },
            h(SmallIcon, { kind:'phone-off', size:13 })));
      }

      // Minimized Floating Call Pill
      if (call.minimized) {
        return h('div', { className: 'dots-overlay dots-call-pill', 'data-dots-theme': theme, role: 'region', 'aria-label': t('call.title'),
          style:{ flexWrap:'wrap', maxWidth:'calc(100vw - 32px)' } },
          windowStatus,
          ...inputStatus,
          h('button', {
            type: 'button',
            className: 'dots-call-pill-main',
            onClick: () => store.setCallMinimized(false),
            title: t('call.expand'),
          },
            h('span', { className: 'dots-dot is-active dots-pulse-dot' }),
            h('span', { style: { fontWeight: 600 } }, `📞 ${call.botName}`),
            h('span', { className: 'dots-hint' }, `· ${timerStr} · ${stateLabel}`)),
          h('button', {
            type: 'button',
            className: 'dots-icon-btn dots-icon-btn-xs',
            title:muteTitle, 'aria-label':muteTitle, disabled:!call.callId,
            onClick: () => void pauseCapture('mute'),
          }, h(SmallIcon, { kind: call.muted ? 'mic-off' : 'mic', size: 13 })),
          h('button', {
            type: 'button',
            className: 'dots-icon-btn dots-icon-btn-xs is-danger',
            title: t('call.hangup'),
            onClick: () => void pauseCapture('hangup'),
          }, h(SmallIcon, { kind: 'phone-off', size: 13 })));
      }

      const engines = (call.engines?.length ? call.engines : DEFAULT_TTS_ENGINES).map(e => ({
        ...e,
        displayName: e.id === 'browser-webspeech'
          ? dotsText(t, 'System speech', 'Системная озвучка')
          : (e.label || e.name || e.id),
        groupKey: e.location || e.group || 'cloud',
        onDevice: ['local', 'browser'].includes(e.location || e.group),
      }));
      const cloudEngines = engines.filter(e => e.groupKey === 'cloud');
      const localEngines = engines.filter(e => e.groupKey === 'local');
      const browserEngines = engines.filter(e => e.groupKey === 'browser');
      const selectVoice = async (engineId, voice) => {
        const result = await store.sendCallControl('switch_voice', { engineId, ...(voice ? { voice } : {}) });
        if (!result?.ok || call.callId !== store.state.call.callId) return;
        // Changes are scoped to this Dot. Fleet defaults live in Settings.
        store.setState(prev => ({ ...prev, call:{ ...prev.call, actualVoice:result.tts?.voice || voice,
          voiceLocked:false, mappedVoice:false } }));
        setVoiceMenuOpen(false);
      };

      const interruptReply = () => {
        const player = playbackRef.current;
        if (player?.isSpeaking || player?._waitingForVoices?.length) interruptRef.current?.();
      };
      const sendTyped = async () => {
        if (!fallbackText.trim() || !call.callId || call.onHold) return;
        interruptReply();
        const msg = fallbackText;
        setFallbackText('');
        const result = await store.sendCallText(msg);
        if (call.callId === store.state.call.callId) handleUiRequest(result);
        if ((!result || result.ignored) && call.callId === store.state.call.callId) {
          setFallbackText(current => current || msg);
        }
      };
      const shareCallId = call.callId;
      const onShare = async (text, { shareId } = {}) => {
        const failed = dotsText(t, 'Could not use that excerpt. Try again.', 'Не удалось использовать фрагмент. Попробуйте ещё раз.');
        const live = store.state.call;
        if (liveWindow?.busy() || !shareId || !live.active || live.callId !== shareCallId || live.voiceInChat || live.onHold) throw new Error(failed);
        interruptReply();
        const res = await store.sendCallControl('share_context', { text, shareId });
        if (!res?.ok || store.state.call.callId !== shareCallId) throw new Error(failed);
        setSharing(false);
        return true;
      };

      // Full Call Drawer
      const activeBotObj = snap.bots.find(b => b.id === call.botId) ?? { id: call.botId || PRIME_BOT_ID, name: call.botName };
      const ttsActiveMeta = engines.find(e => e.id === (call.ttsActualEngineId || call.ttsEngineId));
      const ttsShortLabel = ttsActiveMeta?.displayName || call.ttsActualEngineId || call.ttsEngineId;
      const sttLabel = call.sttModelId || t('call.autoModel');

      return h('aside', { className: 'dots-overlay dots-call-drawer', 'data-dots-theme': theme, role: 'dialog', 'aria-label': t('call.title') },
        // Call Header (clean + compact truthful (i) Stack pill!)
        h('div', { className: 'dots-call-head' },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 9, minWidth: 0 } },
            h(BotMascotAvatar, { bot: activeBotObj, size: 36 }),
            h('div', { style: { minWidth: 0 } },
              h('div', { style: { fontWeight: 600, fontSize: 13.5, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } }, call.botName),
              h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
                h('span', { className: 'dots-hint', style: { fontVariantNumeric: 'tabular-nums' } }, timerStr),
                h(Badge, { tone: call.state === 'speaking' ? 'success' : (call.state === 'deep_running' ? 'warn' : 'accent') }, stateLabel)))),
          h('div', { style: { display: 'inline-flex', alignItems: 'center', gap: 4 } },
            h('div', { ref: stackRef, className: 'dots-popover-anchor' },
              h('button', {
                type: 'button',
                className: 'dots-stack-pill',
                title: `${t('call.stackTitle')} (STT: ${sttLabel})`,
                'aria-label': t('call.stackTitle'),
                'aria-expanded': stackInfoOpen,
                onClick: () => { setStackInfoOpen(v => !v); setVoiceMenuOpen(false); setBrainMenuOpen(false); },
              },
                h(SmallIcon, { kind: 'info', size: 12 }),
                h('span', null, t('call.stackPill')),
                call.ttsFallbackFrom ? h('span', { className: 'dots-stack-dot', 'aria-hidden': 'true' }) : null),
              stackInfoOpen
                ? h('div', { className: 'dots-popover dots-stack-pop', role: 'dialog', 'aria-label': t('call.stackTitle') },
                    h('div', { className: 'dots-card-title', style: { fontSize: 12.5 } }, t('call.stackTitle')),
                    h('div', { className: 'dots-stack-kv' },
                      h('span', { className: 'dots-hint' }, t('call.stackStt')),
                      h('code', { className: 'dots-inline-code' }, sttLabel),
                      h('span', { className: 'dots-hint' }, t('call.stackTts')),
                      h('span', { style: { fontSize: 11.5, fontWeight: 500, overflowWrap: 'anywhere' } },
                        [ttsShortLabel, call.actualVoice !== 'system-default' && call.actualVoice].filter(Boolean).join(' · ')),
                      call.ttsFallbackFrom
                        ? h(Fragment, null,
                            h('span', { className: 'dots-hint' }, t('call.stackFallback')),
                            h(Badge, { tone: 'warn' }, call.ttsFallbackFrom))
                        : null,
                      h('span', { className: 'dots-hint' }, t('call.stackFast')),
                      h('span', { style: { fontSize: 11.5 } }, String(call.fastBrain || '').split('/').pop() || '—'),
                      h('span', { className: 'dots-hint' }, t('call.stackDeep')),
                      h('span', { style: { fontSize: 11.5 } }, String(call.deepBrain || '').split('/').pop() || '—'),
                      playbackMs != null
                        ? h(Fragment, null,
                            h('span', { className:'dots-hint' }, dotsText(t, 'Speech to player', 'От речи до плеера')),
                            h('span', { style: { fontSize:11.5, fontWeight:600 } },
                              '≈ ' + Math.max(10, Math.round(playbackMs / 10) * 10) + dotsText(t,' ms',' мс')))
                        : null,
                      typeof call.ttfaMs === 'number'
                        ? h(Fragment, null,
                            h('span', { className: 'dots-hint' }, dotsText(t,'Server to first packet', 'На сервере до 1-й порции')),
                            h('span', { style: { fontSize: 11.5, fontWeight: 600 } }, `${Math.round(call.ttfaMs)}ms`))
                        : null))
                : null),
            h('button', {
              type: 'button',
              className: 'dots-bare-icon',
              title: t('call.minimize'),
              'aria-label': t('call.minimize'),
              onClick: () => store.setCallMinimized(true),
            }, h(SmallIcon, { kind: 'minimize', size: 15 })))),

        ...inputStatus,
        soundIssue ? h('div', { role:'status', className:'dots-hint', style:{paddingInline:16} },
          dotsText(t, 'Audio stopped. Follow the text below.', 'Звук прервался. Ответ можно прочитать ниже.'), ' ',
          h('button', { type:'button', className:'dots-btn dots-btn-sm', onClick:async () => {
            const playback = playbackRef.current;
            let ctx = playback?.audioContext;
            try {
              if (!ctx || ctx.state === 'closed') ctx = playback?.ensureContext({ reopen:true });
              if (ctx && ctx.state !== 'running') await ctx.resume();
            } catch {}
            if (playbackRef.current !== playback || store.state.call.callId !== call.callId) return;
            if (ctx?.state === 'running') setSoundIssue(false);
            else store.showToast(dotsText(t,
              'Switch to chat and resume the call to reopen audio.',
              'Перейдите в чат и вернитесь в звонок, чтобы заново подключить звук.'), 'error');
          } }, dotsText(t, 'Enable sound', 'Включить звук'))) :
        call.ttsUnavailable ? h('div', { role:'status', className:'dots-hint', style:{paddingInline:16} },
          t('call.textOnly'), ' ', h('button', { type:'button', className:'dots-btn dots-btn-sm',
            onClick:()=>void store.sendCallControl('retry_local_voice') }, t('call.retryLocal'))) :
          (call.ttsFallbackFrom || call.mappedVoice) ? h('div', {role:'status',className:'dots-hint',style:{paddingInline:16}},
            t('call.voiceFallback'), ' · ', call.actualVoice || call.ttsActualEngineId) : null,
        h('div', { style: { display:'flex', alignItems:'center', flexWrap:'wrap', gap:6, padding:'8px 12px' } },
          h('button', { type:'button', className:'dots-btn dots-btn-sm',
            disabled:!call.callId || hasFloor || transcribing, onClick:() => void changeChannel(true),
            title:dotsText(t, 'Send recent turns to this chat and turn the microphone off',
              'Перенести последние реплики в чат и выключить микрофон') },
            transcribing ? dotsText(t, 'Transcribing…', 'Распознаю…') : dotsText(t, 'To chat', 'В чат')),
          typeof DotsDiveShare === 'function' && !liveWindow?.active ? h('button', { type:'button', className:'dots-btn dots-btn-sm',
            disabled:!call.callId || call.onHold, 'aria-expanded':!!sharing && sharing !== 'review',
            onClick:() => { liveWindow?.dismiss(); setSharing(v => v && v !== 'review' ? false : 'once'); } },
            dotsText(t, 'Window', 'Окно')) : null,
          typeof DotsCallReview === 'function' && !liveWindow?.active ? h('button', { type:'button',
            className:'dots-btn dots-btn-sm', 'aria-expanded':sharing === 'review', disabled:!call.callId || call.onHold,
            onClick:() => setSharing(v => v === 'review' ? false : 'review') },
            dotsText(t, 'Highlights', 'В итоги')) : null,
          h('button', { type:'button', className:'dots-btn dots-btn-sm', disabled:call.onHold,
            'aria-pressed':longPauses, onClick:() => setLongPauses(v => !v),
            title:dotsText(t, 'Wait 1.5 seconds before answering', 'Ждать 1,5 секунды тишины перед ответом') },
            longPauses ? dotsText(t, 'Pause 1.5 s', 'Пауза 1,5 с') : dotsText(t, 'Auto pause', 'Пауза авто')),
          hasFloor && !call.onHold ? h('button', { type:'button', className:'dots-btn dots-btn-sm dots-btn-primary',
            onClick:() => pipelineRef.current?.flushSegment() }, dotsText(t, 'Send now', 'Договорил')) : null,
          !hasFloor && call.state === 'speaking' ? h('button', { type:'button', className:'dots-btn dots-btn-sm',
            onClick:() => interruptRef.current?.(playbackRef.current?.isSpeaking ? undefined :
              call.transcript.findLast(row => row.role === 'bot')?.turnId) },
            dotsText(t, 'Interrupt', 'Перебить')) : null),
        windowStatus,
        h('div', { className: 'dots-call-orb-wrap' + (sharing && !liveWindow?.active ? ' is-compact' : '') },
          h(VoiceOrb, { state: call.state, store, theme, micLevel: call.micLevel, botLevel: call.botLevel }),
          h('div', { className:'dots-hint', style:{ textAlign:'center', overflowWrap:'anywhere' } },
            dotsText(t, 'AI-generated voice', 'Голос синтезирован ИИ'),
            call.voiceLocked && !call.ttsUnavailable ? ' · ' + dotsText(t, 'Voice locked', 'Голос закреплён') : '',
            call.actualVoice && call.actualVoice !== 'system-default' ? ' · ' + call.actualVoice : ''),
          h(CallMicrophoneControl, {
            t, mic,
            onSelect: id => void pipelineRef.current?.selectMicrophone(id).catch(() => {}),
            onRetry: () => void pipelineRef.current?.retryInput().catch(() => {}),
          }),
          call.onHold && holdReady && !call.muted ? h('div', { className: 'dots-hint' }, t('call.pttHint')) : null),
        sharing === 'review' && typeof DotsCallReview === 'function' && !liveWindow?.active
          ? (!call.onHold && h(DotsCallReview, { key:call.callId, call, store, t }))
        : sharing && !liveWindow?.active && typeof DotsDiveShare === 'function'
          ? h('div', { style:{ overflowY:'auto', maxHeight:'44%', padding:'0 12px 8px', flexShrink:0 } },
              liveWindow && h('div', { role:'group', 'aria-label':dotsText(t, 'Sharing duration', 'Срок показа'),
                style:{ display:'flex', gap:6, marginBottom:8 } },
                ...['once', 'live'].map(tab => h('button', { key:tab, type:'button', 'aria-pressed':sharing === tab,
                  className:'dots-btn dots-btn-sm' + (sharing === tab ? ' dots-btn-primary' : ''),
                  onClick:() => setSharing(tab) },
                  tab === 'once' ? dotsText(t, 'Review one excerpt', 'Разовый фрагмент')
                    : dotsText(t, 'Until paused', 'До паузы')))),
              sharing === 'live' && liveWindow
                ? call.muted || call.onHold ? h('div', { className:'dots-hint' },
                    dotsText(t, 'Resume and unmute to share a window.', 'Возобновите звонок и включите микрофон для показа.'))
                  : h(DotsDiveLiveSetup, { key: call.callId,
                      store, call, bot:activeBotObj, t, voiceLabel:ttsShortLabel || dotsText(t, 'call speech provider', 'сервис озвучки звонка'),
                      busy:hasFloor || transcribing, onStart:body => {
                        setSharing(false);
                        setVoiceMenuOpen(false);
                        setBrainMenuOpen(false);
                        void liveWindow.start(body);
                      } })
                : h(DotsDiveShare, { store, snap, t, botId:call.botId, destination:'voice', onShare }))
          : null,

        // Dual-Track Live Transcript
        h(CallTranscript, { call, store, t }),

        // Text fallback input inside call drawer
        h('div', { className: 'dots-call-text-bar' },
          h('input', {
            type: 'text',
            className: 'dots-input',
            placeholder: call.onHold ? dotsText(t, 'Resume to type', 'Снимите с паузы для ввода') : t('call.textFallbackPlaceholder'),
            'aria-label': t('call.textFallbackPlaceholder'),
            value: fallbackText,
            onChange: e => setFallbackText(e.target.value),
            onKeyDown: e => { if (e.key === 'Enter' && !e.isComposing) void sendTyped(); },
          }),
          h('button', {
            type: 'button',
            className: 'dots-btn dots-btn-sm',
            'aria-label': dotsText(t, 'Send', 'Отправить'),
            disabled: !fallbackText.trim() || call.onHold || !call.callId,
            onClick: sendTyped,
          }, h(SmallIcon, { kind: 'send', size: 13 }))),

        // Bottom Dock (position: relative so Voice & Brain popovers span cleanly inside drawer without clipping!)
        h('div', { ref: dockRef, className: 'dots-call-dock' },
          voiceMenuOpen
            ? h('div', { className: 'dots-popover dots-call-popover', role: 'dialog', 'aria-label': t('call.voiceEngine') },
                h('div', { className: 'dots-card-head' },
                  h('span', { className: 'dots-card-title' }, t('call.voiceEngine')),
                  h('button', { type: 'button', className: 'dots-bare-icon', onClick: () => setVoiceMenuOpen(false) }, h(SmallIcon, { kind: 'close', size: 14 }))),
                typeof DotsVoiceDisclosure === 'function'
                  ? h(DotsVoiceDisclosure, { t, engineId: call.ttsActualEngineId || call.ttsEngineId })
                  : h('div', { className:'dots-hint' }, dotsText(t, 'AI-generated audio.', 'Это синтезированная речь.')),
                h('div', { className:'dots-hint' }, dotsText(t,
                  'The voice stays fixed after playback starts until you choose another one.',
                  'После начала озвучки голос меняется только по вашему выбору.')),
                h(CallVoicePicker, { t, call, engine: ttsActiveMeta, onSelect: selectVoice }),
                ...[
                  { label: t('call.groupBrowser'), list: browserEngines },
                  { label: t('call.groupLocal'), list: localEngines },
                  { label: t('call.groupCloud'), list: cloudEngines },
                ].filter(g => g.list.length > 0).map(group => h('div', { key: group.label, style: { display: 'flex', flexDirection: 'column', gap: 3 } },
                  h('div', { className: 'dots-label' }, group.label),
                  ...group.list.map(eng => h('button', {
                    key: eng.id,
                    type: 'button',
                    className: `dots-engine-opt${call.ttsEngineId === eng.id ? ' is-selected' : ''}`,
                    disabled: !call.callId || (eng.configured === false && eng.groupKey !== 'browser'),
                    onClick: () => void selectVoice(eng.id),
                  },
                    h('span', null, eng.displayName),
                    eng.configured === false && eng.groupKey !== 'browser'
                      ? h(Badge, { tone: 'neutral' }, t('panel.ttsNotReady'))
                      : h(Badge, { tone: eng.onDevice ? 'accent' : 'warn' },
                          eng.onDevice ? t('settings.voiceLocal') : t('settings.voiceCloud')))))))
            : null,

          brainMenuOpen
            ? h('div', { className: 'dots-popover dots-call-popover', role: 'dialog', 'aria-label': t('call.brainSwitcher') },
                h('div', { className: 'dots-card-head' },
                  h('span', { className: 'dots-card-title' }, t('call.brainSwitcher')),
                  h('button', { type: 'button', className: 'dots-bare-icon', onClick: () => setBrainMenuOpen(false) }, h(SmallIcon, { kind: 'close', size: 14 }))),
                h('div', { className: 'dots-toggle-row' },
                  h('span', { style: { fontSize: 12 } }, t('call.autoDeep')),
                  h(Switch, {
                    checked: call.autoDeepEnabled,
                    label: t('call.autoDeep'),
                    onChange: enabled => void store.sendCallControl('toggle_deep_auto', { enabled }),
                  })),
                (() => {
                  const hostRoutes = (Array.isArray(snap.routing?.routes) ? snap.routing.routes : []).map(r => ({
                    id: r.id || `${r.provider}/${r.model}`,
                    label: r.label || `${r.model} (${r.provider})`,
                    billing: r.billing,
                  }));
                  const fastList = hostRoutes.length ? hostRoutes : DEFAULT_FAST_BRAINS;
                  const deepList = hostRoutes.length ? hostRoutes : DEFAULT_DEEP_BRAINS;
                  return h(Fragment, null,
                    h('div', { className: 'dots-field' },
                      h('span', { className: 'dots-label' }, t('call.fastBrain')),
                      h('div', { style: { display: 'flex', flexDirection: 'column', gap: 2, maxHeight: 150, overflowY: 'auto' } },
                        ...fastList.map(b => h('button', {
                          key: `fast_${b.id}`,
                          type: 'button',
                          className: `dots-engine-opt${call.fastBrain === b.id ? ' is-selected' : ''}`,
                          onClick: () => void store.sendCallControl('switch_brain', { fastBrain: b.id }),
                        },
                          h('span', null, b.label),
                          h(Badge, { tone: b.billing === 'LOCAL' ? 'accent' : 'success' }, b.billing || 'AUTO'))))),
                    h('div', { className: 'dots-field' },
                      h('span', { className: 'dots-label' }, t('call.deepBrain')),
                      h('div', { style: { display: 'flex', flexDirection: 'column', gap: 2, maxHeight: 150, overflowY: 'auto' } },
                        ...deepList.map(b => h('button', {
                          key: `deep_${b.id}`,
                          type: 'button',
                          className: `dots-engine-opt${call.deepBrain === b.id ? ' is-selected' : ''}`,
                          onClick: () => void store.sendCallControl('switch_brain', { deepBrain: b.id }),
                        },
                          h('span', null, b.label),
                          h(Badge, { tone: b.billing === 'LOCAL' ? 'accent' : 'success' }, b.billing || 'AUTO'))))));
                })())
            : null,

          h('div', { style: { display: 'inline-flex', alignItems: 'center', gap: 6 } },
            h('button', {
              type: 'button',
              className: `dots-dock-btn${call.muted ? ' is-active' : ''}`,
              title:muteTitle, 'aria-label':muteTitle, disabled:!call.callId,
              'aria-pressed': call.muted,
              onClick: event => {
                if (event.detail && call.onHold) event.currentTarget.blur();
                void pauseCapture('mute');
              },
            }, h(SmallIcon, { kind: call.muted ? 'mic-off' : 'mic', size: 15 })),

            h('button', {
              type: 'button',
              className: `dots-dock-btn${call.onHold ? ' is-active' : ''}`,
              title:holdTitle, 'aria-label':holdTitle,
              disabled:!call.callId,
              'aria-pressed': call.onHold,
              onClick: event => {
                if (event.detail) event.currentTarget.blur();
                void pauseCapture('hold');
              },
            }, h(SmallIcon, { kind: 'pause', size: 14 }), h('span', { style: { fontSize: 11 } }, 'PTT')),

            h('button', {
              type: 'button',
              className: `dots-dock-btn${voiceMenuOpen ? ' is-active' : ''}`,
              disabled:liveWindow?.active,
              title: liveWindow?.active ? dotsText(t, 'Stop sharing to change voice', 'Остановите показ для смены голоса') : t('call.voiceEngine'),
              onClick: () => { setVoiceMenuOpen(v => !v); setBrainMenuOpen(false); setStackInfoOpen(false); },
            }, h(SmallIcon, { kind: 'volume', size: 15 })),

            h('button', {
              type: 'button',
              className: `dots-dock-btn${brainMenuOpen ? ' is-active' : ''}`,
              disabled:liveWindow?.active,
              title: liveWindow?.active ? dotsText(t, 'Stop sharing to change model', 'Остановите показ для смены модели') : t('call.brainSwitcher'),
              onClick: () => { setBrainMenuOpen(v => !v); setVoiceMenuOpen(false); setStackInfoOpen(false); },
            }, h(SmallIcon, { kind: 'brain', size: 15 }))),

          // Hang Up (Red, symmetrical downward handset)
          h('button', {
            type: 'button',
            className: 'dots-dock-btn is-hangup',
            title: t('call.hangup'),
            onClick: () => void pauseCapture('hangup'),
          }, h(SmallIcon, { kind: 'phone-off', size: 15 }), t('call.hangup'))),
      );
    }
