// Compile the same cache path as http.c with a counted bridge and cache.
#include <assert.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

enum cache_lookup { CACHE_UNAVAILABLE, CACHE_MISS, CACHE_HIT };
enum { PF_HTTP_TYPES_METHOD_HEAD, PF_HTTP_TYPES_METHOD_GET };
struct response_body { int marker; };
static int heads, get_count, lookups;
static int head_status = 204, get_status = 200;
static enum cache_lookup result;

static uint16_t fetch_bridge(const char *authority, const char *key, const char *path,
                             int method, void *upload, struct response_body *download, char *revision)
{
    assert(!strcmp(authority, "bridge") && !strcmp(key, "key") && !strcmp(path, "/fixture") && !upload);
    if (method == PF_HTTP_TYPES_METHOD_HEAD) {
        assert(!download);
        heads++;
        strcpy(revision, "17");
        return head_status;
    }
    assert(method == PF_HTTP_TYPES_METHOD_GET && download);
    get_count++;
    strcpy(revision, "18");
    return get_status;
}

static enum cache_lookup lookup_guest(const char *slot, struct response_body *body)
{
    assert(strstr(slot, "/origin/bridge/17"));
    lookups++;
    if (result == CACHE_HIT) body->marker = 42;
    return result;
}

#include "site-cache.h"

static void check(bool eligible, enum cache_lookup expected, int probes, int reads, int checks)
{
    heads = get_count = lookups = 0;
    char slot[320], revision[12];
    struct response_body body = {0}, *snapshot = NULL;
    uint16_t current = 0;
    assert(load_site(eligible, "origin", "bridge", "key", revision, slot, &body, &snapshot, &current) == expected);
    assert(heads == probes && get_count == reads && lookups == checks);
    if (expected == CACHE_HIT) assert(!snapshot && body.marker == 42);
    else assert(snapshot && current == get_status);
    if (expected == CACHE_MISS) assert(strstr(slot, "/origin/bridge/18"));
    free(snapshot);
}

int main(void)
{
    result = CACHE_HIT;
    check(true, CACHE_HIT, 1, 0, 1);
    check(false, CACHE_UNAVAILABLE, 0, 1, 0);
    result = CACHE_UNAVAILABLE;
    check(true, CACHE_UNAVAILABLE, 1, 1, 1);
    result = CACHE_MISS;
    check(true, CACHE_MISS, 1, 1, 1);
    get_status = 204;
    check(true, CACHE_MISS, 1, 1, 1);
    get_status = 502;
    check(true, CACHE_UNAVAILABLE, 1, 1, 1);
    head_status = 0;
    get_status = 200;
    check(true, CACHE_UNAVAILABLE, 1, 1, 0);
    puts("FastEdge homepage cache checks passed");
}
