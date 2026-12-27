/**
 * Read the CU-compatible API with the authenticated target itself. One fixed
 * GET per action. Responses never render, execute, persist or leave the site
 * as a browser storage file. Only a compact list of study fields can escape.
 */
import { ValidationError } from '../shared/errors.js';

const maxBody = 2 * 1024 * 1024;
const invalid = () => new ValidationError('Invalid read-only LMS request');
const actions = new Set(['me', 'session-check', 'performance', 'course-progress', 'list-courses',
  'my-tasks', 'deadlines', 'timetable', 'attendance']);

export function lmsRequest(args = {}) {
  const action = args.action ?? 'performance';
  if (!actions.has(action) || Object.keys(args).some(key => ![
    'action', 'botId', 'courseId', 'limit', 'pending', 'includePast', 'archived',
  ].includes(key))) throw invalid();
  const id = args.courseId == null ? '' : String(args.courseId);
  if ((id && !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(id)) || (action === 'course-progress' && !id)) throw invalid();
  const limit = args.limit ?? 30;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw invalid();
  const { pending = false, includePast = false, archived = false } = args;
  if ([pending, includePast, archived].some(v => typeof v !== 'boolean')) throw invalid();
  const paths = {
    'session-check': 'students/me', me: 'students/me',
    performance: id ? 'courses/' + id + '/student-performance' : 'performance/student?isArchived=' + archived,
    'course-progress': 'courses/' + id + '/student/progress',
    'list-courses': 'courses/student?offset=0&limit=' + limit + '&state=' + (archived ? 'archived' : 'published'),
    'my-tasks': 'tasks/student?sortProperty=deadline&sortDirection=1',
    deadlines: 'tasks/student?sortProperty=deadline&sortDirection=1',
    timetable: 'students/me/timetables',
    attendance: 'attendance/learn/courses' + (id ? '/' + id : '?isArchived=' + archived),
  };
  return { action, courseId: id, limit, pending, includePast, archived, path: '/api/micro-lms/' + paths[action] };
}

const keys = new Set((
  'name id title type state status category course courses courseId courseName isArchived semesterNumber ' +
  'activity activityWeight activities exercise exerciseId longreadId taskId taskName theme tasks items matches ' +
  'deadline score total maxScore totalScore earnedScore remainingScore earned remaining max normalizedScore ' +
  'blockerScore hasBlocker isBlocked isBlocker blockerPassed isBlockerPassed weight average grade mark extraScore ' +
  'activityName activityId studentScore studentPerformance activitiesPerformance progress performance ' +
  'lateDays lateDaysBalance studyLevel studyStartYear publishedCourseCount submittedAt evaluatedAt ' +
  'eventRows eventRowNumber eventType calendarEvent events schedule format location day dayOfWeek weekday ' +
  'date startDate endDate time startTime endTime startAt endAt startsAt endsAt room building week weeks ' +
  'totalCount count truncated attendance percent percentage attended missed visited classes absenceCount ' +
  'visitedCount attendedCount missedCount eventsCount visitsCount attendancePercentage'
).split(' '));

export function studyFields(raw, redactor) {
  let remaining = 2000;
  let truncated = false;
  function clean(value, depth = 0) {
    if (--remaining < 0 || depth > 8) { truncated = true; return undefined; }
    if (typeof value === 'string') {
      if (/https?:\/\/|@|[<>]|(?:cookie|secret|password|token|authorization|парол|секрет|токен)|[A-Za-z0-9_=-]{32,}/i.test(value)) return '[redacted]';
      return redactor.scrubString(value).replace(/\[REDACTED:[^\]]+\]/g, '[redacted]')
        .replace(/[\x00-\x1F\u202a-\u202e\u2066-\u2069]/g, ' ').slice(0, 180);
    }
    if (Array.isArray(value)) {
      if (value.length > 100) truncated = true;
      return value.slice(0, 100).map(v => clean(v, depth + 1)).filter(v => v !== undefined);
    }
    if (value && typeof value === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(value)) {
        if (!keys.has(k)) continue;
        const item = clean(v, depth + 1);
        if (item !== undefined) out[k] = item;
      }
      return out;
    }
    return value;
  }
  const data = clean(raw);
  if (!data || typeof data !== 'object' || JSON.stringify(data).length > 64_000) throw invalid();
  if (truncated && !Array.isArray(data)) data.truncated = true;
  return data;
}

function summarize(raw, request) {
  const { action, courseId, limit, includePast, pending, archived } = request;
  if (!raw || typeof raw !== 'object') throw invalid();
  if (action === 'me' || action === 'session-check') {
    if (raw.id == null && raw.studyLevel == null && raw.lateDaysBalance == null) throw invalid();
    return { status: 'ready', studyLevel: raw.studyLevel, studyStartYear: raw.studyStartYear, lateDaysBalance: raw.lateDaysBalance };
  }
  if (action === 'course-progress' || (courseId && ['performance', 'attendance'].includes(action))) {
    return { courseId, [action === 'course-progress' ? 'progress' : action]: raw };
  }
  let items = action === 'list-courses' ? raw.items : action === 'performance' ? raw.courses : raw;
  if (!Array.isArray(items)) throw invalid();
  if (action === 'timetable' && courseId) items = items.filter(row => String(row?.courseId) === courseId);
  if (action === 'my-tasks' || action === 'deadlines') {
    items = items.filter(task => task && (!courseId || String(task.course?.id) === courseId)
      && (archived || !task.course?.isArchived)
      && (!pending || task.state === 'reworking' || (['backlog', 'inProgress'].includes(task.state) && !task.submitAt && !task.evaluateAt)))
      .map(t => ({ taskId: t.id, title: t.exercise?.name || t.longread?.name, course: t.course, state: t.state,
        deadline: t.deadline ?? t.exercise?.deadline, score: t.score, maxScore: t.exercise?.maxScore,
        submittedAt: t.submitAt, evaluatedAt: t.evaluateAt }));
    if (action === 'deadlines') {
      const now = Date.now();
      items = items.filter(t => Number.isFinite(Date.parse(t.deadline)) && (includePast || Date.parse(t.deadline) >= now))
        .sort((a, b) => Date.parse(a.deadline) - Date.parse(b.deadline));
    }
  }
  const totalCount = Number.isSafeInteger(raw.paging?.totalCount) ? raw.paging.totalCount : items.length;
  const rows = items.slice(0, limit);
  const key = action === 'performance' ? 'courses' : action === 'deadlines' ? 'matches' : 'items';
  return { totalCount, count: rows.length, truncated: totalCount > rows.length, [key]: rows };
}

async function streamJson(session, requestId, signal) {
  const { stream } = await session.send('Fetch.takeResponseBodyAsStream', { requestId });
  if (!stream) throw invalid();
  const chunks = [];
  let size = 0;
  try {
    for (let i = 0; i < 256; i++) {
      signal.throwIfAborted();
      const part = await session.send('IO.read', { handle: stream, size: 65536 });
      const chunk = Buffer.from(part.data, part.base64Encoded ? 'base64' : 'utf8');
      size += chunk.length;
      if (size > maxBody) throw invalid();
      chunks.push(chunk);
      if (part.eof) return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    }
    throw invalid();
  } finally { await session.send('IO.close', { handle: stream }).catch(() => {}); }
}

export async function readLmsPage(auth, { host, request, signal, verify, redactor }) {
  const url = 'https://' + host + request.path;
  const failure = { ok: false, code: 'LMS_QUERY_FAILED' };
  try {
    return await auth._withOwnedTab(async session => {
      const done = Promise.withResolvers();
      let started = false, reading = false, mainRequest;
      const aborted = () => done.resolve({ ok: false, code: 'ABORTED' });
      const allowed = async () => {
        signal.throwIfAborted();
        return await auth._consumeIdentity(session, host, verify, undefined, url) === true && !signal.aborted;
      };
      const intercept = async params => {
        const { requestId, resourceType, request: page, responseStatusCode: status, responseHeaders } = params;
        const cancel = () => session.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
        if (signal.aborted || resourceType !== 'Document' || page?.url !== url || page.method !== 'GET' || reading) {
          await cancel();
          return;
        }
        if (!started && !status && !params.responseErrorReason) {
          started = true;
          mainRequest = requestId;
          if (!await allowed()) { await cancel(); done.resolve({ ok: false, code: 'SESSION_CHANGED' }); return; }
          await session.send('Fetch.continueRequest', { requestId, interceptResponse: true });
          return;
        }
        reading = true;
        let result = failure;
        try {
          if (!started || requestId !== mainRequest) return;
          const header = name => responseHeaders?.find(h => h.name.toLowerCase() === name)?.value;
          if (status === 401 || status === 403 || (status >= 300 && status < 400)) {
            result = { ok: false, code: 'AUTH_REQUIRED', expired: status === 401 };
          } else if (status === 200 && /^application\/json\b/i.test(header('content-type'))
            && !(Number(header('content-length')) > maxBody) && !header('content-disposition')) {
            const raw = await streamJson(session, requestId, signal);
            result = await allowed()
              ? { ok: true, data: studyFields(summarize(raw, request), redactor) }
              : { ok: false, code: 'SESSION_CHANGED' };
          }
        } finally {
          await cancel();
          done.resolve(result);
        }
      };
      session.onEvent = message => {
        if (message.method === 'Fetch.requestPaused') void intercept(message.params).catch(() => done.resolve(failure));
        if (message.method === 'Fetch.authRequired') {
          void session.send('Fetch.continueWithAuth', { requestId: message.params.requestId,
            authChallengeResponse: { response: 'CancelAuth' } }).catch(() => {});
          done.resolve({ ok: false, code: 'AUTH_REQUIRED' });
        }
      };
      signal.addEventListener('abort', aborted, { once: true });
      try {
        signal.throwIfAborted();
        await session.send('Network.setBypassServiceWorker', { bypass: true });
        await session.send('Network.setCacheDisabled', { cacheDisabled: true });
        await session.send('Fetch.enable', { handleAuthRequests: true, patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
        signal.throwIfAborted();
        void session.send('Page.navigate', { url }).then(() => {
          if (!reading) done.resolve(failure);
        }).catch(() => done.resolve(failure));
        return await done.promise;
      } finally { signal.removeEventListener('abort', aborted); }
    });
  } catch { return failure; }
}
