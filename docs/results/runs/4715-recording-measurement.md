## Recording on against recording off in the browser suites (#4715)

Does the recording of each test (trace, screenshot, video) change the result of a conformance run? Eight hand boxes, two for each setting and site kind, in two waves of four boxes at the same time, on commit `9d78176c076ad748893d8cb969359cd86eedd857` (the recording setting of [PR 4741](https://github.com/skyphusion-labs/pagefeather/pull/4741)), on a Paid test account. The waves ran after 2026-12-26 21:41Z, when the [window was booked](https://github.com/skyphusion-labs/pagefeather/issues/4039), and ended before the decision of 2026-12-27 03:58Z.

**The strict result of the analysis script is NOT MEASURED.** One box, `rm1226g` (w-kind-a, recording on), did not end cleanly, so the script does not count it for any suite.

**Decision: a round keeps the recording on** ([#4715](https://github.com/skyphusion-labs/pagefeather/issues/4715)). The rule written before the runs blocks the switch: rule R1 of the script fired on the p-approach-a runs, where all four runs are complete. `should see shop catalog with all its products` (WooCommerce) fails in both runs with the recording off and in no run with it on. Over both kinds it failed in 4 of 4 counted runs with the recording off and in 0 of 3 with it on.

**The failure that blocks is a known fault of an upstream test** ([#4808](https://github.com/skyphusion-labs/pagefeather/issues/4808)): four `locator.count()` calls in that test have no `await`, so it can fail with `locator.count: Test ended.` That is not a fault of Pagefeather, and with the recording on the fault did not show in these runs. The link between this name and that error is from the text of #4808; the output of the script gives names and no error text.

The default in the code does not change. A score with the recording off must not be compared with a score with it on.

### Every run

Each row is one suite of one box. A hand box has no single command, so the Command column gives the wave and the `RECORDING` setting, which was set at the top of the job script text. The suites of one box share one deploy.

| Id | Plan | Date (UTC) | Wrangler | Command | Result |
| --- | --- | --- | --- | --- | --- |
| rm1226a p-approach-a wp | approach A (MySQL), Workers Paid (p-approach-a) | 2026-12-26 to 27 | 4.107.0 | wave 1, `RECORDING=on` | **104 passed, 14 failed of 118.** 1485 s |
| rm1226a p-approach-a wc | approach A (MySQL), Workers Paid (p-approach-a) | 2026-12-26 to 27 | 4.107.0 | wave 1, `RECORDING=on` | **214 passed, 15 failed of 229.** 5265 s |
| rm1226a p-approach-a wc-api | approach A (MySQL), Workers Paid (p-approach-a) | 2026-12-26 to 27 | 4.107.0 | wave 1, `RECORDING=on` | **213 passed, 1 failed of 214.** 405 s |
| rm1226b p-approach-a wp | approach A (MySQL), Workers Paid (p-approach-a) | 2026-12-26 to 27 | 4.107.0 | wave 1, `RECORDING=off` | **104 passed, 14 failed of 118.** 1269 s |
| rm1226b p-approach-a wc | approach A (MySQL), Workers Paid (p-approach-a) | 2026-12-26 to 27 | 4.107.0 | wave 1, `RECORDING=off` | **213 passed, 16 failed of 229.** 4545 s |
| rm1226b p-approach-a wc-api | approach A (MySQL), Workers Paid (p-approach-a) | 2026-12-26 to 27 | 4.107.0 | wave 1, `RECORDING=off` | **213 passed, 1 failed of 214.** 443 s |
| rm1226c w-kind-a wp | Workers for Platforms kind a (w-kind-a) | 2026-12-26 to 27 | 4.107.0 | wave 1, `RECORDING=on` | **104 passed, 14 failed of 118.** 1349 s |
| rm1226c w-kind-a wc | Workers for Platforms kind a (w-kind-a) | 2026-12-26 to 27 | 4.107.0 | wave 1, `RECORDING=on` | **210 passed, 19 failed of 229.** 5161 s |
| rm1226c w-kind-a wc-api | Workers for Platforms kind a (w-kind-a) | 2026-12-26 to 27 | 4.107.0 | wave 1, `RECORDING=on` | **213 passed, 1 failed of 214.** 425 s |
| rm1226d w-kind-a wp | Workers for Platforms kind a (w-kind-a) | 2026-12-26 to 27 | 4.107.0 | wave 1, `RECORDING=off` | **104 passed, 14 failed of 118.** 1185 s |
| rm1226d w-kind-a wc | Workers for Platforms kind a (w-kind-a) | 2026-12-26 to 27 | 4.107.0 | wave 1, `RECORDING=off` | **215 passed, 14 failed of 229.** 4639 s |
| rm1226d w-kind-a wc-api | Workers for Platforms kind a (w-kind-a) | 2026-12-26 to 27 | 4.107.0 | wave 1, `RECORDING=off` | **213 passed, 1 failed of 214.** 433 s |
| rm1226e p-approach-a wp | approach A (MySQL), Workers Paid (p-approach-a) | 2026-12-26 to 27 | 4.107.0 | wave 2, `RECORDING=on` | **103 passed, 15 failed of 118.** 1469 s |
| rm1226e p-approach-a wc | approach A (MySQL), Workers Paid (p-approach-a) | 2026-12-26 to 27 | 4.107.0 | wave 2, `RECORDING=on` | **210 passed, 19 failed of 229.** 5130 s |
| rm1226e p-approach-a wc-api | approach A (MySQL), Workers Paid (p-approach-a) | 2026-12-26 to 27 | 4.107.0 | wave 2, `RECORDING=on` | **213 passed, 1 failed of 214.** 400 s |
| rm1226f p-approach-a wp | approach A (MySQL), Workers Paid (p-approach-a) | 2026-12-26 to 27 | 4.107.0 | wave 2, `RECORDING=off` | **104 passed, 14 failed of 118.** 1140 s |
| rm1226f p-approach-a wc | approach A (MySQL), Workers Paid (p-approach-a) | 2026-12-26 to 27 | 4.107.0 | wave 2, `RECORDING=off` | **212 passed, 17 failed of 229.** 4460 s |
| rm1226f p-approach-a wc-api | approach A (MySQL), Workers Paid (p-approach-a) | 2026-12-26 to 27 | 4.107.0 | wave 2, `RECORDING=off` | **213 passed, 1 failed of 214.** 405 s |
| rm1226g w-kind-a wp | Workers for Platforms kind a (w-kind-a) | 2026-12-26 to 27 | 4.107.0 | wave 2, `RECORDING=on` | **not measured by the script.** The first WooCommerce seed failed and the box ended as a failed job ([#4818](https://github.com/skyphusion-labs/pagefeather/issues/4818)) |
| rm1226g w-kind-a wc | Workers for Platforms kind a (w-kind-a) | 2026-12-26 to 27 | 4.107.0 | wave 2, `RECORDING=on` | **not measured by the script.** The first WooCommerce seed failed and the box ended as a failed job ([#4818](https://github.com/skyphusion-labs/pagefeather/issues/4818)) |
| rm1226g w-kind-a wc-api | Workers for Platforms kind a (w-kind-a) | 2026-12-26 to 27 | 4.107.0 | wave 2, `RECORDING=on` | **not measured by the script.** The first WooCommerce seed failed and the box ended as a failed job ([#4818](https://github.com/skyphusion-labs/pagefeather/issues/4818)) |
| rm1226h w-kind-a wp | Workers for Platforms kind a (w-kind-a) | 2026-12-26 to 27 | 4.107.0 | wave 2, `RECORDING=off` | **104 passed, 14 failed of 118.** 1207 s |
| rm1226h w-kind-a wc | Workers for Platforms kind a (w-kind-a) | 2026-12-26 to 27 | 4.107.0 | wave 2, `RECORDING=off` | **212 passed, 17 failed of 229.** 4849 s |
| rm1226h w-kind-a wc-api | Workers for Platforms kind a (w-kind-a) | 2026-12-26 to 27 | 4.107.0 | wave 2, `RECORDING=off` | **213 passed, 1 failed of 214.** 414 s |

### Means

Failed tests and seconds, mean of the runs that the script counts. The number of runs is in brackets.

| Kind | Suite | Failed, on | Failed, off | Seconds, on | Seconds, off | Names that failed | Names the script marks as different |
| --- | --- | --- | --- | --- | --- | --- | --- |
| p-approach-a | WordPress | 14.5 (2) | 14.0 (2) | 1477 | 1205 | 15 | 1 |
| p-approach-a | WooCommerce | 17.0 (2) | 16.5 (2) | 5198 | 4503 | 31 | 18 |
| p-approach-a | WooCommerce REST API | 1.0 (2) | 1.0 (2) | 402 | 424 | 1 | 0 |
| w-kind-a | WordPress | 14.0 (1) | 14.0 (2) | 1349 | 1196 | 14 | 14 |
| w-kind-a | WooCommerce | 19.0 (1) | 15.5 (2) | 5161 | 4744 | 26 | 26 |
| w-kind-a | WooCommerce REST API | 1.0 (1) | 1.0 (2) | 425 | 424 | 1 | 1 |

The number of failures does not show a gain with the recording off. The time is shorter on p-approach-a, by about 18 percent for WordPress and 13 percent for WooCommerce.

The decision comment also states 17 failed WooCommerce tests for `rm1226g`. The script does not count that box, and the figure is not in its output. So it is not in the tables above.

### Names that differ

The lines are the output of the script, as it wrote them: `on 1/2` means failed in 1 of 2 runs with the recording on. The word in square brackets is the class of the name in the baseline that the script read. `\x22` and `\x26` are a double quote and `&`.

#### p-approach-a, WordPress

1 of 15 failed names differ.

```
on 1/2 off 0/2  [unstable] sometimes -> never  media-upload.test.js > uploads a JPEG and shows the completed attachment
```

#### p-approach-a, WooCommerce

18 of 31 failed names differ.

```
on 0/2 off 1/2  [unstable] never -> sometimes  cart/cart.spec.ts > can add and remove products, increase quantity and proceed to checkout - blocks cart
on 0/2 off 1/2  [unstable] never -> sometimes  checkout/checkout.spec.ts > customer can login at checkout and place the order with a different shipping address blocks checkout
on 1/2 off 0/2  [new] sometimes -> never  checkout/checkout.spec.ts > customer can login at checkout and place the order with a different shipping address classic checkout
on 0/2 off 1/2  [new] never -> sometimes  checkout/checkout.spec.ts > existing customer can update the billing address and place the order with direct bank transfer on blocks checkout
on 0/2 off 1/2  [new] never -> sometimes  checkout/checkout.spec.ts > guest can checkout paying with cash on delivery on classic checkout
on 0/2 off 1/2  [new] never -> sometimes  checkout/checkout.spec.ts > guest can create an account at checkout on classic checkout
on 0/2 off 1/2  [new] never -> sometimes  coupons/cart-checkout-restricted-coupons.spec.ts > Cart \x26 Checkout Restricted Coupons > accepted coupon surfaces success in cart and checkout
on 1/2 off 0/2  [new] sometimes -> never  customer/customer-list.spec.ts > Merchant > Customer List > Merchant can view a list of all customers, filter and download
on 0/2 off 1/2  [new] never -> sometimes  email-editor/email-editor-settings-sidebar.spec.ts > WooCommerce Email Editor Settings Sidebar Integration > Can update email status
on 0/2 off 1/2  [new] never -> sometimes  onboarding/setup-checklist.spec.ts > Payments task list item links to Payments settings page
on 1/2 off 0/2  [unstable] sometimes -> never  product/create-variable-product.spec.ts > Add variable product > can create a variable product
on 2/2 off 0/2  [unstable] always -> never  product/product-grouped.spec.ts > Grouped Product Page > should be able to add grouped products to the cart
on 2/2 off 0/2  [new] always -> never  product/product-grouped.spec.ts > Grouped Product Page > should be able to remove grouped products from the cart
on 1/2 off 0/2  [unstable] sometimes -> never  product/product-reviews.spec.ts > Product Reviews > Merchant manages reviews > can approve a product review
on 1/2 off 0/2  [new] sometimes -> never  product/product-reviews.spec.ts > Product Reviews > Merchant manages reviews > can mark a product review as spam
on 0/2 off 2/2  [new] never -> always  product/product-tags-attributes.spec.ts > Browse product tags and attributes from the product page > should see shop catalog with all its products
on 1/2 off 0/2  [unstable] sometimes -> never  shop/shop-search-browse-sort.spec.ts > Search, browse by categories and sort items in the shop > should let user search the store
on 1/2 off 0/2  [new] sometimes -> never  shop/shop-search-browse-sort.spec.ts > Search, browse by categories and sort items in the shop > should let user sort the products in the shop
```

#### w-kind-a, WordPress

The script marks 14 of 14 failed names as different. Here there is 1 run with the recording on and 2 with it off, so it also marks a name that failed in every run (`1/1` and `2/2`). The share of failed runs differs for none of them.

#### w-kind-a, WooCommerce

The script marks 26 of 26 failed names as different. Here there is 1 run with the recording on and 2 with it off, so it also marks a name that failed in every run (`1/1` and `2/2`). The share of failed runs differs for 16 of them.

```
on 0/1 off 1/2  [unstable] never -> sometimes  cart/cart.spec.ts > can add and remove products, increase quantity and proceed to checkout - classic cart
on 1/1 off 0/2  [new] always -> never  checkout/checkout.spec.ts > guest can checkout paying with cash on delivery on classic checkout
on 1/1 off 0/2  [new] always -> never  checkout/checkout.spec.ts > guest can create an account at checkout on classic checkout
on 1/1 off 0/2  [unstable] always -> never  checkout/checkout.spec.ts > logged in customer can checkout with default addresses and direct bank transfer on blocks checkout
on 1/1 off 0/2  [new] always -> never  checkout/checkout.spec.ts > logged in customer can checkout with default addresses and direct bank transfer on classic checkout
on 1/1 off 1/2  [new] always -> sometimes  email-editor/email-editor-loads.spec.ts > WooCommerce Email Editor Core > Can use personalization tags in the Button block
on 0/1 off 1/2  [new] never -> sometimes  onboarding/setup-checklist.spec.ts > Payments task list item links to Payments settings page
on 0/1 off 1/2  [new] never -> sometimes  order/order-coupon.spec.ts > WooCommerce Orders > Apply Coupon > can remove a coupon
on 0/1 off 1/2  [new] never -> sometimes  product/product-grouped-stock-status.spec.ts > resets external product stock settings and keeps it visible when out-of-stock products are hidden
on 0/1 off 1/2  [new] never -> sometimes  product/product-grouped.spec.ts > Grouped Product Page > should be able to add grouped products to the cart
on 1/1 off 0/2  [unstable] always -> never  product/product-reviews.spec.ts > Product Reviews > Merchant manages reviews > can approve a product review
on 0/1 off 1/2  [unstable] never -> sometimes  product/product-reviews.spec.ts > Product Reviews > Merchant manages reviews > can delete a product review
on 0/1 off 2/2  [new] never -> always  product/product-tags-attributes.spec.ts > Browse product tags and attributes from the product page > should see shop catalog with all its products
on 1/1 off 1/2  [unstable] always -> sometimes  product/product-variable.spec.ts > Variable Product Page > should be able to add variation products to the cart
on 1/1 off 0/2  [new] always -> never  product/product-variable.spec.ts > Variable Product Page > should be able to remove variation products from the cart
on 1/1 off 1/2  [unstable] always -> sometimes  shop/shop-search-browse-sort.spec.ts > Search, browse by categories and sort items in the shop > should let user search the store
```

#### w-kind-a, WooCommerce REST API

The script marks 1 of 1 failed names as different. Here there is 1 run with the recording on and 2 with it off, so it also marks a name that failed in every run (`1/1` and `2/2`). The share of failed runs differs for none of them.

### What showed only with the recording off

These two figures are from the decision comment on [#4715](https://github.com/skyphusion-labs/pagefeather/issues/4715). They are not in the output of the script. The comment counts 4 runs for each setting and does not list them. This record reads that as the 4 boxes of each setting: both kinds, and `rm1226g` with the recording on. [#4808](https://github.com/skyphusion-labs/pagefeather/issues/4808) gives other counts for the first fault, from runs that it does not list: 3 of 4 first runs with the recording off, and 0 of 15 with it on.

- `locator.count: Test ended.` in 4 of 4 runs with the recording off, and in 0 of 4 with it on.
- The add-to-cart helper of the upstream tests found two alerts 7 times, in 3 of 4 runs with the recording off, and 0 times with it on.

### Limits

- **The strict result is NOT MEASURED.** The first WooCommerce seed of `rm1226g` failed ([#4818](https://github.com/skyphusion-labs/pagefeather/issues/4818)). A repeat of that box cannot change the decision: the rule fired on the other kind, where all four runs are complete.
- Two runs for each setting and kind. The smallest one-sided Fisher p is 0.167 with 2 against 2 runs, and 0.014 with 4 against 4 (both kinds pooled). No name can reach p below 0.05 inside one kind.
- R1 (a name that fails in both runs with the recording off and in no run with it on) sees a name that fails at rate q with the recording off, and never with it on, with probability q^2: 0.25 at q = 0.5, 0.81 at q = 0.9.
- R1 fires by chance, on a name that fails at rate p with both settings, with probability p^2 (1-p)^2: at most 0.063 for each such name. 31 WooCommerce names failed on p-approach-a, so these counts alone cannot exclude one firing by chance. The name that fired also has the cause that #4808 names.
- R2, the second rule of the script (on the number of failures), did not fire. The script says it has no noise margin when the two runs with the recording on have the same count.
- A block can be chance. A result that does not block would not show that the settings are equal; it shows no large, repeatable change.
- The rules and the analysis script are not in this repository. The figures here are copied from its output.
- This does not show that the recording is harmless. In a separate measurement of one JPEG upload test with `retain-on-failure` ([#4715](https://github.com/skyphusion-labs/pagefeather/issues/4715)), it passed 9 of 20 times with the recording on and 18 of 20 times with it off. In these boxes that test failed in 1 of 2 p-approach-a runs with the recording on and in none with it off.
- The measured commit is the head of PR 4741, not a commit of `main`. The upstream suites and the browser service can change.
- The [end note of the window](https://github.com/skyphusion-labs/pagefeather/issues/4039) (2026-12-27 04:04Z) says that the eight boxes are destroyed and read back gone. This record did not read them back itself.
