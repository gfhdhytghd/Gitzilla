import { normalizeSlug } from './index';
import { analyzeGitHubRepo } from './github';
import type { ClassroomSource } from '../server/classroom';

/** Always resolve and analyze the submitted SHA. No 24h cache, synthetic fallback or external enrichment. */
export async function analyzeClassroomSubmission(repo: string, ref = 'HEAD', token = '', fetcher: typeof fetch = fetch, needsChecks = true, checkPaths: string[] = [], existenceOnly: string[] = []): Promise<ClassroomSource> {
  const slug = normalizeSlug(repo);
  if (typeof ref !== 'string' || !ref.trim() || ref.length > 200 || /[\x00-\x1f]/.test(ref)) throw new Error('Enter a branch, tag or commit');
  const headers: Record<string, string> = { Accept: 'application/vnd.github+json', 'User-Agent': 'Gitzilla-Classroom' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await fetcher(`https://api.github.com/repos/${slug}/commits/${encodeURIComponent(ref.trim())}`, { headers, signal: AbortSignal.timeout(10000) });
  if (!response.ok) { await response.body?.cancel(); throw new Error(`GitHub could not resolve this submission (${response.status}). Check the repo/ref, connect GitHub or retry after a rate limit.`); }
  const commit = ((await response.json()) as { sha?: string }).sha;
  if (!commit || !/^[a-f0-9]{40,64}$/i.test(commit)) throw new Error('GitHub did not return an immutable commit');
  let files: ClassroomSource['files'] = [];
  const profile = await analyzeGitHubRepo(slug, { token, ref: commit, fetcher, skipEnrichment: true, checkPaths, onFiles: list => { files = list; } });
  // The archive is a bounded sample. Check omitted evidence at the pinned commit.
  const present = new Set(files.map(file => file.path));
  const missing = [...new Set(checkPaths)].filter(path => !present.has(path));
  const existingFiles = new Set<string>();
  if (missing.length) {
    const onlyExistence = new Set(existenceOnly);
    const signal = AbortSignal.timeout(10000);
    for (let i = 0; i < missing.length; i += 4) {
      const batch = await Promise.all(missing.slice(i, i + 4).map(async path => {
        const encoded = path.split('/').map(encodeURIComponent).join('/');
        const file = await fetcher(`https://api.github.com/repos/${slug}/contents/${encoded}?ref=${commit}`, {
          headers: { ...headers, Accept: 'application/vnd.github.object+json' }, signal,
        });
        if (!file.ok) {
          await file.body?.cancel();
          if (file.status === 404) return;
          throw new Error(`GitHub could not verify required file (${file.status})`);
        }
        const result = await file.json() as { type?: string; encoding?: string; content?: string };
        if (result.type !== 'file') return;
        if (onlyExistence.has(path)) { existingFiles.add(path); return; }
        if (result.encoding !== 'base64' || typeof result.content !== 'string') throw new Error('Required file exceeds the evidence read limit');
        return { path, text: Buffer.from(result.content, 'base64').toString('utf8') };
      }));
      for (const file of batch) if (file) files.push(file);
    }
  }
  const checks: ClassroomSource['checks'] = [];
  if (needsChecks) {
    // Checks are optional unless the teacher requests them; a 403 must not fabricate a pass.
    const runs = await fetcher(`https://api.github.com/repos/${slug}/commits/${commit}/check-runs?per_page=100&filter=latest`, { headers, signal: AbortSignal.timeout(10000) });
    if (runs.ok) {
      const body = await runs.json() as { check_runs?: { name: string; status: string; conclusion: string | null; head_sha: string }[] };
      for (const c of body.check_runs ?? []) if (c.head_sha === commit && typeof c.name === 'string') checks.push({ name: c.name.slice(0, 240), status: c.status, conclusion: c.conclusion });
    } else await runs.body?.cancel();
  }
  return { profile, commit, files, checks, ...(existingFiles.size ? { existingFiles } : {}) };
}
