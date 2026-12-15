// The pinned SQLite translator reads these projections while translating core
// WordPress writes. Batch them for the hot tables in the local HTTP rehearsal.
const tables = ['wp_options', 'wp_postmeta', 'wp_posts', 'wp_term_relationships', 'wp_term_taxonomy'];
const metadata = '_wp_sqlite_mysql_information_schema_';
const projections = [
	['tables', '1', false],
	['columns', 'LOWER(column_name) AS COLUMN_NAME, is_nullable, column_default, data_type, extra', true],
	['columns', 'LOWER(column_name) AS COLUMN_NAME, is_nullable, data_type, column_default, extra', false],
	['columns', 'column_name AS `Field`, column_type AS `Type`, collation_name AS `Collation`, is_nullable AS `Null`, column_key AS `Key`, column_default AS `Default`, extra AS `Extra`, privileges AS `Privileges`, column_comment AS `Comment`', true],
];
const forms = new Map(projections.map(([kind, fields, ordered], index) => [
	`SELECT ${fields} FROM \`${metadata}${kind}\` WHERE table_schema = ? AND table_name = ?${ordered ? ' ORDER BY ordinal_position' : ''}`,
	index,
]));
const ordinaryWrite = /^(?:INSERT(?: OR (?:IGNORE|REPLACE|ABORT|FAIL|ROLLBACK))? INTO|REPLACE INTO|UPDATE|DELETE FROM) `?(wp_[a-z_]+)`?(?=\s|\()/i;
const maximumRows = 512;

function schemaStatements(schema) {
	return [
		['SELECT 1 FROM sqlite_schema WHERE type = ? UNION ALL SELECT 1 FROM sqlite_temp_schema WHERE type = ? LIMIT 1', ['trigger', 'trigger']],
		...projections.map(([kind, fields, ordered]) => [
			`SELECT table_name, ${fields} FROM \`${metadata}${kind}\` WHERE table_schema = ? AND table_name IN (${tables.map(() => '?').join(', ')})${ordered ? ' ORDER BY table_name, ordinal_position' : ''} LIMIT ${maximumRows + 1}`,
			[schema, ...tables],
		]),
	];
}

export function createSchemaPrefetch(load) {
	let snapshot = null;
	let disabled = false;

	function accept(schema, results) {
		const [triggers, ...projectionsByTable] = results;
		// A trigger could change metadata on an otherwise ordinary write.
		// Let SQLite apply its own collation to noncanonical table names.
		if (triggers?.rows?.length !== 0 || projectionsByTable.length !== projections.length ||
			projectionsByTable.some((result) => !result?.cols?.length || !Array.isArray(result.rows) || result.rows.length > maximumRows ||
				result.rows.some(([name]) => name?.type !== 'text' || !tables.includes(name.value)))) {
			return false;
		}
		snapshot = { schema, results: projectionsByTable };
		return true;
	}

	return {
		startupStatements(schema) {
			return schemaStatements(schema);
		},
		prime(schema, results) {
			if (results.length && !accept(schema, results)) disabled = true;
		},
		async read(sql, params) {
			const form = forms.get(sql);
			if (disabled || form === undefined || params.length !== 2 || typeof params[0] !== 'string' || !tables.includes(params[1])) {
				return null;
			}
			const [schema, table] = params;
			if (!snapshot || snapshot.schema !== schema) {
				const results = await load(schemaStatements(schema));
				if (!accept(schema, results)) {
					disabled = true;
					return null;
				}
			}

			const result = snapshot.results[form];
			return {
				...result,
				cols: result.cols.slice(1),
				rows: result.rows.filter(([name]) => name.value === table).map((row) => row.slice(1)),
			};
		},
		beforeStatement(sql) {
			// The pinned metadata tables have no foreign keys into the ordinary
			// WordPress data tables. Unknown writes and DDL invalidate the snapshot.
			const write = ordinaryWrite.exec(sql);
			if (!/^SELECT\b/i.test(sql) && (!write || !tables.includes(write[1].toLowerCase()))) {
				snapshot = null;
			}
		},
		invalidate() { snapshot = null; },
		reset() {
			snapshot = null;
			disabled = false;
		},
	};
}
