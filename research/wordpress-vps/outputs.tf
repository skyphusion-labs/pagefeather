output "linux_instance_id" {
  value = vultr_instance.linux.id
}

output "freebsd_instance_id" {
  value = vultr_instance.freebsd.id
}

output "local_site_url" {
  description = "Both sites answer on their own VPS loopback address. No public listener is created."
  value       = "http://127.0.0.1:8080/"
}
