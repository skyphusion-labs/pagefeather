"""Emit SQL for a private copy of the scrubbed sample store, before import."""
import re
import sys

ids = list(range(2710, 2702, -1))


def updates(url):
    if not re.fullmatch(r'https://[a-z0-9.-]+', url):
        raise ValueError('expected HTTPS site origin')
    yield "CREATE TABLE pf_trial_receipts (intent INTEGER PRIMARY KEY,lane INTEGER NOT NULL,kind VARCHAR(16) NOT NULL,prior_version INTEGER NOT NULL)"
    yield "DELETE FROM wp_woocommerce_sessions"
    yield "DELETE FROM wp_usermeta WHERE meta_key='session_tokens'"
    yield "UPDATE wp_users SET user_email='disabled@example.invalid',user_pass='!', user_activation_key=''"
    yield "UPDATE wp_options SET option_value='%s' WHERE option_name IN ('siteurl','home')"%url
    yield "UPDATE wp_options SET option_value='disabled@example.invalid' WHERE option_name='admin_email'"
    yield "UPDATE wp_options SET option_value='no' WHERE option_name='woocommerce_coming_soon'"
    yield "INSERT INTO wp_options (option_name,option_value,autoload) VALUES ('trial_targets','%s','no')"%(','.join(map(str,ids)))
    for i,pid in enumerate(ids):
        yield "UPDATE wp_posts SET post_title='Version6',post_content='Pair6',post_excerpt='' WHERE ID=%d"%pid
        for key,v in dict(_sku='WC-TRIAL-'+str(i+1),_price=11+i,_regular_price=11+i).items():
            yield f"UPDATE wp_postmeta SET meta_value='{v}' WHERE post_id={pid} AND meta_key='{key}'"
        yield f"UPDATE wp_wc_product_meta_lookup SET sku='WC-TRIAL-{i+1}',min_price={11+i},max_price={11+i} WHERE product_id={pid}"


if __name__ == '__main__':
    for statement in updates(sys.argv[1]):
        print(statement + ';')
