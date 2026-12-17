// The PHP dependencies declare File subclasses when the bundle loads.
if (typeof globalThis.File !== 'function') {
	globalThis.File = class File extends Blob {
		constructor(parts, name, options = {}) {
			super(parts, options);
			Object.defineProperties(this, {
				name: { value: String(name) },
				lastModified: { value: Number(options.lastModified ?? Date.now()) },
			});
		}

		get [Symbol.toStringTag]() {
			return 'File';
		}
	};
}
