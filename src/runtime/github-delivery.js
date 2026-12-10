import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { assert } from '../core/util.js';
import { checkoutComposition } from './git-composition.js';
import { removeTemporary } from './git-delivery.js';
import { run } from './workspaces.js';

// Upload only the verified candidate snapshot. The source checkout, its
// remote configuration, and credential helpers do not participate.
export async function publishGithubTree({ candidate, dataDir, api, base, maxBytes, signal }) {
  const root = await fs.realpath(dataDir);
  const temporary = await fs.mkdtemp(path.join(root, 'github-candidate-'));
  try {
    const checkout = path.join(temporary, 'checkout');
    const entries = await checkoutComposition(candidate, checkout, temporary, dataDir, run, signal);
    const old = await api('/git/commits/' + base);
    assert(old.sha === base && /^[0-9a-f]{40}$/.test(old.tree?.sha), 'GITHUB_BASE_CHANGED', '无法核对目标分支的 Git 基线。');
    const baseTree = await api('/git/trees/' + old.tree.sha + '?recursive=1');
    assert(baseTree.sha === old.tree.sha && baseTree.truncated === false && Array.isArray(baseTree.tree),
      'GITHUB_TREE', 'GitHub 未返回完整的基线树。');
    const known = new Set(baseTree.tree.filter(item => item.type === 'blob').map(item => item.sha));
    const tree = [];
    for (const [filename, { mode, oid }] of entries) {
      signal?.throwIfAborted();
      if (!known.has(oid)) {
        const file = path.join(checkout, filename);
        const info = await fs.lstat(file);
        assert(info.isFile() && info.size <= maxBytes && info.size <= 100 * 1024 * 1024, 'GITHUB_TREE', '候选文件超过当前交付大小限制。');
        const bytes = await fs.readFile(file);
        assert(createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex') === oid,
          'GITHUB_TREE', '候选文件字节与已验收 Git 对象不一致。');
        const blob = await api('/git/blobs', { method: 'POST', body: { content: bytes.toString('base64'), encoding: 'base64' } });
        assert(blob.sha === oid, 'GITHUB_TREE', 'GitHub 返回的文件对象与候选不一致。');
        known.add(oid);
      }
      tree.push({ path: filename, mode, type: 'blob', sha: oid });
    }
    // Omitting base_tree builds the complete tree, including deletions.
    const published = await api('/git/trees', { method: 'POST', body: { tree } });
    assert(published.sha === candidate.tree, 'GITHUB_TREE', 'GitHub 返回的目录树与已验收候选不一致。');
  } finally { await removeTemporary(temporary, root); }
}
