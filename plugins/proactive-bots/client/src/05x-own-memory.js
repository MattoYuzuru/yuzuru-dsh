    // Keep approval out of bot_update, memory writes and chat commands. The
    // owner reviews the server's proposal for this exact profile revision.
    function DotsOwnMemory({ store, manifest, t, paused }) {
      const tr = (en, ru) => dotsText(t, en, ru);
      const [request, setRequest] = useState(null);
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState('');
      const lock = useRef(false);
      const botId = manifest.id;
      const allowed = Boolean(manifest.ownMemoryGrant);
      const broad = manifest.memoryScope.allowedCompartments.includes('PERSONAL_PRIVATE');
      const canEnable = manifest.role === 'specialist' && !manifest.immutableSystemBot && !broad;
      const inactive = paused || manifest.status !== 'active' || manifest.governance?.defaultMode === 'dry_run';
      const current = request?.pendingOperation?.expectedRevision === manifest.revision &&
        request?.pendingOperation?.expectedCreatedAt === manifest.createdAt;
      const act = async operation => {
        if (lock.current) return;
        lock.current = true;
        setBusy(true);
        setError('');
        try {
          if (operation === 'review' || operation === 'revoke') {
            const review = operation === 'review';
            const response = await store.api(API.MEMORY, { method: 'POST', body: {
              action: review ? 'request_own_memory' : 'revoke_own_memory', botId,
              expectedRevision: manifest.revision, expectedCreatedAt: manifest.createdAt,
              ...(review ? { language: tr('en', 'ru') } : {}),
            } });
            if (review) {
              const proposal = response?.approval;
              if (!proposal?.id || !proposal.preview || proposal.status !== 'pending' || proposal.botId !== botId ||
                  proposal.actionType !== 'memory.own_read' || proposal.riskTier !== 'L3' ||
                  proposal.pendingOperation?.kind !== 'own_memory_read' || proposal.pendingOperation.botId !== botId ||
                  proposal.pendingOperation.expectedRevision !== manifest.revision ||
                  proposal.pendingOperation.expectedCreatedAt !== manifest.createdAt) throw new Error();
              setRequest(proposal);
              return;
            }
            if (!response?.revoked || response.bot?.id !== botId || response.bot.ownMemoryGrant !== null) throw new Error();
            store.applyFrame({ type: 'bot/updated', payload: { bot: response.bot } });
          } else {
            const result = await store.decideApproval(request.id, operation);
            if (operation === 'approved' && (!result?.applied || result.bot?.id !== botId ||
              result.bot.ownMemoryGrant !== request.id)) throw new Error();
          }
          setRequest(null);
        } catch {
          setRequest(null);
          await store.loadBotDetail(botId);
          setError(tr('Could not confirm the change. Check the current access before trying again.',
            'Не удалось подтвердить изменение. Проверьте доступ перед повторной попыткой.'));
        } finally {
          setBusy(false);
          lock.current = false;
        }
      };
      if (broad && !allowed) return null;
      return h('section', { className: 'dots-profile-block', 'data-dots-memory-access': true, tabIndex: -1, 'aria-busy': busy },
        h('strong', { className: 'dots-label' }, tr('Notes and selected messages', 'Заметки и выбранные сообщения')),
        h('div', { className: 'dots-hint', role: 'status' },
          broad ? tr('This profile also has separate personal memory access. Revoking here preserves that permission.',
            'У профиля также есть отдельный доступ к личной памяти. После отзыва он сохранится.')
          : allowed ? tr('Access is on. A cloud model may receive relevant notes and, when you select messages, the checked excerpts.',
            'Доступ включён. Облачная модель может получить подходящие заметки, а при выборе сообщений — отмеченные выдержки.')
          : tr('Access is off. Saving or pinning a note does not let the bot read it.',
            'Доступ выключен. Даже если сохранить и закрепить заметку, бот её не прочитает.')),
        error && h('div', { role: 'alert', className: 'dots-hint' }, error),
        allowed ? h('button', { type: 'button', className: 'dots-btn dots-btn-sm', disabled: busy, onClick: () => void act('revoke') },
          tr('Revoke access', 'Отозвать доступ'))
        : !canEnable ? null
        : request ? h(Fragment, null,
            h('div', { className: 'dots-hint' }, request.preview),
            (!current || inactive) && h('div', { role: 'alert' },
              tr('The profile changed. Review access again.', 'Профиль изменился. Проверьте доступ заново.')),
            h('button', { type: 'button', className: 'dots-btn dots-btn-sm dots-btn-primary',
              disabled: busy || !current || inactive, onClick: () => void act('approved') },
              tr('Allow until revoked', 'Разрешить до отзыва')),
            h('button', { type: 'button', className: 'dots-btn dots-btn-sm', disabled: busy, onClick: () => void act('rejected') },
              tr('Cancel', 'Отмена')))
        : inactive ? h('div', { className: 'dots-hint' }, tr('Enable this bot first.', 'Сначала включите бота.'))
        : h('button', { type: 'button', className: 'dots-btn dots-btn-sm', disabled: busy, onClick: () => void act('review') },
            tr('Review access', 'Настроить доступ')));
    }
