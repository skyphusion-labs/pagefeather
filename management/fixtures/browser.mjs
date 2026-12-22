// A small Chrome DevTools Protocol driver for the page tests, with no dependency.
// It starts one headless Chrome with an empty profile and removes it on close.
// PF_CHROME is the path of the browser, when it is not in a usual place.
import { existsSync } from 'node:fs';

const candidates = ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'];

function chromePath() {
  const found = Deno.env.get('PF_CHROME') ?? candidates.find(path => existsSync(path));
  // A missing browser is a failure, never a skip.
  if (!found) throw new Error('Install Google Chrome, or set PF_CHROME to a Chrome or Chromium binary');
  return found;
}

async function endpoint(stderr) {
  const reader = stderr.pipeThrough(new TextDecoderStream()).getReader();
  let text = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) throw new Error('Chrome ended before it listened: ' + text.slice(-2000));
    text += value;
    const found = /DevTools listening on (ws:\S+)/.exec(text);
    if (found) {
      // Read the rest, so that Chrome does not block on a full pipe.
      const rest = (async () => { while (!(await reader.read()).done); })();
      return { url: found[1], rest };
    }
  }
}

export async function launch() {
  const profile = await Deno.makeTempDir({ prefix: 'pf-chrome-' });
  const child = new Deno.Command(chromePath(), {
    args: ['--headless=new', '--remote-debugging-port=0', '--user-data-dir=' + profile, '--no-first-run',
      '--no-default-browser-check', '--use-mock-keychain', '--password-store=basic', '--disable-gpu',
      '--disable-background-networking', '--disable-component-update', '--disable-sync',
      // A CI runner does not let Chrome make its sandbox. It loads only the server of the test.
      ...(Deno.build.os === 'linux' ? ['--no-sandbox'] : []), 'about:blank'],
    stdin: 'null', stdout: 'null', stderr: 'piped',
  }).spawn();
  // A Chrome that hangs at its start must fail the test, not stop the whole suite.
  const late = setTimeout(() => child.kill('SIGKILL'), 60000);
  const { url, rest } = await endpoint(child.stderr).finally(() => clearTimeout(late));
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  const waiting = new Map(), listeners = [];
  let next = 0;
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    if (!message.id) return listeners.forEach(listener => listener(message));
    const { resolve, reject, method } = waiting.get(message.id);
    waiting.delete(message.id);
    if (message.error) reject(new Error(method + ': ' + message.error.message));
    else resolve(message.result);
  };
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    waiting.set(++next, { resolve, reject, method });
    socket.send(JSON.stringify({ id: next, method, params, sessionId }));
  });

  // One tab with its own virtual authenticator.
  async function tab() {
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const call = (method, params) => send(method, params, sessionId);
    const problems = [], requests = [], responses = [];
    listeners.push(({ method, params, sessionId: from }) => {
      if (from !== sessionId) return;
      if (method === 'Runtime.exceptionThrown') problems.push(params.exceptionDetails.text + ' ' +
        (params.exceptionDetails.exception?.description ?? ''));
      if (method === 'Page.javascriptDialogOpening') problems.push('dialog: ' + params.message);
      if (method === 'Network.requestWillBeSent') requests.push(params.request);
      if (method === 'Network.responseReceived') responses.push(params.response);
    });
    for (const domain of ['Page', 'Runtime', 'Network']) await call(domain + '.enable');
    await call('WebAuthn.enable');
    const { authenticatorId } = await call('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2',
      transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true,
      automaticPresenceSimulation: true } });

    const value = async expression => {
      const result = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? 'evaluate');
      return result.result.value;
    };
    async function until(expression, label = expression) {
      for (let left = 400; left; left--) {
        // A navigation can end the context between two reads.
        try { if (await value(expression)) return; } catch { /* read again */ }
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      throw new Error('Not reached: ' + label + '\nPage: ' + await value('document.body.innerText') +
        '\nProblems: ' + problems.join('; '));
    }
    const keys = { Tab: [9, 'Tab', ''], Enter: [13, 'Enter', '\r'], Space: [32, ' ', ' '] };
    async function press(code) {
      const [windowsVirtualKeyCode, key, text] = keys[code];
      await call('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', code, key, text, windowsVirtualKeyCode });
      await call('Input.dispatchKeyEvent', { type: 'keyUp', code, key, windowsVirtualKeyCode });
    }
    return {
      call, value, until, press, problems, requests, responses,
      async goto(address) {
        await call('Page.navigate', { url: 'about:blank' });
        await call('Page.navigate', { url: address });
        await until('location.href !== "about:blank" && document.readyState === "complete"', 'load ' + address);
      },
      // Move with Tab only, then activate with a key, as a person with no pointer does.
      async activate(id, key = 'Enter') {
        for (let left = 30; left; left--) {
          if (await value('document.activeElement?.id === ' + JSON.stringify(id))) return press(key);
          await press('Tab');
        }
        throw new Error('The keyboard does not reach #' + id);
      },
      // The names that a screen reader gets.
      async accessible() {
        const { nodes } = await call('Accessibility.getFullAXTree');
        return nodes.filter(node => !node.ignored)
          .map(node => ({ role: node.role?.value, name: node.name?.value ?? '' }));
      },
      credentials: () => call('WebAuthn.getCredentials', { authenticatorId }).then(result => result.credentials),
    };
  }

  return { tab, async close() {
    await send('Browser.close').catch(() => {});
    socket.close();
    await child.status;
    await rest;
    await Deno.remove(profile, { recursive: true }).catch(() => {});
  } };
}
