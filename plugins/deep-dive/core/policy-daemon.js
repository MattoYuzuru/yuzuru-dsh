const HARD_BLOCKED_BUNDLES = new Set([
  'io.yuzuru.dsh.deepdiveagent',
  'com.apple.passwords',
  'com.apple.keychainaccess',
  'com.apple.securityagent',
  'com.apple.loginwindow',
  'com.agilebits.onepassword7',
  'com.1password.1password',
  'com.bitwarden.desktop',
  'com.keepassium.keepassium',
  'org.keepassxc.keepassxc',
]);

const HIGH_RISK_TEXT_RE = /\b(delete|remove|erase|format|wipe|destroy|pay|checkout|purchase|transfer|wire|send|publish|submit|sudo|rm\s+-rf|password|passkey|keychain|seed\s+phrase|credit\s+card|cvv|2fa|otp)\b|(?:удалить|стереть|оплатить|купить|перевести|отправить|опубликовать|парол[ьяеи]|секрет)/iu;

const READ_ONLY_OPS = new Set(['observe', 'wait', 'zoom_roi', 'mouse_move']);
const LOW_RISK_OPS = new Set(['scroll', 'focus_app', 'launch_app']);
const STANDARD_OPS = new Set(['click', 'double_click', 'right_click', 'press_and_hold', 'drag', 'type', 'hotkey', 'key_press', 'key_hold', 'ax_press']);

export class PolicyDaemon {
  constructor({ exclusions = [] } = {}) {
    this.exclusions = exclusions;
  }

  setExclusions(list) {
    this.exclusions = Array.isArray(list) ? list.filter(Boolean).map(String) : [];
  }

  isAppBlocked(bundleId = '', appName = '', windowTitle = '') {
    const b = String(bundleId || '').trim().toLowerCase();
    if (b && HARD_BLOCKED_BUNDLES.has(b)) return true;
    const hay = `${bundleId}\n${appName}\n${windowTitle}`.toLowerCase();
    return this.exclusions.some(ex => {
      const needle = String(ex || '').trim().toLowerCase();
      return needle.length > 0 && hay.includes(needle);
    });
  }

  classify(action, { mode = 'guide', frontApp = {}, untrustedScreenTrigger = false } = {}) {
    const op = String(action?.op || '').trim();
    if (!op) return { allowed: false, riskTier: 'L4', requiresApproval: false, reason: 'invalid_action' };

    if (this.isAppBlocked(frontApp.bundleId, frontApp.app, frontApp.windowTitle) ||
        this.isAppBlocked(action.app || '', action.app || '', '')) {
      return { allowed: false, riskTier: 'L4', requiresApproval: false, reason: 'privacy_blocked_app' };
    }

    if (READ_ONLY_OPS.has(op)) {
      return { allowed: true, riskTier: 'L0', requiresApproval: false, reason: 'read_only' };
    }

    // Guide mode physically forbids ALL input actuation
    if (mode === 'guide') {
      return { allowed: false, riskTier: 'L2', requiresApproval: false, reason: 'guide_mode_read_only' };
    }

    const descriptive = [
      action.label, action.text, action.reason, action.key,
      Array.isArray(action.modifiers) ? action.modifiers.join('+') : '',
      frontApp.windowTitle,
    ].filter(Boolean).join(' ');

    const isDestructive = HIGH_RISK_TEXT_RE.test(descriptive);
    const isMcpMutating = op === 'mcp_call' && action.mutating === true;
    const isTerminal = /terminal|iterm|warp|alacritty|kitty/i.test(`${frontApp.bundleId || ''} ${frontApp.app || ''}`);

    let riskTier = 'L2';
    if (LOW_RISK_OPS.has(op) && !isDestructive) riskTier = 'L1';
    if (isDestructive || isMcpMutating || (isTerminal && (op === 'type' || op === 'hotkey'))) riskTier = 'L4';
    else if (untrustedScreenTrigger && STANDARD_OPS.has(op)) riskTier = 'L3';

    if (mode === 'co_pilot') {
      return {
        allowed: false,
        riskTier,
        requiresApproval: true,
        reason: isDestructive ? 'destructive_action' : 'co_pilot_confirm',
      };
    }

    // autonomous_drive: L0-L2 run autonomously, L3-L4 require explicit confirmation gate
    if (riskTier === 'L3' || riskTier === 'L4') {
      return {
        allowed: false,
        riskTier,
        requiresApproval: true,
        reason: isDestructive ? 'destructive_action_gate' : (isTerminal ? 'terminal_input_gate' : 'high_risk_gate'),
      };
    }

    return { allowed: true, riskTier, requiresApproval: false, reason: 'autonomous_allowed' };
  }
}
