#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <unistd.h>
#include <string.h>

#include <sapi/embed/php_embed.h>

#include "proxy.h"
#include "php-probe.h"

struct response_body {
    uint8_t bytes[256 * 1024];
    size_t length;
    bool overflow;
};

/* The embed writer is called synchronously on this guest instance. */
static struct response_body *active_body;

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

static bool run_php(struct response_body *body, const char *program, size_t length)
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
        success = zend_eval_stringl(program, length, NULL, "Pagefeather WASI") == SUCCESS
            && EG(exception) == NULL;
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

static void send_response(pf_http_types_own_response_outparam_t out, uint16_t status,
                          const char *content_type, uint8_t *bytes, size_t length)
{
    pf_http_types_own_fields_t headers = pf_http_types_constructor_fields();
    append_header(headers, "content-type", content_type);
    append_header(headers, "cache-control", "private, no-store");
    pf_http_types_own_outgoing_response_t response = pf_http_types_constructor_outgoing_response(headers);
    pf_http_types_borrow_outgoing_response_t response_ref = pf_http_types_borrow_outgoing_response(response);
    pf_http_types_method_outgoing_response_set_status_code(response_ref, status);

    pf_http_types_own_outgoing_body_t body;
    bool have_body = pf_http_types_method_outgoing_response_body(response_ref, &body);
    pf_http_types_result_own_outgoing_response_error_code_t result = { .is_err = false, .val.ok = response };
    pf_http_types_static_response_outparam_set(out, &result);
    if (!have_body) {
        return;
    }

    pf_http_types_own_output_stream_t stream;
    if (pf_http_types_method_outgoing_body_write(pf_http_types_borrow_outgoing_body(body), &stream)) {
        // WASI limits each blocking write to at most 4096 bytes.
        pf_io_streams_borrow_output_stream_t output = pf_io_streams_borrow_output_stream(stream);
        for (size_t offset = 0; offset < length;) {
            size_t remaining = length - offset;
            size_t count = remaining > 4096 ? 4096 : remaining;
            proxy_list_u8_t data = { bytes + offset, count };
            pf_io_streams_stream_error_t error;
            if (!pf_io_streams_method_output_stream_blocking_write_and_flush(output, &data, &error)) {
                pf_io_streams_stream_error_free(&error);
                break;
            }
            offset += count;
        }
        pf_io_streams_output_stream_drop_own(stream);
    }
    pf_http_types_error_code_t error;
    if (!pf_http_types_static_outgoing_body_finish(body, NULL, &error)) {
        pf_http_types_error_code_free(&error);
    }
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

static size_t read_durable_body(pf_http_types_borrow_incoming_response_t response, uint8_t bytes[64])
{
    pf_http_types_own_incoming_body_t body;
    if (!pf_http_types_method_incoming_response_consume(response, &body)) {
        return 0;
    }
    pf_http_types_own_input_stream_t stream;
    if (!pf_http_types_method_incoming_body_stream(pf_http_types_borrow_incoming_body(body), &stream)) {
        pf_http_types_incoming_body_drop_own(body);
        return 0;
    }

    size_t length = 0;
    while (length < 64) {
        proxy_list_u8_t chunk;
        pf_io_streams_stream_error_t error;
        if (!pf_io_streams_method_input_stream_blocking_read(
                pf_io_streams_borrow_input_stream(stream), 64 - length, &chunk, &error)) {
            if (error.tag != PF_IO_STREAMS_STREAM_ERROR_CLOSED) {
                length = 0;
            }
            pf_io_streams_stream_error_free(&error);
            break;
        }
        if (chunk.len != 0) {
            memcpy(bytes + length, chunk.ptr, chunk.len);
            length += chunk.len;
        }
        proxy_list_u8_free(&chunk);
    }
    pf_io_streams_input_stream_drop_own(stream);
    pf_http_types_future_trailers_drop_own(pf_http_types_static_incoming_body_finish(body));
    return length;
}

static size_t fetch_durable_fixture(const char *authority, bool write, const char key[65], uint8_t bytes[64])
{
    char authorization[sizeof("Bearer ") + 64];
    memcpy(authorization, "Bearer ", sizeof("Bearer ") - 1);
    memcpy(authorization + sizeof("Bearer ") - 1, key, 65);

    pf_http_types_own_fields_t headers = pf_http_types_constructor_fields();
    append_header(headers, "authorization", authorization);
    append_header(headers, "user-agent", "Pagefeather-WASI-fixture/1.0");
    pf_http_types_own_outgoing_request_t request = pf_http_types_constructor_outgoing_request(headers);
    pf_http_types_borrow_outgoing_request_t ref = pf_http_types_borrow_outgoing_request(request);
    pf_http_types_method_t method = { .tag = write ? PF_HTTP_TYPES_METHOD_POST : PF_HTTP_TYPES_METHOD_GET };
    pf_http_types_scheme_t scheme = { .tag = PF_HTTP_TYPES_SCHEME_HTTPS };
    proxy_string_t host = { (uint8_t *) authority, strlen(authority) };
    proxy_string_t path = { (uint8_t *) "/fixture", sizeof("/fixture") - 1 };
    if (!pf_http_types_method_outgoing_request_set_method(ref, &method)
        || !pf_http_types_method_outgoing_request_set_scheme(ref, &scheme)
        || !pf_http_types_method_outgoing_request_set_authority(ref, &host)
        || !pf_http_types_method_outgoing_request_set_path_with_query(ref, &path)) {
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
    size_t length = pf_http_types_method_incoming_response_status(response_ref) == 200
        ? read_durable_body(response_ref, bytes) : 0;
    pf_http_types_incoming_response_drop_own(response);
    return length;
}

static void send_durable_response(pf_http_types_own_response_outparam_t out, bool write, const char key[65])
{
    uint8_t bytes[64];
    const char *authority = durable_authority();
    size_t length = authority ? fetch_durable_fixture(authority, write, key, bytes) : 0;
    const char empty[] = "{\"title\":null}";
    const char saved[] = "{\"title\":\"Pagefeather edge write\"}";
    if ((length == sizeof(saved) - 1 && memcmp(bytes, saved, length) == 0)
        || (!write && length == sizeof(empty) - 1 && memcmp(bytes, empty, length) == 0)) {
        send_response(out, 200, "application/json", bytes, length);
    } else {
        uint8_t error[] = "Durable fixture unavailable\n";
        send_response(out, 502, "text/plain", error, sizeof(error) - 1);
    }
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

void exports_wasi_http_incoming_handler_handle(pf_http_types_own_incoming_request_t request,
                                               pf_http_types_own_response_outparam_t out)
{
    pf_http_types_borrow_incoming_request_t request_ref = pf_http_types_borrow_incoming_request(request);
    pf_http_types_method_t method;
    proxy_string_t path;
    pf_http_types_method_incoming_request_method(request_ref, &method);
    bool have_path = pf_http_types_method_incoming_request_path_with_query(request_ref, &path);
    bool is_get = method.tag == PF_HTTP_TYPES_METHOD_GET;
    bool is_root = have_path && path.len == 1 && path.ptr[0] == '/';
    const char wordpress_route[] = "/wordpress";
    const char proof_route[] = "/wordpress/proof";
    const char outbound_route[] = "/wordpress/outbound";
    const char durable_route[] = "/wordpress/durable";
    bool is_wordpress = have_path && path.len == sizeof(wordpress_route) - 1
        && memcmp(path.ptr, wordpress_route, sizeof(wordpress_route) - 1) == 0;
    bool is_proof = have_path && path.len == sizeof(proof_route) - 1
        && memcmp(path.ptr, proof_route, sizeof(proof_route) - 1) == 0;
    bool is_outbound = have_path && path.len == sizeof(outbound_route) - 1
        && memcmp(path.ptr, outbound_route, sizeof(outbound_route) - 1) == 0;
    bool is_durable = have_path && path.len == sizeof(durable_route) - 1
        && memcmp(path.ptr, durable_route, sizeof(durable_route) - 1) == 0;
    bool is_post = method.tag == PF_HTTP_TYPES_METHOD_POST;
    char durable_key[65];
    bool durable_access = is_durable && (is_get || is_post) && read_durable_key(durable_key)
        && authorized_durable_request(request_ref, durable_key);
    pf_http_types_method_free(&method);
    if (have_path) {
        proxy_string_free(&path);
    }
    pf_http_types_incoming_request_drop_own(request);

    uint8_t unavailable[] = "Not found\n";
    if (!durable_access && (!is_get || (!is_root && !is_wordpress && !is_proof && !is_outbound))) {
        send_response(out, 404, "text/plain", unavailable, sizeof(unavailable) - 1);
        return;
    }

    if (durable_access) {
        send_durable_response(out, is_post, durable_key);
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
    if (!body || !run_php(body, program, strlen(program))) {
        free(body);
        uint8_t failure[] = "PHP execution failed\n";
        send_response(out, 500, "text/plain", failure, sizeof(failure) - 1);
        return;
    }

    send_response(out, 200, is_wordpress ? "text/html; charset=utf-8" : "application/json",
                  body->bytes, body->length);
    free(body);
}
