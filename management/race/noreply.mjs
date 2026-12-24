// Lost replies of the race test: what counts as one, and how its cause is
// written down. The drivers never use this file.
import { PREFIX, SUITE_PREFIX } from './record.mjs';

// These D1 messages say that the connection to the database broke. They are the
// ones that the D1 documentation gives for a retry. The last one is the time
// limit of our driver. Any other text is an answer.
const BROKEN = ['Network connection lost', 'storage caused object to be reset', 'reset because its code was updated', 'D1 gave no reply in time'];

export class NoReply extends Error {
  constructor(why, ms = null) {
    super('No reply: ' + why);
    Object.assign(this, { name: 'NoReply', why, ms, when: Date.now() });
  }
}

// The cause of a 404 without the mark of the test Worker. It came in a live run, three times in less than a
// second, so a new try at once gets it again. After this wait fetch also opens a new connection, because it
// closes one with no request for about 4 s. The header 'connection: close' does not do that on HTTP/2.
export const NOT_OURS = 'HTTP 404, not from the test Worker';
export const NOT_OURS_WAIT = 10000;
export const waitBefore = error => lostBy(error)?.why === NOT_OURS ? NOT_OURS_WAIT : 0;
export const sleep = ms => new Promise(done => setTimeout(done, ms));

// A database or Worker name that a run makes, or the id of a Bunny database.
const NAMES = new RegExp(`(?:${PREFIX}|${SUITE_PREFIX})[\\w-]+|\\bdb_[A-Za-z0-9]+`, 'g');

// Text for the terminal and the result file: no address, id or name, and no key in hex. The caller removes
// another key by its exact value.
export const clean = text => String(text)
  .replace(/\w+:\/\/\S+/g, '<address>')
  .replace(/[\w.-]+\.(workers\.dev|bunnydb\.net|bunny\.net|cloudflare\.com)/g, '<host>')
  .replace(/\b\d{1,3}(\.\d{1,3}){3}(:\d+)?/g, '<host>')
  .replace(NAMES, '<name>')
  .replace(/[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}|[a-f0-9]{32,}/gi, '<id>')
  .replace(/\s+/g, ' ').slice(0, 300);

// The names and codes of an error and its causes. A message can hold an address.
export function errorType(error) {
  const found = new Set();
  for (let e = error, i = 0; e && i < 4; e = e.cause, i++) {
    if (e.name) found.add(e.name);
    if (typeof e.code === 'string' && /^[A-Z][A-Z0-9_]+$/.test(e.code)) found.add(e.code);
  }
  return [...found].join(' ') || 'unknown type';
}

export function lostBy(error) {
  for (let e = error, i = 0; e && i < 4; e = e.cause, i++) if (e instanceof NoReply) return e;
  return null;
}
export const reason = error => lostBy(error)?.why
  ?? clean([error?.message, error?.cause?.message].filter(Boolean).join(': ') || errorType(error));

// The cause of a failure that the test Worker reports.
export function answerOrLost(message, ms) {
  const text = BROKEN.find(part => String(message).includes(part));
  return text ? new NoReply('D1: ' + text, ms) : new Error(message);
}

// One request. No complete reply or a 5xx status is a lost reply. A 4xx status is an answer.
export async function request(url, options) {
  const start = performance.now(), ms = () => Math.round(performance.now() - start);
  let response, text;
  try { response = await fetch(url, options); text = await response.text(); }
  catch (error) { throw new NoReply(errorType(error), ms()); }
  if (response.status >= 500) throw new NoReply('HTTP ' + response.status, ms());
  return { status: response.status, ok: response.ok, text, headers: response.headers, ms: ms() };
}

// A failure as data. A failed constraint is a normal answer, so it gives null.
export function failure(error) {
  const lost = lostBy(error);
  if (!lost && /constraint/i.test(String(error?.cause?.message ?? error?.message))) return null;
  return { lost: !!lost, why: reason(error), ms: lost?.ms ?? null, when: lost?.when ?? Date.now() };
}
// The failures under the part of a run that runs now. The store turns a failure into 'unknown'. One live case
// failed with a single 'unknown' that has no known cause. This list is here so that the next one names itself.
// It never changes a verdict.
const MOST_FAILURES = 20;
export function failureList(started) {
  let count = 0, list = [];
  return {
    add({ lost, why, ms, when }) {
      count++;
      if (list.length < MOST_FAILURES) list.push({ lost, cause: clean(why), requestTime: ms, sinceStart: when - started });
    },
    take() { const found = { count, list }; count = 0; list = []; return found; },
  };
}
// The same driver, but sink gets each failure. The store hides the cause of a failure.
export const watched = (driver, sink) => ({ work: driver.work, ...Object.fromEntries(['atomic', 'read'].map(name => [name, async input => {
  try { return await driver[name](input); }
  catch (error) { const found = failure(error); if (found) sink(found); throw error; }
}])) });

// A driver for one try. At the first lost reply the try is over: 'lost' rejects,
// and no call of this try gets an answer after that. So a lost reply can never
// be read as the 'unknown' or the refusal that a rule expects.
export function oneTry(driver) {
  const open = new Set();
  let over = false, end;
  const lost = new Promise((_, reject) => { end = reject; });
  lost.catch(() => {});
  const never = () => new Promise(() => {});
  return {
    lost, settled: () => Promise.allSettled([...open]),
    driver: { work: driver.work, ...Object.fromEntries(['atomic', 'read'].map(name => [name, async input => {
      if (over) return never();
      const sent = driver[name](input);
      open.add(sent);
      try {
        const value = await sent;
        return over ? never() : value;
      } catch (error) {
        if (!over && !lostBy(error)) throw error;
        if (!over) { over = true; end(error); }
        return never();
      } finally { open.delete(sent); }
    }])) },
  };
}
