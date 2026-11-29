import { supabase } from '../supabase';

/** A Junk API key: lets the Power Automate flows call Junk without signing in. Only its hash is stored. */
export interface ApiKey {
  id: string;
  label: string;
  created_at: string;
  last_used_at: string | null;
}

export async function sha256Hex(text: string): Promise<string> {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return [...h].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function randomKey(): string {
  const b = crypto.getRandomValues(new Uint8Array(24));
  return btoa(String.fromCharCode(...b))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

export async function listKeys(): Promise<ApiKey[]> {
  const { data, error } = await supabase.from('junk_api_keys').select('id,label,created_at,last_used_at').order('created_at');
  if (error) throw error;
  return (data ?? []) as ApiKey[];
}

/** Makes a key and saves its hash. The key itself is shown once and not kept anywhere. */
export async function createKey(label: string): Promise<string> {
  const key = randomKey();
  const { error } = await supabase.from('junk_api_keys').insert({ key_hash: await sha256Hex(key), label: label.trim().slice(0, 100) || 'Power Automate' });
  if (error) throw error;
  return key;
}

export async function deleteKey(id: string): Promise<void> {
  const { error } = await supabase.from('junk_api_keys').delete().eq('id', id);
  if (error) throw error;
}

/** Where the API lives: this site when it's the worker, else the worker's address. */
export const API_BASE = 'https://junk.cjbrowning7.workers.dev';
