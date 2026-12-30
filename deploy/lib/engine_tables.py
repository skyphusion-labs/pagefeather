"""pagefeather#4984: the request-frame tables. A dump does not carry them and no check compares their rows.
The same list is DUMP_SKIPPED_TABLES in deploy/provision/engine-tables.mjs; a test compares the two."""

RUNTIME_TABLES = ("_wp_frame", "_wp_frame_r2", "_wp_frame_mark", "_wp_plugin_hold")


def skipped(name):
    """SQLite names ignore case."""
    return name.lower() in RUNTIME_TABLES
