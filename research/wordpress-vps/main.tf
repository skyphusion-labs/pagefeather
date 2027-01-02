locals {
  workload_b64 = filebase64("${path.module}/boot-smoke.py")
  linux_boot = replace(file("${path.module}/linux.sh"), "# WORKLOAD_INSTALL", <<-SCRIPT
    printf '%s' '${local.workload_b64}' | base64 -d > /opt/pf-stock-wp/workload.py
    chmod 755 /opt/pf-stock-wp/workload.py
  SCRIPT
  )
  freebsd_boot = replace(file("${path.module}/freebsd.sh"), "# WORKLOAD_INSTALL", <<-SCRIPT
    printf '%s' '${local.workload_b64}' | base64 -d > "$JAIL_ROOT/usr/local/bin/pf-workload.py"
    chmod 755 "$JAIL_ROOT/usr/local/bin/pf-workload.py"
  SCRIPT
  )
}

resource "vultr_firewall_group" "isolated" {
  description = "${var.run_name}-stock-wp-no-inbound"
}

# An empty Vultr firewall group allows all inbound traffic. This sentinel rule
# gives the group a rule while admitting no real client.
resource "vultr_firewall_rule" "sentinel" {
  firewall_group_id = vultr_firewall_group.isolated.id
  protocol          = "tcp"
  ip_type           = "v4"
  subnet            = "192.0.2.1"
  subnet_size       = 32
  port              = "1"
  notes             = "No inbound; documentation address only"
}

resource "vultr_startup_script" "freebsd" {
  name   = "${var.run_name}-stock-wp-freebsd"
  type   = "boot"
  script = base64encode(local.freebsd_boot)
}

resource "vultr_instance" "linux" {
  plan              = var.plan
  region            = var.region
  os_id             = var.linux_os_id
  label             = "${var.run_name}-stock-wp-linux"
  hostname          = "${var.run_name}-linux"
  firewall_group_id = vultr_firewall_group.isolated.id
  enable_ipv6       = false
  backups           = "disabled"
  activation_email  = false
  user_data         = local.linux_boot

  depends_on = [vultr_firewall_rule.sentinel]
}

resource "vultr_instance" "freebsd" {
  plan              = var.plan
  region            = var.region
  os_id             = var.freebsd_os_id
  label             = "${var.run_name}-stock-wp-freebsd"
  hostname          = "${var.run_name}-freebsd"
  firewall_group_id = vultr_firewall_group.isolated.id
  enable_ipv6       = false
  backups           = "disabled"
  activation_email  = false
  script_id         = vultr_startup_script.freebsd.id

  depends_on = [vultr_firewall_rule.sentinel]
}
