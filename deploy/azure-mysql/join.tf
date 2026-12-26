# #4717: join the direct ranges for the Azure firewall. main.tf picks this set where firewall_direct_join is true.
# This file needs only var.cloudflare_direct_ipv4_cidrs, so that tests/join-probe can run it alone.
locals {
  # #4717: one rule for each direct range, or one for each run of ranges that touch or overlap. Azure adds about one rule a
  # minute. A run starts at a range that no earlier range reaches, and ends at a range that no other range goes past, with
  # "reaches" meaning up to the next address. A gap of one address therefore always separates two rules.
  direct_spans = [
    for c in var.cloudflare_direct_ipv4_cidrs : {
      cidr  = c
      first = sum([for i, o in split(".", cidrhost(c, 0)) : tonumber(o) * pow(256, 3 - i)])
      last  = sum([for i, o in split(".", cidrhost(c, -1)) : tonumber(o) * pow(256, 3 - i)])
    }
  ]
  # Zero padded, so that sort() (which compares text) gives the address order. The nth start and the nth end are one run.
  direct_starts = sort(distinct([
    for s in local.direct_spans : format("%010d", s.first)
    if !anytrue([for r in local.direct_spans : r.first < s.first && s.first <= r.last + 1])
  ]))
  direct_ends = sort(distinct([
    for s in local.direct_spans : format("%010d", s.last)
    if !anytrue([for r in local.direct_spans : r.first <= s.last + 1 && r.last > s.last])
  ]))
  direct_runs = [
    for n, start in local.direct_starts : {
      members = [for s in local.direct_spans : s if s.first >= tonumber(start) && s.last <= tonumber(local.direct_ends[n])]
      first   = tonumber(start)
      last    = tonumber(local.direct_ends[n])
    }
  ]
  direct_joined_rules = {
    for run in local.direct_runs :
    # A range alone keeps the name it always had. A joined rule is named by its two ends, so that a name never changes
    # what it admits: a changed run is a new rule, and the other rules stay.
    (length(run.members) == 1
      ? "cf-direct-${replace(replace(run.members[0].cidr, ".", "_"), "/", "-")}"
      : "cf-direct-${join("-to-", [for a in [run.first, run.last] : join("_", [for p in [24, 16, 8, 0] : floor(a / pow(2, p)) % 256])])}"
      ) => {
      start = join(".", [for p in [24, 16, 8, 0] : floor(run.first / pow(2, p)) % 256])
      end   = join(".", [for p in [24, 16, 8, 0] : floor(run.last / pow(2, p)) % 256])
    }
  }
  # The module's own check: the rules hold as many addresses as the blocks. Two CIDR blocks are apart or one holds the
  # other, so the blocks that no other block holds give the count. It is a count only; tests/join-probe compares the
  # addresses.
  direct_outer_sizes = {
    for s in local.direct_spans : "${s.first}-${s.last}" => s.last - s.first + 1...
    if !anytrue([for r in local.direct_spans : r.first <= s.first && s.last <= r.last && r.last - r.first > s.last - s.first])
  }
  direct_rule_sizes = [
    for r in values(local.direct_joined_rules) :
    sum([for i, o in split(".", r.end) : tonumber(o) * pow(256, 3 - i)]) - sum([for i, o in split(".", r.start) : tonumber(o) * pow(256, 3 - i)]) + 1
  ]
  direct_join_exact = try(
    alltrue([for n in local.direct_rule_sizes : n >= 1]) &&
    sum(local.direct_rule_sizes) == sum([for v in values(local.direct_outer_sizes) : v[0]]) &&
    !anytrue([for r in values(local.direct_joined_rules) : r.start == "0.0.0.0"]),
    false,
  )
}
