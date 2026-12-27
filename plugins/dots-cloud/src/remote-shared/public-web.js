// No network access here. Only explicit commands in a direct owner's text
// message can produce a web request. Captions, transcripts and model output cannot.
import { isIP } from 'node:net';

const privateHost = /(?:^|\.)(?:localhost|local|internal|lan|home|localdomain|onion|test|invalid|example|arpa|corp|intranet|nip\.io|sslip\.io|localtest\.me|lvh\.me|local\.gd)$/i;
const hidden = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/;
const sensitive = /(?:\[REDACTED\]|(?:\b(?:token|secret|password|signature|api[_-]?key|session|bearer|auth|code)\b\s*[=:]\s*[\w-]+)|\b(?:sk-[\w-]{12,}|gh[pours]_[\w-]{12,}|\d{5,16}:[\w-]{20,}))/i;

// A display filter, in addition to the adapters' provider-specific controls.
// Never put model-generated URLs into HTML links or fetch them locally.
export function sourceLink(value) {
  if (typeof value !== 'string' || value.length > 1024 || hidden.test(value)
    || /[\s<>"'\\#]/.test(value) || !/^https:\/\//i.test(value)) return null;
  try {
    const authority = /^https:\/\/([^/?]+)/i.exec(value)?.[1];
    if (!authority || /[%@:]/.test(authority)) return null;
    const url = new URL(value);
    const host = url.hostname;
    const labels = host.split('.');
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash
      || host.length > 253 || labels.length < 2 || privateHost.test(host)
      || labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
      || !/^(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/i.test(labels.at(-1))
      || isIP(host) || url.href.length > 1024) return null;
    const decoded = decodeURIComponent(url.href);
    if (hidden.test(decoded) || sensitive.test(decoded)) return null;
    return url;
  } catch { return null; }
}

// Optional, explicitly separated plain question for one /browse URL.
// This field is for the answer model only. Never concatenate it into a URL.
export function validPageQuestion(value) {
  return typeof value === 'string' && value === value.trim() && value.length <= 384 &&
    value.isWellFormed() && /[\p{L}\p{N}]/u.test(value) && !sensitive.test(value) && !hidden.test(value) &&
    !/[|\\/<>\x7f-\x9f\u200b-\u200f\u2028\u2029@]|(?:\d[ ().-]?){13,}|(?:[\p{L}\p{N}-]+\.)+[\p{L}]{2,}|(?:api[_ -]?key|authorization|access[_ -]?token|bearer|password|cookie|парол[ья]|токен)\s*[:= ]\s*\S+/iu.test(value);
}

export function pageRequest(argument) {
  if (typeof argument !== 'string') return null;
  const [value, question, extra] = argument.split(/ +\| +|\n/u);
  if (extra != null || value.includes('|') || !sourceLink(value) ||
      (question != null && !validPageQuestion(question))) return null;
  return { kind: 'browse', value, ...(question != null && { question }) };
}

export function webIntent(text, command) {
  let kind, value;
  if (command) {
    kind = command[1].toLowerCase();
    if (!['search', 'read'].includes(kind)) return null;
    value = command[3] || '';
  } else {
    const search = /^(?:найди|поищи)\s+в\s+(?:интернете|сети)(?:\s*[:,—-]?\s+|:\s*|$)([\s\S]*)$/iu.exec(text);
    const read = /^прочитай\s+(?:страницу|ссылку)(?:\s*[:,—-]?\s+|:\s*|$)([a-z][a-z0-9+.-]*:\/\/[\s\S]*)$/iu.exec(text);
    if (!search && !read) return null;
    kind = search ? 'search' : 'read';
    value = (search || read)[1];
  }
  value = value.trim();
  if (!value || hidden.test(value) || sensitive.test(value)
    || (kind === 'read' ? !sourceLink(value) : value.length > 512)) return { kind, error: 'web_input' };
  return { kind, value };
}
