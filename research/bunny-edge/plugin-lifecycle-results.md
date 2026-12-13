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
