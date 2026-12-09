<?php
/**
 * The engine source as text (#1994): runtime/index.js, then each runtime/index/*.mjs in sorted name
 * order, joined with a newline. Same contract as engine-src.mjs and engine-src.sh. A missing or
 * empty runtime/index/ gives index.js, byte for byte.
 *
 * @param string $runtime_dir The directory holding index.js.
 */
function engine_src( $runtime_dir ) {
	$parts = array( file_get_contents( $runtime_dir . '/index.js' ) );
	$names = is_dir( $runtime_dir . '/index' ) ? scandir( $runtime_dir . '/index' ) : array();
	sort( $names, SORT_STRING );
	foreach ( $names as $n ) {
		if ( '.mjs' === substr( $n, -4 ) ) {
			$parts[] = file_get_contents( $runtime_dir . '/index/' . $n );
		}
	}
	return implode( "\n", $parts );
}
