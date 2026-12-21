"""Validate operator-selected HTTPS origins before giving a relay its site token."""
import re

worker_origin = re.compile(r"https://pf-wasi-db-[a-f0-9]{12}\.[a-z0-9-]+\.workers\.dev")
dns_origin = re.compile(r"https://(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?")


def valid_origin(config, kind="sqlite"):
    if not isinstance(config, dict):
        return False
    origin = config.get("origin")
    if not isinstance(origin, str) or len(origin) > len("https://") + 253:
        return False
    if "adapter" in config:
        return kind == "sqlite" and config["adapter"] == "sqlite" and bool(dns_origin.fullmatch(origin))
    return bool((dns_origin if kind == "mysql" else worker_origin).fullmatch(origin))


def bridge_binding(kind, config):
    if not valid_origin(config, kind):
        raise ValueError("Supply a bare HTTPS origin for the chosen bridge")
    if config.get("adapter") == "sqlite":
        return "PF_SQLITE_ORIGIN"
    return "PF_DURABLE_ORIGIN" if worker_origin.fullmatch(config["origin"]) else "PF_MYSQL_ORIGIN"
