import { createHash, timingSafeEqual } from 'node:crypto';
import { BeginTransactionCommand, CommitTransactionCommand, ExecuteStatementCommand,
  RDSDataClient, RollbackTransactionCommand } from '@aws-sdk/client-rds-data';
import { mysqlRelay } from '../wasi-edge/mysql-bridge.mjs';
import { validFixtureUpdate } from '../wasi-edge/mysql-transaction.mjs';

const client = new RDSDataClient({ maxAttempts: 1 });
const binaryTypes = new Set([-4, -3, -2, 2004]);

function connection(database) {
  let transactionId;
  async function settle(command) {
    const id = transactionId;
    if (id) {
      await client.send(new command({ resourceArn: database.resourceArn, secretArn: database.secretArn, transactionId: id }));
      transactionId = undefined;
    }
  }
  return {
    async query(sql) {
      if (sql === 'START TRANSACTION' || sql === 'START TRANSACTION READ ONLY') {
        if (transactionId) throw new Error('A transaction is already active');
        ({ transactionId } = await client.send(new BeginTransactionCommand(database)));
        return {};
      }
      if (sql === 'COMMIT') return settle(CommitTransactionCommand);
      if (sql === 'ROLLBACK') return settle(RollbackTransactionCommand);
      const reply = await client.send(new ExecuteStatementCommand({
        ...database, transactionId, sql, includeResultMetadata: true,
        resultSetOptions: { decimalReturnType: 'STRING', longReturnType: 'STRING' },
      }));
      if (!reply.columnMetadata?.length) {
        return { kind: 'ok', affectedRows: reply.numberOfRecordsUpdated || 0, insertId: 0 };
      }
      const columns = reply.columnMetadata.map(field => ({
        name: field.label || field.name, characterSet: binaryTypes.has(field.type) ? 63 : 0,
      }));
      const rows = (reply.records ?? []).map(row => row.map(field => {
        if (field.isNull) return null;
        return field.blobValue ?? Buffer.from(String(field.stringValue ?? field.longValue
          ?? field.doubleValue ?? Number(field.booleanValue)));
      }));
      return { kind: 'rows', columns, rows };
    },
    async destroy() {
      try {
        await settle(RollbackTransactionCommand);
      } catch {
        // An already-expired transaction has no further state to release.
      }
    },
  };
}

const updateSql = `UPDATE wp_posts AS p
JOIN wp_postmeta AS m ON m.post_id = p.ID
SET p.post_title = :title, m.meta_value = :revision
WHERE p.ID = :postId AND p.post_type = 'post' AND m.meta_id = :metaId
  AND m.meta_key = '_pf_wasi_revision' AND BINARY m.meta_value = :expected`;

async function updateFixture(database, input) {
  if (!validFixtureUpdate(input)) return { status: 400, result: { ok: false, outcome: 'invalid' } };
  const { postId, metaId, title, expected, revision } = input;
  // One InnoDB statement updates both rows and checks the previous revision.
  const parameters = [
    { name: 'postId', value: { longValue: postId } },
    { name: 'metaId', value: { longValue: metaId } },
    ...Object.entries({ title, expected, revision }).map(([name, stringValue]) => ({ name, value: { stringValue } })),
  ];
  try {
    const reply = await client.send(new ExecuteStatementCommand({ ...database, sql: updateSql, parameters }));
    return reply.numberOfRecordsUpdated > 0
      ? { status: 200, result: { ok: true, outcome: 'committed', revision } }
      : { status: 409, result: { ok: false, outcome: 'conflict' } };
  } catch {
    // A transport failure can occur after an autocommit reached Aurora.
    return { status: 502, result: { ok: false, outcome: 'unknown' } };
  }
}

export async function handler(event) {
  const method = event.requestContext.http.method;
  const path = event.rawPath;
  const missing = { statusCode: 404, headers: { 'cache-control': 'private, no-store' }, body: '' };
  if (method !== 'POST' || (path !== '/fixture/mysql' && path !== '/fixture/mysql/transaction')) return missing;
  const auth = event.headers?.authorization ?? '';
  const expected = Buffer.from(process.env.BEARER_HASH ?? '', 'hex');
  const claimed = createHash('sha256').update(auth).digest();
  if (claimed.length !== expected.length || !timingSafeEqual(claimed, expected)
      || !(Date.now() < Number(process.env.EXPIRES) * 1000)) return missing;

  const database = { resourceArn: process.env.CLUSTER_ARN, secretArn: process.env.SECRET_ARN,
    database: process.env.FIXTURE_DATABASE };
  const body = event.isBase64Encoded ? Buffer.from(event.body ?? '', 'base64') : event.body ?? '';
  const request = new Request('https://relay.invalid' + path, { method, body });
  const reply = await mysqlRelay(request, {
    open: async () => connection(database),
    authenticate: () => true,
    write: (input) => updateFixture(database, input),
    transactions: true,
  });
  return { statusCode: reply.status, headers: Object.fromEntries(reply.headers), body: await reply.text() };
}
