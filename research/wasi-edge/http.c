#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <unistd.h>
#include <string.h>

#include <sapi/embed/php_embed.h>

#include "proxy.h"
#include "php-probe.h"

#define REVISION_SIZE 12

struct response_body {
    uint8_t bytes[256 * 1024];
    size_t length;
    bool overflow;
};

/* The embed writer is called synchronously on this guest instance. */
static struct response_body *active_body;

struct upload_context {
    char origin[256];
    struct response_body *input;
};

static const struct upload_context *active_upload;

static const char *active_mail_key;
static uint16_t mail_reply_status;

PHP_FUNCTION(pf_wasi_send_fixture_mail);
ZEND_BEGIN_ARG_INFO_EX(mail_args, 0, 0, 1)
    ZEND_ARG_TYPE_INFO(0, message, IS_STRING, 0)
ZEND_END_ARG_INFO()
static const zend_function_entry mail_functions[] = {
    PHP_FE(pf_wasi_send_fixture_mail, mail_args)
    PHP_FE_END
};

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

static bool run_php(struct response_body *body, const char *program, size_t length,
                    const struct response_body *snapshot)
{
    char name[] = "pagefeather-wasi";
    char *argv[] = { name, NULL };
    php_embed_module.ub_write = append_php_output;
    active_body = body;
    if (php_embed_init(1, argv) == FAILURE) {
        active_body = NULL;
        return false;
    }

    volatile bool success = false;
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
        if (!active_mail_key || zend_register_functions(NULL, mail_functions, EG(function_table), MODULE_TEMPORARY) == SUCCESS) {
            success = zend_eval_stringl(program, length, NULL, "Pagefeather WASI") == SUCCESS
                && EG(exception) == NULL;
        }
    } zend_catch {
        success = false;
    } zend_end_try();
    php_embed_shutdown();
    active_body = NULL;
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

static bool write_http_body(pf_http_types_own_outgoing_body_t body, uint8_t *bytes, size_t length)
{
    pf_http_types_own_output_stream_t stream;
    if (!pf_http_types_method_outgoing_body_write(pf_http_types_borrow_outgoing_body(body), &stream)) {
        pf_http_types_outgoing_body_drop_own(body);
        return false;
    }
    bool written = true;
    pf_io_streams_borrow_output_stream_t output = pf_io_streams_borrow_output_stream(stream);
    // WASI limits each blocking write to 4096 bytes.
    for (size_t offset = 0; offset < length;) {
        size_t remaining = length - offset;
        size_t count = remaining > 4096 ? 4096 : remaining;
        proxy_list_u8_t data = { bytes + offset, count };
        pf_io_streams_stream_error_t error;
        if (!pf_io_streams_method_output_stream_blocking_write_and_flush(output, &data, &error)) {
            pf_io_streams_stream_error_free(&error);
            written = false;
            break;
        }
        offset += count;
    }
    pf_io_streams_output_stream_drop_own(stream);
    pf_http_types_error_code_t error;
    bool finished = pf_http_types_static_outgoing_body_finish(body, NULL, &error);
    if (!finished) {
        pf_http_types_error_code_free(&error);
    }
    return written && finished;
}

static void send_response_with_etag(pf_http_types_own_response_outparam_t out, uint16_t status,
                                    const char *content_type, uint8_t *bytes, size_t length,
                                    const char *etag)
{
    pf_http_types_own_fields_t headers = pf_http_types_constructor_fields();
    append_header(headers, "content-type", content_type);
    append_header(headers, "cache-control", "private, no-store");
    if (etag) {
        append_header(headers, "etag", etag);
    }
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

static void send_response(pf_http_types_own_response_outparam_t out, uint16_t status,
                          const char *content_type, uint8_t *bytes, size_t length)
{
    send_response_with_etag(out, status, content_type, bytes, length, NULL);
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
    if (length == 0 || strcmp(subdomain + length, ".workers.dev") != 0) {
        return NULL;
    }
    return origin + sizeof("https://") - 1;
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
            memcpy(output->bytes + output->length, chunk.ptr, chunk.len);
            output->length += chunk.len;
        }
        proxy_list_u8_free(&chunk);
    }
    pf_io_streams_input_stream_drop_own(stream);
    pf_http_types_future_trailers_drop_own(pf_http_types_static_incoming_body_finish(body));
    return complete;
}

static bool read_durable_body(pf_http_types_borrow_incoming_response_t response, struct response_body *output)
{
    pf_http_types_own_incoming_body_t body;
    return pf_http_types_method_incoming_response_consume(response, &body)
        && read_http_body(body, output, sizeof(output->bytes));
}

static bool read_upload(pf_http_types_borrow_incoming_request_t request, struct upload_context *upload, bool write)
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
        && read_http_body(body, upload->input, 64 * 1024) && upload->input->length > 0;
}

static uint16_t fetch_bridge(const char *authority, const char key[65], const char *route,
                             struct response_body *upload, struct response_body *download,
                             char *revision)
{
    char authorization[sizeof("Bearer ") + 64];
    memcpy(authorization, "Bearer ", sizeof("Bearer ") - 1);
    memcpy(authorization + sizeof("Bearer ") - 1, key, 65);

    pf_http_types_own_fields_t headers = pf_http_types_constructor_fields();
    append_header(headers, "authorization", authorization);
    append_header(headers, "user-agent", "Pagefeather-WASI-fixture/1.0");
    if (upload) {
        append_header(headers, "content-type", "application/json");
        if (revision) {
            append_header(headers, "if-match", revision);
        }
    }
    pf_http_types_own_outgoing_request_t request = pf_http_types_constructor_outgoing_request(headers);
    pf_http_types_borrow_outgoing_request_t ref = pf_http_types_borrow_outgoing_request(request);
    pf_http_types_method_t method = { .tag = upload ? PF_HTTP_TYPES_METHOD_POST : PF_HTTP_TYPES_METHOD_GET };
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
    pf_http_types_method_request_options_set_first_byte_timeout(opts, &limit);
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
    if (upload && !write_http_body(request_body, upload->bytes, upload->length)) {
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
    if (!upload && revision && (status == 200 || status == 204)) {
        if (!read_revision_header(pf_http_types_method_incoming_response_headers(response_ref), "etag", revision)
            || (status == 200 && !read_durable_body(response_ref, download))) {
            status = 0;
        }
    }
    pf_http_types_incoming_response_drop_own(response);
    return status;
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
    mail_reply_status = fetch_bridge(authority, active_mail_key, "/fixture/mail", upload, NULL, NULL);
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
        uint16_t current = fetch_bridge(authority, key, "/fixture", NULL, snapshot, revision);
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
                        uint16_t reply = fetch_bridge(authority, key, "/fixture", result, NULL, revision);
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
                            bytes, length, !write && !download && status == 200 ? revision : NULL);
    free(result);
    free(snapshot);
}

static bool read_durable_key(char key[65])
{
#ifdef PF_FASTEDGE_SECRET
    proxy_string_t name = { (uint8_t *) "PF_DURABLE_SECRET", sizeof("PF_DURABLE_SECRET") - 1 };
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
    const char *secret = getenv("PF_DURABLE_SECRET");
    if (!secret || strlen(secret) != 64) {
        return false;
    }
    memcpy(key, secret, 64);
#endif
    key[64] = '\0';
    return strspn(key, "0123456789abcdef") == 64;
}

static bool authorized_durable_request(pf_http_types_borrow_incoming_request_t request,
                                       const char expected[65])
{
    pf_http_types_own_headers_t headers = pf_http_types_method_incoming_request_headers(request);
    proxy_string_t name = { (uint8_t *) "x-pagefeather-probe", sizeof("x-pagefeather-probe") - 1 };
    pf_http_types_list_field_value_t values;
    pf_http_types_method_fields_get(pf_http_types_borrow_fields(headers), &name, &values);
    unsigned difference = 1;
    if (values.len == 1 && values.ptr[0].len == 64) {
        difference = 0;
        for (size_t i = 0; i < 64; i++) {
            difference |= (uint8_t) expected[i] ^ values.ptr[0].ptr[i];
        }
    }
    pf_http_types_list_field_value_free(&values);
    pf_http_types_fields_drop_own(headers);
    return difference == 0;
}

static bool matches_route(const proxy_string_t *path, const char *route)
{
    return path && path->len == strlen(route) && memcmp(path->ptr, route, path->len) == 0;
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
    bool is_get = method.tag == PF_HTTP_TYPES_METHOD_GET;
    bool is_post = method.tag == PF_HTTP_TYPES_METHOD_POST;
    bool is_root = matches_route(uri, "/");
    bool is_wordpress = matches_route(uri, "/wordpress");
    bool is_proof = matches_route(uri, "/wordpress/proof");
    bool is_outbound = matches_route(uri, "/wordpress/outbound");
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
    bool authorized = (route != FIXTURE_NONE || is_mail || is_smtp_probe) && (is_get || is_post)
        && read_durable_key(durable_key) && (is_asset || authorized_durable_request(request_ref, durable_key));
    bool durable_access = authorized && route != FIXTURE_NONE;
    char revision[REVISION_SIZE];
    bool needs_precondition = durable_access && is_post && route != FIXTURE_CRON;
    bool has_precondition = !needs_precondition
        || read_revision_header(pf_http_types_method_incoming_request_headers(request_ref), "if-match", revision);
    struct upload_context upload = {0};
    bool upload_ready = !is_upload || !durable_access || !has_precondition
        || read_upload(request_ref, &upload, is_post);
    pf_http_types_method_free(&method);
    if (have_path) {
        proxy_string_free(&path);
    }
    pf_http_types_incoming_request_drop_own(request);

    if (authorized && (is_mail || is_smtp_probe)) {
        send_mail_response(out, is_smtp_probe, durable_key);
        return;
    }

    uint8_t unavailable[] = "Not found\n";
    if (!durable_access && (!is_get || (!is_root && !is_wordpress && !is_proof && !is_outbound))) {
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
