<?php
function pf_wasi_woo_add_request(int $product): WP_REST_Request
{
    $request = new WP_REST_Request('POST', '/wc/store/v1/cart/add-item');
    $request->set_body_params(['id' => $product, 'quantity' => 1]);
    return $request;
}

function pf_wasi_woo_checkout_request(): WP_REST_Request
{
    $request = new WP_REST_Request('POST', '/wc/store/v1/checkout');
    $request->set_body_params([
        'billing_address' => [
            'first_name' => 'Test', 'last_name' => 'Fixture', 'address_1' => '100 Example Road',
            'city' => 'Oakland', 'state' => 'CA', 'postcode' => '94601', 'country' => 'US',
            'email' => 'fixture@example.invalid', 'phone' => '5105550100',
        ],
        'payment_method' => 'bacs',
    ]);
    return $request;
}

function pf_wasi_woo_order_details(WC_Order $order): array
{
    return [
        'order_id' => $order->get_id(),
        'order_total' => $order->get_total(),
        'order_status' => $order->get_status(),
        'payment_method' => $order->get_payment_method(),
        'item_count' => $order->get_item_count(),
        'product_ids' => array_values(array_map(
            static fn(WC_Order_Item_Product $item): int => $item->get_product_id(),
            $order->get_items()
        )),
    ];
}
