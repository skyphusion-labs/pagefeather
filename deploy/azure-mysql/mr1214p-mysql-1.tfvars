# mr1214 sprint server p-1 (epic #2548): lane P, approach A conformance row (3 sites).
# One server per MySQL box that can run at the same time, so no database is shared between boxes.
# A server apart from the live one and from rc1212-mysql: its own resource group, name, state key
# (azure-mysql/mr1214p-mysql-1.tfstate) and admin password. Never use the test state key or test.tfvars (README.md,
# "A second, separate server"). Lifetime ends at sprint cleanup: destroy and read back by 2027-01-22 (CR #2403 is the precedent).
environment = "sprint"

resource_group_name = "rg-mr1214p-mysql-1"
# A public DNS label (mr1214p-mysql-1.mysql.database.azure.com): unique across Azure, known only at apply time.
# If Azure refuses the name, change it here and plan again.
server_name = "mr1214p-mysql-1"

# eastus2, not the module default: the conformance subscription may not create MySQL servers in eastus
# (ProvisionNotSupportedForRegion, measured 2026-12-22, #4039). box-job.sh AZ_PLACEMENT names the same region.
location = "eastus2"

# General Purpose, not Burstable (Conrad 2026-12-15): 2 vCores, 8 GiB, no CPU credits to run out in a 3 to 5 hour
# suite run. rc1212-mysql is B1ms, so numbers from these servers are not comparable with its numbers.
# Storage 128 GiB. IOPS autoscale (io_scaling_enabled, billed per IO): provisioned IOPS at 128 GiB would be
# about 684, too few for a 100-user suite. Read back with az mysql flexible-server show after apply.
sku_name              = "GP_Standard_D2ds_v4"
storage_gb            = 128
io_scaling_enabled    = true
backup_retention_days = 1
geo_redundant_backup  = false
ha_mode               = "Disabled"

# One box makes 3 sites, 4 when an arm needs the store site (pagefeather#3512), each site user has MAX_USER_CONNECTIONS 70 (#2597): 4 x 70 + 10 = 290 at most, and each
# Hyperdrive config opens at most origin_connection_limit 60. 800 leaves wide margin and is below the GP D2ds
# range (the allowed range is read with az mysql flexible-server parameter show at plan time; not measured here).
max_connections = 800

# No delete lock: the server goes away at the end of the sprint (README.md, "Destroy").
delete_lock = false

# az resource list --tag sprint=mr1214 finds everything the sprint made.
tags = { sprint = "mr1214" }

# ca1216 (#2758, runbook 11.5 step 4): a new admin password, made for the conformance environment secret. Raising the
# version makes Terraform send the write-only value again; the old value (kit file) stops working.
admin_password_version = 2
