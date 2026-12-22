# Other ways to install

The [README](../../README.md) gives one start for each plan: [Workers Free](start-here.md) and [Workers Paid](start-paid.md). The ways below are for other needs. Each page is unchanged by this list.

| You want | Go to |
| --- | --- |
| One MySQL store from a clone, with `deploy/deploy.sh` (Workers Paid, and a MySQL server you pay for) | [Start here: MySQL](start-here-mysql.md) |
| Many sites on one account, on Workers for Platforms ($30 a month) | [Onboarding](onboarding.md), [operator guide](operator.md) |
| Many sites, with a Deploy button and no terminal | [the site manager](../../deploy/oneclick/README.md) |
| To move a Free blog to the MySQL option on Azure | [Move a Free blog to Azure MySQL](move-to-azure.md) |
| To move an existing site here | [import from a mysqldump](../../deploy/import/README.md) |
| To come from cPanel or a LAMP host | [From a LAMP host](from-lamp.md) |
| Every setting, for engineers | [the deploy reference](../../deploy/README.md) |
| To move an existing LAMP site to the MySQL option on Azure | [Adopt an existing site](adopt-existing-site.md) |

**Many sites on a SaaS zone, with no clone?** Run the npm package from an empty folder: `npx pagefeather@0.7.2 site --help`. The steps, the token permissions and the limits are in [Onboarding: the npm package](onboarding.md#the-npm-package-no-clone) and [limits](limits.md#the-npm-package-npx-pagefeather). This WfP path without a clone makes approach A sites on a SaaS zone. For standalone SQLite, see [Workers Free](start-here.md). The commands for a SaaS zone are `npx pagefeather@0.7.2 edge <setup|teardown> --edge cloudflare-wfp` and `npx pagefeather@0.7.2 site <add|list|remove|...> --edge cloudflare-wfp`. The old `wfp <setup|teardown|site ...>` spelling still works; the bare `site`, `setup` and `teardown` of 0.4.x were removed in 0.6.0.
