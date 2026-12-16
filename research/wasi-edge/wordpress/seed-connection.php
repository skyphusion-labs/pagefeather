<?php
			$seed = file_get_contents( dirname( ABSPATH ) . '/fixture.sql' );
			if ( false === $seed ) {
				throw new RuntimeException( 'The WordPress database seed is missing.' );
			}
			$pdo = new PDO( 'sqlite::memory:', null, null, array( PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION ) );
			$pdo->exec( $seed );
			$options['sqlite_pdo'] = $pdo;
