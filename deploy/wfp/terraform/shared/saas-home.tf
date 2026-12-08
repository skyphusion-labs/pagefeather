# deploy/wfp, the SaaS home routing (#157 owed IaC, filed as #248). The SaaS home
# is ONE zone whose */* Worker route sends every tenant site and custom hostname to
# the one dispatcher wp-dispatch, plus the Cloudflare for SaaS fallback origin (an
# originless AAAA), and the zone fallback origin setting (#1975). This file codifies those three resources.
#
# NO DEFAULT NAMES A ZONE (#1889). The five SaaS-zone resources (this route and
# record, and the three rulesets in waf.tf) exist ONLY when the operator passes
# saas_zone_id, which lib.sh takes from WFP_SAAS_ZONE_ID, with its fallback
# hostname (WFP_SAAS_FALLBACK). With neither, the stack makes the dispatch
# namespace and the site map and nothing on any zone.
#
# Each resource is count-gated (0 or 1). A state made before the count has them at
# the plain address; the moved blocks below carry each to [0], so the reference
# state plans with no create and no delete when its inputs are passed again.
# DELETING them is the other way round: the input missing on a state that holds
# them plans a delete. up.sh never applies a plan with a delete (lib.sh
# shared_apply, #1889 B1).
#
# ALREADY LIVE ON THE REFERENCE -- IMPORT, DO NOT CREATE. A fresh `apply` on a zone
# that already has the route would create a second route and a duplicate record;
# the correct first step is to IMPORT the live ones so `terraform plan` is clean
# (no diff). Read the live ids, then (SZ is the zone id, the same value as
# saas_zone_id):
#
#   # route id:   GET /zones/$SZ/workers/routes            (the entry whose pattern is var.saas_route_pattern)
#   # record id:  GET /zones/$SZ/dns_records?type=AAAA&name=<the fallback hostname>
#   terraform import 'cloudflare_workers_route.saas_dispatch[0]' "$SZ/<route_id>"
#   terraform import 'cloudflare_dns_record.saas_fallback[0]'    "$SZ/<record_id>"
#
# After import, `terraform plan` must show NO changes. If it shows a diff, the
# default below does not match the live value (most likely saas_route_pattern);
# reconcile the variable to the live read, never apply over it.
variable "saas_zone_id" {
  type        = string
  default     = ""
  description = "The Cloudflare for SaaS home zone (32 lower-case hex) whose */* dispatcher serves every tenant and custom hostname. Empty means no SaaS zone: the route, the fallback record and the three WAF rulesets are not made. Anything else that is not 32 lower-case hex is refused."
  validation {
    condition     = can(regex("^([0-9a-f]{32})?$", var.saas_zone_id))
    error_message = "saas_zone_id: empty (no SaaS zone) or exactly 32 lower-case hex characters. Set WFP_SAAS_ZONE_ID (deploy/wfp/lib.sh saas_inputs)."
  }
}

locals {
  # The ONE gate of the five SaaS-zone resources. A match, not a not-null test: an empty or blank string is OFF.
  saas_on = can(regex("^[0-9a-f]{32}$", var.saas_zone_id))
}

variable "saas_dispatcher" {
  type        = string
  default     = "wp-dispatch"
  description = "The one dispatcher Worker the SaaS home routes to. It routes by request Host through the site map, so one route serves every site. Deployed by up.sh, not by Terraform; this route references it by name."
}

variable "saas_route_pattern" {
  type        = string
  default     = "*/*"
  description = "The live Worker-route pattern on the SaaS home zone (the hand-applied value, per #157/#248). Must equal the live route's pattern exactly; verify with GET /zones/<zone>/workers/routes before import."
}

variable "saas_fallback_hostname" {
  type        = string
  default     = ""
  description = "The Cloudflare for SaaS fallback origin, a lower-case DNS name inside the SaaS zone. A custom hostname CNAMEs here; this originless AAAA keeps the name proxied so the fallback resolves inside Cloudflare and never leaves the edge. Required with saas_zone_id, and refused without it (lib.sh saas_inputs)."
  validation {
    condition     = can(regex("^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+)?$", var.saas_fallback_hostname))
    error_message = "saas_fallback_hostname: empty or a lower-case DNS name (no scheme, no slash, no leading or trailing dot). Set WFP_SAAS_FALLBACK."
  }
}

# The */* Worker route on the SaaS home zone to the one dispatcher. The
# dispatcher (wp-dispatch) routes by the request's own Host through the site map,
# so a single route serves every tenant site AND every attached custom hostname.
resource "cloudflare_workers_route" "saas_dispatch" {
  count   = local.saas_on ? 1 : 0
  zone_id = var.saas_zone_id
  pattern = var.saas_route_pattern
  script  = var.saas_dispatcher
  # The WAF rulesets first (#1907): the route is the last thing made, so a zone that refuses a ruleset (a Free zone answers
  # HTTP 400 on the managed and the second rate-limit rule; the Free tier asks for neither, #1899) never gets a route that sends traffic to the dispatcher with no WAF. Fail
  # closed. Every instance (count; the managed one is Pro and up only): a reference to the whole resource waits for [0].
  depends_on = [
    cloudflare_ruleset.waf_managed,
    cloudflare_ruleset.waf_custom,
    cloudflare_ruleset.waf_ratelimit,
  ]
  lifecycle {
    precondition {
      condition     = var.saas_fallback_hostname != ""
      error_message = "saas_zone_id is set but saas_fallback_hostname is not: a SaaS zone needs its fallback hostname (WFP_SAAS_FALLBACK)."
    }
  }
}

moved {
  from = cloudflare_workers_route.saas_dispatch
  to   = cloudflare_workers_route.saas_dispatch[0]
}

# The Cloudflare for SaaS fallback origin. A tenant's custom hostname is CNAMEd
# to this name (addCustomHostname returns it as the CNAME target); the record is
# an originless AAAA to 100:: kept PROXIED (orange cloud), the standard SaaS
# fallback so the hostname terminates at the edge and the */* route above runs.
# ttl = 1 because a proxied record is always auto-TTL.
resource "cloudflare_dns_record" "saas_fallback" {
  count   = local.saas_on ? 1 : 0
  zone_id = var.saas_zone_id
  name    = var.saas_fallback_hostname
  type    = "AAAA"
  content = "100::"
  proxied = true
  ttl     = 1
}

moved {
  from = cloudflare_dns_record.saas_fallback
  to   = cloudflare_dns_record.saas_fallback[0]
}

output "saas_route_pattern" { value = try(cloudflare_workers_route.saas_dispatch[0].pattern, "") }
output "saas_fallback_hostname" { value = try(cloudflare_dns_record.saas_fallback[0].name, "") }
output "saas_fallback_origin" { value = try(cloudflare_custom_hostname_fallback_origin.saas[0].origin, "") }

# The zone's Cloudflare for SaaS fallback origin (#1975): where a custom hostname goes when no other origin is set. The record
# above only makes the name resolve; without this setting a custom hostname has nowhere to go. It points at the same name and
# waits for the record, because the API refuses an origin that does not resolve in the zone. Count-gated like the rest; down.sh's
# destroy removes it, and the down guard lists it (it holds the zone id) like every other zone resource.
resource "cloudflare_custom_hostname_fallback_origin" "saas" {
  count      = local.saas_on ? 1 : 0
  zone_id    = var.saas_zone_id
  origin     = var.saas_fallback_hostname
  depends_on = [cloudflare_dns_record.saas_fallback]
}
