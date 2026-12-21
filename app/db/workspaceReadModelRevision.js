// Every write that can change what a workspace reads advances its revision.
// Cache keys and API ETags carry the revision, so readers move to fresh
// entries on their own and nothing is invalidated by hand.

const DEFAULT_TIMEZONE = "America/Los_Angeles";

function revisionText(value) {
  return value === undefined || value === null ? null : String(value);
}

/**
 * Returns the workspace revision as a lossless decimal string and the
 * workspace timezone, creating revision one on first use.
 */
export async function readWorkspaceReadModelVersion(db, workspaceId) {
  const read = () =>
    db.query(
      `
        SELECT revision_row.revision, workspace.timezone
        FROM workspaces workspace
        LEFT JOIN workspace_read_model_revisions revision_row
          ON revision_row.workspace_id = workspace.id
        WHERE workspace.id = $1
      `,
      [workspaceId],
    );
  let row = (await read()).rows[0];
  if (!row) throw new Error(`Workspace ${workspaceId} does not exist`);
  if (row.revision == null) {
    await db.query(
      `
        INSERT INTO workspace_read_model_revisions (workspace_id)
        VALUES ($1)
        ON CONFLICT (workspace_id) DO NOTHING
      `,
      [workspaceId],
    );
    row = (await read()).rows[0];
  }
  const revision = revisionText(row?.revision);
  if (revision === null) {
    throw new Error(`Failed to read revision for workspace ${workspaceId}`);
  }
  return { revision, timezone: row.timezone || DEFAULT_TIMEZONE };
}

export async function bumpWorkspaceReadModelRevision(db, workspaceId) {
  const result = await db.query(
    `
      INSERT INTO workspace_read_model_revisions (
        workspace_id,
        revision,
        updated_at
      )
      VALUES ($1, 1, now())
      ON CONFLICT (workspace_id) DO UPDATE SET
        revision = workspace_read_model_revisions.revision + 1,
        updated_at = now()
      RETURNING revision
    `,
    [workspaceId],
  );
  const revision = revisionText(result.rows[0]?.revision);
  if (revision !== null) return revision;
  throw new Error(
    `Failed to bump read-model revision for workspace ${workspaceId}`,
  );
}
