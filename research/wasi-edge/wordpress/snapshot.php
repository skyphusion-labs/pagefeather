<?php
// Both sides use the same seeded schema. Restore the saved rows before WordPress loads.
function pf_wasi_snapshot_tables(PDO $pdo): array
{
    return $pdo->query("SELECT name FROM sqlite_schema WHERE type = 'table' AND name GLOB 'wp_*' ORDER BY name")
        ->fetchAll(PDO::FETCH_COLUMN);
}

function pf_wasi_snapshot_identifier(string $name): string
{
    return '"' . str_replace('"', '""', $name) . '"';
}

function pf_wasi_restore_snapshot(PDO $pdo, string $encoded): void
{
    $rows = json_decode($encoded, true, 16, JSON_THROW_ON_ERROR);
    if (array_keys($rows) !== pf_wasi_snapshot_tables($pdo)) {
        throw new RuntimeException('Snapshot does not match the fixture schema');
    }
    $pdo->beginTransaction();
    foreach ($rows as $table => $values) {
        $name = pf_wasi_snapshot_identifier($table);
        $pdo->exec("DELETE FROM $name");
        $columns = $pdo->query("PRAGMA table_info($name)")->fetchAll(PDO::FETCH_COLUMN, 1);
        $placeholders = implode(', ', array_fill(0, count($columns), '?'));
        $insert = $pdo->prepare("INSERT INTO $name VALUES ($placeholders)");
        foreach ($values as $row) {
            if (!is_array($row) || count($row) !== count($columns)) {
                throw new RuntimeException('Snapshot row does not match the fixture schema');
            }
            foreach ($row as $index => $value) {
                $type = match (true) {
                    is_int($value) => PDO::PARAM_INT,
                    $value === null => PDO::PARAM_NULL,
                    default => PDO::PARAM_STR,
                };
                $insert->bindValue($index + 1, $value, $type);
            }
            $insert->execute();
        }
    }
    $pdo->commit();
}

function pf_wasi_export_snapshot(PDO $pdo): string
{
    $snapshot = [];
    foreach (pf_wasi_snapshot_tables($pdo) as $table) {
        $name = pf_wasi_snapshot_identifier($table);
        $snapshot[$table] = $pdo->query("SELECT * FROM $name")->fetchAll(PDO::FETCH_NUM);
    }
    return json_encode($snapshot, JSON_THROW_ON_ERROR);
}
