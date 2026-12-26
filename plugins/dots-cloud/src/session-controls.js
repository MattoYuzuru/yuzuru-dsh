/** A cloud operator can opt into a small list of non-transactional UI controls. */
const sensitive = /(?:password|sign.?in|log.?in|log.?out|secret|token|key|captcha|cookie|credentials?|otp|confirm|delete|pay|buy|order|send|submit|allow|agree|accept|save|auth|consent|transfer|install|download|publish|upload|execute|парол|секрет|токен|однораз|подтверд|войти|логин|выйти|оплат|купить|отправ|разреш|загруз|удал|заказ|слать|сохран|соглас|опублик|(?:\d[ -]?){6,}|[A-Za-z0-9_-]{24,})/iu
const plain = v => typeof v === 'string' && v.length <= 80 && v.trim() === v && /^[\p{L}\p{M}\p{N}., …!?()'’+\-]+$/u.test(v) && !sensitive.test(v)

export function allowedControls(controls) {
  return Array.isArray(controls) && controls.length <= 8 && controls.every(c => c &&
    Object.keys(c).length === 2 && ['click','fill'].includes(c.action) && plain(c.label))
    && new Set(controls.map(c => c.action + ':' + c.label)).size === controls.length
}

export function exactControl(control, allowed, redactor) {
  return Boolean(control && Object.keys(control).length === (control.action === 'fill' ? 3 : 2)
    && allowed.some(c => c.action === control.action && c.label === control.label)
    && (control.action !== 'fill' || plain(control.filter) && redactor.redactString(control.filter) === control.filter))
}
