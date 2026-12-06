// OPcache shared memory for a runtime (#610). Measured on #610 (lean engine, local, one run per size, the empty-OPcache
// compile path): on the WooCommerce sample store 48 MB is full after the storefront alone (810 scripts on the file-cache
// fallback), and 64 MB lowers the peak heap 113 to 110 MiB with 196 fallbacks. On plain WordPress 48 MB holds every
// script with 20 MB spare, and 64 MB would cost 14 MiB of peak for nothing (75 to 89 MiB). The shared memory is
// reserved inside the wasm memory whether it is used or not, so the size follows the site: a STORE gets 64 (the deploy
// paths render OPCACHE_MC = "64" when the build primes WooCommerce), every other site 48. Exactly "64" is accepted;
// anything else is 48, never an unmeasured size. An explicit PHP_INI opcache.memory_consumption still wins (index.js
// spreads PHP_INI last).
// A STORE on a split pack index (pagefeather#1553, #582 piece 1 exit): 32 by DEFAULT (an explicit OPCACHE_MC=64 still gets 64). OPcache maps its whole segment at startup, so the peak
// follows this size, not how lazy the bodies are. Measured on pfbwk (WfP kind a, big Woo sample store, 2 runs x 30 admin screens):
// 32 MiB peaks at 81 to 83 MiB x-wasm-mib against 96 to 101 at 48, holds every script (5.6 to 7.6 MiB free, 0 wasted), 0 non-ok
// outcomes. 24 MiB was full. Measured on ONE store's admin screens: a store with more plugins may fill 32 MiB, and a full OPcache
// is slower (it compiles the overflow), not broken. The runtime reads "split" and "store" off the pack index itself (a split
// file, and a WooCommerce file), because kind a renders no OPCACHE_MC.
export function isSplitStoreIndex(index) {
	const names = index && index.files ? Object.keys(index.files) : [];
	const split = names.some((n) => index.files[n].length > 2);
	return split && names.some((n) => n.includes('/plugins/woocommerce/'));
}
export function opcacheMemoryMib(env, index) {
	if (env && env.OPCACHE_MC === '64') return '64'; // an explicit size wins over the split-store default
	return isSplitStoreIndex(index) ? '32' : '48';
}
