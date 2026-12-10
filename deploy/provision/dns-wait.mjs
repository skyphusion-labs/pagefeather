// Wait for a new site's host name to resolve on a PUBLIC resolver before the first request to it (pagefeather#1813).
// The CLI writes the routing record, then installs over https. If the operator's own resolver asks before the record is
// public, it caches NXDOMAIN (the zone SOA minimum can be 1800 s) and every retry fails the same way. So the first
// lookup waits for a DoH answer (Cloudflare, application/dns-json). Nothing here is a secret: a public GET of a host name.
export const DOH_URL = 'https://cloudflare-dns.com/dns-query';

export const DNS_FLUSH_HINT = 'If this machine cached a failed lookup, flush its resolver cache and try again (macOS: sudo dscacheutil -flushcache; sudo killall -HUP mDNSResponder. Linux with systemd-resolved: resolvectl flush-caches).';

async function answered(hostname, type, fetchImpl, signal) {
  try {
    const res = await fetchImpl(`${DOH_URL}?name=${encodeURIComponent(hostname)}&type=${type}`, { headers: { accept: 'application/dns-json' }, signal });
    if (!res || !res.ok) return false;
    const j = await res.json();
    const want = type === 'A' ? 1 : 28;
    return Boolean(j && j.Status === 0 && Array.isArray(j.Answer) && j.Answer.some((a) => a && a.type === want));
  } catch { return false; }
}

// Polls until an A or AAAA answer, or the time is up. Returns { ok, polls, waitedMs }. fetchImpl, sleep and now are
// injectable so a test runs with no network and no wait.
export async function waitForDns(hostname, { fetchImpl = fetch, timeoutMs = 180000, intervalMs = 3000, log = () => {}, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now } = {}) {
  const start = now();
  let polls = 0, waitedMs = 0;
  while (waitedMs < timeoutMs) {
    polls++;
    const controller = new AbortController();
    // Keep the timer active until both response bodies finish. Node limits a timer to 2^31 - 1 ms.
    const timer = setTimeout(() => controller.abort(), Math.min(timeoutMs - waitedMs, 2 ** 31 - 1));
    let answers;
    try {
      answers = await Promise.all(['A', 'AAAA'].map((type) => answered(hostname, type, fetchImpl, controller.signal)));
    } finally {
      clearTimeout(timer);
    }
    waitedMs = now() - start;
    if (answers.some(Boolean)) return { ok: true, polls, waitedMs };
    if (waitedMs + intervalMs > timeoutMs) break;
    log(`dns: waiting for ${hostname} to resolve on a public resolver (${Math.round(waitedMs / 1000)}s of ${Math.round(timeoutMs / 1000)}s)`);
    await sleep(intervalMs);
    waitedMs = now() - start;
  }
  return { ok: false, polls, waitedMs };
}
