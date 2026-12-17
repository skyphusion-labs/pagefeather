const encoder = new TextEncoder();
const markerKey = '_pf_wasi_revision';

function sqlText(value) {
  const hex = Array.from(encoder.encode(value), byte => byte.toString(16).padStart(2, '0')).join('');
  return `CONVERT(X'${hex}' USING utf8mb4)`;
}

function validTitle(value) {
  return typeof value === 'string' && value.length > 0
    && encoder.encode(value).length <= 1024 && !value.includes('\0');
}

function validRevision(value) {
  return typeof value === 'string' && /^[0-9a-f]{32}$/.test(value);
}

export function validFixtureUpdate(input) {
  const { postId, metaId, title, expected, revision } = input ?? {};
  return Number.isSafeInteger(postId) && postId >= 1
    && Number.isSafeInteger(metaId) && metaId >= 1 && validTitle(title)
    && validRevision(expected) && validRevision(revision) && revision !== expected;
}

// Prepared by the disposable fixture installer. Both tables must use InnoDB.
// The metadata row is an optimistic concurrency guard for this fixture post.
export async function updateFixturePost(input, open) {
  if (!validFixtureUpdate(input)) return { status: 400, result: { ok: false, outcome: 'invalid' } };
  const { postId, metaId, title, expected, revision } = input;

  let connection;
  let committing = false;
  try {
    connection = await open();
    await connection.query('START TRANSACTION');
    // Lock the post before updating its metadata. This is the same order for every caller.
    const post = await connection.query(
      `SELECT ID FROM wp_posts WHERE ID = ${postId} AND post_type = 'post' FOR UPDATE`,
    );
    if (post.rows.length !== 1) {
      await connection.query('ROLLBACK');
      return { status: 409, result: { ok: false, outcome: 'conflict' } };
    }
    await connection.query(`UPDATE wp_posts SET post_title = ${sqlText(title)} WHERE ID = ${postId}`);
    const updated = await connection.query(
      `UPDATE wp_postmeta SET meta_value = ${sqlText(revision)}
       WHERE meta_id = ${metaId} AND post_id = ${postId}
       AND meta_key = '${markerKey}' AND BINARY meta_value = ${sqlText(expected)}`,
    );
    if (updated.affectedRows !== 1) {
      await connection.query('ROLLBACK');
      return { status: 409, result: { ok: false, outcome: 'conflict' } };
    }
    committing = true;
    await connection.query('COMMIT');
    return { status: 200, result: { ok: true, outcome: 'committed', revision } };
  } catch {
    // Closing without COMMIT abandons pending changes. A lost COMMIT reply needs readback.
    return { status: committing ? 502 : 424, result: { ok: false, outcome: committing ? 'unknown' : 'aborted' } };
  } finally {
    await connection?.destroy();
  }
}
