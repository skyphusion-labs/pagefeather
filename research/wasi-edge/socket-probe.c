#include <stdint.h>
#include <string.h>
#include "proxy.h"

void exports_wasi_http_incoming_handler_handle(wasi_http_types_own_incoming_request_t request,
                                               wasi_http_types_own_response_outparam_t out)
{
    const char *outcome = "control";
#ifdef PF_TEST_TCP
    wasi_sockets_tcp_create_socket_own_tcp_socket_t socket;
    wasi_sockets_tcp_create_socket_error_code_t error;
    bool opened = wasi_sockets_tcp_create_socket_create_tcp_socket(
        WASI_SOCKETS_NETWORK_IP_ADDRESS_FAMILY_IPV4, &socket, &error);
    if (opened) {
        wasi_sockets_tcp_tcp_socket_drop_own(socket);
    }
    if (opened) {
        outcome = "socket-created";
    } else if (error == WASI_SOCKETS_NETWORK_ERROR_CODE_ACCESS_DENIED) {
        outcome = "access-denied";
    } else if (error == WASI_SOCKETS_NETWORK_ERROR_CODE_NOT_SUPPORTED) {
        outcome = "not-supported";
    } else {
        outcome = "other-socket-error";
    }
#endif
    wasi_http_types_own_fields_t fields = wasi_http_types_constructor_fields();
    proxy_string_t header = {(uint8_t *) "x-pagefeather-sockets", sizeof("x-pagefeather-sockets") - 1};
    wasi_http_types_field_value_t value = {(uint8_t *) outcome, strlen(outcome)};
    wasi_http_types_header_error_t header_error;
    wasi_http_types_method_fields_append(wasi_http_types_borrow_fields(fields), &header, &value, &header_error);
    wasi_http_types_own_outgoing_response_t response = wasi_http_types_constructor_outgoing_response(fields);
    wasi_http_types_method_outgoing_response_set_status_code(wasi_http_types_borrow_outgoing_response(response), 204);
    wasi_http_types_result_own_outgoing_response_error_code_t result = {.is_err = false, .val.ok = response};
    wasi_http_types_static_response_outparam_set(out, &result);
    wasi_http_types_incoming_request_drop_own(request);
}
