# Each refusal of variables.tf, shown red: the plan must FAIL on the named variable (MUST 13, 30a).

mock_provider "azurerm" {}
mock_provider "azuread" {}

variables {
  subscription_id = "11111111-2222-3333-4444-555555555555"
  server_ids = [
    "/subscriptions/11111111-2222-3333-4444-555555555555/resourceGroups/rg-sprint-a/providers/Microsoft.DBforMySQL/flexibleServers/mr1214p-mysql-1",
  ]
}

run "subscription_scope_is_refused" {
  command = plan
  variables {
    server_ids = ["/subscriptions/11111111-2222-3333-4444-555555555555"]
  }
  expect_failures = [var.server_ids]
}

run "resource_group_scope_is_refused" {
  command = plan
  variables {
    server_ids = ["/subscriptions/11111111-2222-3333-4444-555555555555/resourceGroups/rg-sprint-a"]
  }
  expect_failures = [var.server_ids]
}

run "empty_list_is_refused" {
  command = plan
  variables {
    server_ids = []
  }
  expect_failures = [var.server_ids]
}

run "rg_pf_mysql_test_is_refused" {
  command = plan
  variables {
    server_ids = ["/subscriptions/11111111-2222-3333-4444-555555555555/resourceGroups/rg-pf-mysql-test/providers/Microsoft.DBforMySQL/flexibleServers/mr1214p-mysql-1"]
  }
  expect_failures = [var.server_ids]
}

run "rg_pf_mysql_test_case_is_refused" {
  command = plan
  variables {
    server_ids = ["/subscriptions/11111111-2222-3333-4444-555555555555/resourceGroups/RG-PF-MYSQL-TEST/providers/Microsoft.DBforMySQL/flexibleServers/mr1214p-mysql-1"]
  }
  expect_failures = [var.server_ids]
}

run "wpref_rg_is_refused" {
  command = plan
  variables {
    server_ids = ["/subscriptions/11111111-2222-3333-4444-555555555555/resourceGroups/wpref-rg/providers/Microsoft.DBforMySQL/flexibleServers/wpref-mysql"]
  }
  expect_failures = [var.server_ids]
}

run "server_pf_mysql_test_is_refused" {
  command = plan
  variables {
    server_ids = ["/subscriptions/11111111-2222-3333-4444-555555555555/resourceGroups/rg-sprint-a/providers/Microsoft.DBforMySQL/flexibleServers/pf-mysql-test"]
  }
  expect_failures = [var.server_ids]
}

run "pf_mysql_prefix_is_refused" {
  command = plan
  variables {
    server_ids = ["/subscriptions/11111111-2222-3333-4444-555555555555/resourceGroups/rg-sprint-a/providers/Microsoft.DBforMySQL/flexibleServers/pf-mysql-prod"]
  }
  expect_failures = [var.server_ids]
}

run "one_bad_id_among_good_is_refused" {
  command = plan
  variables {
    server_ids = [
      "/subscriptions/11111111-2222-3333-4444-555555555555/resourceGroups/rg-sprint-a/providers/Microsoft.DBforMySQL/flexibleServers/mr1214p-mysql-1",
      "/subscriptions/11111111-2222-3333-4444-555555555555/resourceGroups/rg-sprint-a/providers/Microsoft.DBforMySQL/flexibleServers/pf-mysql-test",
    ]
  }
  expect_failures = [var.server_ids]
}

run "bad_subscription_guid_is_refused" {
  command = plan
  variables {
    subscription_id = "not-a-guid"
  }
  expect_failures = [var.subscription_id]
}

run "server_not_on_the_allow_list_is_refused" {
  command = plan
  variables {
    server_ids = ["/subscriptions/11111111-2222-3333-4444-555555555555/resourceGroups/rg-sprint-a/providers/Microsoft.DBforMySQL/flexibleServers/some-other-server"]
  }
  expect_failures = [var.server_ids]
}

run "server_in_another_subscription_is_refused" {
  command = plan
  variables {
    server_ids = ["/subscriptions/99999999-2222-3333-4444-555555555555/resourceGroups/rg-sprint-a/providers/Microsoft.DBforMySQL/flexibleServers/mr1214p-mysql-1"]
  }
  expect_failures = [var.server_ids]
}

run "one_server_off_the_list_among_good_is_refused" {
  command = plan
  variables {
    server_ids = [
      "/subscriptions/11111111-2222-3333-4444-555555555555/resourceGroups/rg-sprint-a/providers/Microsoft.DBforMySQL/flexibleServers/mr1214p-mysql-1",
      "/subscriptions/11111111-2222-3333-4444-555555555555/resourceGroups/rg-sprint-a/providers/Microsoft.DBforMySQL/flexibleServers/rc1212-mysql",
    ]
  }
  expect_failures = [var.server_ids]
}
