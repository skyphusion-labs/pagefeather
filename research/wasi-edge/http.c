#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <stdio.h>
#include <unistd.h>
#include <string.h>
#include <strings.h>

#include <sapi/embed/php_embed.h>
#include <Zend/zend_exceptions.h>

#include "proxy.h"
#include "php-probe.h"

#define REVISION_SIZE 12

struct response_body {
#ifdef PF_WASI_CONFORMANCE
    // The block editor loads scripts larger than the default 256 KiB response.
    uint8_t bytes[1024 * 1024];
#else
    uint8_t bytes[256 * 1024];
#endif
    size_t length;
    bool overflow;
    uint8_t *asset_bytes;
    size_t asset_limit;
};

/* The embed writer is called synchronously on this guest instance. */
static struct response_body *active_body;

struct guest_headers {
    uint16_t status;
    bool cacheable;
    char cookie[256];
};

static struct guest_headers *active_guest_headers;

static int capture_guest_headers(sapi_headers_struct *headers)
{
    struct guest_headers *page = active_guest_headers;
    page->status = headers->http_response_code ? headers->http_response_code : 200;
    bool explicit_public = false;
    bool unsafe = false;
    bool html = false;
    zend_llist_position position;
    for (sapi_header_struct *entry = zend_llist_get_first_ex(&headers->headers, &position); entry;
         entry = zend_llist_get_next_ex(&headers->headers, &position)) {
        const char *line = entry->header;
        const char *separator = strchr(line, ':');
        if (!separator) {
            continue;
        }
        size_t length = separator - line;
        const char *value = separator + 1;
        value += strspn(value, " \t");
        if (length == sizeof("cache-control") - 1 && strncasecmp(line, "cache-control", length) == 0) {
            if (explicit_public || strcmp(value, "public, max-age=10") != 0) {
                unsafe = true;
            }
            explicit_public = true;
        } else if (length == sizeof("content-type") - 1 && strncasecmp(line, "content-type", length) == 0) {
            html = strncasecmp(value, "text/html", sizeof("text/html") - 1) == 0
                && (value[sizeof("text/html") - 1] == ';' || value[sizeof("text/html") - 1] == '\0');
        } else if (length == sizeof("set-cookie") - 1 && strncasecmp(line, "set-cookie", length) == 0) {
            unsafe = true;
            if (!page->cookie[0] && strlen(value) < sizeof(page->cookie)) {
                strcpy(page->cookie, value);
            }
        } else if ((length == sizeof("vary") - 1 && strncasecmp(line, "vary", length) == 0)
                   || (length == sizeof("location") - 1 && strncasecmp(line, "location", length) == 0)
                   || (length == sizeof("content-encoding") - 1 && strncasecmp(line, "content-encoding", length) == 0)) {
            unsafe = true;
        }
    }
    page->cacheable = page->status == 200 && explicit_public && html && !unsafe;
    return SAPI_HEADER_SENT_SUCCESSFULLY;
}

struct upload_context {
    char origin[256];
    struct response_body *input;
};

static const struct upload_context *active_upload;

struct site_request {
    const proxy_string_t *uri;
    const char *method;
    const char *key;
    char authorization[1024];
    char nonce[64];
    char request_type[128];
    char disposition[512];
    char cookie_header[8192];
    struct response_body *snapshot;
    uint8_t *asset;
    size_t asset_length;
    char asset_digest[65];
    char content_type[128];
    char location[1024];
    // WordPress clears legacy cookie paths and sets fresh cookies on account changes.
    char *cookies[32];
    size_t cookie_count;
    uint16_t status;
    bool header_overflow;
    bool cache_candidate;
};

static struct site_request *active_site_request;

static bool copy_site_header(char *field, size_t capacity, const char *value)
{
    size_t length = strlen(value);
    if (length >= capacity) {
        return false;
    }
    memcpy(field, value, length + 1);
    return true;
}

static int capture_site_headers(sapi_headers_struct *headers)
{
    struct site_request *site = active_site_request;
    site->status = headers->http_response_code ? headers->http_response_code : 200;
    if (active_guest_headers) {
        capture_guest_headers(headers);
    }
    zend_llist_position position;
    for (sapi_header_struct *entry = zend_llist_get_first_ex(&headers->headers, &position); entry;
         entry = zend_llist_get_next_ex(&headers->headers, &position)) {
        const char *separator = strchr(entry->header, ':');
        if (!separator) continue;
        size_t name_length = separator - entry->header;
        const char *value = separator + 1;
        value += strspn(value, " \t");
        bool valid = true;
        if (name_length == sizeof("content-type") - 1 && strncasecmp(entry->header, "content-type", name_length) == 0) {
            valid = copy_site_header(site->content_type, sizeof(site->content_type), value);
        } else if (name_length == sizeof("location") - 1 && strncasecmp(entry->header, "location", name_length) == 0) {
            valid = copy_site_header(site->location, sizeof(site->location), value);
        } else if (name_length == sizeof("set-cookie") - 1 && strncasecmp(entry->header, "set-cookie", name_length) == 0) {
            valid = site->cookie_count < sizeof(site->cookies) / sizeof(site->cookies[0]);
            // Keep cookie storage off the guest stack, especially for requests without cookies.
            valid = valid && strlen(value) < 1024;
            if (valid) {
                char *copy = strdup(value);
                valid = copy != NULL;
                if (valid) site->cookies[site->cookie_count++] = copy;
            }
        }
        if (!valid) site->header_overflow = true;
    }
    return SAPI_HEADER_SENT_SUCCESSFULLY;
}

PHP_FUNCTION(pf_wasi_commit_site_snapshot)
{
    zend_string *data;
    ZEND_PARSE_PARAMETERS_START(1, 1)
        Z_PARAM_STR(data)
    ZEND_PARSE_PARAMETERS_END();

    struct response_body *snapshot = active_site_request ? active_site_request->snapshot : NULL;
    if (!snapshot || ZSTR_LEN(data) == 0 || ZSTR_LEN(data) >= sizeof(snapshot->bytes)) {
        zend_throw_error(NULL, "The site snapshot does not fit the bridge");
        RETURN_THROWS();
    }
    memcpy(snapshot->bytes, ZSTR_VAL(data), ZSTR_LEN(data));
    snapshot->length = ZSTR_LEN(data);
}

PHP_FUNCTION(pf_wasi_site_asset);
ZEND_BEGIN_ARG_INFO_EX(site_asset_args, 0, 0, 1)
    ZEND_ARG_TYPE_INFO(0, digest, IS_STRING, 0)
    ZEND_ARG_TYPE_INFO(0, content, IS_STRING, 1)
ZEND_END_ARG_INFO()

ZEND_BEGIN_ARG_INFO_EX(site_snapshot_args, 0, 0, 1)
    ZEND_ARG_TYPE_INFO(0, snapshot, IS_STRING, 0)
ZEND_END_ARG_INFO()
static const zend_function_entry site_functions[] = {
    PHP_FE(pf_wasi_commit_site_snapshot, site_snapshot_args)
    PHP_FE(pf_wasi_site_asset, site_asset_args)
    PHP_FE_END
};

static const char *active_mysql_key;
static bool active_mysql_render;
static int active_mysql_status;

PHP_FUNCTION(pf_wasi_mysql_call);
ZEND_BEGIN_ARG_INFO_EX(mysql_args, 0, 0, 1)
    ZEND_ARG_TYPE_INFO(0, message, IS_STRING, 0)
ZEND_END_ARG_INFO()
static const zend_function_entry mysql_functions[] = {
    PHP_FE(pf_wasi_mysql_call, mysql_args)
    PHP_FE_END
};

static const char *active_object_cache_key;
static const char *active_woo_snapshot_key;
static const char *active_mail_key;
static uint16_t mail_reply_status;

PHP_FUNCTION(pf_wasi_object_cache_call);
ZEND_BEGIN_ARG_INFO_EX(object_cache_args, 0, 0, 1)
    ZEND_ARG_TYPE_INFO(0, message, IS_STRING, 0)
ZEND_END_ARG_INFO()
static const zend_function_entry object_cache_functions[] = {
    PHP_FE(pf_wasi_object_cache_call, object_cache_args)
    PHP_FE_END
};

PHP_FUNCTION(pf_wasi_send_fixture_mail);
ZEND_BEGIN_ARG_INFO_EX(mail_args, 0, 0, 1)
    ZEND_ARG_TYPE_INFO(0, message, IS_STRING, 0)
ZEND_END_ARG_INFO()
static const zend_function_entry mail_functions[] = {
    PHP_FE(pf_wasi_send_fixture_mail, mail_args)
    PHP_FE_END
};

extern const zend_function_entry pf_wasi_sqlite_seed_functions[];
extern const zend_function_entry pf_wasi_sqlite_state_functions[];

static size_t append_php_output(const char *bytes, size_t length)
{
    struct response_body *body = active_body;
    if (length > sizeof(body->bytes) - body->length) {
        body->overflow = true;
        return length;
    }
    memcpy(body->bytes + body->length, bytes, length);
    body->length += length;
    return length;
}

static bool site_jobs_enabled(void);

#ifdef PF_WASI_OPCACHE
extern int (*php_register_internal_extensions_func)(void);
extern int php_register_internal_extensions(void);
extern zend_module_entry opcache_module_entry;

static zend_op_array *(*original_compile_file)(zend_file_handle *, int);
static unsigned source_compiles;

static zend_op_array *count_compile_file(zend_file_handle *file, int type)
{
    if (file->filename && ZSTR_LEN(file->filename) >= 9 && !memcmp(ZSTR_VAL(file->filename), "/pf-site/", 9)) {
        ++source_compiles;
    }
    return original_compile_file(file, type);
}

static int register_with_opcache(void)
{
    original_compile_file = zend_compile_file;
    zend_compile_file = count_compile_file;
    if (php_register_internal_extensions() == FAILURE) {
        return FAILURE;
    }
    return zend_register_internal_module(&opcache_module_entry) ? SUCCESS : FAILURE;
}

static void opcache_setting(HashTable *ini, const char *name, const char *value)
{
    zval entry;
    ZVAL_STR(&entry, zend_string_init(value, strlen(value), 1));
    zend_hash_str_update(ini, name, strlen(name), &entry);
}

static void opcache_defaults(HashTable *ini)
{
    opcache_setting(ini, "opcache.enable", "1");
    opcache_setting(ini, "opcache.enable_cli", "1");
    opcache_setting(ini, "opcache.file_cache_only", "1");
    opcache_setting(ini, "opcache.file_cache", "/pf-cache");
#ifdef PF_WASI_OPCACHE_PRIME
    opcache_setting(ini, "opcache.file_cache_read_only", "0");
#else
    opcache_setting(ini, "opcache.file_cache_read_only", "1");
#endif
    opcache_setting(ini, "opcache.file_update_protection", "0");
    opcache_setting(ini, "opcache.validate_timestamps", "0");
}
#endif

static bool matches_route(const proxy_string_t *path, const char *route);

static bool run_php(struct response_body *body, const char *program, size_t length,
                    const struct response_body *snapshot)
{
    char name[] = "pagefeather-wasi";
    char *argv[] = { name, NULL };
    php_embed_module.ub_write = append_php_output;
#ifdef PF_WASI_OPCACHE
    source_compiles = 0;
    php_register_internal_extensions_func = register_with_opcache;
    php_embed_module.ini_defaults = opcache_defaults;
#endif
    active_body = body;
    if (php_embed_init(1, argv) == FAILURE) {
        active_body = NULL;
        return false;
    }

    int (*previous_send_headers)(sapi_headers_struct *) = sapi_module.send_headers;
    if (active_guest_headers || active_site_request) {
        SG(headers_sent) = 0;
        SG(request_info).no_headers = 0;
        sapi_module.send_headers = active_site_request ? capture_site_headers : capture_guest_headers;
    }

    volatile bool success = false;
#ifdef PF_WASI_CONFORMANCE
    volatile bool media_exit = false;
#endif
    zend_first_try {
        if (snapshot) {
            REGISTER_MAIN_STRINGL_CONSTANT("PF_WASI_SNAPSHOT", (const char *) snapshot->bytes, snapshot->length, 0);
        }
        if (active_upload) {
            REGISTER_MAIN_STRINGL_CONSTANT("PF_WASI_ORIGIN", active_upload->origin, strlen(active_upload->origin), 0);
            if (active_upload->input) {
                const struct response_body *file = active_upload->input;
                REGISTER_MAIN_STRINGL_CONSTANT("PF_WASI_UPLOAD", (const char *) file->bytes, file->length, 0);
            }
        }
        bool site_ready = true;
        if (active_site_request) {
            const proxy_string_t *uri = active_site_request->uri;
            const char *method = active_site_request->method;
            const char *authorization = active_site_request->authorization;
            REGISTER_MAIN_STRINGL_CONSTANT("PF_WASI_SITE_URI", (const char *) uri->ptr, uri->len, 0);
            REGISTER_MAIN_STRINGL_CONSTANT("PF_WASI_SITE_METHOD", method, strlen(method), 0);
            REGISTER_MAIN_STRINGL_CONSTANT("PF_WASI_SITE_AUTHORIZATION", authorization, strlen(authorization), 0);
            const char *nonce = active_site_request->nonce;
            REGISTER_MAIN_STRINGL_CONSTANT("PF_WASI_SITE_NONCE", nonce, strlen(nonce), 0);
            const char *request_type = active_site_request->request_type;
            const char *disposition = active_site_request->disposition;
            REGISTER_MAIN_STRINGL_CONSTANT("PF_WASI_SITE_CONTENT_TYPE", request_type, strlen(request_type), 0);
            REGISTER_MAIN_STRINGL_CONSTANT("PF_WASI_SITE_CONTENT_DISPOSITION", disposition, strlen(disposition), 0);
            REGISTER_MAIN_BOOL_CONSTANT("PF_WASI_SITE_JOBS", site_jobs_enabled(), 0);
            REGISTER_MAIN_BOOL_CONSTANT("PF_WASI_SITE_CACHE_CANDIDATE", active_site_request->cache_candidate, 0);
            const char *cookie = active_site_request->cookie_header;
            REGISTER_MAIN_STRINGL_CONSTANT("PF_WASI_SITE_COOKIE", cookie, strlen(cookie), 0);

            site_ready = zend_register_functions(NULL, site_functions, EG(function_table), MODULE_TEMPORARY) == SUCCESS;
        }
        if (active_woo_snapshot_key) {
            REGISTER_MAIN_STRINGL_CONSTANT("PF_WASI_WOO_SNAPSHOT_KEY", active_woo_snapshot_key, 64, 0);
        }
        bool state_ready = !active_woo_snapshot_key
            || zend_register_functions(NULL, pf_wasi_sqlite_state_functions, EG(function_table), MODULE_TEMPORARY) == SUCCESS;
        bool mail_ready = !active_mail_key
            || zend_register_functions(NULL, mail_functions, EG(function_table), MODULE_TEMPORARY) == SUCCESS;
        bool object_cache_ready = !active_object_cache_key
            || zend_register_functions(NULL, object_cache_functions, EG(function_table), MODULE_TEMPORARY) == SUCCESS;
        const char *seed = getenv("PF_WASI_BINARY_SEED");
        bool seed_ready = !seed || strcmp(seed, "1") != 0
            || zend_register_functions(NULL, pf_wasi_sqlite_seed_functions, EG(function_table), MODULE_TEMPORARY) == SUCCESS;
        bool mysql_ready = !active_mysql_key
            || zend_register_functions(NULL, mysql_functions, EG(function_table), MODULE_TEMPORARY) == SUCCESS;
        if (active_mysql_key) {
            REGISTER_MAIN_BOOL_CONSTANT("PF_WASI_MYSQL_RENDER", active_mysql_render, 0);
        }
        if (mail_ready && object_cache_ready && seed_ready && state_ready && site_ready && mysql_ready) {
            success = zend_eval_stringl(program, length, NULL, "Pagefeather WASI") == SUCCESS
                && EG(exception) == NULL;
#ifdef PF_WASI_CONFORMANCE
            // Core ends the media grid with exit after the admin footer.
            // Only accept its clean exit, never a fatal error or partial page.
            if (active_site_request && matches_route(active_site_request->uri, "/site/wp-admin/upload.php")
                && EG(exception) && zend_is_unwind_exit(EG(exception)) && EG(exit_status) == 0) {
                zend_clear_exception();
                media_exit = true;
            }
#endif
        }
    } zend_catch {
        success = false;
    } zend_end_try();
    if (active_mysql_key) active_mysql_status = SG(sapi_headers).http_response_code;
    php_embed_shutdown();
    sapi_module.send_headers = previous_send_headers;
    active_body = NULL;
#ifdef PF_WASI_CONFORMANCE
    if (media_exit && active_site_request->status == 200 && body->length >= 8
        && memcmp(body->bytes + body->length - 8, "</html>\n", 8) == 0) success = true;
#endif
    return success && !body->overflow && body->length > 0;
}

static void append_header(pf_http_types_own_fields_t headers, const char *key, const char *text)
{
    proxy_string_t name = { (uint8_t *) key, strlen(key) };
    pf_http_types_field_value_t value = { (uint8_t *) text, strlen(text) };
    pf_http_types_header_error_t error;
    if (!pf_http_types_method_fields_append(pf_http_types_borrow_fields(headers), &name, &value, &error)) {
        pf_http_types_header_error_free(&error);
    }
}

static bool write_http_bytes(pf_io_streams_borrow_output_stream_t output, uint8_t *bytes, size_t length)
{
    // WASI limits each blocking write to 4096 bytes.
    for (size_t offset = 0; offset < length;) {
        size_t remaining = length - offset;
        size_t count = remaining > 4096 ? 4096 : remaining;
        proxy_list_u8_t data = { bytes + offset, count };
        pf_io_streams_stream_error_t error;
        if (!pf_io_streams_method_output_stream_blocking_write_and_flush(output, &data, &error)) {
            pf_io_streams_stream_error_free(&error);
            return false;
        }
        offset += count;
    }
    return true;
}

static bool write_http_payload(pf_http_types_own_outgoing_body_t body, uint8_t *bytes, size_t length,
                               uint8_t *asset, size_t asset_length)
{
    pf_http_types_own_output_stream_t stream;
    if (!pf_http_types_method_outgoing_body_write(pf_http_types_borrow_outgoing_body(body), &stream)) {
        pf_http_types_outgoing_body_drop_own(body);
        return false;
    }
    pf_io_streams_borrow_output_stream_t output = pf_io_streams_borrow_output_stream(stream);
    uint8_t newline = '\n';
    bool written = write_http_bytes(output, bytes, length)
        && (!asset || (write_http_bytes(output, &newline, 1) && write_http_bytes(output, asset, asset_length)));
    pf_io_streams_output_stream_drop_own(stream);
    pf_http_types_error_code_t error;
    bool finished = pf_http_types_static_outgoing_body_finish(body, NULL, &error);
    if (!finished) {
        pf_http_types_error_code_free(&error);
    }
    return written && finished;
}

static bool write_http_body(pf_http_types_own_outgoing_body_t body, uint8_t *bytes, size_t length)
{
    return write_http_payload(body, bytes, length, NULL, 0);
}

static void send_http_response(pf_http_types_own_response_outparam_t out, uint16_t status,
                               pf_http_types_own_fields_t headers, uint8_t *bytes, size_t length)
{
    pf_http_types_own_outgoing_response_t response = pf_http_types_constructor_outgoing_response(headers);
    pf_http_types_borrow_outgoing_response_t response_ref = pf_http_types_borrow_outgoing_response(response);
    pf_http_types_method_outgoing_response_set_status_code(response_ref, status);

    pf_http_types_own_outgoing_body_t body;
    bool have_body = status != 204 && pf_http_types_method_outgoing_response_body(response_ref, &body);
    pf_http_types_result_own_outgoing_response_error_code_t result = { .is_err = false, .val.ok = response };
    pf_http_types_static_response_outparam_set(out, &result);
    if (!have_body) {
        return;
    }

    write_http_body(body, bytes, length);
}

static void append_uncached_headers(pf_http_types_own_fields_t headers)
{
    append_header(headers, "cache-control", "private, no-store");
#ifdef PF_WASI_BUILD_ID
    append_header(headers, "x-pagefeather-build", PF_WASI_BUILD_ID);
#endif
}

static void send_response_with_etag(pf_http_types_own_response_outparam_t out, uint16_t status,
                                    const char *content_type, uint8_t *bytes, size_t length,
                                    const char *etag, const char *cache_state, const char *cookie, const char *revision)
{
    pf_http_types_own_fields_t headers = pf_http_types_constructor_fields();
    append_header(headers, "content-type", content_type);
    append_uncached_headers(headers);
    if (etag) {
        append_header(headers, "etag", etag);
    }
    if (cache_state) {
        append_header(headers, "x-pagefeather-guest-cache", cache_state);
    }
    if (cookie && *cookie) {
        append_header(headers, "set-cookie", cookie);
    }
    if (revision) {
        append_header(headers, "x-pagefeather-snapshot-revision", revision);
    }
    send_http_response(out, status, headers, bytes, length);
}

static void send_response(pf_http_types_own_response_outparam_t out, uint16_t status,
                          const char *content_type, uint8_t *bytes, size_t length)
{
    send_response_with_etag(out, status, content_type, bytes, length, NULL, NULL, NULL, NULL);
}

static bool read_revision_header(pf_http_types_own_fields_t headers, const char *key, char revision[REVISION_SIZE])
{
    proxy_string_t name = { (uint8_t *) key, strlen(key) };
    pf_http_types_list_field_value_t values;
    pf_http_types_method_fields_get(pf_http_types_borrow_fields(headers), &name, &values);
    bool valid = false;
    if (values.len == 1 && values.ptr[0].len >= 3 && values.ptr[0].len < REVISION_SIZE) {
        const uint8_t *text = values.ptr[0].ptr;
        size_t length = values.ptr[0].len;
        valid = text[0] == '"' && text[length - 1] == '"' && (length == 3 || text[1] != '0');
        for (size_t i = 1; i < length - 1; i++) {
            valid = valid && text[i] >= '0' && text[i] <= '9';
        }
        if (valid) {
            memcpy(revision, text, length);
            revision[length] = '\0';
        }
    }
    pf_http_types_list_field_value_free(&values);
    pf_http_types_fields_drop_own(headers);
    return valid;
}

static const char *durable_authority(void)
{
    const char *origin = getenv("PF_DURABLE_ORIGIN");
    const char prefix[] = "https://pf-wasi-db-";
    if (!origin || strncmp(origin, prefix, sizeof(prefix) - 1) != 0) {
        return NULL;
    }
    const char *run_id = origin + sizeof(prefix) - 1;
    if (strspn(run_id, "0123456789abcdef") != 12 || run_id[12] != '.') {
        return NULL;
    }
    const char *subdomain = run_id + 13;
    size_t length = strspn(subdomain, "abcdefghijklmnopqrstuvwxyz0123456789-");
    if (length == 0 || length > 63 || strcmp(subdomain + length, ".workers.dev") != 0) {
        return NULL;
    }
    return origin + sizeof("https://") - 1;
}

static const char *mysql_authority(void)
{
    const char *origin = getenv("PF_MYSQL_ORIGIN");
    if (!origin) {
        return durable_authority();
    }

    const char scheme[] = "https://";
    if (strncmp(origin, scheme, sizeof(scheme) - 1) != 0) {
        return NULL;
    }
    const char *host = origin + sizeof(scheme) - 1;
    if (strlen(host) > 253) {
        return NULL;
    }

    const char *label = host;
    const char *end;
    while ((end = label + strspn(label, "abcdefghijklmnopqrstuvwxyz0123456789-")) > label) {
        if (end - label > 63 || *label == '-' || end[-1] == '-') {
            return NULL;
        }
        if (*end == '\0') {
            return label != host && *label >= 'a' && *label <= 'z' ? host : NULL;
        }
        if (*end != '.') {
            return NULL;
        }
        label = end + 1;
    }
    return NULL;
}

static bool read_http_body(pf_http_types_own_incoming_body_t body, struct response_body *output, size_t limit)
{
    pf_http_types_own_input_stream_t stream;
    if (!pf_http_types_method_incoming_body_stream(pf_http_types_borrow_incoming_body(body), &stream)) {
        pf_http_types_incoming_body_drop_own(body);
        return 0;
    }

    bool complete = false;
    while (output->length < limit) {
        proxy_list_u8_t chunk;
        pf_io_streams_stream_error_t error;
        if (!pf_io_streams_method_input_stream_blocking_read(
                pf_io_streams_borrow_input_stream(stream), limit - output->length, &chunk, &error)) {
            complete = error.tag == PF_IO_STREAMS_STREAM_ERROR_CLOSED;
            pf_io_streams_stream_error_free(&error);
            break;
        }
        if (chunk.len != 0) {
            memcpy((output->asset_bytes ? output->asset_bytes : output->bytes) + output->length, chunk.ptr, chunk.len);
            output->length += chunk.len;
        }
        proxy_list_u8_free(&chunk);
    }
    pf_io_streams_input_stream_drop_own(stream);
    pf_http_types_future_trailers_drop_own(pf_http_types_static_incoming_body_finish(body));
    return complete;
}

static bool read_bridge_body(pf_http_types_borrow_incoming_response_t response, struct response_body *output)
{
    pf_http_types_own_incoming_body_t body;
    return pf_http_types_method_incoming_response_consume(response, &body)
        && read_http_body(body, output, output->asset_bytes ? output->asset_limit : sizeof(output->bytes));
}

static bool read_upload(pf_http_types_borrow_incoming_request_t request, struct upload_context *upload, bool write, size_t limit)
{
    proxy_string_t authority;
    if (!pf_http_types_method_incoming_request_authority(request, &authority)) {
        return false;
    }
    const char scheme[] = "https://";
    bool valid = authority.len > 0 && authority.len < sizeof(upload->origin) - sizeof(scheme) + 1;
    for (size_t index = 0; valid && index < authority.len; index++) {
        const uint8_t c = authority.ptr[index];
        valid = (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')
            || c == '.' || c == '-';
    }
    if (valid) {
        memcpy(upload->origin, scheme, sizeof(scheme) - 1);
        memcpy(upload->origin + sizeof(scheme) - 1, authority.ptr, authority.len);
        upload->origin[sizeof(scheme) - 1 + authority.len] = '\0';
    }
    proxy_string_free(&authority);
    if (!valid || !write) {
        return valid;
    }

    upload->input = calloc(1, sizeof(*upload->input));
    pf_http_types_own_incoming_body_t body;
    return upload->input && pf_http_types_method_incoming_request_consume(request, &body)
        && read_http_body(body, upload->input, limit) && upload->input->length > 0;
}

static uint16_t fetch_bridge_payload(const char *authority, const char *key, const char *route, uint8_t method_tag,
                                     struct response_body *upload, struct response_body *download, char *revision,
                                     uint8_t *asset, size_t asset_length, uint64_t first_byte_ns)
{
    char authorization[sizeof("Bearer ") + 512];
    if (strlen(key) > 512) return 0;
    snprintf(authorization, sizeof(authorization), "Bearer %s", key);

    pf_http_types_own_fields_t headers = pf_http_types_constructor_fields();
    append_header(headers, "authorization", authorization);
    append_header(headers, "user-agent", "Pagefeather-WASI-fixture/1.0");
    if (upload) {
        append_header(headers, "content-type", asset ? "application/octet-stream" : "application/json");
        if (revision) {
            append_header(headers, "if-match", revision);
        }
    }
    pf_http_types_own_outgoing_request_t request = pf_http_types_constructor_outgoing_request(headers);
    pf_http_types_borrow_outgoing_request_t ref = pf_http_types_borrow_outgoing_request(request);
    pf_http_types_method_t method = { .tag = method_tag };
    pf_http_types_scheme_t scheme = { .tag = PF_HTTP_TYPES_SCHEME_HTTPS };
    proxy_string_t host = { (uint8_t *) authority, strlen(authority) };
    proxy_string_t path = { (uint8_t *) route, strlen(route) };
    if (!pf_http_types_method_outgoing_request_set_method(ref, &method)
        || !pf_http_types_method_outgoing_request_set_scheme(ref, &scheme)
        || !pf_http_types_method_outgoing_request_set_authority(ref, &host)
        || !pf_http_types_method_outgoing_request_set_path_with_query(ref, &path)) {
        pf_http_types_outgoing_request_drop_own(request);
        return 0;
    }

    pf_http_types_own_outgoing_body_t request_body;
    if (upload && !pf_http_types_method_outgoing_request_body(ref, &request_body)) {
        pf_http_types_outgoing_request_drop_own(request);
        return 0;
    }
    pf_http_types_own_request_options_t options = pf_http_types_constructor_request_options();
    pf_http_types_borrow_request_options_t opts = pf_http_types_borrow_request_options(options);
    pf_http_types_duration_t limit = 700000000;
    pf_http_types_method_request_options_set_connect_timeout(opts, &limit);
    pf_http_types_method_request_options_set_first_byte_timeout(opts, &first_byte_ns);
    pf_http_types_method_request_options_set_between_bytes_timeout(opts, &limit);
    pf_http_types_own_future_incoming_response_t future;
    pf_http_types_error_code_t error;
    if (!pf_http_outgoing_handle(request, &options, &future, &error)) {
        pf_http_types_error_code_free(&error);
        if (upload) {
            pf_http_types_outgoing_body_drop_own(request_body);
        }
        return 0;
    }
    if (upload && !write_http_payload(request_body, upload->bytes, upload->length, asset, asset_length)) {
        pf_http_types_future_incoming_response_drop_own(future);
        return 0;
    }
    pf_http_types_borrow_future_incoming_response_t future_ref = pf_http_types_borrow_future_incoming_response(future);
    pf_io_poll_own_pollable_t ready = pf_http_types_method_future_incoming_response_subscribe(future_ref);
    pf_io_poll_method_pollable_block(pf_io_poll_borrow_pollable(ready));
    pf_io_poll_pollable_drop_own(ready);

    pf_http_types_result_result_own_incoming_response_error_code_void_t result = {0};
    bool received = pf_http_types_method_future_incoming_response_get(future_ref, &result);
    pf_http_types_future_incoming_response_drop_own(future);
    if (!received || result.is_err || result.val.ok.is_err) {
        pf_http_types_result_result_own_incoming_response_error_code_void_free(&result);
        return 0;
    }
    pf_http_types_own_incoming_response_t response = result.val.ok.val.ok;
    pf_http_types_borrow_incoming_response_t response_ref = pf_http_types_borrow_incoming_response(response);
    uint16_t status = pf_http_types_method_incoming_response_status(response_ref);
    if (!upload && revision && (status == 200 || status == 204)
        && !read_revision_header(pf_http_types_method_incoming_response_headers(response_ref), "etag", revision)) {
        status = 0;
    }
    if (status == 200 && download && !read_bridge_body(response_ref, download)) {
        status = 0;
    }
    pf_http_types_incoming_response_drop_own(response);
    return status;
}

static uint16_t fetch_bridge(const char *authority, const char key[65], const char *route, uint8_t method_tag,
                             struct response_body *upload, struct response_body *download, char *revision)
{
    // A MySQL transaction can require several sequential calls at a separate relay.
    uint64_t first_byte_ns = strcmp(route, "/fixture/mysql") == 0 || strcmp(route, "/fixture/mysql/transaction") == 0
        ? 4000000000ULL : 700000000ULL;
    return fetch_bridge_payload(authority, key, route, method_tag, upload, download, revision, NULL, 0, first_byte_ns);
}

PHP_FUNCTION(pf_wasi_site_asset)
{
    zend_string *digest;
    zend_string *content = NULL;
    ZEND_PARSE_PARAMETERS_START(1, 2)
        Z_PARAM_STR(digest)
        Z_PARAM_OPTIONAL
        Z_PARAM_STR_OR_NULL(content)
    ZEND_PARSE_PARAMETERS_END();

    struct site_request *site = active_site_request;
    const char *authority = durable_authority();
    if (!site || !authority || ZSTR_LEN(digest) != 64
        || strspn(ZSTR_VAL(digest), "0123456789abcdef") != 64) {
        RETURN_FALSE;
    }
    if (content) {
        size_t length = ZSTR_LEN(content);
        if (!site->snapshot || site->asset || !length || length > 64 * 1024) {
            RETURN_FALSE;
        }
        site->asset = malloc(length);
        if (!site->asset) {
            RETURN_FALSE;
        }
        memcpy(site->asset, ZSTR_VAL(content), length);
        memcpy(site->asset_digest, ZSTR_VAL(digest), sizeof(site->asset_digest));
        site->asset_length = length;
        RETURN_TRUE;
    }

    char route[sizeof("/fixture/asset/") + 64];
    snprintf(route, sizeof(route), "/fixture/asset/%s", ZSTR_VAL(digest));
    struct response_body *body = calloc(1, sizeof(*body));
    if (!body) {
        RETURN_FALSE;
    }
    uint16_t status = fetch_bridge(authority, site->key, route, PF_HTTP_TYPES_METHOD_GET, NULL, body, NULL);
    if (status == 200) {
        RETVAL_STRINGL((const char *) body->bytes, body->length);
    } else {
        RETVAL_FALSE;
    }
    free(body);
}

PHP_FUNCTION(pf_wasi_mysql_call)
{
    char *message;
    size_t length;
    ZEND_PARSE_PARAMETERS_START(1, 1)
        Z_PARAM_STRING(message, length)
    ZEND_PARSE_PARAMETERS_END();

    const char *authority = mysql_authority();
    if (!active_mysql_key || !authority || !length || length > 64 * 1024) {
        RETURN_EMPTY_STRING();
    }
    struct response_body *request = malloc(sizeof(*request));
    struct response_body *reply = calloc(1, sizeof(*reply));
    RETVAL_EMPTY_STRING();
    if (request && reply) {
        request->length = length;
        memcpy(request->bytes, message, length);
        uint16_t result = fetch_bridge(authority, active_mysql_key, "/fixture/mysql",
                                       PF_HTTP_TYPES_METHOD_POST, request, reply, NULL);
        if (result == 200) {
            RETVAL_STRINGL((const char *) reply->bytes, reply->length);
        }
    }
    free(request);
    free(reply);
}

// Direct Redis is opt-in and has a separate secret. Never send the fixture
// bridge credential to a database host, or the Redis token to a relay.
static const char *redis_authority(void)
{
    const char *url = getenv("UPSTASH_REDIS_REST_URL");
    if (!url || strncmp(url, "https://", 8)) return NULL;
    const char *host = url + 8;
    size_t n = strspn(host, "abcdefghijklmnopqrstuvwxyz0123456789-");
    if (!n || n > 63 || *host == '-' || strcmp(host + n, ".upstash.io")) return NULL;
    return host;
}

static bool redis_token(char token[513])
{
#ifdef PF_FASTEDGE_SECRET
    char binding[] = "UPSTASH_REDIS_REST_TOKEN";
    proxy_string_t name = { (uint8_t *) binding, sizeof(binding) - 1 };
    proxy_option_string_t secret;
    gcore_fastedge_secret_error_t error;
    if (!gcore_fastedge_secret_get(&name, &secret, &error)) {
        gcore_fastedge_secret_error_free(&error);
        return false;
    }
    if (!secret.is_some) return false;
    size_t n = secret.val.len;
    if (n > 0 && n <= 512) memcpy(token, secret.val.ptr, n);
    proxy_string_free(&secret.val);
    if (!n || n > 512) return false;
    token[n] = 0;
    return strspn(token, "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_+=/.-") == n;
#else
    return false;
#endif
}

PHP_FUNCTION(pf_wasi_object_cache_call)
{
    char *message;
    size_t length;
    ZEND_PARSE_PARAMETERS_START(1, 1)
        Z_PARAM_STRING(message, length)
    ZEND_PARSE_PARAMETERS_END();

    bool direct = getenv("PF_WASI_THEME_CACHE") && !strcmp(getenv("PF_WASI_THEME_CACHE"), "upstash");
    const char *authority = direct ? redis_authority() : durable_authority();
    if (!active_object_cache_key || !*active_object_cache_key || !authority || length == 0 || length >= sizeof(((struct response_body *) 0)->bytes)) {
        RETURN_EMPTY_STRING();
    }
    struct response_body *upload = calloc(1, sizeof(*upload));
    struct response_body *download = calloc(1, sizeof(*download));
    if (upload && download) {
        memcpy(upload->bytes, message, length);
        upload->length = length;
        uint16_t status = fetch_bridge(authority, active_object_cache_key, direct ? "/" : "/fixture/object-cache",
                                       PF_HTTP_TYPES_METHOD_POST, upload, download, NULL);
        if (status == 200) {
            RETVAL_STRINGL((const char *) download->bytes, download->length);
        } else {
            RETVAL_EMPTY_STRING();
        }
    } else {
        RETVAL_EMPTY_STRING();
    }
    free(download);
    free(upload);
}

PHP_FUNCTION(pf_wasi_send_fixture_mail)
{
    char *message;
    size_t length;
    ZEND_PARSE_PARAMETERS_START(1, 1)
        Z_PARAM_STRING(message, length)
    ZEND_PARSE_PARAMETERS_END();

    const char *authority = durable_authority();
    if (!active_mail_key || !authority || !length || length > 1024) {
        RETURN_LONG(0);
    }
    struct response_body *upload = malloc(sizeof(*upload));
    if (!upload) {
        RETURN_LONG(0);
    }
    memcpy(upload->bytes, message, length);
    upload->length = length;
    mail_reply_status = fetch_bridge(authority, active_mail_key, "/fixture/mail", PF_HTTP_TYPES_METHOD_POST, upload, NULL, NULL);
    free(upload);
    RETURN_LONG(mail_reply_status);
}

static void send_mail_response(pf_http_types_own_response_outparam_t out, bool probe, const char key[65])
{
    struct response_body *body = calloc(1, sizeof(*body));
    const char *program = probe ? "require '/pf-site/smtp-probe.php';" : "require '/pf-site/mail.php';";
    active_mail_key = probe ? NULL : key;
    mail_reply_status = 0;
    bool complete = body && run_php(body, program, strlen(program), NULL);
    active_mail_key = NULL;
    if (complete) {
        uint16_t status = 502;
        if (probe) {
            status = 200;
        } else if (mail_reply_status == 202 || mail_reply_status == 409) {
            status = mail_reply_status;
        }
        send_response(out, status, "application/json", body->bytes, body->length);
    } else {
        uint8_t failure[] = "Mail fixture unavailable\n";
        send_response(out, 502, "text/plain", failure, sizeof(failure) - 1);
    }
    free(body);
}

enum fixture_route {
    FIXTURE_NONE, FIXTURE_POSTS, FIXTURE_CRON, FIXTURE_SCHEDULE,
    FIXTURE_MEDIA, FIXTURE_FONT, FIXTURE_PNG, FIXTURE_WOFF2
};

static void send_durable_response(pf_http_types_own_response_outparam_t out, enum fixture_route route,
                                  bool write, const char key[65], char *expected)
{
    const char *authority = durable_authority();
    struct response_body *snapshot = calloc(1, sizeof(*snapshot));
    struct response_body *result = calloc(1, sizeof(*result));
    char revision[REVISION_SIZE];
    uint16_t status = 502;
    uint8_t failure[] = "Durable fixture unavailable\n";
    uint8_t conflict[] = "WordPress snapshot has a newer revision\n";
    uint8_t empty[] = "{\"posts\":[]}";
    uint8_t saved[] = "{\"saved\":true}";
    uint8_t *bytes = failure;
    size_t length = sizeof(failure) - 1;

    bool download = route == FIXTURE_PNG || route == FIXTURE_WOFF2;
    const char *content_type = "application/json";
    const char *mutation = "$pf_durable_write = true; require '/pf-site/durable.php';";
    const char *read = "$pf_durable_write = false; require '/pf-site/durable.php';";
    if (route == FIXTURE_CRON) {
        mutation = "$pf_cron_action = 'tick'; require '/pf-site/cron.php';";
        read = "$pf_cron_action = 'status'; require '/pf-site/cron.php';";
    } else if (route == FIXTURE_SCHEDULE) {
        mutation = "$pf_cron_action = 'schedule'; require '/pf-site/cron.php';";
    } else if (route == FIXTURE_MEDIA) {
        mutation = "$pf_upload_kind = 'media'; $pf_upload_action = 'write'; require '/pf-site/uploads.php';";
        read = "$pf_upload_kind = 'media'; $pf_upload_action = 'status'; require '/pf-site/uploads.php';";
    } else if (route == FIXTURE_FONT) {
        mutation = "$pf_upload_kind = 'font'; $pf_upload_action = 'write'; require '/pf-site/uploads.php';";
        read = "$pf_upload_kind = 'font'; $pf_upload_action = 'status'; require '/pf-site/uploads.php';";
    } else if (route == FIXTURE_PNG) {
        read = "$pf_upload_kind = 'media'; $pf_upload_action = 'download'; require '/pf-site/uploads.php';";
        content_type = "image/png";
    } else if (route == FIXTURE_WOFF2) {
        read = "$pf_upload_kind = 'font'; $pf_upload_action = 'download'; require '/pf-site/uploads.php';";
        content_type = "font/woff2";
    }

    if (authority && snapshot && result) {
        uint16_t current = fetch_bridge(authority, key, "/fixture", PF_HTTP_TYPES_METHOD_GET, NULL, snapshot, revision);
        if (current == 200 || current == 204) {
            const struct response_body *loaded = current == 200 ? snapshot : NULL;
            if (write) {
                if (expected && strcmp(expected, revision) != 0) {
                    status = 412;
                } else if (run_php(result, mutation, strlen(mutation), loaded)) {
                    bool upload_route = route == FIXTURE_MEDIA || route == FIXTURE_FONT;
                    if (upload_route && result->length >= sizeof("{\"error\":") - 1
                        && memcmp(result->bytes, "{\"error\":", sizeof("{\"error\":") - 1) == 0) {
                        status = 422;
                        bytes = result->bytes;
                        length = result->length;
                    } else if (route != FIXTURE_POSTS && result->length == 4 && memcmp(result->bytes, "null", 4) == 0) {
                        status = 204;
                        length = 0;
                    } else {
                        uint16_t reply = fetch_bridge(authority, key, "/fixture", PF_HTTP_TYPES_METHOD_POST, result, NULL, revision);
                        if (reply == 201 || reply == 204) {
                            status = 200;
                            bytes = saved;
                            length = sizeof(saved) - 1;
                        } else if (reply == 412) {
                            status = 412;
                        }
                    }
                }
            } else if (current == 204 && route == FIXTURE_POSTS) {
                status = 200;
                bytes = empty;
                length = sizeof(empty) - 1;
            } else if (run_php(result, read, strlen(read), loaded)) {
                status = 200;
                bytes = result->bytes;
                length = result->length;
            } else if (download) {
                uint8_t missing[] = "Not found\n";
                send_response(out, 404, "text/plain", missing, sizeof(missing) - 1);
                free(result);
                free(snapshot);
                return;
            }
        }
    }
    if (status == 412) {
        bytes = conflict;
        length = sizeof(conflict) - 1;
    }
    send_response_with_etag(out, status, (status == 200 || status == 422) ? content_type : "text/plain",
                            bytes, length, !write && !download && status == 200 ? revision : NULL, NULL, NULL, NULL);
    free(result);
    free(snapshot);
}

static bool read_fixture_secret(const char *binding, char key[65])
{
#ifdef PF_FASTEDGE_SECRET
    proxy_string_t name = { (uint8_t *) binding, strlen(binding) };
    proxy_option_string_t secret;
    gcore_fastedge_secret_error_t error;
    if (!gcore_fastedge_secret_get(&name, &secret, &error)) {
        gcore_fastedge_secret_error_free(&error);
        return false;
    }
    if (!secret.is_some) {
        return false;
    }
    bool valid_length = secret.val.len == 64;
    if (valid_length) {
        memcpy(key, secret.val.ptr, 64);
    }
    proxy_string_free(&secret.val);
    if (!valid_length) {
        return false;
    }
#else
    const char *secret = getenv(binding);
    if (!secret || strlen(secret) != 64) {
        return false;
    }
    memcpy(key, secret, 64);
#endif
    key[64] = '\0';
    return strspn(key, "0123456789abcdef") == 64;
}

static bool read_durable_key(char key[65])
{
    return read_fixture_secret("PF_DURABLE_SECRET", key);
}

static bool authorized_fixture_header(pf_http_types_borrow_incoming_request_t request,
                                       const char *field, const char *expected)
{
    pf_http_types_own_headers_t headers = pf_http_types_method_incoming_request_headers(request);
    proxy_string_t name = { (uint8_t *) field, strlen(field) };
    pf_http_types_list_field_value_t values;
    pf_http_types_method_fields_get(pf_http_types_borrow_fields(headers), &name, &values);
    size_t length = strlen(expected);
    unsigned difference = 1;
    if (values.len == 1 && values.ptr[0].len == length) {
        difference = 0;
        for (size_t i = 0; i < length; i++) {
            difference |= (uint8_t) expected[i] ^ values.ptr[0].ptr[i];
        }
    }
    pf_http_types_list_field_value_free(&values);
    pf_http_types_fields_drop_own(headers);
    return difference == 0;
}

static bool authorized_probe(pf_http_types_borrow_incoming_request_t request)
{
    char key[65];
    return read_fixture_secret("PF_PROBE_SECRET", key)
        && authorized_fixture_header(request, "x-pagefeather-probe", key);
}

static bool authorized_cron(pf_http_types_borrow_incoming_request_t request)
{
    char key[65];
    return read_fixture_secret("PF_CRON_SECRET", key)
        && authorized_fixture_header(request, "x-pagefeather-cron", key);
}

static bool matches_route(const proxy_string_t *path, const char *route)
{
    return path && path->len == strlen(route) && memcmp(path->ptr, route, path->len) == 0;
}

enum guest_route { GUEST_NONE, GUEST_PUBLIC, GUEST_PRIVATE, GUEST_COOKIE, GUEST_VARY };

static enum guest_route guest_route(const proxy_string_t *uri, bool *query)
{
    if (!uri) {
        return GUEST_NONE;
    }
    proxy_string_t path = *uri;
    const uint8_t *question = memchr(uri->ptr, '?', uri->len);
    *query = question != NULL;
    if (question) {
        path.len = question - uri->ptr;
    }
    if (matches_route(&path, "/wordpress/cache")) return GUEST_PUBLIC;
    if (matches_route(&path, "/wordpress/cache/private")) return GUEST_PRIVATE;
    if (matches_route(&path, "/wordpress/cache/cookie")) return GUEST_COOKIE;
    if (matches_route(&path, "/wordpress/cache/vary")) return GUEST_VARY;
    return GUEST_NONE;
}

static bool skip_guest_cache(pf_http_types_borrow_incoming_request_t request)
{
    static const char *const skip[] = {
        "cookie", "authorization", "proxy-authorization", "range", "if-range",
        "if-match", "if-none-match", "if-modified-since", "if-unmodified-since",
        "cache-control", "pragma", "x-pagefeather-probe",
    };
    pf_http_types_own_fields_t headers = pf_http_types_method_incoming_request_headers(request);
    bool result = false;
    for (size_t i = 0; i < sizeof(skip) / sizeof(skip[0]) && !result; i++) {
        proxy_string_t name = { (uint8_t *) skip[i], strlen(skip[i]) };
        result = pf_http_types_method_fields_has(pf_http_types_borrow_fields(headers), &name);
    }
    pf_http_types_fields_drop_own(headers);
    return result;
}

enum cache_lookup { CACHE_UNAVAILABLE, CACHE_MISS, CACHE_HIT };

static enum cache_lookup lookup_guest(const char *slot, struct response_body *body)
{
#ifdef PF_FASTEDGE_CACHE
    proxy_string_t key = { (uint8_t *) slot, strlen(slot) };
    gcore_fastedge_cache_sync_option_payload_t stored;
    gcore_fastedge_cache_sync_error_t error;
    if (!gcore_fastedge_cache_sync_get(&key, &stored, &error)) {
        gcore_fastedge_cache_sync_error_free(&error);
        return CACHE_UNAVAILABLE;
    }
    enum cache_lookup found = CACHE_MISS;
    if (stored.is_some && stored.val.len > 0 && stored.val.len <= sizeof(body->bytes)) {
        memcpy(body->bytes, stored.val.ptr, stored.val.len);
        body->length = stored.val.len;
        found = CACHE_HIT;
    }
    gcore_fastedge_cache_sync_option_payload_free(&stored);
    return found;
#else
    return CACHE_UNAVAILABLE;
#endif
}

static bool store_guest(const char *slot, struct response_body *body)
{
#ifdef PF_FASTEDGE_CACHE
    proxy_string_t key = { (uint8_t *) slot, strlen(slot) };
    gcore_fastedge_cache_sync_payload_t data = { body->bytes, body->length };
    gcore_fastedge_cache_sync_error_t error;
    uint64_t ttl_ms = 10000;
    if (!gcore_fastedge_cache_sync_set(&key, &data, &ttl_ms, &error)) {
        gcore_fastedge_cache_sync_error_free(&error);
        return false;
    }
    return true;
#else
    return false;
#endif
}

static const char guest_public_slot[] = "pf-wasi-guest-v1/public";
#define GUEST_SLOT_SIZE 160

struct guest_source {
    const char *authority;
    char key[65];
    char revision[REVISION_SIZE];
};

static bool versioned_guest_cache(void)
{
    const char *mode = getenv("PF_WASI_GUEST_REVISIONS");
    return mode && strcmp(mode, "1") == 0;
}

static bool open_guest_source(struct guest_source *source)
{
    source->authority = durable_authority();
    return source->authority && read_durable_key(source->key);
}

static bool read_guest_revision(struct guest_source *source)
{
    return fetch_bridge(source->authority, source->key, "/fixture", PF_HTTP_TYPES_METHOD_HEAD,
                        NULL, NULL, source->revision) == 204;
}

static void guest_slot(char slot[GUEST_SLOT_SIZE], const char *base, const struct guest_source *source)
{
    if (source) {
        snprintf(slot, GUEST_SLOT_SIZE, "%s/%s/%s", base, source->authority, source->revision);
    } else {
        snprintf(slot, GUEST_SLOT_SIZE, "%s", base);
    }
}

static void send_guest_unavailable(pf_http_types_own_response_outparam_t out)
{
    uint8_t failure[] = "Guest cache fixture unavailable\n";
    send_response(out, 503, "text/plain", failure, sizeof(failure) - 1);
}

static void purge_guest_page(pf_http_types_own_response_outparam_t out)
{
#ifdef PF_FASTEDGE_CACHE
    struct guest_source source;
    bool versioned = versioned_guest_cache();
    if (versioned && (!open_guest_source(&source) || !read_guest_revision(&source))) {
        send_guest_unavailable(out);
        return;
    }
    char slot[GUEST_SLOT_SIZE];
    guest_slot(slot, guest_public_slot, versioned ? &source : NULL);
    proxy_string_t key = { (uint8_t *) slot, strlen(slot) };
    gcore_fastedge_cache_sync_error_t error;
    if (gcore_fastedge_cache_sync_delete(&key, &error)) {
        send_response(out, 204, "text/plain", NULL, 0);
        return;
    }
    gcore_fastedge_cache_sync_error_free(&error);
#endif
    send_guest_unavailable(out);
}

static void send_guest_page(pf_http_types_own_response_outparam_t out, enum guest_route route, bool skip)
{
    static const char *const slots[] = {
        [GUEST_PUBLIC] = guest_public_slot,
        [GUEST_PRIVATE] = "pf-wasi-guest-v1/private",
        [GUEST_COOKIE] = "pf-wasi-guest-v1/cookie",
        [GUEST_VARY] = "pf-wasi-guest-v1/vary",
    };
    static const char *const programs[] = {
        [GUEST_PUBLIC] = "$pf_wasi_cache_mode = 'public'; $pf_wasi_render_page = true; require '/pf-site/boot.php';",
        [GUEST_PRIVATE] = "$pf_wasi_cache_mode = 'private'; $pf_wasi_render_page = true; require '/pf-site/boot.php';",
        [GUEST_COOKIE] = "$pf_wasi_cache_mode = 'cookie'; $pf_wasi_render_page = true; require '/pf-site/boot.php';",
        [GUEST_VARY] = "$pf_wasi_cache_mode = 'vary'; $pf_wasi_render_page = true; require '/pf-site/boot.php';",
    };
    struct guest_source source;
    bool versioned = route == GUEST_PUBLIC && versioned_guest_cache();
    if (versioned && (!open_guest_source(&source) || (!skip && !read_guest_revision(&source)))) {
        send_guest_unavailable(out);
        return;
    }

    struct response_body *body = calloc(1, sizeof(*body));
    struct response_body *snapshot = NULL;
    const struct response_body *loaded = NULL;
    const char *type = "text/html; charset=utf-8";
    const char *revision = versioned ? source.revision : NULL;
    char slot[GUEST_SLOT_SIZE];
    enum cache_lookup lookup = CACHE_MISS;

    if (!body) goto unavailable;
    if (!skip) {
        guest_slot(slot, slots[route], versioned ? &source : NULL);
        lookup = lookup_guest(slot, body);
        if (lookup == CACHE_HIT) {
            send_response_with_etag(out, 200, type, body->bytes, body->length, NULL, "HIT", NULL, revision);
            free(body);
            return;
        }
    }

    if (versioned) {
        snapshot = calloc(1, sizeof(*snapshot));
        if (!snapshot) goto unavailable;
        uint16_t current = fetch_bridge(source.authority, source.key, "/fixture", PF_HTTP_TYPES_METHOD_GET,
                                        NULL, snapshot, source.revision);
        if (current != 200 && current != 204) goto unavailable;
        loaded = current == 200 ? snapshot : NULL;
        // The snapshot and its revision come from the same read. A save between
        // the probe and this read must never fill the preceding revision's slot.
        guest_slot(slot, slots[route], versioned ? &source : NULL);
    }

    struct guest_headers policy = {0};
    active_guest_headers = &policy;
    const char *program = programs[route];
    bool rendered = run_php(body, program, strlen(program), loaded);
    active_guest_headers = NULL;
    if (!rendered || policy.status < 200 || policy.status > 599) goto unavailable;

    const char *state = "BYPASS";
    if (!skip && policy.cacheable) {
        state = lookup == CACHE_MISS && store_guest(slot, body) ? "MISS" : "UNAVAILABLE";
    }
    send_response_with_etag(out, policy.status, type, body->bytes, body->length, NULL, state, policy.cookie, revision);
    free(snapshot);
    free(body);
    return;

unavailable:
    free(snapshot);
    free(body);
    send_guest_unavailable(out);
}

static void send_object_cache_proof(pf_http_types_own_response_outparam_t out,
                                    const char *key, bool dynamic, bool flush)
{
    const char *program = flush ? "$pf_wasi_flush_theme_cache = true; require '/pf-site/object-cache-proof.php';"
        : dynamic ? "define('PF_WASI_DYNAMIC_THEME', true); require '/pf-site/object-cache-proof.php';"
        : "require '/pf-site/object-cache-proof.php';";
    struct response_body *body = calloc(1, sizeof(*body));
    active_object_cache_key = key;
    bool ok = body && run_php(body, program, strlen(program), NULL);
    active_object_cache_key = NULL;
    if (ok) {
        send_response(out, 200, "application/json", body->bytes, body->length);
    } else {
        uint8_t failure[] = "WordPress object cache fixture failed\n";
        send_response(out, 502, "text/plain", failure, sizeof(failure) - 1);
    }
    free(body);
}

static const char *woo_stage_program(const proxy_string_t *uri, bool is_get, bool is_post)
{
    const char *mode = getenv("PF_WASI_WOO_STAGES");
    if (!mode || strcmp(mode, "1") != 0) {
        return NULL;
    }
    if (is_get && matches_route(uri, "/wordpress/woo/catalog")) {
        return "$pf_woo_stage = 'catalog'; require '/pf-site/woo-stages.php';";
    }
    if (is_post && matches_route(uri, "/wordpress/woo/add")) {
        return "$pf_woo_stage = 'add'; require '/pf-site/woo-stages.php';";
    }
    if (is_post && matches_route(uri, "/wordpress/woo/cart")) {
        return "$pf_woo_stage = 'cart'; require '/pf-site/woo-stages.php';";
    }
    if (is_post && matches_route(uri, "/wordpress/woo/checkout")) {
        return "$pf_woo_stage = 'checkout'; require '/pf-site/woo-stages.php';";
    }
    if (is_post && matches_route(uri, "/wordpress/woo/order")) {
        return "$pf_woo_stage = 'order'; require '/pf-site/woo-stages.php';";
    }
    return NULL;
}

static void send_woo_stage(pf_http_types_own_response_outparam_t out, const char *program,
                           const struct upload_context *input, const char *snapshot_key)
{
    struct response_body *body = calloc(1, sizeof(*body));
    // Let WooCommerce queue session cookies. The fixture returns the Store API cart token instead.
    struct guest_headers headers = {0};
    active_guest_headers = &headers;
    active_upload = input;
    active_woo_snapshot_key = snapshot_key;
    bool ok = body && run_php(body, program, strlen(program), NULL);
    active_upload = NULL;
    active_woo_snapshot_key = NULL;
    active_guest_headers = NULL;
    if (ok) {
        pf_http_types_own_fields_t fields = pf_http_types_constructor_fields();
        append_header(fields, "content-type", "application/json");
        append_uncached_headers(fields);
        char pages[16];
        snprintf(pages, sizeof(pages), "%zu", __builtin_wasm_memory_size(0));
        append_header(fields, "x-pagefeather-wasm-pages", pages);
#ifdef PF_WASI_OPCACHE
        char compilations[16];
        snprintf(compilations, sizeof(compilations), "%u", source_compiles);
        append_header(fields, "x-pagefeather-source-compiles", compilations);
#endif
        send_http_response(out, 200, fields, body->bytes, body->length);
    } else {
        uint8_t failure[] = "WooCommerce fixture stage failed\n";
        send_response(out, 502, "text/plain", failure, sizeof(failure) - 1);
    }
    free(body);
}

static bool has_path_prefix(const proxy_string_t *uri, const char *prefix)
{
    size_t length = strlen(prefix);
    return uri && uri->len >= length && memcmp(uri->ptr, prefix, length) == 0;
}

static bool site_jobs_enabled(void)
{
    const char *mode = getenv("PF_WASI_SITE_JOBS");
    return mode && strcmp(mode, "1") == 0;
}

static bool public_site_enabled(void)
{
    const char *mode = getenv("PF_WASI_PUBLIC_SITE");
    return mode && strcmp(mode, "1") == 0;
}

static bool site_login_budget_applies(const proxy_string_t *uri, bool write, const char *authorization)
{
    if (write && matches_route(uri, "/site/wp-login.php")) return true;
    if (strncmp(authorization, "Basic ", 6) != 0) return false;
    if (!has_path_prefix(uri, "/site/wp-json/")
#ifdef PF_WASI_CONFORMANCE
        && !has_path_prefix(uri, "/site/?rest_route=/")
#endif
       ) return false;
    // PHP's strict Base64 decoder still allows ASCII whitespace.
    const char *payload = authorization + 6;
    payload += strspn(payload, " \t\r\n");
    return *payload
        && payload[strspn(payload, "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/= \t\r\n")] == '\0';
}

static const char *site_method(const proxy_string_t *uri, uint8_t method)
{
    const char *mode = getenv("PF_WASI_SITE");
    if (!mode || strcmp(mode, "1") != 0 || getenv("PF_WASI_ASSETS_ONLY") || !has_path_prefix(uri, "/site/")) {
        return NULL;
    }

    if (uri->len > 2048 || memchr(uri->ptr, 0, uri->len)) return NULL;

#ifdef PF_WASI_CONFORMANCE
    if (method == PF_HTTP_TYPES_METHOD_GET
        && (has_path_prefix(uri, "/site/wp-admin/themes.php?action=activate&")
            || matches_route(uri, "/site/wp-admin/themes.php?activated=true")
            || matches_route(uri, "/site/wp-admin/options-permalink.php?settings-updated=true"))) return "GET";
    if (method == PF_HTTP_TYPES_METHOD_GET
        && (matches_route(uri, "/site/wp-admin/edit.php")
            || has_path_prefix(uri, "/site/wp-admin/edit.php?")
            || matches_route(uri, "/site/wp-admin/upload.php")
            || matches_route(uri, "/site/wp-admin/profile.php")
            || matches_route(uri, "/site/wp-admin/options-general.php")
            || matches_route(uri, "/site/wp-admin/options-general.php?settings-updated=true")
            || matches_route(uri, "/site/wp-admin/post-new.php")
            || has_path_prefix(uri, "/site/wp-admin/post-new.php?")
            || has_path_prefix(uri, "/site/wp-admin/post.php?"))) return "GET";
    if (method == PF_HTTP_TYPES_METHOD_POST && matches_route(uri, "/site/wp-admin/options.php")) return "POST";
    if (method == PF_HTTP_TYPES_METHOD_DELETE
        && has_path_prefix(uri, "/site/?rest_route=/wp/v2/users/1/application-passwords/")) return "DELETE";
    if (matches_route(uri, "/site/wp-admin/admin-ajax.php")
        || has_path_prefix(uri, "/site/wp-admin/admin-ajax.php?")
        || matches_route(uri, "/site/wp-admin/options-permalink.php")
        || matches_route(uri, "/site/wp-admin/themes.php")
        || has_path_prefix(uri, "/site/?rest_route=/") || has_path_prefix(uri, "/site/wp-json/")) {
        if (method == PF_HTTP_TYPES_METHOD_GET) return "GET";
        if (method == PF_HTTP_TYPES_METHOD_POST) return "POST";
    }
#endif
    if (method == PF_HTTP_TYPES_METHOD_GET
        && (matches_route(uri, "/site/") || has_path_prefix(uri, "/site/?"))) return "GET";
    if (method == PF_HTTP_TYPES_METHOD_POST
        && (matches_route(uri, "/site/setup") || matches_route(uri, "/site/wp-cron.php")
            || (site_jobs_enabled() && matches_route(uri, "/site/fixture-job")))) return "POST";
    if (matches_route(uri, "/site/wp-login.php")) {
        if (method == PF_HTTP_TYPES_METHOD_GET) return "GET";
        if (method == PF_HTTP_TYPES_METHOD_POST) return "POST";
    }
    if (method == PF_HTTP_TYPES_METHOD_GET
        && (matches_route(uri, "/site/wp-admin/") || matches_route(uri, "/site/wp-admin/index.php"))) return "GET";
    if (has_path_prefix(uri, "/site/wp-content/uploads/") && method == PF_HTTP_TYPES_METHOD_GET) return "GET";
    if (!has_path_prefix(uri, "/site/wp-json/wp/v2/posts")
        && !has_path_prefix(uri, "/site/wp-json/wp/v2/media")
        && !has_path_prefix(uri, "/site/wp-json/wp/v2/font-families")) {
        return NULL;
    }
    if (method == PF_HTTP_TYPES_METHOD_GET) return "GET";
    if (method == PF_HTTP_TYPES_METHOD_POST) return "POST";
    return NULL;
}

static bool site_asset_path(const proxy_string_t *uri, char path[2048], const char **type)
{
    if (!has_path_prefix(uri, "/site/wp-includes/") && !has_path_prefix(uri, "/site/wp-admin/")
        && !has_path_prefix(uri, "/site/wp-content/themes/") && !has_path_prefix(uri, "/site/wp-content/plugins/")) {
        return false;
    }
    const char *directory = "/pf-site/wordpress";
    const size_t prefix = sizeof("/site") - 1;
    const uint8_t *query = memchr(uri->ptr, '?', uri->len);
    size_t length = (query ? (size_t) (query - uri->ptr) : uri->len) - prefix;
    size_t base = strlen(directory);
    if (length >= 2048 - base) return false;
    memcpy(path, directory, base);
    memcpy(path + base, uri->ptr + prefix, length);
    path[base + length] = '\0';
    if (strspn(path + base, "/abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_.-") != length
        || strstr(path + base, "/.") || strstr(path + base, "//")) {
        return false;
    }

    static const struct { const char *ext; const char *mime; } formats[] = {
        {".css", "text/css; charset=utf-8"}, {".js", "text/javascript; charset=utf-8"},
        {".svg", "image/svg+xml"}, {".png", "image/png"}, {".jpg", "image/jpeg"},
        {".gif", "image/gif"}, {".webp", "image/webp"},
        {".woff", "font/woff"}, {".woff2", "font/woff2"},
    };
    const char *extension = strrchr(path + base, '.');
    for (size_t i = 0; extension && i < sizeof(formats) / sizeof(formats[0]); i++) {
        if (strcmp(extension, formats[i].ext) == 0) {
            *type = formats[i].mime;
            return true;
        }
    }
    return false;
}

static const char *site_asset_authority(void)
{
    const char *origin = getenv("PF_WASI_ASSET_ORIGIN");
    const char prefix[] = "https://pagefeather-wasi-";
    if (!origin || strncmp(origin, prefix, sizeof(prefix) - 1) != 0) return NULL;

    const char *suffix = origin + sizeof(prefix) - 1;
    if (strspn(suffix, "0123456789abcdef") != 12) return NULL;
    suffix += 12;
    if (*suffix == '-') {
        ++suffix;
        size_t digits = strspn(suffix, "0123456789");
        if (!digits || digits > 12) return NULL;
        suffix += digits;
    }
    if (strcmp(suffix, ".fastedge.app") != 0) return NULL;
    return origin + sizeof("https://") - 1;
}

static void send_site_asset(pf_http_types_borrow_incoming_request_t request, const char *path, const char *type,
                            pf_http_types_own_response_outparam_t out)
{
    char key[65];
    bool signed_request = false;
    if (read_durable_key(key)) {
        if (getenv("PF_WASI_ASSETS_ONLY")) {
            char bearer[sizeof("Bearer ") + 64];
            snprintf(bearer, sizeof(bearer), "Bearer %s", key);
            signed_request = authorized_fixture_header(request, "authorization", bearer);
        } else {
            signed_request = public_site_enabled() || authorized_probe(request);
        }
    }
    if (!signed_request) {
        uint8_t message[] = "Asset unavailable\n";
        send_response(out, 404, "text/plain", message, sizeof(message) - 1);
        return;
    }
    if (getenv("PF_WASI_ASSET_ORIGIN")) {
        const char *authority = site_asset_authority();
        struct response_body *proxy_body = calloc(1, sizeof(*proxy_body));
#ifdef PF_WASI_CONFORMANCE
        if (proxy_body) {
            proxy_body->asset_limit = 8 * 1024 * 1024 + 1;
            proxy_body->asset_bytes = malloc(proxy_body->asset_limit);
            if (!proxy_body->asset_bytes) proxy_body->asset_limit = 0;
        }
#endif
        char route[2048];
        int written = snprintf(route, sizeof(route), "/site%s", path + sizeof("/pf-site/wordpress") - 1);
        uint16_t status = authority && proxy_body && written > 0 && (size_t) written < sizeof(route)
            ? fetch_bridge(authority, key, route, PF_HTTP_TYPES_METHOD_GET, NULL, proxy_body, NULL) : 0;
        if (status == 200) {
            uint8_t *data = proxy_body->asset_bytes ? proxy_body->asset_bytes : proxy_body->bytes;
            pf_http_types_own_fields_t fields = pf_http_types_constructor_fields();
            append_header(fields, "content-type", type);
            append_uncached_headers(fields);
            append_header(fields, "x-content-type-options", "nosniff");
#ifdef PF_WASI_CONFORMANCE
            if (proxy_body->length >= 2 && data[0] == 0x1f && data[1] == 0x8b) {
                append_header(fields, "content-encoding", "gzip");
            }
#endif
            send_http_response(out, 200, fields, data, proxy_body->length);
        } else {
            uint8_t message[] = "Asset origin unavailable\n";
            send_response(out, status == 404 ? 404 : 502, "text/plain", message, sizeof(message) - 1);
        }
        if (proxy_body) free(proxy_body->asset_bytes);
        free(proxy_body);
        return;
    }

    FILE *file = fopen(path, "rb");
    long length = file && fseek(file, 0, SEEK_END) == 0 ? ftell(file) : -1;
#ifdef PF_WASI_CONFORMANCE
    const long asset_max = 8 * 1024 * 1024;
#else
    const long asset_max = 2 * 1024 * 1024;
#endif
    if (length < 0 || length > asset_max || fseek(file, 0, SEEK_SET) != 0) {
        if (file) fclose(file);
        uint8_t message[] = "Asset unavailable\n";
        send_response(out, 404, "text/plain", message, sizeof(message) - 1);
        return;
    }
    size_t size = (size_t) length;
    uint8_t *body = malloc(size ? size : 1);
    bool read = body && fread(body, 1, size, file) == size;
    fclose(file);
    if (read) {
        pf_http_types_own_fields_t fields = pf_http_types_constructor_fields();
        append_header(fields, "content-type", type);
        append_header(fields, "cache-control", "private, no-store");
        append_header(fields, "x-content-type-options", "nosniff");
        send_http_response(out, 200, fields, body, size);
    } else {
        uint8_t message[] = "Asset read failed\n";
        send_response(out, 502, "text/plain", message, sizeof(message) - 1);
    }
    free(body);
}

static bool read_site_header(pf_http_types_borrow_incoming_request_t request, const char *field,
                             char *output, size_t capacity)
{
    pf_http_types_own_fields_t headers = pf_http_types_method_incoming_request_headers(request);
    proxy_string_t name = { (uint8_t *) field, strlen(field) };
    pf_http_types_list_field_value_t values;
    pf_http_types_method_fields_get(pf_http_types_borrow_fields(headers), &name, &values);
    bool valid = values.len == 0 || (values.len == 1 && values.ptr[0].len < capacity
        && !memchr(values.ptr[0].ptr, 0, values.ptr[0].len));
    if (valid && values.len == 1) {
        memcpy(output, values.ptr[0].ptr, values.ptr[0].len);
        output[values.ptr[0].len] = '\0';
    }
    pf_http_types_list_field_value_free(&values);
    pf_http_types_fields_drop_own(headers);
    return valid;
}

static bool public_site_cache_enabled(void)
{
#ifdef PF_FASTEDGE_CACHE
    const char *mode = getenv("PF_WASI_SITE_CACHE");
    return public_site_enabled() && mode && strcmp(mode, "1") == 0;
#else
    return false;
#endif
}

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

static void send_site_request(pf_http_types_borrow_incoming_request_t request, const proxy_string_t *uri,
                              const char *method, pf_http_types_own_response_outparam_t out)
{
    char key[65];
    const char *authority = durable_authority();
    bool cron = matches_route(uri, "/site/wp-cron.php");
    bool scheduled = cron || matches_route(uri, "/site/fixture-job");
    bool need_probe = matches_route(uri, "/site/setup") || !public_site_enabled();
    bool allowed = scheduled ? authorized_cron(request) : !need_probe || authorized_probe(request);
    if (!read_durable_key(key) || !allowed) {
        uint8_t missing[] = "Not found\n";
        send_response(out, 404, "text/plain", missing, sizeof(missing) - 1);
        return;
    }

    struct upload_context input = {0};
    struct site_request site = { .uri = uri, .method = method, .key = key };
    uint16_t status = 502;
    uint8_t failed[] = "WordPress site unavailable\n";
    const char *type = "text/plain";
    uint8_t *bytes = failed;
    size_t length = sizeof(failed) - 1;
    bool write = strcmp(method, "GET") != 0;
#ifdef PF_WASI_CONFORMANCE
    // Opening the editor creates an auto-draft used by later REST requests.
    if (matches_route(uri, "/site/wp-admin/post-new.php")
        || has_path_prefix(uri, "/site/wp-admin/post-new.php?")
        || has_path_prefix(uri, "/site/wp-admin/themes.php?action=activate&")) write = true;
#endif
    struct response_body *snapshot = calloc(1, sizeof(*snapshot));
    struct response_body *body = calloc(1, sizeof(*body));
    struct response_body *changed = write ? calloc(1, sizeof(*changed)) : NULL;
    char revision[REVISION_SIZE];
    site.snapshot = changed;
    bool cache_mode = public_site_cache_enabled();
    bool use_cache = cache_mode && !write && matches_route(uri, "/site/") && !skip_guest_cache(request);
    const char *cache_state = cache_mode ? "BYPASS" : NULL;
    struct guest_headers cache_policy = {0};
    char slot[320];

    if (!read_site_header(request, "authorization", site.authorization, sizeof(site.authorization))
#ifdef PF_WASI_CONFORMANCE
        || !read_site_header(request, "x-wp-nonce", site.nonce, sizeof(site.nonce))
#endif
        || !read_site_header(request, "cookie", site.cookie_header, sizeof(site.cookie_header))
        || !read_site_header(request, "content-type", site.request_type, sizeof(site.request_type))
        || !read_site_header(request, "content-disposition", site.disposition, sizeof(site.disposition))
        || !read_upload(request, &input, strcmp(method, "POST") == 0, 64 * 1024 + 1)) {
        status = 400;
        goto finish;
    }
    if (!authority || !snapshot || !body || (write && !changed)) goto finish;

#ifdef PF_WASI_CONFORMANCE
    // Consume the same login quota and read the matching revision in one database statement.
    bool limited_login = site_login_budget_applies(uri, write, site.authorization);
    uint16_t current = limited_login
        ? fetch_bridge(authority, key, "/fixture/login-snapshot", PF_HTTP_TYPES_METHOD_POST, NULL, snapshot, revision)
        : fetch_bridge(authority, key, "/fixture", PF_HTTP_TYPES_METHOD_GET, NULL, snapshot, revision);
    if (limited_login && current == 429) {
        uint8_t limited[] = "Authentication rate limit reached\n";
        send_response(out, 429, "text/plain", limited, sizeof(limited) - 1);
        goto release;
    }
#else
    if (site_login_budget_applies(uri, write, site.authorization)) {
        uint16_t budget = fetch_bridge(authority, key, "/fixture/login-budget", PF_HTTP_TYPES_METHOD_POST,
                                        body, NULL, NULL);
        if (budget != 204) {
            if (budget == 429) {
                uint8_t limited[] = "Authentication rate limit reached\n";
                send_response(out, 429, "text/plain", limited, sizeof(limited) - 1);
                goto release;
            }
            goto finish;
        }
    }
    uint16_t current = fetch_bridge(authority, key, "/fixture", PF_HTTP_TYPES_METHOD_GET, NULL, snapshot, revision);
#endif
    if (current != 200 && current != 204) goto finish;
    if (use_cache && site_home_cache_slot(slot, input.origin, authority, revision)) {
        enum cache_lookup lookup = lookup_guest(slot, body);
        if (lookup == CACHE_HIT) {
            send_response_with_etag(out, 200, "text/html; charset=utf-8", body->bytes, body->length,
                                    NULL, "HIT", NULL, NULL);
            goto release;
        }
        site.cache_candidate = lookup == CACHE_MISS;
    }

    active_site_request = &site;
    active_guest_headers = site.cache_candidate ? &cache_policy : NULL;
    active_upload = &input;
    const char program[] = "require '/pf-site/site.php';";
    bool rendered = run_php(body, program, sizeof(program) - 1, current == 200 ? snapshot : NULL);
    active_upload = NULL;
    active_guest_headers = NULL;
    active_site_request = NULL;
    if (!rendered || site.header_overflow || site.status < 200 || site.status > 599) goto finish;

#ifdef PF_WASI_CONFORMANCE
    // A dashboard lookup uses POST even when it changes no rows. Advancing
    // the revision would invalidate a concurrent editor auto-draft commit.
    if (write && current == 200 && matches_route(uri, "/site/wp-admin/admin-ajax.php")
        && changed->length && snapshot->length == changed->length
        && memcmp(snapshot->bytes, changed->bytes, snapshot->length) == 0) {
        write = false;
    }
#endif
    bool commit_redirect = site.status == 302 && matches_route(uri, "/site/wp-login.php");
#ifdef PF_WASI_CONFORMANCE
    // Only a successful core settings redirect supplies a new snapshot.
    if (write && site.status == 302 && changed->length && site.location[0]
        && (matches_route(uri, "/site/wp-admin/options.php")
            || matches_route(uri, "/site/wp-admin/options-permalink.php")
            || has_path_prefix(uri, "/site/wp-admin/themes.php?action=activate&"))) commit_redirect = true;
#endif
    if (write && (site.status < 300 || commit_redirect) && !(cron && site.status == 204)) {
        if (!changed->length) goto finish;
        char route[sizeof("/fixture/commit/") + 64] = "/fixture";
        if (site.asset) {
            snprintf(route, sizeof(route), "/fixture/commit/%s", site.asset_digest);
        }
        uint16_t saved = fetch_bridge_payload(authority, key, route, PF_HTTP_TYPES_METHOD_POST, changed,
                                             NULL, revision, site.asset, site.asset_length, 700000000ULL);
        if (saved == 412) {
            status = 409;
            goto finish;
        }
        if (saved != 201 && saved != 204) goto finish;
    }
    status = site.status;
    type = site.content_type[0] ? site.content_type : "text/html; charset=utf-8";
    bytes = body->bytes;
    length = body->length;
    if (site.cache_candidate && cache_policy.cacheable && status == 200 && store_guest(slot, body)) {
        cache_state = "MISS";
    }

finish:
    if (body && bytes == body->bytes) {
        pf_http_types_own_fields_t fields = pf_http_types_constructor_fields();
        append_header(fields, "content-type", type);
        append_header(fields, "x-content-type-options", "nosniff");
        append_uncached_headers(fields);
        if (cache_state) append_header(fields, "x-pagefeather-guest-cache", cache_state);
        if (site.location[0]) append_header(fields, "location", site.location);
        for (size_t i = 0; i < site.cookie_count; i++) {
            append_header(fields, "set-cookie", site.cookies[i]);
        }
        send_http_response(out, status, fields, bytes, length);
    } else {
        send_response(out, status, type, bytes, length);
    }
release:
    for (size_t i = 0; i < site.cookie_count; i++) free(site.cookies[i]);
    free(site.asset);
    free(input.input);
    free(changed);
    free(body);
    free(snapshot);
}

static void send_mysql_transaction(pf_http_types_borrow_incoming_request_t request,
                                  pf_http_types_own_response_outparam_t out)
{
    char key[65];
    const char *authority = mysql_authority();
    if (!authority || !read_durable_key(key) || !authorized_probe(request)) {
        uint8_t missing[] = "Not found\n";
        send_response(out, 404, "text/plain", missing, sizeof(missing) - 1);
        return;
    }
    struct upload_context input = {0};
    if (!read_upload(request, &input, true, 64 * 1024 + 1) || input.input->length > 64 * 1024) {
        uint8_t invalid[] = "{\"ok\":false,\"outcome\":\"invalid\"}";
        send_response(out, 400, "application/json", invalid, sizeof(invalid) - 1);
        free(input.input);
        return;
    }
    struct response_body *reply = calloc(1, sizeof(*reply));
    uint16_t status = reply ? fetch_bridge(authority, key, "/fixture/mysql/transaction",
                                           PF_HTTP_TYPES_METHOD_POST, input.input, reply, NULL) : 0;
    if (status == 200 && reply->length) {
        send_response(out, status, "application/json", reply->bytes, reply->length);
    } else {
        const char *outcome = status == 400 ? "invalid" : status == 409 ? "conflict"
            : status == 424 ? "aborted" : "unknown";
        uint8_t payload[64];
        int length = snprintf((char *) payload, sizeof(payload), "{\"ok\":false,\"outcome\":\"%s\"}", outcome);
        send_response(out, status == 400 || status == 409 ? status : 502,
                      "application/json", payload, (size_t) length);
    }
    free(reply);
    free(input.input);
}

static void send_mysql_probe(pf_http_types_borrow_incoming_request_t request, bool render,
                            pf_http_types_own_response_outparam_t out)
{
    char key[65];
    struct upload_context input = {0};
    if (!read_durable_key(key) || !authorized_probe(request)
        || !read_upload(request, &input, false, 0)) {
        uint8_t missing[] = "Not found\n";
        send_response(out, 404, "text/plain", missing, sizeof(missing) - 1);
        return;
    }
    struct response_body *body = calloc(1, sizeof(*body));
    active_mysql_key = key;
    active_mysql_render = render;
    active_mysql_status = 200;
    active_upload = &input;
    const char program[] = "require '/pf-site/mysql-site.php';";
    bool ok = body && run_php(body, program, sizeof(program) - 1, NULL);
    active_upload = NULL;
    active_mysql_key = NULL;
    if (ok) {
        uint16_t status = active_mysql_status >= 200 && active_mysql_status < 600 ? active_mysql_status : 200;
        send_response(out, status, render ? "text/html; charset=utf-8" : "application/json", body->bytes, body->length);
    } else {
        uint8_t unavailable[] = "WordPress MySQL probe unavailable\n";
        send_response(out, 502, "text/plain", unavailable, sizeof(unavailable) - 1);
    }
    free(body);
}

void exports_wasi_http_incoming_handler_handle(pf_http_types_own_incoming_request_t request,
                                               pf_http_types_own_response_outparam_t out)
{
    pf_http_types_borrow_incoming_request_t request_ref = pf_http_types_borrow_incoming_request(request);
    pf_http_types_method_t method;
    proxy_string_t path;
    pf_http_types_method_incoming_request_method(request_ref, &method);
    bool have_path = pf_http_types_method_incoming_request_path_with_query(request_ref, &path);
    const proxy_string_t *uri = have_path ? &path : NULL;
    const char *mysql_mode = getenv("PF_WASI_MYSQL");
    bool mysql_site = matches_route(uri, "/wordpress/mysql/site");
    const char *transaction_mode = getenv("PF_MYSQL_TRANSACTION_FIXTURE");
    bool mysql_transaction = transaction_mode && strcmp(transaction_mode, "1") == 0
        && method.tag == PF_HTTP_TYPES_METHOD_POST && matches_route(uri, "/wordpress/mysql/transaction");
    bool mysql_read = method.tag == PF_HTTP_TYPES_METHOD_GET && (mysql_site || matches_route(uri, "/wordpress/mysql"));
    if (mysql_mode && strcmp(mysql_mode, "1") == 0 && (mysql_read || mysql_transaction)) {
        if (mysql_transaction) {
            send_mysql_transaction(request_ref, out);
        } else {
            send_mysql_probe(request_ref, mysql_site, out);
        }
        pf_http_types_method_free(&method);
        proxy_string_free(&path);
        pf_http_types_incoming_request_drop_own(request);
        return;
    }
    const char *site_mode = getenv("PF_WASI_SITE");
    char asset_path[2048];
    const char *asset_type;
    if (site_mode && strcmp(site_mode, "1") == 0 && method.tag == PF_HTTP_TYPES_METHOD_GET
        && site_asset_path(uri, asset_path, &asset_type)) {
        send_site_asset(request_ref, asset_path, asset_type, out);
        pf_http_types_method_free(&method);
        proxy_string_free(&path);
        pf_http_types_incoming_request_drop_own(request);
        return;
    }
    const char *site = site_method(uri, method.tag);
    if (site) {
        send_site_request(request_ref, uri, site, out);
        pf_http_types_method_free(&method);
        proxy_string_free(&path);
        pf_http_types_incoming_request_drop_own(request);
        return;
    }
    bool is_get = method.tag == PF_HTTP_TYPES_METHOD_GET;
    bool is_post = method.tag == PF_HTTP_TYPES_METHOD_POST;
    bool is_root = matches_route(uri, "/");
    const char *woo_stage = woo_stage_program(uri, is_get, is_post);
    bool query = false;
    enum guest_route guest = is_get ? guest_route(uri, &query) : GUEST_NONE;
    bool bypass_guest = query || (guest != GUEST_NONE && skip_guest_cache(request_ref));
    bool is_wordpress = matches_route(uri, "/wordpress");
    bool is_proof = matches_route(uri, "/wordpress/proof");
    bool is_outbound = matches_route(uri, "/wordpress/outbound");
    bool is_guest_purge = is_post && matches_route(uri, "/wordpress/cache/purge");
    bool is_object_cache = is_get && matches_route(uri, "/wordpress/object-cache");
    bool is_object_dynamic = is_get && matches_route(uri, "/wordpress/object-cache/dynamic");
    bool is_object_flush = is_post && matches_route(uri, "/wordpress/object-cache/flush");
    const char *object_cache = getenv("PF_WASI_THEME_CACHE");
    bool direct_redis = object_cache && !strcmp(object_cache, "upstash");
    bool is_object_probe = (is_object_cache || is_object_dynamic || is_object_flush)
        && object_cache && (direct_redis || strcmp(object_cache, "1") == 0);
    bool is_mail = is_post && matches_route(uri, "/wordpress/mail");
    bool is_smtp_probe = is_get && matches_route(uri, "/wordpress/mail/probe");
    enum fixture_route route = FIXTURE_NONE;
    if (matches_route(uri, "/wordpress/durable")) {
        route = FIXTURE_POSTS;
    } else if (matches_route(uri, "/wordpress/cron")) {
        route = FIXTURE_CRON;
    } else if (is_post && matches_route(uri, "/wordpress/cron/schedule")) {
        route = FIXTURE_SCHEDULE;
    } else if (matches_route(uri, "/wordpress/uploads/media")) {
        route = FIXTURE_MEDIA;
    } else if (matches_route(uri, "/wordpress/uploads/font")) {
        route = FIXTURE_FONT;
    } else if (is_get && matches_route(uri, "/wordpress/uploads/content/fixture.png")) {
        route = FIXTURE_PNG;
    } else if (is_get && matches_route(uri, "/wordpress/uploads/content/fonts/fixture.woff2")) {
        route = FIXTURE_WOFF2;
    }
    bool is_asset = route == FIXTURE_PNG || route == FIXTURE_WOFF2;
    bool is_upload = route == FIXTURE_MEDIA || route == FIXTURE_FONT || is_asset;
    char durable_key[65];
    bool permitted = is_asset || (route == FIXTURE_CRON
        ? authorized_cron(request_ref) : authorized_probe(request_ref));
    bool needs_bridge = route != FIXTURE_NONE || is_object_probe || is_mail || is_smtp_probe;
    bool authorized = (needs_bridge || woo_stage || is_guest_purge || is_proof || is_outbound)
        && (is_get || is_post) && permitted && (!needs_bridge || (is_object_probe && direct_redis) || read_durable_key(durable_key));
    bool durable_access = authorized && route != FIXTURE_NONE;
    char revision[REVISION_SIZE];
    bool needs_precondition = durable_access && is_post && route != FIXTURE_CRON;
    bool has_precondition = !needs_precondition
        || read_revision_header(pf_http_types_method_incoming_request_headers(request_ref), "if-match", revision);
    struct upload_context upload = {0};
    bool needs_upload = (is_upload && durable_access && has_precondition)
        || (woo_stage && authorized && is_post);
    const char *woo_state = woo_stage && authorized ? getenv("PF_WASI_WOO_BINARY_STATE") : NULL;
    bool signing = woo_state && strcmp(woo_state, "1") == 0;
    char snapshot_key[65];
    bool signing_ready = !signing || read_fixture_secret("PF_WASI_WOO_SNAPSHOT_SECRET", snapshot_key);
    size_t upload_limit = signing ? 192 * 1024 : 64 * 1024;
    bool upload_ready = !needs_upload || (signing_ready && read_upload(request_ref, &upload, is_post, upload_limit));
    pf_http_types_method_free(&method);
    if (have_path) {
        proxy_string_free(&path);
    }
    pf_http_types_incoming_request_drop_own(request);

    if (guest != GUEST_NONE) {
        send_guest_page(out, guest, bypass_guest);
        return;
    }

    if (authorized && woo_stage) {
        if (!signing_ready) {
            uint8_t failure[] = "WooCommerce fixture signing unavailable\n";
            send_response(out, 503, "text/plain", failure, sizeof(failure) - 1);
        } else if (upload_ready) {
            send_woo_stage(out, woo_stage, is_post ? &upload : NULL, signing ? snapshot_key : NULL);
        } else {
            uint8_t invalid[] = "Invalid or oversized WooCommerce input\n";
            send_response(out, 400, "text/plain", invalid, sizeof(invalid) - 1);
        }
        free(upload.input);
        return;
    }

    if (authorized && is_object_probe) {
        char token[513] = {0};
        if (direct_redis && !redis_token(token)) token[0] = 0;
        send_object_cache_proof(out, direct_redis ? token : durable_key, is_object_dynamic, is_object_flush);
        return;
    }

    if (authorized && is_guest_purge) {
        purge_guest_page(out);
        return;
    }

    if (authorized && (is_mail || is_smtp_probe)) {
        send_mail_response(out, is_smtp_probe, durable_key);
        return;
    }

    uint8_t unavailable[] = "Not found\n";
    if (!durable_access && (!is_get || (!is_root && !is_wordpress && !(authorized && (is_proof || is_outbound))))) {
        send_response(out, 404, "text/plain", unavailable, sizeof(unavailable) - 1);
        return;
    }

    if (durable_access) {
        if (!has_precondition) {
            uint8_t required[] = "A strong If-Match revision is required\n";
            send_response(out, 428, "text/plain", required, sizeof(required) - 1);
        } else if (!upload_ready) {
            uint8_t invalid[] = "Invalid or oversized fixture upload\n";
            send_response(out, 400, "text/plain", invalid, sizeof(invalid) - 1);
        } else {
            active_upload = is_upload ? &upload : NULL;
            send_durable_response(out, route, is_post, durable_key, needs_precondition ? revision : NULL);
            active_upload = NULL;
        }
        free(upload.input);
        return;
    }

    if (!is_root && access("/pf-site/boot.php", R_OK) != 0) {
        uint8_t no_mount[] = "WordPress fixture volume unavailable\n";
        send_response(out, 503, "text/plain", no_mount, sizeof(no_mount) - 1);
        return;
    }

    struct response_body *body = calloc(1, sizeof(*body));
    const char wordpress_page[] = "$pf_wasi_render_page = true; require '/pf-site/boot.php';";
    const char wordpress_proof[] = "$pf_wasi_render_page = false; require '/pf-site/boot.php';";
    const char outbound[] = "require '/pf-site/outbound.php';";
    const char *program = php_probe;
    if (is_wordpress) {
        program = wordpress_page;
    } else if (is_proof) {
        program = wordpress_proof;
    } else if (is_outbound) {
        program = outbound;
    }
    if (!body || !run_php(body, program, strlen(program), NULL)) {
        free(body);
        uint8_t failure[] = "PHP execution failed\n";
        send_response(out, 500, "text/plain", failure, sizeof(failure) - 1);
        return;
    }

    send_response(out, 200, is_wordpress ? "text/html; charset=utf-8" : "application/json",
                  body->bytes, body->length);
    free(body);
}
