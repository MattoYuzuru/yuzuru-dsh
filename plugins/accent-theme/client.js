/**
 * Profile-level accent style for sidebar completion dots.
 *
 * DSH exposes one shared success token for success badges, diffs, and the
 * session dot, so overriding that token would recolor unrelated success UI.
 * This module therefore owns one narrow stylesheet scoped to session rows.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-accent-theme',
  factory() {
    const STYLE_ID = 'accent-theme-session-done';
    const CSS = `
[data-row-key^="session:"] span[data-state="done"] {
  color: var(--dsw-alias-state-business-primary) !important;
}
`;
    return {
      apply(ctx) {
        ctx.effect(() => {
          const doc = globalThis.document;
          let style = doc?.getElementById?.(STYLE_ID) ?? null;
          const owned = style === null;
          if (owned && doc?.createElement && doc?.head) {
            style = doc.createElement('style');
            style.id = STYLE_ID;
            style.textContent = CSS;
            doc.head.appendChild(style);
          }
          return () => {
            if (owned) style?.remove?.();
          };
        }, 'accent-theme: session completion dot');
      },
    };
  },
});
