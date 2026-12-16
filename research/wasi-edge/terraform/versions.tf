terraform {
  required_version = ">= 1.5.0"

  required_providers {
    gcore = {
      source  = "G-Core/gcore"
      version = "= 0.37.3"
    }
  }
}
