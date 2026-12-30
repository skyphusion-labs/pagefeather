#!/usr/bin/env python3
"""#4974, #5061: five places where we match WooCommerce by name or by text. Check each against the pinned package.

  python3 -I woo-matches-check.py <the woocommerce plugin directory>

The expected values are read from our own files, never copied here. The one exception is the list of the files that
build an order (ORDER_SITES below): that list is ours and it lives here. Exit 1 names the match and what to update.

The limit of the route check: it reads register_rest_route() calls, $namespace, $rest_base and class parents in the
package source. It proves that the source declares a route for the path. It does not prove that WooCommerce loads that
controller at run time, that the current user is permitted, or that a query string or a route parameter value (for
example a setting id) is known. A route whose arguments are computed at run time cannot be proved and fails the check.

The limit of the reserved stock check: it reads how ReserveStock builds its statement and builds the same texts. It does
not run PHP, so a changed condition inside those methods (not their text) is not seen.

The limit of the order check: it finds the ways of building an order that ORDER_PATTERN names, and classes that extend a
route that does. A new route that builds an order in another way is not found.
"""
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))


def read(path):
    with open(path, encoding="utf-8", errors="replace") as f:
        return f.read()


def no_comments(src):
    """PHP source without its comments. Strings are kept whole, so '//' inside one stays."""
    token = re.compile(r"""'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|//[^\n]*|/\*.*?\*/|\#(?!\[)[^\n]*""", re.S)
    return token.sub(lambda m: m.group(0) if m.group(0)[0] in "'\"" else " ", src)


def unquote(literal):
    return re.sub(r"\\(['\\])", r"\1", literal[1:-1])


def placeholder_problems(woo):
    """prune-php-tree.sh keeps these package files by path."""
    paths = re.findall(r"! -path '\./wp-content/plugins/woocommerce/([^'*]+)'", read(os.path.join(HERE, "prune-php-tree.sh")))
    if not paths:
        return ["placeholder image: no WooCommerce path found in runtime/prune-php-tree.sh. Update this check."]
    return [
        f"placeholder image: the package has no {p}. Update the path in runtime/prune-php-tree.sh."
        for p in paths
        if not os.path.isfile(os.path.join(woo, p))
    ]


def method(src, name):
    found = re.search(r"function %s\(.*?\n\t\}" % name, src, re.S)
    return found.group(0) if found else ""


def constants(src):
    return dict(re.findall(r"const\s+(\w+)\s*=\s*'([^']*)'", src))


def status_values(items, known):
    """The strings of a PHP array body of status constants: 'literal' . Enum::NAME, and ...self::LIST."""
    out = []
    for item in (i.strip() for i in items.split(",")):
        if not item:
            continue
        if item.startswith("...self::"):
            out += known[item[len("...self::") :]]
            continue
        text = ""
        for part in (x.strip() for x in item.split(".")):
            name = re.fullmatch(r"(\w+)::(\w+)", part)
            if name:
                text += known[name.group(1)][name.group(2)]
            elif re.fullmatch(r"'[^'\\]*'", part):
                text += part[1:-1]
            else:
                raise KeyError(part)
        out.append(text)
    return out


def concatenation(expression, variables):
    """A PHP concatenation of literals, "strings with $variables" and $this->quote_status_list( $list )."""
    part = re.compile(r"""\s*("[^"]*"|'[^']*'|\$this->quote_status_list\(\s*\$(\w+)\s*\)|\$(\w+))\s*(\.|$)""")
    out, at = "", 0
    while at < len(expression):
        m = part.match(expression, at)
        if not m:
            raise KeyError(expression)
        token = m.group(1)
        if m.group(2):
            out += "'" + "', '".join(variables[m.group(2)]) + "'"
        elif m.group(3):
            out += variables[m.group(3)]
        elif token[0] == '"':
            out += re.sub(r"\$(\w+)", lambda v: variables[v.group(1)], token[1:-1])
        else:
            out += token[1:-1]
        at = m.end()
    return out


def status_clause(src, column, statuses, legacy):
    """get_status_clause() of the package, applied to one list."""
    body = method(src, "get_status_clause")
    returns = re.findall(r"""return\s+(["'][^;]*);""", body)
    first = re.search(r"\$clause\s*=\s*([^;]+);", body)
    quote = method(src, "quote_status_list")
    if len(returns) != 2 or not first or """return "'" . implode( "', '", array_map( 'esc_sql', $statuses ) ) . "'";""" not in quote:
        raise KeyError("get_status_clause")
    variables = {"status_column": column, "statuses": statuses, "legacy_statuses": legacy}
    if not set(legacy) <= set(statuses):
        return concatenation(returns[0], variables)
    variables["clause"] = concatenation(first.group(1), variables)
    variables["extra_statuses"] = [x for x in statuses if x not in legacy]
    return concatenation(returns[1], variables) if variables["extra_statuses"] else variables["clause"]


def reserved_stock_problems(woo):
    """The statements ReserveStock builds, for both order stores and several status lists, against the pattern in
    reserved-stock-batch.php. The statement with the own-holds exclusion is one we pass on unchanged, so only its default
    (off) is checked."""
    fix = "Update the pattern in runtime/php/reserved-stock-batch.php."
    ours = re.search(r"\$re\s*=\s*('(?:\\.|[^'\\])*')\s*;", read(os.path.join(HERE, "php", "reserved-stock-batch.php")))
    if not ours:
        return ["reserved stock statement: no $re pattern found in runtime/php/reserved-stock-batch.php. Update this check."]
    pattern = unquote(ours.group(1))
    pattern = re.compile(pattern[1 : pattern.rindex("/")])
    try:
        src = no_comments(read(os.path.join(woo, "src", "Checkout", "Helpers", "ReserveStock.php")))
        known = {
            name: constants(read(os.path.join(woo, "src", "Enums", name + ".php")))
            for name in ("OrderStatus", "OrderInternalStatus")
        }
    except OSError as e:
        return [f"reserved stock statement: {e.filename} is not in the package. {fix}"]
    shape = f"reserved stock statement: ReserveStock does not have the known shape. {fix}"
    body = method(src, "get_query_for_reserved_stock")
    sql = re.search(r'\$wpdb->prepare\(\s*"(.*?)"\s*,\s*\$product_id\s*,\s*\$exclude_order_id\s*\)', body, re.S)
    joins = re.findall(r'\$join\s*=\s*"([^"]*)"\s*;', body)
    columns = re.findall(r"\$status_column\s*=\s*'([^']*)'\s*;", body)
    own = method(src, "get_stale_own_holds_exclusion_clause")
    assigned = re.findall(r"\$query\s*([.+*/?-]*=)(?![=>])\s*([^;]*);", body)
    if not (
        sql
        and len(joins) == 2
        and len(columns) == 2
        and "$this->get_status_clause( $status_column, $this->get_counted_order_statuses() )" in body
        and [a[0] for a in assigned] == ["=", ".="]
        and assigned[1][1] == "$this->get_stale_own_holds_exclusion_clause( $product_id, $exclude_order_id, $status_column )"
        and re.search(r"apply_filters\(\s*'woocommerce_own_stock_hold_exclusion_threshold_minutes'\s*,\s*false\b", own)
    ):
        return [shape]
    try:
        found = re.search(r"const LEGACY_COUNTED_ORDER_STATUSES\s*=\s*array\((.*?)\);", src, re.S)
        known["LEGACY_COUNTED_ORDER_STATUSES"] = status_values(found.group(1), known) if found else []
        legacy = known["LEGACY_COUNTED_ORDER_STATUSES"]
        defaults = re.search(r"\$default_statuses\s*=\s*array\((.*?)\);", method(src, "get_counted_order_statuses"), re.S)
        counted = status_values(defaults.group(1), known) if defaults else []
        if not legacy or not counted:
            return [shape]
        lists = [counted, legacy, [x for x in counted if x not in legacy], counted + ["wc-a-custom_status"]]
        texts = []
        for join, column in zip(joins, columns):
            for statuses in lists:
                text = sql.group(1).replace("$join", join).replace("$where_status", status_clause(src, column, statuses, legacy))
                for var, value in (
                    ("{$wpdb->prefix}", "wp_"),
                    ("{$wpdb->posts}", "wp_posts"),
                    ("$wpdb->wc_reserved_stock", "wp_wc_reserved_stock"),
                ):
                    text = text.replace(var, value)
                texts.append(" ".join(text.replace("%d", "17").split()))
    except KeyError:
        return [shape]
    missed = [t for t in texts if not pattern.search(t)]
    return [f"reserved stock statement: ReserveStock now builds text that we do not match: {missed[0]} {fix}"] if missed else []


# #5061: every file of the package that ORDER_PATTERN finds (it builds a WC_Order, starts the checkout or names an order
# class), with the door that reaches it. A file that is not here stops the build: a person must see if a shopper can reach it, and if Turnstile and the other rules for
# order requests cover it. A route that only extends a class of these files must be here too.
ORDER_PATTERN = re.compile(
    r"new\s+\\?WC_Order\b|(?<!function )\b(?:wc_create_order|create_order_from_cart|process_checkout)\s*\(|->create_order\s*\("
    r"|new\s+\$\w*(?i:order)\w*|\b(?i:\w*order)\b\s*=\s*new\s+\$|Overrides\\Order\b|^use\s+\\?WC_Order\s+as\b",
    re.M,
)
ORDER_SITES = {
    # Shopper doors.
    "includes/class-wc-ajax.php": "classic checkout (wc-ajax=checkout); Turnstile covers it",
    "includes/class-wc-form-handler.php": "classic checkout without JavaScript (POST of the checkout page)",
    "includes/class-wc-checkout.php": "the classic checkout class",
    "src/StoreApi/Routes/V1/Checkout.php": "Store API wc/store/v1/checkout; Turnstile covers it",
    "src/StoreApi/Utilities/OrderController.php": "used by the Store API checkout and by UCP",
    "src/StoreApi/Routes/V1/Ucp/CheckoutSessionsComplete.php": "UCP wc/ucp/v1; off on a new store (woo-extras.php); Turnstile does not cover it",
    # Doors for a user with the right to create orders.
    "includes/rest-api/Controllers/Version1/class-wc-rest-orders-v1-controller.php": "REST wc/v1/orders",
    "includes/rest-api/Controllers/Version2/class-wc-rest-orders-v2-controller.php": "REST wc/v2/orders",
    "includes/rest-api/Controllers/Version3/class-wc-rest-orders-controller.php": "REST wc/v3/orders",
    "includes/rest-api/Controllers/Version1/class-wc-rest-order-refunds-v1-controller.php": "REST refunds; extends the order controller",
    "includes/rest-api/Controllers/Version2/class-wc-rest-network-orders-v2-controller.php": "REST orders of a network; extends the order controller",
    "includes/rest-api/Controllers/Version3/class-wc-rest-network-orders-controller.php": "REST orders of a network; extends the order controller",
    "includes/rest-api/Controllers/Version2/class-wc-rest-order-refunds-v2-controller.php": "REST refunds; extends the order controller",
    "includes/rest-api/Controllers/Version3/class-wc-rest-order-refunds-controller.php": "REST refunds; extends the order controller",
    "includes/rest-api/Controllers/Version3/class-wc-rest-refunds-controller.php": "REST wc/v3/refunds; extends the order controller",
    "src/Admin/API/Orders.php": "REST wc-analytics/orders; extends the order controller",
    "src/Internal/RestApi/Routes/V4/Orders/Controller.php": "REST wc/v4/orders",
    "src/Internal/Abilities/Domain/OrderCreate.php": "the order-create ability of the WordPress Abilities API",
    "src/Internal/Admin/Orders/PageController.php": "the new order screen of wp-admin; admin only",
    # Not a way to make a new order.
    "includes/class-wc-order-factory.php": "loads an order by its id",
    "src/Internal/DataStores/Orders/LegacyDataHandler.php": "copy between the two order stores",
    "src/Admin/Overrides/Order.php": "the order class of the reports",
    "src/Admin/API/Reports/Customers/DataStore.php": "reports; names the order class",
    "src/Admin/API/Reports/Orders/Stats/DataStore.php": "reports; names the order class",
    "src/Internal/Admin/Orders/MetaBoxes/CustomerHistory.php": "a box on the admin order screen",
    "src/Internal/Admin/Schedulers/OrdersScheduler.php": "the report import of existing orders",
    "includes/wc-core-functions.php": "the wc_create_order() and wc_update_order() functions",
    "src/Internal/DataStores/Orders/DataSynchronizer.php": "copy between the two order stores",
    "src/Internal/DataStores/Orders/OrdersTableDataStore.php": "loads orders",
    "src/Internal/RestApi/Routes/V4/Settings/Emails/Schema/EmailsSettingsSchema.php": "an empty object for the e-mail settings",
}
# A class that extends one of these files is itself a door.
ORDER_DOORS = re.compile(r"(rest-api/Controllers/Version\d/.*orders.*|StoreApi/Routes/.*|Routes/V4/Orders/Controller|Admin/API/Orders)\.php$")


def order_sites(woo):
    found, classes, where = set(), {}, {}
    for top in ("src", "includes", "packages"):
        for root, _, files in os.walk(os.path.join(woo, top)):
            for name in files:
                if not name.endswith(".php"):
                    continue
                path = os.path.join(root, name)
                relative = os.path.relpath(path, woo).replace(os.sep, "/")
                src = no_comments(read(path))
                if ORDER_PATTERN.search(src):
                    found.add(relative)
                before = set(classes)
                add_file(classes, src, path)
                for new in set(classes) - before:
                    where[new] = relative
    doors = {f for f in found if ORDER_DOORS.search(f)}
    for name, info in classes.items():
        parent, seen = info["parent"], set()
        while parent in classes and parent not in seen:
            seen.add(parent)
            if where.get(parent) in doors:
                found.add(where[name])
                break
            parent = classes[parent]["parent"]
    return found


def order_problems(woo):
    found = order_sites(woo)
    return [
        f"order doors: {f} now builds an order and is not in ORDER_SITES of runtime/woo-matches-check.py. "
        "Check who can reach it and if our rules for order requests cover it, then add it."
        for f in sorted(found - set(ORDER_SITES))
    ] + [
        f"order doors: {f} no longer builds an order. Update ORDER_SITES in runtime/woo-matches-check.py."
        for f in sorted(set(ORDER_SITES) - found)
    ]


def ucp_problems(woo):
    """php/woo-extras.php writes "no" before WooCommerce turns UCP on for a new store. That works only while WooCommerce
    turns it on from woocommerce_newly_installed, after our priority, and only when the option does not exist."""
    fix = "Update the UCP preset in runtime/php/woo-extras.php."
    ours = read(os.path.join(HERE, "php", "woo-extras.php"))
    option = re.search(r"add_option\(\s*'(woocommerce_feature_(\w+)_enabled)'\s*,\s*'no'", ours)
    hook = re.search(r"add_action\(\s*'woocommerce_newly_installed'\s*,.*?,\s*(\d+)\s*\)\s*;", ours, re.S)
    if not (option and hook):
        return ["UCP on a new store: no preset found in runtime/php/woo-extras.php. Update this check."]
    src = no_comments(read(os.path.join(woo, "includes", "class-wc-install.php")))
    theirs = re.search(
        r"add_action\(\s*'woocommerce_newly_installed'\s*,\s*array\(\s*__CLASS__\s*,\s*'enable_ai_shopping_for_newly_installed'\s*\)\s*,\s*(\d+)\s*\)", src
    )
    body = method(src, "enable_ai_shopping_for_newly_installed")
    feature = option.group(2)
    ok = (
        theirs
        and int(theirs.group(1)) > int(hook.group(1))
        and f"false === get_option( $feature_controller->feature_enable_option_name( '{feature}' ) )" in body
    )
    return [] if ok else [f"UCP on a new store: WooCommerce no longer turns it on in the way that our preset stops. {fix}"]


def first_two_arguments(src, start):
    """The first two arguments of the call whose '(' is just before start."""
    args, depth, begin, i = [], 0, start, start
    while i < len(src) and len(args) < 2:
        c = src[i]
        if c in "'\"":
            m = re.compile(r"""'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*\"""").match(src, i)
            i = m.end() if m else i + 1
            continue
        if c in "([":
            depth += 1
        elif c in ")]" and depth:
            depth -= 1
        elif depth == 0 and c in ",)":
            args.append(src[begin:i].strip())
            begin = i + 1
            if c == ")":
                break
        i += 1
    return args if len(args) == 2 else None


def php_classes(woo):
    """{full class name: {parent, values, calls}} for the package and its bundled packages."""
    classes = {}
    for top in ("src", "includes", "vendor/automattic", "packages"):
        for root, _, files in os.walk(os.path.join(woo, top)):
            for name in files:
                if not name.endswith(".php"):
                    continue
                raw = read(os.path.join(root, name))
                if "register_rest_route" not in raw and "rest_base" not in raw and "namespace" not in raw:
                    continue
                if "class " not in raw and "register_rest_route" not in raw:
                    continue
                add_file(classes, no_comments(raw), os.path.join(root, name))
    return classes


def add_file(classes, src, path):
    space = re.search(r"^\s*namespace\s+([\w\\]+)\s*;", src, re.M)
    space = space.group(1) + "\\" if space else ""
    uses = {}
    for full, alias in re.findall(r"^use\s+\\?([\w\\]+)(?:\s+as\s+(\w+))?\s*;", src, re.M):
        uses[alias or full.rsplit("\\", 1)[-1]] = full
    heads = list(re.finditer(r"^\s*(?:(?:abstract|final)\s+)*(?:class|trait)\s+(\w+)(?:\s+extends\s+(\\?[\w\\]+))?", src, re.M))
    spans = [(0, path, None)]
    for head in heads:
        name, parent = head.group(1), head.group(2)
        if parent:
            if parent.startswith("\\"):
                parent = parent[1:]
            else:
                first, _, rest = parent.partition("\\")
                parent = (uses[first] + ("\\" + rest if rest else "")) if first in uses else space + parent
        spans.append((head.start(), space + name, parent))
    for n, (begin, name, parent) in enumerate(spans):
        chunk = src[begin : spans[n + 1][0] if n + 1 < len(spans) else len(src)]
        values = {}
        for key, value in re.findall(r"(?:\$this->|(?:public|protected|private)\s+(?:static\s+)?\$)(namespace|rest_base)\s*=\s*('(?:\\.|[^'\\])*')\s*;", chunk):
            values.setdefault("$this->" + key, unquote(value))
        for key, value in re.findall(r"\bconst\s+(\w+)\s*=\s*('(?:\\.|[^'\\])*')\s*;", chunk):
            values.setdefault("self::" + key, unquote(value))
            values.setdefault("static::" + key, unquote(value))
        calls = []
        for call in re.finditer(r"\bregister_rest_route\s*\(", chunk):
            args = first_two_arguments(chunk, call.end())
            if args:
                calls.append(args)
        classes[name] = {"parent": parent, "values": values, "calls": calls}


def evaluate(expression, values):
    """A concatenation of literals, $this->namespace, $this->rest_base and class constants; None when it is anything else."""
    part = re.compile(r"""\s*('(?:\\.|[^'\\])*'|"[^"$]*"|\$this->(?:namespace|rest_base)|(?:self|static)::\w+)\s*(\.|$)""")
    out, at = "", 0
    while at < len(expression):
        m = part.match(expression, at)
        if not m:
            return None
        token = m.group(1)
        if token[0] in "'\"":
            out += unquote(token)
        elif token in values:
            out += values[token]
        else:
            return None
        at = m.end()
    return out


def registered_routes(woo):
    classes = php_classes(woo)
    routes = set()
    for name, info in classes.items():
        chain, seen = [], set()
        while name in classes and name not in seen:
            seen.add(name)
            chain.append(classes[name])
            name = classes[name]["parent"]
        values = {}
        for link in reversed(chain):
            values.update(link["values"])
        for link in chain:
            for namespace, route in link["calls"]:
                namespace, route = evaluate(namespace, values), evaluate(route, values)
                if namespace and route:
                    routes.add("/" + namespace.strip("/") + "/" + route.strip("/"))
    return routes


def preloaded_paths():
    src = no_comments(read(os.path.join(HERE, "php", "wc-admin-preload.php")))
    fn = re.search(r"function pf_wc_admin_preload_paths\(.*?\n\}", src, re.S)
    literals = re.findall(r"'(/[\w-]+/[^']*)'", fn.group(0) if fn else "")
    return sorted({p.split("?")[0] for p in literals})


def route_problems(woo):
    paths = preloaded_paths()
    if not paths:
        return ["preloaded REST route: no path found in runtime/php/wc-admin-preload.php. Update this check."]
    patterns = []
    for route in registered_routes(woo):
        try:
            patterns.append(re.compile(route))
        except re.error:
            pass
    return [
        f"preloaded REST route: the package source registers no route for {p}. Update the list in runtime/php/wc-admin-preload.php."
        for p in paths
        if not any(r.fullmatch(p) for r in patterns)
    ]


def main():
    if len(sys.argv) != 2 or not os.path.isfile(os.path.join(sys.argv[1], "woocommerce.php")):
        sys.exit("usage: woo-matches-check.py <the woocommerce plugin directory>")
    woo = sys.argv[1]
    results = [placeholder_problems(woo), reserved_stock_problems(woo), route_problems(woo), order_problems(woo), ucp_problems(woo)]
    for problem in (p for group in results for p in group):
        print(f"woo-matches-check: {problem}", file=sys.stderr)
    print(f"woo-matches-check: {sum(not r for r in results)} of {len(results)} matches found in the pinned WooCommerce")
    sys.exit(1 if any(results) else 0)


if __name__ == "__main__":
    main()
