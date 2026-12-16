<?php
			$seed = file_get_contents( dirname( ABSPATH ) . '/fixture.sql' );
			if ( false === $seed ) {
				throw new RuntimeException( 'The WordPress database seed is missing.' );
			}
			$pdo = new PDO( 'sqlite::memory:', null, null, array( PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION ) );
			$pdo->exec( $seed );
			if ( defined( 'PF_WASI_SNAPSHOT' ) ) {
				pf_wasi_restore_snapshot( $pdo, PF_WASI_SNAPSHOT );
			}
			$options['sqlite_pdo'] = $pdo;
