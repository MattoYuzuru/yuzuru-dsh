    // Keep this preference local to Dots. Hosts without a Russian shell can still
    // use Russian Dots, and settings drafts survive a language change.
    const DOTS_LANGUAGE_PREF = 'dsh.dots.interfaceLanguage';
    const DOTS_TRANSLATORS = Object.freeze({
      en: key => Object.hasOwn(en, key) ? en[key] : key,
      ru: key => Object.hasOwn(ru, key) ? ru[key] : key,
    });

    function normalizeDotsLanguage(value) {
      return value === 'ru' || value === 'en' ? value : 'auto';
    }

    function resolveDotsTranslator(store, hostT) {
      const language = normalizeDotsLanguage(store?.state?.interfaceLanguage);
      if (language !== 'auto') return DOTS_TRANSLATORS[language];
      const systemLanguage = typeof navigator === 'undefined' ? '' : navigator.language;
      const isRussian = /^ru(?:-|$)/i.test(systemLanguage)
        || detectLocaleLang(hostT || store?.hostTranslator) === 'ru';
      return isRussian ? DOTS_TRANSLATORS.ru : DOTS_TRANSLATORS.en;
    }

    function dotsText(t, english, russian) {
      return detectLocaleLang(t) === 'ru' ? russian : english;
    }

    function dotsBillingLabel(t, billing) {
      const key = 'billing.badge.' + billing;
      return Object.hasOwn(en, key) ? t(key) : String(billing ?? '');
    }

    function dotsBillingOptions(t) {
      return [
        { value: 'subscription_first', label: dotsText(t, 'Subscription', 'Подписка') },
        { value: 'free_only', label: dotsText(t, 'Free only', 'Бесплатно') },
        { value: 'budget_cash_allowed', label: dotsText(t, 'Budget', 'С лимитом') },
        { value: 'unrestricted', label: dotsText(t, 'Any', 'Любая') },
      ].map(o => ({ ...o, title: t('billing.' + o.value) }));
    }

    function DotsLanguagePicker({ store, t, radio = false }) {
      return h('div', { className: 'dots-toggle-row dots-language' },
        h('span', null, dotsText(t, 'Interface language', 'Язык интерфейса')),
        h(Segmented, {
          radio,
          label: dotsText(t, 'Interface language', 'Язык интерфейса'),
          value: normalizeDotsLanguage(store.state.interfaceLanguage),
          options: [
            { value: 'auto', label: dotsText(t, 'Auto', 'Авто') },
            { value: 'ru', label: 'Русский' },
            { value: 'en', label: 'English' },
          ],
          onChange: language => store.setInterfaceLanguage(language),
        }));
    }
