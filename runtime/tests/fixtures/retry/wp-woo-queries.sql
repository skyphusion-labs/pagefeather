SELECT option_name, option_value FROM wp_options WHERE autoload IN ( 'yes', 'on', 'auto-on', 'auto' )
SELECT option_value FROM wp_options WHERE option_name = 'siteurl' LIMIT 1
SELECT option_value FROM wp_options WHERE option_name = '_transient_timeout_wc_shipping_method_count' LIMIT 1
SELECT * FROM wp_users WHERE user_login = 'admin'
SELECT * FROM wp_users WHERE ID = 1
SELECT user_id, meta_key, meta_value FROM wp_usermeta WHERE user_id IN (1)
SELECT SQL_CALC_FOUND_ROWS wp_posts.ID FROM wp_posts WHERE 1=1 AND wp_posts.post_type = 'post' AND ((wp_posts.post_status = 'publish')) ORDER BY wp_posts.post_date DESC LIMIT 0, 10
SELECT FOUND_ROWS()
SELECT wp_posts.* FROM wp_posts WHERE ID IN (4,7,9,12)
SELECT post_id, meta_key, meta_value FROM wp_postmeta WHERE post_id IN (4,7,9,12) ORDER BY meta_id ASC
SELECT t.*, tt.* FROM wp_terms AS t INNER JOIN wp_term_taxonomy AS tt ON t.term_id = tt.term_id WHERE tt.taxonomy IN ('product_cat') ORDER BY t.name ASC
SELECT t.term_id FROM wp_terms AS t INNER JOIN wp_term_taxonomy AS tt ON t.term_id = tt.term_id INNER JOIN wp_term_relationships AS tr ON tr.term_taxonomy_id = tt.term_taxonomy_id WHERE tt.taxonomy IN ('product_type') AND tr.object_id IN (4,7)
SELECT COUNT(*) FROM wp_posts WHERE post_type = 'product' AND post_status = 'publish'
SELECT post_status, COUNT( * ) AS num_posts FROM wp_posts WHERE post_type = 'product' GROUP BY post_status
SELECT comment_ID FROM wp_comments WHERE comment_post_ID = 4 AND comment_approved = '1' ORDER BY comment_date_gmt DESC LIMIT 0,10
SELECT COUNT(comment_ID) FROM wp_comments WHERE comment_post_ID = 4 AND comment_approved = '1'
SELECT ID FROM wp_posts WHERE post_name = 'shop' AND post_type IN ('page','attachment') ORDER BY post_type='page' DESC LIMIT 1
SELECT ID FROM wp_posts WHERE post_name = 'cart' AND post_type = 'page' AND post_status = 'publish' LIMIT 1
SELECT MAX(ID) FROM wp_posts WHERE post_type = 'product'
SELECT MIN(meta_value+0) FROM wp_postmeta WHERE meta_key = '_price'
SELECT DISTINCT meta_key FROM wp_postmeta WHERE meta_key NOT BETWEEN '_' AND '_z' HAVING meta_key NOT LIKE '\\_%' ORDER BY meta_key LIMIT 30
SELECT DATE_FORMAT(post_date, '%Y-%m') AS ym, COUNT(*) FROM wp_posts WHERE post_type = 'shop_order' GROUP BY ym
SELECT CAST(meta_value AS UNSIGNED) FROM wp_postmeta WHERE post_id = 4 AND meta_key = '_stock'
SELECT COALESCE(SUM(meta_value), 0) FROM wp_postmeta WHERE meta_key = '_line_total' AND post_id IN (11,12)
SELECT CONCAT(first_name, ' ', last_name) AS name FROM wp_wc_customer_lookup WHERE customer_id = 1
SELECT product_id, stock_quantity, stock_status, min_price, max_price, onsale FROM wp_wc_product_meta_lookup WHERE product_id IN (4,7,9)
SELECT * FROM wp_wc_product_meta_lookup WHERE product_id = 4
SELECT session_value FROM wp_woocommerce_sessions WHERE session_key = '1'
SELECT session_id, session_key, session_value, session_expiry FROM wp_woocommerce_sessions WHERE session_expiry < UNIX_TIMESTAMP()
SELECT * FROM wp_woocommerce_tax_rates WHERE tax_rate_country IN ('US','') ORDER BY tax_rate_priority, tax_rate_order
SELECT zone_id FROM wp_woocommerce_shipping_zones ORDER BY zone_order ASC, zone_id ASC
SELECT * FROM wp_woocommerce_shipping_zone_methods WHERE zone_id = 0 AND is_enabled = 1 ORDER BY method_order ASC
SELECT order_id FROM wp_woocommerce_order_items WHERE order_item_type = 'line_item' AND order_id = 11
SELECT meta_key, meta_value FROM wp_woocommerce_order_itemmeta WHERE order_item_id = 3
SELECT id FROM wp_wc_orders WHERE status IN ('wc-processing','wc-on-hold') ORDER BY date_created_gmt DESC LIMIT 0, 20
SELECT COUNT(*) FROM wp_wc_orders WHERE type = 'shop_order' AND status = 'wc-pending' AND date_updated_gmt < '2026-12-01 00:00:00'
SELECT * FROM wp_wc_order_addresses WHERE order_id = 11
SELECT ID FROM wp_posts WHERE post_type = 'shop_order' AND post_status = 'wc-pending' AND post_date < DATE_SUB(NOW(), INTERVAL 1 DAY)
SELECT order_id, SUM(product_net_revenue) AS net FROM wp_wc_order_product_lookup WHERE date_created >= '2026-11-01 00:00:00' GROUP BY order_id
SELECT action_id FROM wp_actionscheduler_actions WHERE status = 'pending' AND scheduled_date_gmt <= '2026-12-08 12:00:00' ORDER BY priority ASC, scheduled_date_gmt ASC LIMIT 0, 25
SELECT COUNT(a.action_id) FROM wp_actionscheduler_actions a WHERE a.status = 'in-progress'
SELECT claim_id FROM wp_actionscheduler_claims WHERE claim_id = 5
SELECT a.action_id FROM wp_actionscheduler_actions a LEFT JOIN wp_actionscheduler_groups g ON a.group_id = g.group_id WHERE a.hook = 'woocommerce_cleanup_sessions' AND a.status IN ('pending') ORDER BY a.scheduled_date_gmt ASC LIMIT 0, 1
SELECT GROUP_CONCAT(DISTINCT term_id SEPARATOR ',') FROM wp_term_taxonomy WHERE taxonomy = 'product_cat'
SELECT option_value FROM wp_options WHERE option_name = 'cron' LIMIT 1
SELECT autoload, COUNT(*), SUM(LENGTH(option_value)) FROM wp_options GROUP BY autoload
SELECT user_id FROM wp_usermeta WHERE meta_key = 'wp_capabilities' AND meta_value LIKE '%administrator%' LIMIT 1
SELECT 1 FROM wp_options WHERE option_name = 'x' AND EXISTS (SELECT 1 FROM wp_options WHERE option_name = 'y')
SELECT meta_value FROM wp_postmeta WHERE post_id = 4 AND meta_key = '_product_attributes' LIMIT 1
SELECT p.ID FROM wp_posts p WHERE p.post_title LIKE '%mug%' OR p.post_excerpt LIKE '%mug%' ORDER BY p.post_title LIKE '%mug%' DESC, p.post_date DESC LIMIT 0, 10
SELECT attribute_id, attribute_name, attribute_label, attribute_type, attribute_orderby, attribute_public FROM wp_woocommerce_attribute_taxonomies
SELECT * FROM wp_woocommerce_downloadable_product_permissions WHERE user_id = 1 AND order_id > 0 ORDER BY permission_id
SELECT * FROM wp_wc_webhooks WHERE status = 'active'
SELECT * FROM wp_wc_admin_notes WHERE status = 'unactioned' ORDER BY date_created DESC
SELECT ID FROM wp_posts WHERE post_type = 'nav_menu_item' AND post_status = 'publish' ORDER BY RAND() LIMIT 1
SHOW TABLES LIKE 'wp_woocommerce_sessions'
SHOW FULL COLUMNS FROM wp_posts
SHOW INDEX FROM wp_posts
SHOW CREATE TABLE wp_posts
SHOW TABLE STATUS LIKE 'wp_posts'
SHOW VARIABLES LIKE 'max_allowed_packet'
SELECT @@session.sql_mode
SELECT GET_LOCK('wc_action_scheduler_lock_async-request-runner', 1)
SELECT RELEASE_LOCK('wc_action_scheduler_lock_async-request-runner')
SELECT LAST_INSERT_ID()
SELECT ID FROM wp_posts WHERE ID = 4 FOR UPDATE
SELECT option_value FROM wp_options WHERE option_name = 'woocommerce_queue_flush_rewrite_rules' LIMIT 1 FOR UPDATE
INSERT INTO wp_options (option_name, option_value, autoload) VALUES ('_transient_wc_x', 'a', 'no') ON DUPLICATE KEY UPDATE option_name = VALUES(option_name)
INSERT INTO wp_woocommerce_sessions (session_key, session_value, session_expiry) VALUES ('1', 'a', 1) ON DUPLICATE KEY UPDATE session_value = VALUES(session_value)
UPDATE wp_postmeta SET meta_value = '5' WHERE post_id = 4 AND meta_key = '_stock'
UPDATE wp_wc_product_meta_lookup SET stock_quantity = stock_quantity - 1 WHERE product_id = 4
DELETE FROM wp_options WHERE option_name = '_transient_wc_x'
DELETE FROM wp_woocommerce_sessions WHERE session_expiry < 1
START TRANSACTION
COMMIT
