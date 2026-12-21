static bool site_home_cache_slot(char slot[320], const char *origin, const char *authority, const char *revision)
{
#ifdef PF_WASI_BUILD_ID
    const char *build = PF_WASI_BUILD_ID;
#else
    const char *build = "unversioned";
#endif
    int length = snprintf(slot, 320, "pf-wasi-site-home/%s/%s/%s/%s", build, origin, authority, revision);
    return length > 0 && length < 320;
}

// A hit returns rendered HTML. Otherwise the caller renders the loaded snapshot.
static enum cache_lookup load_site(bool eligible, const char *origin, const char *authority,
                                   const char *key, char *revision, char *slot, struct response_body *body,
                                   struct response_body **snapshot, uint16_t *current)
{
    enum cache_lookup lookup = CACHE_UNAVAILABLE;
    if (eligible && fetch_bridge(authority, key, "/fixture", PF_HTTP_TYPES_METHOD_HEAD,
                                 NULL, NULL, revision) == 204
        && site_home_cache_slot(slot, origin, authority, revision)) {
        lookup = lookup_guest(slot, body);
        if (lookup == CACHE_HIT) return lookup;
    }

    // A failed probe falls back to an uncached read. Never render from a probe alone.
    *snapshot = calloc(1, sizeof(**snapshot));
    if (!*snapshot) return CACHE_UNAVAILABLE;
    *current = fetch_bridge(authority, key, "/fixture", PF_HTTP_TYPES_METHOD_GET, NULL, *snapshot, revision);
    if (*current != 200 && *current != 204) return CACHE_UNAVAILABLE;
    // A concurrent commit can change the revision after HEAD. Fill only the
    // slot for the snapshot actually returned by GET.
    if (lookup == CACHE_MISS && site_home_cache_slot(slot, origin, authority, revision)) return CACHE_MISS;
    return CACHE_UNAVAILABLE;
}
