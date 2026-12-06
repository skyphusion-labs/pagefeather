import io, sys
eng = sys.argv[1]
s = io.open(eng, encoding="utf-8").read()
# 1. static cache props
o1 = "\tprivate $last_sqlite_queries = array();\n"
n1 = ("\tprivate $last_sqlite_queries = array();\n\n"
      "\t// AST cache (build-time patch, issue #173): per-request (php-wasm clears\n"
      "\t// userland state between requests), keyed on sql_mode + version + the raw\n"
      "\t// MySQL string. The AST is read-only after parse, so it is reused directly\n"
      "\t// (no clone). BOOTSTRAP_AST_CACHE='off' bypasses. Bounded FIFO.\n"
      "\tpublic static $ast_cache = array();\n"
      "\tpublic static $ast_cache_hits = 0;\n"
      "\tpublic static $ast_cache_misses = 0;\n"
      "\tpublic static $ast_cache_cap = 512;\n"
      "\n"
      "\t// hb1202 (#1603): the cache does not hold ASTs on the admin and REST paths. Its win is the storefront and the Store API\n"
      "\t// checkout (#173: 58 percent of a checkout's queries repeat); on a wp-admin page 8 percent repeat, on a REST batch create\n"
      "\t// the new statements are unique, and each held AST costs about 38 KiB of the heap until the request ends (measured\n"
      "\t// 3 to 15 MiB at the peak of the dashboard and a 5 product batch). Decided per statement, no state carries over: the\n"
      "\t// admin (WP_ADMIN, /wp-admin/, admin-ajax), and REST however it was asked: REST_REQUEST once WordPress defined it, or a\n"
      "\t// rest_route in $_POST or $_GET (the POST body AND the query string, as WordPress resolves it; never $_REQUEST, it holds cookies here), or /wp-json/. The Store API\n"
      "\t// (a route under /wc/store, by the same sources) keeps the cache. A wrong guess only turns the cache on or off.\n"
      "\tpublic static function ast_cache_skip() {\n"
      "\t\t$u = isset( $_SERVER['REQUEST_URI'] ) ? (string) $_SERVER['REQUEST_URI'] : '';\n"
      "\t\t// $_POST then $_GET, never $_REQUEST: on this engine $_REQUEST also holds the cookies.\n"
      "\t\t$rr = isset( $_POST['rest_route'] ) ? $_POST['rest_route'] : ( isset( $_GET['rest_route'] ) ? $_GET['rest_route'] : null );\n"
      "\t\t$r  = is_string( $rr ) ? ltrim( $rr, '/' ) : '';\n"
      "\t\tif ( false !== strpos( $u, '/wc/store' ) || 0 === strpos( $r, 'wc/store' ) ) {\n"
      "\t\t\treturn false;\n"
      "\t\t}\n"
      "\t\treturn ( defined( 'WP_ADMIN' ) && WP_ADMIN ) || ( defined( 'REST_REQUEST' ) && REST_REQUEST ) || null !== $rr || false !== strpos( $u, '/wp-admin/' ) || false !== strpos( $u, '/wp-json/' );\n"
      "\t}\n")
if s.count(o1) != 1: sys.exit("props count %d" % s.count(o1))
s = s.replace(o1, n1)
# 2. cache-aware parse block
o2 = ("\t\t\t// Parse the MySQL query.\n"
      "\t\t\t$parser = $this->create_parser( $query );\n"
      "\t\t\t$parser->next_query();\n"
      "\t\t\t$ast = $parser->get_query_ast();\n"
      "\t\t\tif ( null === $ast ) {\n"
      "\t\t\t\tthrow $this->new_driver_exception( 'Failed to parse the MySQL query.' );\n"
      "\t\t\t}\n"
      "\n"
      "\t\t\tif ( $parser->next_query() ) {\n"
      "\t\t\t\tthrow $this->new_driver_exception( 'Multi-query is not supported.' );\n"
      "\t\t\t}\n")
n2 = ("\t\t\t// Parse the MySQL query, through the AST cache (issue #173).\n"
      "\t\t\t$ast_off = ( defined( 'BOOTSTRAP_AST_CACHE' ) && 'off' === BOOTSTRAP_AST_CACHE ) || self::ast_cache_skip();\n"
      "\t\t\t$ast_key = implode( ',', $this->get_active_sql_mode_names() ) . \"\\x1e\" . $this->mysql_version . \"\\x1e\" . $query;\n"
      "\t\t\tif ( ! $ast_off && isset( self::$ast_cache[ $ast_key ] ) ) {\n"
      "\t\t\t\t$ast = self::$ast_cache[ $ast_key ];\n"
      "\t\t\t\t++self::$ast_cache_hits;\n"
      "\t\t\t} else {\n"
      "\t\t\t\t$parser = $this->create_parser( $query );\n"
      "\t\t\t\t$parser->next_query();\n"
      "\t\t\t\t$ast = $parser->get_query_ast();\n"
      "\t\t\t\tif ( null === $ast ) {\n"
      "\t\t\t\t\tthrow $this->new_driver_exception( 'Failed to parse the MySQL query.' );\n"
      "\t\t\t\t}\n"
      "\t\t\t\tif ( $parser->next_query() ) {\n"
      "\t\t\t\t\tthrow $this->new_driver_exception( 'Multi-query is not supported.' );\n"
      "\t\t\t\t}\n"
      "\t\t\t\t++self::$ast_cache_misses;\n"
      "\t\t\t\tif ( ! $ast_off ) {\n"
      "\t\t\t\t\tif ( count( self::$ast_cache ) >= self::$ast_cache_cap ) {\n"
      "\t\t\t\t\t\tarray_shift( self::$ast_cache );\n"
      "\t\t\t\t\t}\n"
      "\t\t\t\t\tself::$ast_cache[ $ast_key ] = $ast;\n"
      "\t\t\t\t}\n"
      "\t\t\t}\n")
if s.count(o2) != 1: sys.exit("parse block count %d" % s.count(o2))
s = s.replace(o2, n2)
io.open(eng, "w", encoding="utf-8").write(s)
print("AST cache patch applied")
