import { supabase } from './supabase';

export const ATTACHMENTS_BUCKET = 'bill-attachments';

/**
 * Permanently removes files from storage and confirms they are gone.
 *
 * Supabase returns no error when row-level security blocks a delete; it just
 * removes nothing. So after removing, any path that was not reported as
 * removed is checked again, and if it still exists we throw instead of
 * pretending the storage was freed.
 */
export async function removeStorageFiles(paths: string[]): Promise<void> {
  const unique = Array.from(new Set(paths.filter(Boolean)));
  if (unique.length === 0) return;

  const { data, error } = await supabase.storage.from(ATTACHMENTS_BUCKET).remove(unique);
  if (error) throw error;

  const removed = new Set((data ?? []).map((obj) => obj.name));
  const notReported = unique.filter((p) => !removed.has(p));

  const stillThere: string[] = [];
  for (const path of notReported) {
    const slash = path.lastIndexOf('/');
    const folder = slash === -1 ? '' : path.slice(0, slash);
    const name = path.slice(slash + 1);
    const { data: found } = await supabase.storage
      .from(ATTACHMENTS_BUCKET)
      .list(folder, { search: name, limit: 100 });
    if (found?.some((f) => f.name === name)) stillThere.push(path);
  }

  if (stillThere.length > 0) {
    throw new Error(
      `Could not delete ${stillThere.length} file(s) from storage. ` +
        `Check that the "${ATTACHMENTS_BUCKET}" bucket has a DELETE policy for signed-in users.`
    );
  }
}

/** Lists every file stored under a lead's folder (`<customerId>/...`). */
export async function listLeadFiles(customerId: string): Promise<string[]> {
  const paths: string[] = [];
  const pageSize = 1000;
  for (let offset = 0; ; offset += pageSize) {
    const { data, error } = await supabase.storage
      .from(ATTACHMENTS_BUCKET)
      .list(customerId, { limit: pageSize, offset });
    if (error) throw error;
    if (!data || data.length === 0) break;
    // Folder placeholders have no id; only real files do.
    for (const f of data) if (f.id) paths.push(`${customerId}/${f.name}`);
    if (data.length < pageSize) break;
  }
  return paths;
}

/** Deletes one attachment: the stored file first, then its database row. */
export async function deleteAttachment(attachment: { id: string; file_path: string }): Promise<void> {
  await removeStorageFiles([attachment.file_path]);

  const { data, error } = await supabase
    .from('attachments')
    .delete()
    .eq('id', attachment.id)
    .select('id');
  if (error) throw error;
  if (!data || data.length === 0) {
    throw new Error('The file was deleted, but its record could not be removed. Check the DELETE policy on the attachments table.');
  }
}

/** Deletes a lead together with every file attached to it. */
export async function deleteLead(customerId: string): Promise<void> {
  const { data: rows, error: rowsError } = await supabase
    .from('attachments')
    .select('file_path')
    .eq('customer_id', customerId);
  if (rowsError) throw rowsError;

  // Include files in the lead's folder that have no attachment row (e.g. a
  // failed upload), so nothing is left behind in storage.
  const folderFiles = await listLeadFiles(customerId);
  await removeStorageFiles([...(rows ?? []).map((r) => r.file_path), ...folderFiles]);

  const { error: attError } = await supabase.from('attachments').delete().eq('customer_id', customerId);
  if (attError) throw attError;

  const { data, error } = await supabase
    .from('customers')
    .delete()
    .eq('id', customerId)
    .select('id');
  if (error) throw error;
  if (!data || data.length === 0) {
    throw new Error('Files were deleted, but the lead could not be removed. Check the DELETE policy on the customers table.');
  }
}
