# The adopt1215 sprint server (epic #2573, the #1748 live move): a server apart from the live test server. It has its own
# resource group, its own name, its own state key (azure-mysql/adopt1215.tfstate) and its own admin
# password. Never use the test state key or test.tfvars for it (README.md, "A second, separate server").
#
# environment = "sprint" (not "test"): the tag environment=sprint then says what this is, and the
# module refuses a sprint server that has no override names or that uses a pf-mysql- name. With
# "test" the tags would read environment=test, the same as the live server.
environment = "sprint"

resource_group_name = "rg-adopt1215-mysql"
# The name is a public DNS label (adopt1215-mysql.mysql.database.azure.com), so it must be unique across
# Azure. That is only known at apply time. If Azure refuses the name, change it here (for example
# adopt1215-mysql-a1) and plan again.
server_name = "adopt1215-mysql"

# Burstable B1ms, 20 GiB, 1 day of backups, no HA: the cheapest shape. It is a sprint server, not a site host.
sku_name              = "B_Standard_B1ms"
storage_gb            = 20
backup_retention_days = 1
geo_redundant_backup  = false
ha_mode               = "Disabled"

# No delete lock: the server goes away at the end of the sprint (README.md, "Destroy").
delete_lock = false

# The sprint tag is how the teardown check finds everything this server made:
#   az resource list --tag sprint=adopt1215
tags = { sprint = "adopt1215" }
