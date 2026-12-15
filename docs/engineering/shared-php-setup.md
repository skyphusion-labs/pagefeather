# Share PHP setup across Cloudflare and Deno

Pagefeather runs the same PHP engine on Cloudflare Workers, local Deno, and Bunny Edge Scripting. All three hosts already share the lazy ZIP filesystem and PHP request guards. Each still assembles the WordPress request handler and sets the authentication salts in its own boot path.

The first change should share the setup that follows PHP instantiation. It should run through the existing boot path on every host and preserve the behavior of each deployed configuration. The comparison comes from the [Cloudflare boot stack](https://github.com/skyphusion-labs/pagefeather/pull/2487), the [local Deno host](../../runtime/deno/serve.mjs), and the [Bunny site host](https://github.com/skyphusion-labs/pagefeather/blob/9a1a4f06/research/bunny-edge/site.mjs).

## First pull request

- Reuse the [Web Crypto salt helper](https://github.com/skyphusion-labs/pagefeather/pull/2514) in local Deno and Bunny. Derive the same eight constants from the same secret and key names. Keep how each host reads and validates its secret, including the Cloudflare behavior for an unset secret.
- Put the common setup in `runtime/php-setup.mjs`. Use small functions for installing the existing Basic Auth and `PHP_SELF` helpers, applying the strict filesystem lookup, and constructing `PHPRequestHandler`. Take the PHP instance, filesystem, handler constructor, document root, and origin as explicit inputs where needed. This lets each host load its own PHP package and keeps the shared module independent of platform APIs.
- Use the same handler options on all three paths. Set `cookieStore` to `false` and redirect missing files internally to `/index.php`. Keep each host's URL-level PHP source filter in its request entry point.

Each caller keeps its current order of operations. Cloudflare runs the remote site pack self-check before it registers the epoch-scoped PHP message handler and builds the request handler. Local Deno calls its optional `configure` hook after applying the filesystem guard and before building the handler. Bunny keeps its engine-only exit and layers its scheduled-job restriction on `wp-cron.php` over the shared filesystem guard. Each host also keeps its own WordPress flags, asset loading, locks, and runtime retirement.

Build on the PHP boot extraction and salt helper from #2487 and #2514. Use #2427 as the Bunny reference. If the Bunny stack is still open, land the shared setup with Cloudflare and local Deno first, then apply it to the Bunny branch as a separate follow-up.

## Acceptance checks

| Surface | Check |
| --- | --- |
| Salts and login | Compare all eight constants with the values the old boot paths produce for a fixed secret. Confirm a cookie and REST nonce issued before the change still work after a restart with the same site data, origin, and secret. Keep secrets and session values out of the test output. |
| Handler and guards | Exercise a missing permalink, Basic Auth, and `PHP_SELF`. Prove an alternate spelling of a PHP path cannot expose source. Check that the optional Deno hook still runs before handler construction and that Bunny's scheduled-job mode still blocks direct `wp-cron.php` requests. |
| Host entry points | Build both Worker entry points and the Bunny script. Run the local Deno WordPress smoke test against disposable SQLite data. Run the existing PHP auth, self, source guard, and boot tests at the change's head. |
| Review | Get an engine security review for the shared authentication and file-serving setup. Require a regression test that fails if either source guard is removed. |

## Follow-up order

1. Share the HTTP-to-PHP request adapter. It should build the PHP request from the headers allowed by each host and convert PHP responses without losing repeated `Set-Cookie` headers, WordPress's `Cache-Control`, or empty-body status semantics. Keep each host's SQL cleanup and cache decisions in its caller.
2. Share PHP message operations as a second host needs them. Use the existing storage operation layer and [SMTP adapter](https://github.com/skyphusion-labs/pagefeather/pull/2517) as examples. Keep database connections, storage bindings, schedules, and secrets in the host.
