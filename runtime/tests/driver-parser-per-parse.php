<?php
// Run by driver-parser-per-parse.test.mjs (pagefeather#5202): php driver-parser-per-parse.php <plugin dir>
// PHP runs a destructor when it collects garbage, also in the middle of a parse, and a destructor can run a query. The
// stand-in here does the same thing at a fixed place: the parser reads grammar->rules[] at each step, so the array is
// wrapped, and the wrapper runs a nested query at the Nth read. It prints one JSON object with every result.
error_reporting( E_ALL & ~E_DEPRECATED );
ini_set( 'display_errors', '0' ); // a disturbed parser reads past its tokens and warns

require $argv[1] . '/wp-includes/database/load.php';

class Rules_With_A_Query implements ArrayAccess {
	public $rules;
	public $reads = 0;
	public $at    = 0;
	public $run;
	public function __construct( array $rules ) {
		$this->rules = $rules;
	}
	public function offsetGet( $key ): mixed {
		if ( ++$this->reads === $this->at ) {
			$this->at = 0;
			( $this->run )();
		}
		return $this->rules[ $key ];
	}
	public function offsetExists( $key ): bool {
		return isset( $this->rules[ $key ] );
	}
	public function offsetSet( $key, $value ): void {}
	public function offsetUnset( $key ): void {}
}

function new_driver(): array {
	$dbh = new WP_MySQL_On_SQLite( 'mysql-on-sqlite:path=:memory:;dbname=wp' );
	$dbh->query( 'CREATE TABLE t (id int primary key, v int)' );
	$dbh->query( 'INSERT INTO t VALUES (1,10),(2,20),(3,30)' );
	$grammar = ( new ReflectionProperty( 'WP_MySQL_On_SQLite', 'mysql_grammar' ) )->getValue();
	if ( ! $grammar->rules instanceof Rules_With_A_Query ) {
		$grammar->rules = new Rules_With_A_Query( $grammar->rules );
	}
	WP_MySQL_On_SQLite::$ast_cache = array();
	return array( $dbh, $grammar->rules );
}

function answer( WP_MySQL_On_SQLite $dbh, string $sql ): array {
	try {
		$stmt = $dbh->query( $sql );
		return array( $stmt->rowCount(), $stmt->fetchAll( PDO::FETCH_ASSOC ) );
	} catch ( Throwable $e ) {
		return array( 'error', $e->getMessage() );
	}
}

// Name => statements before, the statement, the statement that shows what it did.
$cases = array(
	'delete'     => array( array(), 'DELETE FROM t WHERE id > 0 ORDER BY id LIMIT 1', 'SELECT id, v FROM t ORDER BY id' ),
	'alter'      => array( array(), 'ALTER TABLE t ADD COLUMN w int', 'SHOW COLUMNS FROM t' ),
	'update'     => array( array(), 'UPDATE t SET v = v + 1 WHERE id = 2', 'SELECT id, v FROM t ORDER BY id' ),
	'columnName' => array( array(), 'SELECT v + 1 FROM t WHERE id = 2', null ),
	'foundRows'  => array( array( 'SELECT SQL_CALC_FOUND_ROWS * FROM t LIMIT 1' ), 'SELECT FOUND_ROWS()', null ),
	'set'        => array( array(), 'SET @a = 1', null ),
);

$out = array();
foreach ( $cases as $name => list( $before, $sql, $check ) ) {
	$run = function ( $at ) use ( $before, $sql, $check ) {
		list( $dbh, $rules ) = new_driver();
		foreach ( $before as $statement ) {
			$dbh->query( $statement );
		}
		$ran          = false;
		$rules->reads = 0;
		$rules->at    = $at;
		$rules->run   = function () use ( $dbh, &$ran ) {
			$ran = true;
			$dbh->query( 'SELECT 7 AS nested' )->fetchAll();
		};
		$answer = answer( $dbh, $sql );
		$reads  = $rules->reads;
		$rules->at = 0;
		return array( 'answer' => $answer, 'left' => null === $check ? null : answer( $dbh, $check )[1], 'ran' => $ran, 'reads' => $reads );
	};
	$alone = $run( 0 );
	// Three fixed places: early in the parse, half way, and at the last step.
	$at = array( 4, intdiv( $alone['reads'], 2 ), $alone['reads'] );
	$out[ $name ] = array( 'alone' => $alone, 'nested' => array_map( $run, $at ) );
}

// The tree of a parse goes into the AST cache under the text of the statement: run it again in the same request.
list( $dbh, $rules ) = new_driver();
$sql          = 'DELETE FROM t WHERE id > 0 ORDER BY id LIMIT 1';
$rules->reads = 0;
$rules->at    = 4;
$rules->run   = function () use ( $dbh ) {
	$dbh->query( 'SELECT 7 AS nested' )->fetchAll();
};
$hits         = WP_MySQL_On_SQLite::$ast_cache_hits;
$out['again'] = array(
	'first'  => answer( $dbh, $sql ),
	'second' => answer( $dbh, $sql ),
	'hits'   => WP_MySQL_On_SQLite::$ast_cache_hits - $hits,
	'left'   => answer( $dbh, 'SELECT id FROM t ORDER BY id' )[1],
);

echo json_encode( $out );
