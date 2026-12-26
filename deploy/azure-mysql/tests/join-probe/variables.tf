# Test only. join-test.sh puts the real ../../join.tf next to this file, without the module's input checks, so that
# blocks as small as one address can be tried. The module itself accepts /17 to /24.
variable "cloudflare_direct_ipv4_cidrs" {
  type = set(string)
}
