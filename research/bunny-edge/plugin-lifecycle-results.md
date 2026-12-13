# Bunny WordPress plugin lifecycle smoke

On 2026-12-13, the smoke ran the first 30 `top` entries from the pinned
[plugin list](../../tests/plugins/pc-top.txt) against WordPress 7.1.5 on
Bunny Edge Scripting and the retained Azure MySQL Flexible Server B1ms
in East US. The fixture used adapter commit `ec7fed14` and Bunny CLI
0.25.0. It verified each ZIP against the list's SHA-256 before uploading
it to Bunny Storage. The PHP harness called WordPress's `Plugin_Upgrader`,
`activate_plugin()`, and `deactivate_plugins()`. It verified the installed
version and active state. A separate MySQL query verified the active list
after every attempt.

The smoke tried one plugin at a time. Plugin files lived in the disposable
PHP isolate for the duration of the lifecycle. The run used dedicated
WordPress table prefixes. The Edge Script fetched artifacts from Bunny
Storage and had no media or R2 binding. The fixture blocked outbound
WordPress HTTP. The smoke covered the three lifecycle steps only.

**First pass 28 of 30. After focused retries, 29 of 30.**

| Plugin | Pinned version | Install | Activate | Deactivate | Notes |
| --- | --- | --- | --- | --- | --- |
| elementor | 4.4.2 | Pass | Pass | Pass |  |
| wordpress-seo | 29.0 | Pass | Pass | Pass | PHP diagnostic output |
| contact-form-7 | 6.2.6 | Pass | Pass | Pass |  |
| classic-editor | 1.7.0 | Pass | Pass | Pass |  |
| litespeed-cache | 7.9.4 | Pass | Pass | Pass | PHP diagnostic output |
| google-site-kit | 1.193.0 | Pass | Pass | Pass |  |
| akismet | 5.7.2 | Pass | Pass | Pass |  |
| wpforms-lite | 2.0.5.2 | Pass | Pass | Pass |  |
| wordfence | 9.2.0 | Unverified | Unverified | Unverified | Bunny returned HTTP 400 on all three attempts. MySQL confirmed it was inactive. |
| all-in-one-wp-migration | 7.114 | Pass | Pass | Pass |  |
| wp-mail-smtp | 4.10.5 | Pass | Pass | Pass | PHP diagnostic output |
| seo-by-rank-math | 1.0.283 | Pass | Pass | Pass | PHP diagnostic output |
| updraftplus | 1.26.16 | Pass | Pass | Pass |  |
| duplicate-post | 4.7 | Pass | Pass | Pass |  |
| duplicate-page | 4.5.9 | Pass | Pass | Pass |  |
| jetpack | 16.4 | Pass | Pass | Pass |  |
| really-simple-ssl | 9.8.5 | Pass | Pass | Pass |  |
| insert-headers-and-footers | 2.4.2 | Pass | Pass | Pass |  |
| redirection | 5.10.1 | Pass | Pass | Pass |  |
| all-in-one-seo-pack | 5.0.6.1 | Pass | Pass | Pass | PHP diagnostic output |
| wordpress-importer | 0.9.7 | Pass | Pass | Pass |  |
| google-analytics-for-wordpress | 11.3.0 | Pass | Pass | Pass | Passed with separate PHP requests. The passing run emitted PHP diagnostics. |
| classic-widgets | 0.3 | Pass | Pass | Pass |  |
| wps-hide-login | 1.9.20 | Pass | Pass | Pass |  |
| header-footer-elementor | 2.9.8 | Pass | Pass | Pass |  |
| advanced-custom-fields | 6.8.12 | Pass | Pass | Pass |  |
| code-snippets | 4.1.1 | Pass | Pass | Pass |  |
| tinymce-advanced | 5.10.1 | Pass | Pass | Pass |  |
| essential-addons-for-elementor-lite | 6.8.11 | Pass | Pass | Pass |  |
| elementskit-lite | 4.3.0 | Pass | Pass | Pass |  |

The first-pass harness bundle SHA-256 was
`07f51f95b0df089682a57a1198c6193310dcb7d369db0b6eb1233a4907f4979b`.
The same-request retry harness bundle SHA-256 was
`e7416f644c066baec953ace26a5d889f973a8dd682665c9ec61e8049999e5c31`.
The separate-request retry bundle SHA-256 was
`88cb50bb155adc633ee9833b97c6459b048c5130c0536ee3862837936aa9f966`.
The list SHA-256 was `6c885f483cb9b0394daae038a366c2ed768aa5b2ea10769da45af5937809da96`.

The same-request retry reproduced the Wordfence HTTP 400 and the
MonsterInsights PHP error. The MonsterInsights deactivation hook failed
at `googleanalytics.php:854`, the call to
`monsterinsights_unschedule_cache_cleanup()`. The second retry opened a
separate PHP request for install, activate, and deactivate within one edge
invocation so WordPress loaded the activated plugin before deactivation.

## Bunny Database (SQLite)

On 2026-12-13, the same 30 ZIPs ran on Bunny Edge Scripting with a fresh
single-region Bunny Database in New York. The WordPress 7.1.5 fixture used
the SQLite adapter built with `ENGINE=d1`. The plugin smoke used a
fresh PHP request for each lifecycle step inside one edge invocation.
It checked the pinned installed version and verified the active plugin
list directly against Bunny Database after each attempt. Bunny Storage
served the Wasm, WordPress archive, and plugin ZIPs. The fixture had no
R2 or media binding.

**First pass 25 of 30. After focused retries, 26 of 30.**
The earlier run verified 29 of 30 against Azure MySQL.

The first focused retry installed all five plugins. The fixture exited
with PHP status 255 during file restoration, before WordPress activation
ran. The final retry used a fresh SQLite database, Pagefeather's lazy
archive loader, and one Edge Script invocation per lifecycle step.
WordPress installed each original ZIP with `Plugin_Upgrader`. Later
invocations restored the verified plugin files before WordPress loaded.
A database query verified activation and deactivation outside PHP.

| Plugin | Pinned version | Install | Activate | Deactivate | SQL HTTP calls | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| elementor | 4.4.2 | Pass | Pass | Pass | 191 |  |
| wordpress-seo | 29.0 | Pass | Unverified | Unverified |  | HTTP 504 on the first pass and during the activation retry. |
| contact-form-7 | 6.2.6 | Pass | Pass | Pass | 84 |  |
| classic-editor | 1.7.0 | Pass | Pass | Pass | 45 |  |
| litespeed-cache | 7.9.4 | Pass | Pass | Pass | 516 |  |
| google-site-kit | 1.193.0 | Pass | Pass | Pass | 59 |  |
| akismet | 5.7.2 | Pass | Pass | Pass | 51 |  |
| wpforms-lite | 2.0.5.2 | Pass | Pass | Pass | 43 |  |
| wordfence | 9.2.0 | Pass | Unverified | Unverified |  | HTTP 400 on the first pass and during the activation retry. |
| all-in-one-wp-migration | 7.114 | Pass | Pass | Pass | 47 | The first request returned HTTP 503 because the fixture was busy. |
| wp-mail-smtp | 4.10.5 | Pass | Pass | Pass | 284 |  |
| seo-by-rank-math | 1.0.283 | Pass | Pass | Pass | 199 |  |
| updraftplus | 1.26.16 | Pass | Pass | Pass | 66 |  |
| duplicate-post | 4.7 | Pass | Pass | Pass | 48 |  |
| duplicate-page | 4.5.9 | Pass | Pass | Pass | 45 |  |
| jetpack | 16.4 | Pass | Pass | Pass | 326 |  |
| really-simple-ssl | 9.8.5 | Pass | Pass | Pass | 84 |  |
| insert-headers-and-footers | 2.4.2 | Pass | Pass | Pass | 55 |  |
| redirection | 5.10.1 | Pass | Pass | Pass | 48 |  |
| all-in-one-seo-pack | 5.0.6.1 | Pass | Unverified | Unverified |  | HTTP 504 on the first pass and during the activation retry. |
| wordpress-importer | 0.9.7 | Pass | Pass | Pass | 49 |  |
| google-analytics-for-wordpress | 11.3.0 | Pass | Pass | Pass | 147 | PHP diagnostic output |
| classic-widgets | 0.3 | Pass | Pass | Pass | 43 |  |
| wps-hide-login | 1.9.20 | Pass | Pass | Fail | 46 | Both deactivation attempts left the plugin active. The fixture cleared the active list in SQLite. |
| header-footer-elementor | 2.9.8 | Pass | Pass | Pass | 49 |  |
| advanced-custom-fields | 6.8.12 | Pass | Pass | Pass | 60 |  |
| code-snippets | 4.1.1 | Pass | Pass | Pass | 122 |  |
| tinymce-advanced | 5.10.1 | Pass | Pass | Pass | 57 |  |
| essential-addons-for-elementor-lite | 6.8.11 | Pass | Pass | Pass | 58 |  |
| elementskit-lite | 4.3.0 | Pass | Pass | Pass | 45 |  |

The first harness bundle SHA-256 was
`2172ee68ee12a9fb95c3af32bb2e268249a6f2c367d9046f559753d0828b0644`.
The first retry harness bundle SHA-256 was
`48fcc342b443b9af895e48bc0c3cc938c5df9d3704bb176cfa0680772ba45200`.
The final retry harness bundle SHA-256 was
`9ee4341270e7261322d9fb43a8955eba73e3810b9f3c5cb701c140adbcb39929`.
The SQLite site archive SHA-256 was
`cc9a268da5ab080f5611fe6183d57a3ce7a95c5da3af13e31d1834a3cc5be77f`.
The Wasm binary SHA-256 was
`63a6332fa153db6fc0720e61062e3f9b462b64d731e2e00642af0248ed47b2a5`.

Among the passing checks, `litespeed-cache` made the most SQL HTTP calls,
516 across the three steps. Its edge request returned HTTP 200 in 54.43 s.
