// The two passkey pages in a real browser (#3868), with a virtual authenticator,
// on the real local host handler and a real SQLite store. No page is a stub.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { actions } from './actions.mjs';
import { launch } from './fixtures/browser.mjs';
import { localHandler, localOrigin } from './hosts/local.mjs';
import { issueToken } from './auth.mjs';
import { passkeyPages } from './pages.mjs';
import { passkeyFlow } from './passkeys.mjs';
import { migrateStore } from './schema.mjs';
import { sqliteDriver } from './sqlite.mjs';
import { schemaText, setup } from './store-contract.mjs';
import { newClaimId as id } from './store.mjs';

const site = { tenant: 't', site: 's' };
const hidden = element => 'document.getElementById("' + element + '").hidden';
const text = element => 'document.getElementById("' + element + '").textContent';

async function won(promise) {
  const result = await promise;
  assert.equal(result.kind, 'won', result.kind);
}

// A browser, the local host with the pages on, and a store with one enrolled site.
// accepts is for the text of a change that no host takes today. The flow of the
// host refuses it, so the pages then come before the host.
async function world(run, { wrap = handler => handler, failedEnds = 0, accepts } = {}) {
  const dir = await Deno.makeTempDir({ prefix: 'pf-pages-' });
  const db = new DatabaseSync(dir + '/store.sqlite');
  let server, browser;
  try {
    const driver = sqliteDriver(db);
    await migrateStore(driver, schemaText);
    const f = await setup({ driver });
    await won(f.store.grants.add(f.grant('lead', actions.testChange)));
    let handler;
    server = Deno.serve({ hostname: '127.0.0.1', port: 0, onListen() {} }, request => handler(request));
    const origin = localOrigin('http://localhost:' + server.addr.port, server.addr.port);
    // The store does not take the end of a test change this many times.
    const completeTest = input => failedEnds-- > 0 ? { kind: 'unavailable' } : f.store.operations.completeTest(input);
    const store = { ...f.store, operations: { ...f.store.operations, completeTest } };
    const flow = passkeyFlow({ store, origin: origin.origin, rpId: origin.rpId, accepts });
    const host = localHandler({ origin, auth: {}, writeStore: store }), other = passkeyPages({ flow });
    handler = wrap(accepts ? async request => await other(request) ?? host(request) : host);
    browser = await launch();
    const page = await browser.tab();
    const api = { f, flow, page, origin: origin.origin };
    api.link = async (where = site) => {
      const { token, digest } = issueToken();
      await won(f.store.passkeys.issueLink({ claimId: id(), actor: 'op', ...where, principal: 'lead', digest, ttl: 60000 }));
      return token;
    };
    api.registerPage = (link, where = site) =>
      api.origin + '/passkeys/register/' + where.tenant + '/' + where.site + '#' + link;
    api.register = async () => {
      await page.goto(api.registerPage(await api.link()));
      await page.activate('register');
      await page.until('!' + hidden('done'));
      return page.value(text('code'));
    };
    api.accept = async code => {
      const [pending] = await f.store.passkeys.pending('t', 's');
      assert.equal(pending.short_code, code);
      await won(f.store.passkeys.accept({ claimId: id(), actor: 'op', ...site, pendingId: pending.id, code }));
    };
    api.enrolled = async () => api.accept(await api.register());
    let changes = 0;
    api.change = async (extra = {}) => {
      const operationId = id(), changeId = 'change-' + ++changes;
      await won(f.store.operations.submit({ claimId: operationId, ...site, key: changeId, changeId,
        request: JSON.stringify({ command: 'test-change' }), action: actions.testChange,
        requesterDigest: f.dev.digest, ttl: 60000, enrollmentRevision: 1, policyRevision: 1, ...extra }));
      return { operationId, changeId };
    };
    api.changePage = ({ operationId }, where = site) =>
      api.origin + '/changes/' + where.tenant + '/' + where.site + '/' + operationId;
    api.open = async change => {
      await page.goto(api.changePage(change));
      await page.until('!' + hidden('change') + ' && !document.getElementById("refuse").disabled');
    };
    api.state = async ({ operationId }) => (await f.store.operations.get('t', 's', operationId)).state;
    api.status = expected => page.until(text('status') + '.includes(' + JSON.stringify(expected) + ')');
    api.sql = (statement, ...params) => driver.atomic([{ sql: statement, params }]);
    api.noButtons = async () => assert.ok(await page.value('[...document.querySelectorAll("button")].every(b => b.hidden)'));
    await run(api);
    // N24 and N25: no script error, no dialog, no cookie and no browser storage.
    assert.deepEqual(page.problems, []);
    assert.equal(await page.value('document.cookie + localStorage.length + sessionStorage.length'), '00');
    assert.equal(await page.value('indexedDB.databases().then(all => all.length)'), 0);
  } finally {
    await browser?.close();
    await server?.shutdown();
    db.close();
    await Deno.remove(dir, { recursive: true });
  }
}
const pages = (name, run, options) => Deno.test(name, () => world(run, options));

pages('register: the page names the host, and the keyboard makes a pending passkey', async api => {
  const { page, f } = api, link = await api.link();
  await page.goto(api.registerPage(link));
  await page.until('!' + hidden('register'));
  // The secret leaves the address bar and the history at once.
  assert.equal(await page.value('location.href'), api.origin + '/passkeys/register/t/s');
  assert.equal(await page.value(text('host')), 'localhost');
  assert.equal(await page.value(text('site-address')), 'https://wp.example');
  assert.ok(await page.value('document.getElementById("site-address").getBoundingClientRect().bottom <= ' +
    'document.getElementById("register").getBoundingClientRect().top'));
  assert.ok(await page.value('Boolean(document.getElementById("host").compareDocumentPosition(' +
    'document.getElementById("register")) & Node.DOCUMENT_POSITION_FOLLOWING)'));
  await page.activate('register', 'Space');
  await page.until('!' + hidden('done'));
  assert.equal(await page.value('document.activeElement.id'), 'done-title');
  const code = await page.value(text('code'));
  assert.match(code, /^([0-9a-f]{4}-){3}[0-9a-f]{4}$/);
  assert.equal((await page.credentials()).length, 1);
  await api.accept(code);
  assert.equal((await f.store.passkeys.list('t', 's')).length, 1);
  // The secret was sent in a body of this origin only, never in an address or a Referer.
  assert.ok(page.requests.length >= 5);
  for (const request of page.requests) {
    assert.ok(!request.url.includes(link) || request.url.endsWith('/passkeys/register/t/s'), request.url);
    assert.ok(!JSON.stringify(request.headers).includes(link));
    // no-referrer: the header is absent, or the browser reports it as empty.
    assert.ok(!request.headers.Referer, request.url);
  }
});

pages('register: with no link there is no button, and a used link is refused', async api => {
  const { page } = api;
  await page.goto(api.origin + '/passkeys/register/t/s');
  await api.status('Open the one-time link');
  assert.ok(await page.value(hidden('register')));
  const link = await api.link();
  await page.goto(api.registerPage(link));
  await page.activate('register');
  await page.until('!' + hidden('done'));
  await page.goto(api.registerPage(link));
  await api.status('The service refused this');
  assert.ok(await page.value(hidden('register') + ' && ' + hidden('address')));
  assert.equal((await page.credentials()).length, 1);
});

pages('wrong site: a link and a change of one site are refused on another', async api => {
  const { page, f } = api, other = { tenant: 't', site: 's2' };
  await won(f.store.enrollments.set({ claimId: id(), actor: 'op', ...other, adminOrigin: 'https://other.example',
    state: 'active', expectedRevision: 0 }));
  await page.goto(api.registerPage(await api.link(), other));
  await api.status('The service refused this');
  assert.ok(await page.value(hidden('register')));
  assert.equal((await page.credentials()).length, 0);
  const change = await api.change();
  await page.goto(api.changePage(change, other));
  await api.status('different site');
  await api.noButtons();
  assert.ok(await page.value(hidden('change')));
  // Control: the same change opens on its own site.
  await api.open(change);
  assert.equal(await api.state(change), 'queued');
});

pages('confirm: the site and every item stand above the button, and the keyboard confirms', async api => {
  const { page } = api;
  await api.enrolled();
  const change = await api.change();
  await api.open(change);
  assert.equal(await page.value(text('site-address')), 'https://wp.example');
  assert.equal(await page.value(text('items')), 'Packages in this change: 0');
  assert.ok(!await page.value(hidden('test-note')));
  assert.match(await page.value('document.body.innerText'), /This is a test change. It has no package and starts no work./);
  assert.match(await page.value(text('request')), /command.*test-change/);
  for (const before of ['site-address', 'items', 'request', 'details']) {
    for (const button of ['confirm', 'refuse']) {
      assert.ok(await page.value('document.getElementById("' + before + '").getBoundingClientRect().bottom <= ' +
        'document.getElementById("' + button + '").getBoundingClientRect().top'), before + ' above ' + button);
    }
  }
  assert.equal(await api.state(change), 'queued');
  // Stored values are plain text, the site address is the largest, and only the
  // main action is filled.
  const look = (selector, property) => page.value('[...document.querySelectorAll("' + selector +
    '")].map(node => getComputedStyle(node).' + property + ')');
  assert.ok((await look('.stored', 'borderTopWidth')).every(width => width === '0px'));
  const sizes = (await look('#change dd:not(#site-address)', 'fontSize')).map(parseFloat);
  assert.ok(parseFloat((await look('#site-address', 'fontSize'))[0]) > Math.max(...sizes));
  assert.notEqual((await look('#confirm', 'backgroundColor'))[0], 'rgba(0, 0, 0, 0)');
  assert.equal((await look('#refuse', 'backgroundColor'))[0], 'rgba(0, 0, 0, 0)');
  await page.activate('confirm');
  await page.until('!' + hidden('done'));
  assert.equal(await page.value(text('done-title')), 'Confirmed');
  assert.equal(await page.value('document.activeElement.id'), 'done-title');
  assert.equal(await api.state(change), 'completed');
  assert.match(await page.value(text('done-text')), /is completed. It started no work/);
  assert.equal(await page.value('document.getElementById("back").href'),
    'https://wp.example/?pagefeather_change=' + change.changeId);
  await api.noButtons();
});

pages('refuse: the keyboard refuses the change', async api => {
  const { page } = api;
  await api.enrolled();
  const change = await api.change();
  await api.open(change);
  await page.activate('refuse', 'Space');
  await page.until('!' + hidden('done'));
  assert.equal(await page.value(text('done-title')), 'Refused');
  assert.equal(await api.state(change), 'refused');
  await api.noButtons();
});

pages('expired: an old change shows nothing to confirm, and one that expires on the page is refused', async api => {
  const { page } = api;
  await api.enrolled();
  const past = 'UPDATE operations SET expires_at = 1 WHERE id = ?';
  const open = await api.change();
  await api.open(open);
  await api.sql(past, open.operationId);
  await page.activate('confirm');
  await api.status('The service refused this');
  assert.equal(await api.state(open), 'queued');
  // The next try reads the record again.
  await page.activate('confirm');
  await api.status('It may have expired');
  await api.noButtons();
  const old = await api.change();
  await api.sql(past, old.operationId);
  await page.goto(api.changePage(old));
  await api.status('It may have expired');
  await api.noButtons();
  assert.ok(await page.value(hidden('change')));
});

pages('screen reader: the pages give names to the heading, the buttons, the status and the link', async api => {
  const { page } = api;
  const named = (nodes, role, name) => assert.ok(nodes.some(node => node.role === role && node.name === name),
    role + ' ' + name + ' in ' + JSON.stringify(nodes.filter(node => node.role === role)));
  await page.goto(api.registerPage(await api.link()));
  await page.until('!' + hidden('register'));
  let nodes = await page.accessible();
  named(nodes, 'heading', 'Register a passkey');
  named(nodes, 'button', 'Register a passkey');
  assert.ok(nodes.some(node => node.role === 'main') && nodes.some(node => node.role === 'status'));
  assert.equal(await page.value('document.documentElement.lang'), 'en');
  await page.activate('register');
  await page.until('!' + hidden('done'));
  await api.accept(await page.value(text('code')));
  await api.open(await api.change());
  nodes = await page.accessible();
  named(nodes, 'heading', 'Confirm a change');
  named(nodes, 'heading', 'Site');
  named(nodes, 'heading', 'Items');
  named(nodes, 'button', 'Confirm with passkey');
  named(nodes, 'button', 'Refuse this change');
  assert.equal(await page.value('document.getElementById("status").getAttribute("role")'), 'status');
  await page.activate('confirm');
  await page.until('!' + hidden('done'));
  nodes = await page.accessible();
  named(nodes, 'heading', 'Confirmed');
  named(nodes, 'link', 'Return to the site');
});

pages('hostile package text is shown as marked text, cut and with no control or direction character', async api => {
  const { page } = api;
  const markup = '<img src=x onerror=alert(1)><script>alert(2)</script><a href="https://evil.example">ok</a>';
  const change = await api.change({ request: JSON.stringify({ command: 'test-change', label: markup,
    '<b>key</b>': 'a\u202Egpj.exe\u0000\u200B\u2028b', long: 'x'.repeat(5000), nested: { deep: '<i>no</i>' } }) });
  await page.goto(api.changePage(change) + '?return=https://evil.example&site=s2');
  await page.until('!' + hidden('change'));
  const rows = await page.value('[...document.querySelectorAll("#request dd.stored")].map(node => node.textContent)');
  assert.equal(rows[1], markup);
  assert.equal(rows[2], 'a\\u202Egpj.exe\\u0000\\u200B\\u2028b');
  assert.equal(rows[3], 'x'.repeat(200));
  assert.equal(rows[4], '{"deep":"<i>no</i>"}');
  assert.ok(await page.value('[...document.querySelectorAll("#request dd.stored")].every(node => node.className === "stored")'));
  assert.ok(await page.value('document.querySelector("#request dt:nth-of-type(3)").textContent === "<b>key</b>"'));
  assert.equal(await page.value('document.querySelectorAll("main img, main script, main b, main i, main a[href]").length'), 0);
  assert.ok(!(await page.value('document.body.innerHTML')).includes('\u202E'));
  // Nothing outside the management origin was asked for.
  assert.ok(page.requests.every(request => request.url.startsWith(api.origin) || request.url === 'about:blank'),
    JSON.stringify(page.requests.map(request => request.url)));
});

pages('a change that the page cannot show in full, or that needs two people, has no confirm button', async api => {
  const { page, f } = api;
  const many = Object.fromEntries(Array.from({ length: 21 }, (_, at) => ['k' + at, at]));
  await won(f.store.grants.add(f.grant('dev', actions.packagesWrite)));
  for (const extra of [{ request: JSON.stringify(many) },
    { action: actions.packagesWrite, request: JSON.stringify({ packages: ['one'] }) }]) {
    await api.open(await api.change(extra));
    assert.ok(await page.value(hidden('confirm') + ' && !' + hidden('refuse')));
    assert.match(await page.value(text('blocked')), /cannot show all of this change/);
  }
  assert.ok(await page.value(hidden('test-note')));
  await won(f.store.policies.set({ claimId: id(), actor: 'op', ...site, selfConfirm: false, expectedRevision: 1 }));
  await api.open(await api.change({ policyRevision: 2 }));
  assert.ok(await page.value(hidden('confirm') + ' && !' + hidden('refuse')));
  assert.match(await page.value(text('blocked')), /needs a second person/);
}, { accepts: [actions.testChange, actions.packagesWrite] });

pages('a host shows no change other than the test change', async api => {
  const { page, f } = api;
  await won(f.store.grants.add(f.grant('dev', actions.packagesWrite)));
  await page.goto(api.changePage(await api.change({ action: actions.packagesWrite, request: '{"packages":["one"]}' })));
  await api.status('This change cannot be shown');
  await api.noButtons();
  assert.ok(await page.value(hidden('change')));
});

pages('a cancelled passkey request changes nothing and can be tried again', async api => {
  const { page } = api;
  await api.enrolled();
  const change = await api.change();
  await api.open(change);
  await page.value('window.real = navigator.credentials.get.bind(navigator.credentials); ' +
    'navigator.credentials.get = () => Promise.reject(new DOMException("no", "NotAllowedError")); true');
  await page.activate('confirm');
  await api.status('did not finish');
  assert.equal(await api.state(change), 'queued');
  await page.value('navigator.credentials.get = window.real; true');
  await page.activate('confirm');
  await page.until('!' + hidden('done'));
  assert.equal(await api.state(change), 'completed');
});

// The reply to a finish step is lost after the store did the work.
const lose = step => handler => async request => {
  const response = await handler(request);
  return request.url.endsWith(step) ? new Response('lost', { status: 502 }) : response;
};
pages('a lost reply says that the result is not known and offers no second try', async api => {
  const { page } = api;
  await api.enrolled();
  const change = await api.change();
  await api.open(change);
  await page.activate('confirm');
  await api.status('The result is not known');
  await api.noButtons();
  assert.equal(await api.state(change), 'completed');
}, { wrap: lose('decision/finish') });

pages('a lost reply to a registration says that the result is not known', async api => {
  const { page } = api;
  await page.goto(api.registerPage(await api.link()));
  await page.activate('register');
  await api.status('The result is not known');
  assert.ok(await page.value(hidden('register') + ' && ' + hidden('done')));
}, { wrap: lose('registration/finish') });

// A later read of the change differs from the one on the page.
const changeSecondRead = handler => {
  let reads = 0;
  return async request => {
    const response = await handler(request);
    if (!request.url.endsWith('/decision/begin') || ++reads < 2) return response;
    const body = await response.json();
    body.change.digest = 'f'.repeat(64);
    return Response.json(body);
  };
};
pages('a change that differs from the one shown is shown again before any passkey request', async api => {
  const { page } = api;
  await api.enrolled();
  const change = await api.change();
  await api.open(change);
  await page.activate('refuse');
  await api.status('not the same as the one shown');
  assert.match(await page.value(text('details')), /f{64}/);
  assert.equal(await api.state(change), 'queued');
}, { wrap: changeSecondRead });

// Open one test change with this request, and read what the page shows.
async function shownRequest(api, request) {
  // One person has a limit of queued changes, so end the earlier ones.
  await api.sql("UPDATE operations SET state = 'refused' WHERE state = 'queued'");
  await api.open(await api.change({ request: JSON.stringify(request) }));
  const all = selector => api.page.value('[...document.querySelectorAll("#request ' + selector +
    '")].map(node => node.textContent)');
  return { names: await all('dt'), values: await all('dd.stored'), marks: await all('dd.mark'),
    confirm: !await api.page.value(hidden('confirm')), refuse: !await api.page.value(hidden('refuse')),
    blocked: await api.page.value(text('blocked')) };
}
function noConfirm(view, mark) {
  assert.ok(!view.confirm && view.refuse, 'no confirm button, and refuse stays');
  assert.match(view.blocked, /cannot show this change exactly/);
  assert.match(view.marks.join(), mark);
}

pages('not exact: a cut value, name or nested value has no confirm button', async api => {
  await api.enrolled();
  const long = await shownRequest(api, { label: 'a'.repeat(250) });
  noConfirm(long, /Cut\./);
  assert.deepEqual(long.values, ['a'.repeat(200)]);
  noConfirm(await shownRequest(api, { ['n'.repeat(100)]: 'v' }), /Cut\./);
  noConfirm(await shownRequest(api, { nested: { deep: 'd'.repeat(400) } }), /Cut\./);
  // Refuse stays possible.
  await api.page.activate('refuse');
  await api.page.until('!' + hidden('done'));
  assert.equal(await api.page.value(text('done-title')), 'Refused');
});

pages('not exact: two hidden characters look different, and neither change can be confirmed', async api => {
  const first = await shownRequest(api, { label: 'a\u200Bb' }), second = await shownRequest(api, { label: 'a\u200Cb' });
  assert.deepEqual([first.values, second.values], [['a\\u200Bb'], ['a\\u200Cb']]);
  noConfirm(first, /shown as codes/);
  noConfirm(second, /shown as codes/);
  for (const request of [{ label: 'a\u00A0b' }, { label: 'a\u034Fb' }, { ['a\u200Bb']: 'v' },
    { nested: { deep: 'a\u200Bb' } }]) noConfirm(await shownRequest(api, request), /shown as codes/);
});

pages('a value that ends in the cut words, and text that reads as data, do not look like the real thing', async api => {
  const plain = await shownRequest(api, { label: 'short [cut]' });
  assert.deepEqual([plain.values, plain.marks, plain.confirm], [['short [cut]'], [], true]);
  const words = await shownRequest(api, { label: '{"a":1}' }), data = await shownRequest(api, { label: { a: 1 } });
  assert.deepEqual(words.values, data.values);
  assert.deepEqual([words.marks, data.marks], [[], ['Data, not text.']]);
});

pages('not exact: a request that is not a plain object has no confirm button', async api => {
  for (const request of [[1, 2], 'text', 7, null]) {
    const view = await shownRequest(api, request);
    assert.ok(!view.confirm && view.refuse, JSON.stringify(request));
    assert.match(view.blocked, /cannot show this change exactly/);
  }
  assert.ok((await shownRequest(api, { value: [1, 2] })).confirm);
});

pages('not exact: an end space, a double space or a blank character has no confirm button', async api => {
  for (const request of [{ label: ' a' }, { label: 'a ' }, { label: 'a  b' }, { ' a': 'v' }, { nested: { a: 'a  b' } }]) {
    noConfirm(await shownRequest(api, request), /two spaces together/);
  }
  for (const label of ['a\u2800b', 'a\uFFFCb']) noConfirm(await shownRequest(api, { label }), /shown as codes/);
});

pages('not exact: only the usual form of an accent can be confirmed', async api => {
  noConfirm(await shownRequest(api, { label: 'cafe\u0301' }), /unusual form/);
  noConfirm(await shownRequest(api, { ['cafe\u0301']: 'v' }), /unusual form/);
});

pages('other languages: a usual text stays confirmable, and a long name wraps', async api => {
  for (const label of ['caf\u00E9 cr\u00E8me', '\u65E5\u672C\u8A9E', '\u0645\u0631\u062D\u0628\u0627 \u0628\u0643']) {
    const view = await shownRequest(api, { label });
    assert.deepEqual([view.values, view.marks, view.confirm], [[label], [], true]);
  }
  await api.page.call('Emulation.setDeviceMetricsOverride', { width: 320, height: 640, deviceScaleFactor: 1, mobile: false });
  assert.ok((await shownRequest(api, { ['n'.repeat(64)]: 'v' })).confirm);
  assert.ok(await api.page.value('document.documentElement.scrollWidth <= document.documentElement.clientWidth'));
});

// Change one member of the reply of one route.
const rewrite = (step, change) => handler => async request => {
  const response = await handler(request);
  if (!request.url.endsWith(step)) return response;
  const body = await response.json();
  change(body);
  return Response.json(body);
};
pages('return link: an http address gets no link', async api => {
  const change = await confirmCounted(api);
  assert.equal(await api.state(change), 'completed');
  assert.ok(await api.page.value(hidden('back') + ' && !document.getElementById("back").hasAttribute("href")'));
}, { wrap: rewrite('decision/finish', body => body.adminOrigin = 'http://wp.example') });

pages('a reply with no change shows a plain error and no button', async api => {
  await api.enrolled();
  await api.page.goto(api.changePage(await api.change()));
  await api.status('cannot read the reply');
  await api.noButtons();
  assert.ok(await api.page.value(hidden('change')));
}, { wrap: rewrite('decision/begin', body => delete body.change) });

// Count the passkey requests of the page, and confirm one test change.
async function confirmCounted(api) {
  const { page } = api;
  await api.enrolled();
  const change = await api.change();
  await api.open(change);
  await page.value('window.asked = 0; window.real = navigator.credentials.get.bind(navigator.credentials); ' +
    'navigator.credentials.get = options => { window.asked++; return window.real(options); }; true');
  page.requests.length = 0;
  await page.activate('confirm');
  await page.until('!' + hidden('done'));
  return change;
}
const finishes = page => page.requests.filter(request => request.url.endsWith('/decision/finish'));
// The same body each time, and no second passkey request.
async function sameReply(api, count) {
  const sent = finishes(api.page);
  assert.equal(sent.length, count);
  assert.ok(sent[0].postData && sent.every(request => request.postData === sent[0].postData));
  assert.equal(await api.page.value('window.asked'), 1);
}

pages('not final: the page sends the same reply again until the test change is completed', async api => {
  const { page } = api, change = await confirmCounted(api);
  await sameReply(api, 3);
  assert.equal(await api.state(change), 'completed');
  assert.match(await page.value(text('done-text')), /is completed. It started no work/);
  await api.noButtons();
}, { failedEnds: 2 });

// The reply to one repeat is lost.
const loseSecond = handler => {
  let finished = 0;
  return async request => request.url.endsWith('/decision/finish') && ++finished === 2
    ? new Response('lost', { status: 502 }) : handler(request);
};
pages('not final: a repeat that gets no reply is followed by another one', async api => {
  const { page } = api, change = await confirmCounted(api);
  await sameReply(api, 3);
  assert.equal(await api.state(change), 'completed');
  assert.match(await page.value(text('done-text')), /is completed/);
}, { failedEnds: 1, wrap: loseSecond });

pages('not final: after a limit of tries the page stops and shows the real state', async api => {
  const { page } = api, change = await confirmCounted(api);
  await sameReply(api, 4);
  assert.equal(await api.state(change), 'running');
  assert.equal(await page.value(text('done-title')), 'Confirmed');
  assert.match(await page.value(text('done-text')), /did not report the end.*last reported state is running/);
  await api.noButtons();
  await new Promise(resolve => setTimeout(resolve, 5000));
  assert.equal(finishes(page).length, 4);
}, { failedEnds: Infinity });

// The reply to each repeat is lost.
const loseRepeats = handler => {
  let finished = 0;
  return async request => {
    const response = await handler(request);
    return request.url.endsWith('/decision/finish') && ++finished > 1 ? new Response('lost', { status: 502 }) : response;
  };
};
pages('not final: with no reply to any repeat, the page keeps the last reported state and the return link', async api => {
  const { page } = api, change = await confirmCounted(api);
  await sameReply(api, 4);
  assert.match(await page.value(text('done-text')), /last reported state is running/);
  assert.equal(await page.value('document.getElementById("back").href'),
    'https://wp.example/?pagefeather_change=' + change.changeId);
}, { failedEnds: 1, wrap: loseRepeats });

// Take every live challenge of one operation or one link, as other requests can.
async function fill(begin, count) {
  for (let i = 0; i < count; i++) assert.equal((await begin()).kind, 'ok');
}
// The stated time is now plus the wait, and the page sends nothing more by itself.
async function limited(api, action, most = 300) {
  await api.status('Too many passkey requests are open');
  const message = await api.page.value(text('status'));
  const stated = /Wait (\d+) seconds, until (\d\d):(\d\d):(\d\d) UTC/.exec(message);
  assert.ok(stated && message.endsWith(action + '.'), message);
  const seconds = +stated[1], day = 86400, at = stated[2] * 3600 + +stated[3] * 60 + +stated[4];
  const wait = (at - Math.floor(Date.now() / 1000) % day + day) % day;
  assert.ok(seconds > most - 30 && seconds <= most && Math.abs(wait - seconds) <= 5, message);
  const begins = () => api.page.requests.filter(request => request.url.endsWith('/begin')).length;
  assert.equal(begins(), 1);
  await new Promise(resolve => setTimeout(resolve, 1500));
  assert.equal(begins(), 1);
}
const expireChallenges = api => api.sql('UPDATE challenges SET expires_at = 1');

pages('limit at the registration page: it says when, and shows the address before any passkey', async api => {
  const { page, flow } = api, link = await api.link();
  await fill(() => flow.beginRegistration({ ...site, link }), 5);
  await page.goto(api.registerPage(link));
  await limited(api, 'press the button again');
  await expireChallenges(api);
  await page.activate('register');
  await api.status('Check the WordPress admin address');
  assert.equal(await page.value(text('site-address')), 'https://wp.example');
  assert.equal((await page.credentials()).length, 0);
  await page.activate('register');
  await page.until('!' + hidden('done'));
});

pages('limit at the load of a change: it says when and offers no button', async api => {
  const { page, flow } = api;
  await api.enrolled();
  const change = await api.change();
  await fill(() => flow.beginDecision({ ...site, operationId: change.operationId, purpose: 'confirm' }), 5);
  page.requests.length = 0;
  await page.goto(api.changePage(change));
  await limited(api, 'load this page again');
  await api.noButtons();
  assert.ok(await page.value(hidden('change')));
});

pages('limit at a second try on a change: it says when and keeps the buttons', async api => {
  const { page, flow } = api;
  await api.enrolled();
  const change = await api.change();
  await api.open(change);
  await fill(() => flow.beginDecision({ ...site, operationId: change.operationId, purpose: 'confirm' }), 4);
  await page.value('navigator.credentials.get = () => Promise.reject(new DOMException("no", "NotAllowedError")); true');
  await page.activate('confirm');
  await api.status('did not finish');
  page.requests.length = 0;
  // The oldest request ends sooner, so the page must state the wait of the service.
  await api.sql('UPDATE challenges SET expires_at = expires_at - 200000');
  // A cancelled request keeps its challenge. The other decision needs a new one.
  await page.activate('refuse');
  await limited(api, 'press the button again', 100);
  assert.ok(await page.value('[...document.querySelectorAll("#confirm, #refuse")].every(b => !b.hidden && !b.disabled)'));
  assert.equal(await api.state(change), 'queued');
});
