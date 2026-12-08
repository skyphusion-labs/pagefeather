# deploy/wfp, the SaaS home edge security (#245). The WFP SaaS home zone (the
# one saas_zone_id names; see saas-home.tf) terminates EVERY tenant site and
# every attached custom hostname: a single */* Worker route sends all of it to the one dispatcher
# wp-dispatch (see saas-home.tf), which routes by request Host through the site
# map. So a WAF rule on THIS zone is a rule on EVERY tenant at once.
#
# CR AUTHORITY: #245 is the approved change-request for this edge-security layer,
# so this IS its owed IaC PR; the repo rule "do not route a zone without a CR
# issue" is satisfied by #245 for the security surface it governs.
#
# BLAST RADIUS -- READ BEFORE APPLY. Because all tenant traffic shares this zone,
# a mitigation rule scoped too broadly would break every tenant's wp-admin, REST
# API, WooCommerce checkout, or wp-cron at once. Every mitigation rule below is
# therefore scoped to a SPECIFIC attack path and nothing else. The legitimate
# paths we deliberately DO NOT match, and why, are named inline at each rule:
#   - /wp-admin/* and the login PAGE load (GET /wp-login.php): never matched; only
#     POST /wp-login.php (the credential submit) is rate-limited.
#   - /wp-json/* (the REST API, incl. /wp-json/wc/* WooCommerce and app clients):
#     never matched by any rule here.
#   - /wp-json/wp/v2/users: deliberately NOT challenged, so the authenticated
#     block editor (Gutenberg) and REST clients keep working.
#   - /wp-cron.php: never matched.
#   - WooCommerce checkout, /wc-api/* and REST webhooks: never matched.
#   - the dispatcher's own */* route and the fallback origin: never matched;
#     no rule here keys on the dispatcher or the fallback origin.
#
# ONLY WHEN A SAAS ZONE IS SET (#1889). The rulesets are count-gated on
# local.saas_on (saas-home.tf): with no saas_zone_id this deploy installs NO WAF
# and NO rate-limit rule, and up.sh says so on its last line. The moved blocks
# carry a state made before the count to [0].
#
# BY ZONE PLAN (#1899). up.sh reads the zone's plan (GET /zones/<id>, plan.legacy_id, in saas_zone_check) and passes
# var.saas_zone_plan: "free", or "pro" (pro, business and enterprise). Anything else is refused by up.sh before any write,
# and by the precondition on waf_custom here (an empty or unknown plan on a SaaS zone never plans). Pro and up get the three
# rulesets below exactly as before. Free gets two: waf_managed is NOT made (the Cloudflare Managed Ruleset answers HTTP 400,
# "not entitled to execute this managed ruleset"), waf_custom gets one more rule (the xmlrpc.php block), and waf_ratelimit
# holds ONE rule (Free allows 1; a second answers HTTP 400, error 50001, "exceeded the maximum number of rules in the phase
# http_ratelimit: 2 out of 1"). Both measured on a Free zone 2026-12-08. A Free zone answers 400, not 403.
#
# CREATE (contrast saas-home.tf, which imports already-live resources) on a zone
# with no edge-security layer, where these three phase rulesets are net-new. BUT a zone has at most ONE entry-point ruleset per
# phase. If one already exists for a phase (an empty container counts), a fresh
# `terraform apply` returns 409 "ruleset already exists"; import it first, then
# apply. Read the live ids, then:
#
#   SZ=<the SaaS zone id>
#   # list phase entrypoints:  GET /zones/$SZ/rulesets   (match kind=zone + the phase)
#   terraform import 'cloudflare_ruleset.waf_managed[0]'   "zones/$SZ/<ruleset_id>"
#   terraform import 'cloudflare_ruleset.waf_custom[0]'    "zones/$SZ/<ruleset_id>"
#   terraform import 'cloudflare_ruleset.waf_ratelimit[0]' "zones/$SZ/<ruleset_id>"
#
# NEVER import a ruleset that holds YOUR rules: the apply would replace them with
# the rules below.
#
# On a clean create (no pre-existing phase ruleset), `terraform plan` shows
# exactly three resources to add (Pro and up) or two (Free) and nothing else.
#
# PLAN / COST (#245, #1899): the Cloudflare Managed Ruleset and a second rate-limit rule need a PAID zone plan (Pro or
# above); on Free they answer HTTP 400 (not 403), so the Free tier below does not ask for them. Rate limiting is metered
# per rule evaluation (line item named in the #245 cost note).

variable "saas_zone_plan" {
  type        = string
  default     = ""
  description = "The SaaS zone's plan tier, read by up.sh from GET /zones/<id> (plan.legacy_id): free, or pro (pro, business, enterprise). Empty is allowed only with no SaaS zone; with a SaaS zone, waf_custom refuses an empty or unknown value (#1899)."
  validation {
    condition     = contains(["", "free", "pro"], var.saas_zone_plan)
    error_message = "saas_zone_plan: empty, free or pro. up.sh sets it from the zone's plan (deploy/wfp/lib.sh saas_zone_check)."
  }
}

locals {
  waf_pro  = local.saas_on && var.saas_zone_plan == "pro"
  waf_free = local.saas_on && var.saas_zone_plan == "free"
}

variable "cf_managed_ruleset_id" {
  type        = string
  default     = "efb7b8c949ac4650a09736fc376e9aee" # Cloudflare Managed Ruleset (public id, not a secret)
  description = "The Cloudflare Managed Ruleset. It carries the managed WordPress rules (tag `wordpress`). There is no separate deployable WordPress ruleset id in the current WAF engine; the WordPress rules live inside this ruleset and are turned on by the category override in waf_managed below."
}

# PHASE 1 of 3 (managed). The Cloudflare Managed Ruleset, with the WordPress
# managed rules (tag `wordpress`) explicitly enabled. Attack-signature based, so
# it does not match legitimate wp-admin / REST / checkout traffic.
resource "cloudflare_ruleset" "waf_managed" {
  count   = local.waf_pro ? 1 : 0 # not on Free: HTTP 400 "not entitled to execute this managed ruleset" (#1899)
  zone_id = var.saas_zone_id
  name    = "WFP SaaS home managed WAF"
  kind    = "zone"
  phase   = "http_request_firewall_managed"

  rules = [{
    ref         = "exec_cf_managed_wordpress"
    action      = "execute"
    expression  = "true" # every tenant host terminating on the zone
    enabled     = true
    description = "Run the Cloudflare Managed Ruleset and enable its WordPress rules; rules keep their vendor default actions."
    action_parameters = {
      id = var.cf_managed_ruleset_id
      overrides = {
        # Turn the WordPress-tagged managed rules ON. No `action` is set on the
        # category, so each rule keeps its Cloudflare-tuned default action (block
        # or managed_challenge on a signature hit). If, after apply, Security
        # Events shows a specific managed rule firing on legitimate wp-admin /
        # REST / WooCommerce traffic, demote THAT rule (not the whole category)
        # to log:
        #   overrides = { rules = [{ id = "<managed_rule_id>", action = "log" }] }
        #
        # We deliberately do NOT deploy the OWASP Core Ruleset
        # (4814384a9e5d4991b9815dcfc25d2f1f) on this zone: its generic rules
        # heavily false-positive on wp-admin POST bodies, the REST API, and
        # WooCommerce checkout, which is exactly the "must not break" set.
        categories = [{
          category = "wordpress"
          enabled  = true
        }]
      }
    }
  }]
}

# PHASE 2 of 3 (custom). Author enumeration and probe-path mitigation. Both rules
# target paths no legitimate visitor, admin, REST client, or checkout requests.
resource "cloudflare_ruleset" "waf_custom" {
  count   = local.saas_on ? 1 : 0
  zone_id = var.saas_zone_id
  name    = "WFP SaaS home custom WAF"
  kind    = "zone"
  phase   = "http_request_firewall_custom"

  lifecycle {
    precondition {
      condition     = !local.saas_on || contains(["free", "pro"], var.saas_zone_plan)
      error_message = "A SaaS zone needs saas_zone_plan free or pro (up.sh reads it from the zone's plan, #1899); empty or unknown is refused, never a guess."
    }
  }

  rules = concat([
    {
      ref         = "block_wp_probe_paths"
      action      = "block"
      enabled     = true
      description = "Block requests for files no legitimate client ever fetches."
      # Each disjunct is a path NO real visitor / admin / REST client / checkout
      # requests, so blocking cannot break a tenant:
      #   - any path containing wp-config.php (secrets file + *.bak/*.save/~ copies)
      #   - /wp-content/debug.log (WP_DEBUG_LOG output, must never be readable)
      #   - /.env (framework secrets) and anything under /.git/ (repo exposure)
      #   - a .php under /wp-content/uploads/ (planted web shell; uploads are media)
      expression = "(http.request.uri.path contains \"wp-config.php\") or (http.request.uri.path eq \"/wp-content/debug.log\") or (http.request.uri.path eq \"/.env\") or (starts_with(http.request.uri.path, \"/.git/\")) or (http.request.uri.path contains \"/wp-content/uploads/\" and ends_with(http.request.uri.path, \".php\"))"
    },
    {
      ref         = "challenge_author_enumeration"
      action      = "managed_challenge"
      enabled     = true
      description = "Challenge author enumeration via /?author=N on the site root."
      # Scoped to the root with an author query arg: a human browsing never asks
      # for ?author= on / ; a scanner mapping usernames does. We deliberately do
      # NOT touch /wp-json/wp/v2/users (the authenticated block editor reads it).
      expression = "http.request.uri.path eq \"/\" and http.request.uri.query contains \"author=\""
    }
    ], local.waf_free ? [
    {
      ref         = "block_xmlrpc"
      action      = "block"
      enabled     = true
      description = "Free zone only (#1899): block xmlrpc.php outright. Free has ONE rate-limit rule, spent on wp-login, so the Pro xmlrpc flood limit does not exist here. The engine answers 403 on xmlrpc.php unless a site sets XMLRPC=on (runtime/index.js), so this changes nothing for a default site; a site that turned XMLRPC on (Jetpack, mobile apps) loses it on a Free zone."
      expression  = "http.request.uri.path eq \"/xmlrpc.php\""
    }
  ] : [])
}

# PHASE 3 of 3 (rate limit). Per plan (#1899): the rules are in local.waf_ratelimit_rules, one list per tier.
#
# PRO AND UP. The http_ratelimit phase allows only 2 rules on a Pro zone (the live API
# rejects a 3rd with error 50001), so this is one rule per attacked path, each
# chosen for its path: wp-login is CHALLENGED (a human passes a managed
# challenge, a brute-force bot does not, and no legitimate admin is hard-locked
# out), while xmlrpc is BLOCKED outright above a flood threshold (xmlrpc must NOT
# be challenged, because Jetpack and mobile apps call it non-interactively and
# cannot solve a challenge; blocking only a clear flood leaves their normal rate
# untouched). The counter is keyed on client IP (ip.src) plus cf.colo.id, which
# Cloudflare requires because rate-limit counting is per colocation; one
# attacking IP is limited across ALL tenant hosts at once, a NAT sharing one
# public IP being the known trade-off. A Business zone could restore the lower
# challenge tier for both paths (4 rules); on Pro these two are the priority.
#
# FREE. ONE rule (Free allows 1), on wp-login. Free limits, from
# https://developers.cloudflare.com/waf/rate-limiting-rules/#availability (read 2026-12-08): 1 rule; expression fields
# Path and Verified Bot only (NO http.request.method, so this counts every request to the path, GET page loads included,
# not only the POST); characteristics IP; counting period 10 s and mitigation timeout 10 s, the only values; no custom
# counting expression. Challenge actions take no duration on Free (the doc says set mitigation_timeout 0), so the rule
# BLOCKS for the 10 s: over 5 requests per IP in 10 s to /wp-login.php (a person loads the page and posts it, 2 requests;
# a login bot sends many per second). Characteristics keep ip.src plus cf.colo.id as the Pro rule does (the API form of the
# dashboard "IP"); not measured on a Free zone, the live Free proof reads it back.
locals {
  waf_ratelimit_rules = {
    pro = [
      {
        ref         = "challenge_wp_login"
        action      = "managed_challenge"
        enabled     = true
        description = "Challenge wp-login.php POSTs above a human rate: over 5 login POSTs per IP in 60s. Challenge, not block, so a real admin is never hard-locked out."
        expression  = "http.request.uri.path eq \"/wp-login.php\" and http.request.method eq \"POST\""
        ratelimit = {
          characteristics     = ["ip.src", "cf.colo.id"]
          period              = 60
          requests_per_period = 5
          mitigation_timeout  = 60
        }
      },
      {
        ref         = "block_xmlrpc_burst"
        action      = "block"
        enabled     = true
        description = "Block xmlrpc.php POST floods (system.multicall amplification, pingback abuse): over 30 POSTs per IP in 60s, blocked 10 min. Block, not challenge, so Jetpack and mobile xmlrpc keep working below the flood threshold."
        expression  = "http.request.uri.path eq \"/xmlrpc.php\" and http.request.method eq \"POST\""
        ratelimit = {
          characteristics     = ["ip.src", "cf.colo.id"]
          period              = 60
          requests_per_period = 30
          mitigation_timeout  = 600
        }
      }
    ]
    free = [
      {
        ref         = "block_wp_login_burst"
        action      = "block"
        enabled     = true
        description = "Free zone (#1899): block wp-login.php above a human rate: over 5 requests per IP in 10s (GET and POST both count: Free cannot match on method), blocked 10s. Free allows one rule and only a 10s period and timeout."
        expression  = "http.request.uri.path eq \"/wp-login.php\""
        ratelimit = {
          characteristics     = ["ip.src", "cf.colo.id"]
          period              = 10
          requests_per_period = 5
          mitigation_timeout  = 10
        }
      }
    ]
  }
}

resource "cloudflare_ruleset" "waf_ratelimit" {
  count   = local.saas_on ? 1 : 0
  zone_id = var.saas_zone_id
  name    = "WFP SaaS home rate limits"
  kind    = "zone"
  phase   = "http_ratelimit"

  lifecycle {
    precondition {
      condition     = !local.saas_on || contains(["free", "pro"], var.saas_zone_plan)
      error_message = "A SaaS zone needs saas_zone_plan free or pro (up.sh reads it from the zone's plan, #1899); empty or unknown is refused, never a guess."
    }
  }

  # lookup, not an index: a teardown (down.sh) refreshes the plan with the zone set and NO plan, and an index there is a hard
  # error (#1970 B1). The precondition above keeps an empty or unknown plan on a SaaS zone refused for a normal plan and apply.
  rules = lookup(local.waf_ratelimit_rules, var.saas_zone_plan, [])
}

moved {
  from = cloudflare_ruleset.waf_managed
  to   = cloudflare_ruleset.waf_managed[0]
}

moved {
  from = cloudflare_ruleset.waf_custom
  to   = cloudflare_ruleset.waf_custom[0]
}

moved {
  from = cloudflare_ruleset.waf_ratelimit
  to   = cloudflare_ruleset.waf_ratelimit[0]
}

output "waf_managed_ruleset_id" { value = try(cloudflare_ruleset.waf_managed[0].id, "") }
output "waf_custom_ruleset_id" { value = try(cloudflare_ruleset.waf_custom[0].id, "") }
output "waf_ratelimit_ruleset_id" { value = try(cloudflare_ruleset.waf_ratelimit[0].id, "") }
