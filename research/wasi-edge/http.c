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

static void send_response(pf_http_types_own_response_outparam_t out, uint16_t status,
                          const char *content_type, uint8_t *bytes, size_t length)
{
    pf_http_types_own_fields_t headers = pf_http_types_constructor_fields();
    proxy_string_t name = { (uint8_t *) "content-type", sizeof("content-type") - 1 };
    pf_http_types_field_value_t value = { (uint8_t *) content_type, strlen(content_type) };
    pf_http_types_header_error_t header_error;
    if (!pf_http_types_method_fields_append(pf_http_types_borrow_fields(headers),
                                             &name, &value, &header_error)) {
        pf_http_types_header_error_free(&header_error);
    }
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
    bool is_wordpress = have_path && path.len == sizeof(wordpress_route) - 1
        && memcmp(path.ptr, wordpress_route, sizeof(wordpress_route) - 1) == 0;
    bool is_proof = have_path && path.len == sizeof(proof_route) - 1
        && memcmp(path.ptr, proof_route, sizeof(proof_route) - 1) == 0;
    bool is_outbound = have_path && path.len == sizeof(outbound_route) - 1
        && memcmp(path.ptr, outbound_route, sizeof(outbound_route) - 1) == 0;
    pf_http_types_method_free(&method);
    if (have_path) {
        proxy_string_free(&path);
    }
    pf_http_types_incoming_request_drop_own(request);

    uint8_t unavailable[] = "Not found\n";
    if (!is_get || (!is_root && !is_wordpress && !is_proof && !is_outbound)) {
        send_response(out, 404, "text/plain", unavailable, sizeof(unavailable) - 1);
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
