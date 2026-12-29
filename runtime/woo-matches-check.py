#!/usr/bin/env python3
"""#4974: three places of ours match WooCommerce by name or by text. Check each against the pinned package.

  python3 -I woo-matches-check.py <the woocommerce plugin directory>

The expected values are read from our own three files, never copied here. Exit 1 names the match and what to update.

The limit of the route check: it reads register_rest_route() calls, $namespace, $rest_base and class parents in the
package source. It proves that the source declares a route for the path. It does not prove that WooCommerce loads that
controller at run time, that the current user is permitted, or that a query string or a route parameter value (for
example a setting id) is known. A route whose arguments are computed at run time cannot be proved and fails the check.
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


def reserved_stock_problems(woo):
    """The statement ReserveStock builds, in both forms, against the pattern in reserved-stock-batch.php."""
    fix = "Update the pattern in runtime/php/reserved-stock-batch.php."
    ours = re.search(r"\$re\s*=\s*('(?:\\.|[^'\\])*')\s*;", read(os.path.join(HERE, "php", "reserved-stock-batch.php")))
    if not ours:
        return ["reserved stock statement: no $re pattern found in runtime/php/reserved-stock-batch.php. Update this check."]
    pattern = unquote(ours.group(1))
    pattern = re.compile(pattern[1 : pattern.rindex("/")])
    try:
        src = no_comments(read(os.path.join(woo, "src", "Checkout", "Helpers", "ReserveStock.php")))
        enum = read(os.path.join(woo, "src", "Enums", "OrderInternalStatus.php"))
    except OSError as e:
        return [f"reserved stock statement: {e.filename} is not in the package. {fix}"]
    fn = re.search(r"function get_query_for_reserved_stock\(.*?\n\t\}", src, re.S)
    body = fn.group(0) if fn else ""
    sql = re.search(r'\$wpdb->prepare\(\s*"(.*?)"\s*,\s*\$product_id\s*,\s*\$exclude_order_id\s*\)', body, re.S)
    joins = re.findall(r'\$join\s*=\s*"([^"]*)"\s*;', body)
    wheres = re.findall(r'\$where_status\s*=\s*"([^"]*)"\s*;', body)
    pending = re.search(r"const PENDING\s*=\s*'([^']*)'", enum)
    if not (sql and pending and len(joins) == 2 and len(wheres) == 2):
        return [f"reserved stock statement: ReserveStock::get_query_for_reserved_stock() does not have the known shape. {fix}"]
    problems = []
    for join, where in zip(joins, wheres):
        text = sql.group(1).replace("$join", join).replace("$where_status", where)
        for var, value in (
            ("{$wpdb->prefix}", "wp_"),
            ("{$wpdb->posts}", "wp_posts"),
            ("$wpdb->wc_reserved_stock", "wp_wc_reserved_stock"),
            ("$pending", pending.group(1)),
        ):
            text = text.replace(var, value)
        text = text.replace("%d", "17")
        if not pattern.search(" ".join(text.split())):
            problems.append(f"reserved stock statement: ReserveStock now builds text that we do not match: {' '.join(text.split())} {fix}")
    return problems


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
    results = [placeholder_problems(woo), reserved_stock_problems(woo), route_problems(woo)]
    for problem in (p for group in results for p in group):
        print(f"woo-matches-check: {problem}", file=sys.stderr)
    print(f"woo-matches-check: {sum(not r for r in results)} of 3 matches found in the pinned WooCommerce")
    sys.exit(1 if any(results) else 0)


if __name__ == "__main__":
    main()
