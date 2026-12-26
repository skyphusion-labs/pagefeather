# #4717 (threat model N23). "before" is the input blocks, "after" is the rules. For the first and the last address of
# every block and every rule, and one address below and above, "admitted before" must equal "admitted after".
# The check reads only addresses and does not use any value that join.tf computes on the way.

variables {
  cloudflare_direct_ipv4_cidrs = [
    "8.8.8.1/32", "8.8.8.3/32",       # a gap of one address: two rules
    "8.8.8.4/32", "8.8.8.5/32",       # touching: one rule with 8.8.8.3
    "9.9.9.9/32",                     # alone
    "11.0.0.0/30", "11.0.0.1/32",     # one inside another
    "100.0.0.255/32", "100.0.1.0/32", # touching across an octet
    "12.0.0.0/31", "12.0.0.3/32",     # a gap of one address after a block
  ]
}

run "same_addresses" {
  command = plan
  assert {
    condition = alltrue(flatten([
      for before in [[for c in var.cloudflare_direct_ipv4_cidrs : {
        first = sum([for i, o in split(".", cidrhost(c, 0)) : tonumber(o) * pow(256, 3 - i)])
        last  = sum([for i, o in split(".", cidrhost(c, -1)) : tonumber(o) * pow(256, 3 - i)])
        }]] : [
        for after in [[for r in values(local.direct_joined_rules) : {
          first = sum([for i, o in split(".", r.start) : tonumber(o) * pow(256, 3 - i)])
          last  = sum([for i, o in split(".", r.end) : tonumber(o) * pow(256, 3 - i)])
          }]] : [
          for p in distinct(flatten([for x in concat(before, after) : [x.first - 1, x.first, x.last, x.last + 1]])) :
          anytrue([for x in before : x.first <= p && p <= x.last]) == anytrue([for x in after : x.first <= p && p <= x.last])
        ]
      ]
    ]))
    error_message = "The rules do not admit exactly the addresses of the input blocks."
  }
  assert {
    condition     = length(local.direct_joined_rules) == 7
    error_message = "Every touching or overlapping pair must be joined, and nothing else."
  }
  assert {
    condition     = local.direct_join_exact
    error_message = "The module's own count check must pass on a correct join."
  }
}
