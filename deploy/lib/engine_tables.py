"""pagefeather#4984, #3793: request-frame tables and the reader journal. A dump leaves them out.
The same list is DUMP_SKIPPED_TABLES in deploy/provision/engine-tables.mjs; a test compares the two."""

RUNTIME_TABLES = ("_wp_frame", "_wp_frame_r2", "_wp_frame_mark", "_wp_plugin_hold", "_wp_replica_dirty")
# pagefeather#5152: the table of `wrangler dev`. The same list is PLATFORM_TABLES there.
PLATFORM_TABLES = ("__miniflare_do_name",)


def skipped(name):
    """SQLite names ignore case."""
    return name.lower() in RUNTIME_TABLES


def replica_watch(name):
    """Reader invalidation triggers are engine state even when attached to site tables."""
    return name.lower().startswith("_wp_replica_watch_")
