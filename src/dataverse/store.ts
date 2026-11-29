import { supabase } from '../supabase';
import type { Store } from './junkImporter';

type Row = Record<string, unknown>;

/** The import's writes, through the signed-in Supabase client (row level security applies). */
export function supabaseStore(): Store {
  return {
    async existingKeywords() {
      const { data, error } = await supabase.from('junk_keywords').select('id,keyword,dataverse_id').limit(10000);
      if (error) throw error;
      return data ?? [];
    },
    async upsertKeywords(rows: Row[]) {
      const { error } = await supabase.from('junk_keywords').upsert(rows, { onConflict: 'id' });
      if (error) throw error;
    },
    async upsertEmails(rows: Row[]) {
      const { error } = await supabase.from('junk_emails').upsert(rows, { onConflict: 'id' });
      if (!error) return { skipped: 0, savedIds: rows.map((r) => String(r.id)) };
      if (error.code !== '23505') throw error;
      // Some email is already saved under the same Outlook message id (the flow saved it). Save the rest one by one.
      const savedIds: string[] = [];
      let skipped = 0;
      for (const r of rows) {
        const one = await supabase.from('junk_emails').upsert(r, { onConflict: 'id' });
        if (!one.error) savedIds.push(String(r.id));
        else if (one.error.code === '23505') skipped++;
        else throw one.error;
      }
      return { skipped, savedIds };
    },
    async replaceLinks(emailIds, links) {
      if (!emailIds.length) return;
      const del = await supabase.from('junk_email_keywords').delete().in('email_id', emailIds);
      if (del.error) throw del.error;
      if (!links.length) return;
      const ins = await supabase.from('junk_email_keywords').upsert(links, { onConflict: 'email_id,keyword_id', ignoreDuplicates: true });
      if (ins.error) throw ins.error;
    },
    async addWhitelist(rows: Row[]) {
      const { error } = await supabase.from('junk_whitelist').upsert(rows, { onConflict: 'user_id,address', ignoreDuplicates: true });
      if (error) throw error;
    },
  };
}
