terraform {
  required_version = ">= 1.11.0"
  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "= 4.81.0"
    }
  }
}

provider "azurerm" {
  features {}
  resource_provider_registrations = "none"
}

variable "name" {
  type = string
  validation {
    condition     = can(regex("^pf-vpc-[a-f0-9]{8}$", var.name))
    error_message = "Use a disposable pf-vpc name with eight hexadecimal digits."
  }
}

variable "admin_password" {
  type      = string
  ephemeral = true
  sensitive = true
}

variable "connector_public_key" {
  type = string
}

resource "azurerm_resource_group" "test" {
  name     = var.name
  location = "eastus"
  tags     = { project = "pagefeather", purpose = "workers-vpc-cr2529" }
}

resource "azurerm_virtual_network" "test" {
  name                = var.name
  resource_group_name = azurerm_resource_group.test.name
  location            = azurerm_resource_group.test.location
  address_space       = ["10.197.64.0/24"]
}

resource "azurerm_subnet" "mysql" {
  name                 = "mysql"
  resource_group_name  = azurerm_resource_group.test.name
  virtual_network_name = azurerm_virtual_network.test.name
  address_prefixes     = ["10.197.64.0/26"]
  delegation {
    name = "mysql"
    service_delegation {
      name    = "Microsoft.DBforMySQL/flexibleServers"
      actions = ["Microsoft.Network/virtualNetworks/subnets/join/action"]
    }
  }
}

resource "azurerm_subnet" "connector" {
  name                            = "connector"
  resource_group_name             = azurerm_resource_group.test.name
  virtual_network_name            = azurerm_virtual_network.test.name
  address_prefixes                = ["10.197.64.64/26"]
  default_outbound_access_enabled = false
}

resource "azurerm_private_dns_zone" "mysql" {
  name                = "${var.name}-dns.mysql.database.azure.com"
  resource_group_name = azurerm_resource_group.test.name
}

resource "azurerm_private_dns_zone_virtual_network_link" "mysql" {
  name                  = "mysql"
  private_dns_zone_name = azurerm_private_dns_zone.mysql.name
  resource_group_name   = azurerm_resource_group.test.name
  virtual_network_id    = azurerm_virtual_network.test.id
}

resource "azurerm_mysql_flexible_server" "test" {
  name                              = var.name
  resource_group_name               = azurerm_resource_group.test.name
  location                          = azurerm_resource_group.test.location
  version                           = "8.0.21"
  sku_name                          = "B_Standard_B1ms"
  administrator_login               = "pfvpcadmin"
  administrator_password_wo         = var.admin_password
  administrator_password_wo_version = 1
  delegated_subnet_id               = azurerm_subnet.mysql.id
  private_dns_zone_id               = azurerm_private_dns_zone.mysql.id
  backup_retention_days             = 1
  storage {
    size_gb           = 20
    auto_grow_enabled = false
  }

  depends_on = [azurerm_private_dns_zone_virtual_network_link.mysql]
}

resource "azurerm_mysql_flexible_server_configuration" "versions" {
  name                = "log_bin_trust_function_creators"
  resource_group_name = azurerm_resource_group.test.name
  server_name         = azurerm_mysql_flexible_server.test.name
  value               = "ON"
}

resource "azurerm_mysql_flexible_server_configuration" "sql_mode" {
  name                = "sql_mode"
  resource_group_name = azurerm_resource_group.test.name
  server_name         = azurerm_mysql_flexible_server.test.name
  value               = "ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION"
}

resource "azurerm_network_security_group" "connector" {
  name                = "connector"
  resource_group_name = azurerm_resource_group.test.name
  location            = azurerm_resource_group.test.location

  security_rule {
    name                       = "DenyInbound"
    priority                   = 100
    direction                  = "Inbound"
    access                     = "Deny"
    protocol                   = "*"
    source_port_range          = "*"
    destination_port_range     = "*"
    source_address_prefix      = "*"
    destination_address_prefix = "*"
  }
}

resource "azurerm_public_ip" "egress" {
  name                = "connector-egress"
  resource_group_name = azurerm_resource_group.test.name
  location            = azurerm_resource_group.test.location
  allocation_method   = "Static"
  sku                 = "Standard"
}

resource "azurerm_network_interface" "connector" {
  name                = "connector"
  resource_group_name = azurerm_resource_group.test.name
  location            = azurerm_resource_group.test.location
  ip_configuration {
    name                          = "connector"
    subnet_id                     = azurerm_subnet.connector.id
    private_ip_address_allocation = "Dynamic"
    public_ip_address_id          = azurerm_public_ip.egress.id
  }
}

resource "azurerm_network_interface_security_group_association" "connector" {
  network_interface_id      = azurerm_network_interface.connector.id
  network_security_group_id = azurerm_network_security_group.connector.id
}

resource "azurerm_linux_virtual_machine" "connector" {
  name                  = "connector"
  resource_group_name   = azurerm_resource_group.test.name
  location              = azurerm_resource_group.test.location
  size                  = "Standard_D4as_v4"
  admin_username        = "pfconnector"
  network_interface_ids = [azurerm_network_interface.connector.id]
  depends_on            = [azurerm_network_interface_security_group_association.connector]

  admin_ssh_key {
    username   = "pfconnector"
    public_key = var.connector_public_key
  }
  os_disk {
    caching              = "ReadWrite"
    storage_account_type = "Standard_LRS"
  }
  source_image_reference {
    publisher = "Canonical"
    offer     = "ubuntu-24_04-lts"
    sku       = "server"
    version   = "latest"
  }
}

output "mysql_host" {
  value = azurerm_mysql_flexible_server.test.fqdn
}
