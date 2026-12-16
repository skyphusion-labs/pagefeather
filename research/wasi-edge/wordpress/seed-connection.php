<?php
			$pf_seed_started = defined( 'PF_WASI_MEASURE_SEED' ) ? hrtime( true ) : null;
			$pdo = new PDO( 'sqlite::memory:', null, null, array( PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION ) );
			if ( function_exists( 'pf_wasi_load_sqlite_seed' ) ) {
				if ( ! pf_wasi_load_sqlite_seed( $pdo ) ) {
					throw new RuntimeException( 'The binary WordPress database seed could not be loaded.' );
				}
			} else {
				$seed = file_get_contents( dirname( ABSPATH ) . '/fixture.sql' );
				if ( false === $seed ) {
					throw new RuntimeException( 'The WordPress database seed is missing.' );
				}
				$pdo->exec( $seed );
			}
			if ( null !== $pf_seed_started ) {
				define( 'PF_WASI_SEED_NS', hrtime( true ) - $pf_seed_started );
			}
			if ( defined( 'PF_WASI_SNAPSHOT' ) ) {
				pf_wasi_restore_snapshot( $pdo, PF_WASI_SNAPSHOT );
			}
			$options['sqlite_pdo'] = $pdo;
