// Deploy-owned R2 prefixes (#1729). The deploy tool writes the recorded build and settings
// (_build/settings.json, _build/inputs.json) straight to the bucket, not through the Worker.
// The R2 op path (r2opInner) takes the key PHP sends, so a write, a copy target, a move source
// or a delete must not land under such a prefix. Reads stay: this guards mutation only.

export const DEPLOY_OWNED_PREFIXES = ['_build'];

// The key as the guard judges it: percent-decoded to a fixed point (bounded), backslashes as
// slashes, then split on '/', dropping empty and '.' segments and resolving '..'. Case folds
// so a differently cased spelling cannot slip past. A malformed escape is kept as written.
export function normalizeKey(key) {
	let s = String(key == null ? '' : key);
	for (let i = 0; i < 8; i++) {
		let d;
		try {
			d = decodeURIComponent(s);
		} catch {
			d = s.replace(/%([0-9a-f]{2})/gi, (m, h) => String.fromCharCode(parseInt(h, 16)));
		}
		if (d === s) break;
		s = d;
	}
	const out = [];
	for (const seg of s.replace(/\\/g, '/').split('/')) {
		if (seg === '' || seg === '.') continue;
		if (seg === '..') out.pop();
		else out.push(seg.toLowerCase());
	}
	return out.join('/');
}

// True when the key is, or is under, a deploy-owned prefix, judged as written (R2 keys are literal,
// so '_build/../x' is an object under _build/) OR as normalized (a spelling that resolves into it).
export function isDeployOwned(key) {
	const raw = String(key == null ? '' : key);
	const n = normalizeKey(raw);
	return DEPLOY_OWNED_PREFIXES.some((p) => raw === p || raw.startsWith(p + '/') || n === p || n.startsWith(p + '/'));
}

// The answer for a refused mutation, or null when the key is free to change.
export function refuseDeployOwned(key) {
	return isDeployOwned(key) ? { ok: false, error: 'r2 key is deploy-owned' } : null;
}

// The keys an op would change, in the order it changes them. Reads (get, head, info, list,
// the source of a plain copy) change nothing. A move deletes its source.
export function mutatedKeys(op) {
	switch (op && op.op) {
		case 'put':
		case 'delete':
		case 'reserve':
			return [op.key];
		case 'copy':
			return op.move ? [op.to, op.from] : [op.to];
		case 'image':
			return op.dest ? [op.dest] : [];
		case 'images':
			return (op.jobs || []).filter((j) => j && j.dest).map((j) => j.dest);
		default:
			return [];
	}
}

// The first refusal for an op, or null.
export function refuseOp(op) {
	for (const k of mutatedKeys(op)) {
		const r = refuseDeployOwned(k);
		if (r) return r;
	}
	return null;
}
