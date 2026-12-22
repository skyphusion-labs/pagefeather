// The store operations that install needs, on a provider database: ready, version, setup, read, migrate,
// accepts and refuses. They arrive with the store drivers of #3864. Until then each command that needs
// the store stops here, before it calls a provider.
import { refuse } from './record.mjs';

export const unwiredStore = Object.freeze({
  ready: () => refuse('store_not_wired: this package has no store driver for a hosted database yet. Nothing was run.'),
});
