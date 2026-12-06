// SPDX-License-Identifier: MPL-2.0
import { checkedDamInput } from './dam-write.ts';
import { deliveryFilename } from './s3.ts';
import type { DeliveryInput, DeliveryProvider, DeliveryReceipt } from './types.ts';

export interface GitPrDeliveryOptions {
  forge: 'github' | 'gitlab';
  /** "owner/repo" for GitHub, or project ID / "group/project" for GitLab. */
  repository?: string;
  owner?: string;
  repo?: string;
  projectId?: string;
  baseBranch?: string;
  pathPrefix?: string;
  branchPrefix?: string;
  apiBaseUrl?: string;
  commitTitle?: string;
  prTitle?: string;
  prBody?: string;
}

const DEFAULT_GITHUB_API = 'https://api.github.com';
const DEFAULT_GITLAB_API = 'https://gitlab.com/api/v4';
const SAFE_BRANCH = /^[A-Za-z0-9._/-]{1,120}$/;

function cleanRelPath(raw: string | undefined, label: string): string {
  if (!raw) return '';
  const clean = raw.replace(/^\/+|\/+$/g, '');
  if (!clean || clean.includes('\\') || clean.split('/').some((p) => !p || p === '.' || p === '..')) {
    throw new Error(`git-pr delivery ${label} is invalid`);
  }
  return clean;
}

function githubRepoTuple(options: GitPrDeliveryOptions): { owner: string; repo: string } {
  const combined = options.repository?.trim()
    ?? (options.owner && options.repo ? `${options.owner.trim()}/${options.repo.trim()}` : '');
  const parts = combined.split('/');
  if (parts.length !== 2 || !parts[0] || !parts[1] || !/^[A-Za-z0-9_.-]+$/.test(parts[0]) || !/^[A-Za-z0-9_.-]+$/.test(parts[1])) {
    throw new Error('git-pr github delivery requires repository as "owner/repo"');
  }
  return { owner: parts[0], repo: parts[1] };
}

function gitlabProject(options: GitPrDeliveryOptions): string {
  const id = (options.projectId ?? options.repository ?? '').trim();
  if (!id || id.length > 200 || /[\s\\?#]/.test(id)) {
    throw new Error('git-pr gitlab delivery requires repository or projectId');
  }
  return id;
}

export function validateGitPrDelivery(options: GitPrDeliveryOptions): void {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('git-pr delivery options must be an object');
  }
  if (options.forge !== 'github' && options.forge !== 'gitlab') {
    throw new Error('git-pr delivery options.forge must be "github" or "gitlab"');
  }
  if (options.forge === 'github') githubRepoTuple(options);
  else gitlabProject(options);

  if (options.baseBranch !== undefined && (!SAFE_BRANCH.test(options.baseBranch) || options.baseBranch.includes('..'))) {
    throw new Error('git-pr delivery options.baseBranch is invalid');
  }
  if (options.branchPrefix !== undefined) cleanRelPath(options.branchPrefix, 'branchPrefix');
  if (options.pathPrefix !== undefined) cleanRelPath(options.pathPrefix, 'pathPrefix');
  if (options.apiBaseUrl !== undefined) {
    let parsed: URL | null = null;
    try { parsed = new URL(String(options.apiBaseUrl)); } catch { parsed = null; }
    if (!parsed || parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.hash) {
      throw new Error('git-pr delivery options.apiBaseUrl must be an HTTPS URL without credentials or fragment');
    }
  }
}

function parseToken(secret: string | undefined): string {
  if (!secret?.trim()) throw new Error('git-pr delivery requires a token credential');
  const trimmed = secret.trim();
  const token = trimmed.toLowerCase().startsWith('bearer:') ? trimmed.slice('bearer:'.length).trim() : trimmed;
  if (!token || /[\r\n]/.test(token)) throw new Error('git-pr delivery token is invalid');
  return token;
}

export function createGitPrDeliveryProvider(
  options: GitPrDeliveryOptions,
  secret: string | undefined,
  fetchImpl: typeof fetch = fetch,
): DeliveryProvider {
  validateGitPrDelivery(options);
  const token = parseToken(secret);
  const baseBranch = options.baseBranch ?? 'main';
  const branchPrefix = cleanRelPath(options.branchPrefix ?? 'lolly/delivery', 'branchPrefix');
  const pathPrefix = options.pathPrefix ? cleanRelPath(options.pathPrefix, 'pathPrefix') : '';

  const requestJson = async (
    url: string,
    init: { method?: string; headers: Record<string, string>; body?: unknown },
    allowedStatuses: readonly number[] = [200, 201],
  ): Promise<{ status: number; data: Record<string, unknown> | unknown[] }> => {
    const res = await fetchImpl(url, {
      method: init.method ?? 'GET',
      redirect: 'error',
      headers: {
        ...init.headers,
        ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      signal: AbortSignal.timeout(30_000),
    });
    if (!allowedStatuses.includes(res.status)) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`git-pr ${options.forge} ${init.method ?? 'GET'} failed (${res.status})`);
    }
    const text = await res.text();
    const data = text.trim() ? (JSON.parse(text) as Record<string, unknown> | unknown[]) : {};
    return { status: res.status, data };
  };

  const deliverGithub = async (input: DeliveryInput, branchName: string, assetPath: string, packetPath: string): Promise<DeliveryReceipt> => {
    const { owner, repo } = githubRepoTuple(options);
    const apiBase = (options.apiBaseUrl ?? DEFAULT_GITHUB_API).replace(/\/+$/, '');
    const repoBase = `${apiBase}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
    const headers = {
      authorization: `Bearer ${token}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
    };

    const refPath = branchName.split('/').map(encodeURIComponent).join('/');
    const existingBranch = await requestJson(`${repoBase}/git/ref/heads/${refPath}`, { headers }, [200, 404]);

    let commitSha: string;
    if (existingBranch.status === 200) {
      const obj = (existingBranch.data as { object?: { sha?: unknown } }).object;
      commitSha = typeof obj?.sha === 'string' ? obj.sha : '';
      if (!commitSha) throw new Error('git-pr github existing branch ref returned no commit sha');
    } else {
      await input.authorize?.();
      const baseRefPath = baseBranch.split('/').map(encodeURIComponent).join('/');
      const baseRef = await requestJson(`${repoBase}/git/ref/heads/${baseRefPath}`, { headers }, [200]);
      const baseCommitSha = String(((baseRef.data as { object?: { sha?: unknown } }).object?.sha) ?? '');
      if (!baseCommitSha) throw new Error('git-pr github base branch returned no commit sha');

      const baseCommit = await requestJson(`${repoBase}/git/commits/${encodeURIComponent(baseCommitSha)}`, { headers }, [200]);
      const baseTreeSha = String(((baseCommit.data as { tree?: { sha?: unknown } }).tree?.sha) ?? '');
      if (!baseTreeSha) throw new Error('git-pr github base commit returned no tree sha');

      const assetBlob = await requestJson(`${repoBase}/git/blobs`, {
        method: 'POST',
        headers,
        body: { content: Buffer.from(input.bytes).toString('base64'), encoding: 'base64' },
      });
      const assetBlobSha = String((assetBlob.data as { sha?: unknown }).sha ?? '');
      if (!assetBlobSha) throw new Error('git-pr github blob creation returned no sha');

      const treeEntries: Array<{ path: string; mode: string; type: string; sha: string }> = [
        { path: assetPath, mode: '100644', type: 'blob', sha: assetBlobSha },
      ];

      if (input.packet) {
        const packetBlob = await requestJson(`${repoBase}/git/blobs`, {
          method: 'POST',
          headers,
          body: { content: Buffer.from(input.packet.bytes).toString('base64'), encoding: 'base64' },
        });
        const packetBlobSha = String((packetBlob.data as { sha?: unknown }).sha ?? '');
        if (!packetBlobSha) throw new Error('git-pr github packet blob creation returned no sha');
        treeEntries.push({ path: packetPath, mode: '100644', type: 'blob', sha: packetBlobSha });
      }

      const createdTree = await requestJson(`${repoBase}/git/trees`, {
        method: 'POST',
        headers,
        body: { base_tree: baseTreeSha, tree: treeEntries },
      });
      const treeSha = String((createdTree.data as { sha?: unknown }).sha ?? '');
      if (!treeSha) throw new Error('git-pr github tree creation returned no sha');

      const commitMessage = options.commitTitle ?? `Deliver ${input.name} (${input.deliveryId})`;
      const createdCommit = await requestJson(`${repoBase}/git/commits`, {
        method: 'POST',
        headers,
        body: { message: commitMessage, tree: treeSha, parents: [baseCommitSha] },
      });
      commitSha = String((createdCommit.data as { sha?: unknown }).sha ?? '');
      if (!commitSha) throw new Error('git-pr github commit creation returned no sha');

      const createdRef = await requestJson(`${repoBase}/git/refs`, {
        method: 'POST',
        headers,
        body: { ref: `refs/heads/${branchName}`, sha: commitSha },
      }, [200, 201, 422]);

      if (createdRef.status === 422) {
        const reread = await requestJson(`${repoBase}/git/ref/heads/${refPath}`, { headers }, [200]);
        commitSha = String(((reread.data as { object?: { sha?: unknown } }).object?.sha) ?? commitSha);
      }
      await input.checkpoint?.({ phase: 'committed', branch: branchName, commitSha });
    }

    await input.authorize?.();
    const prTitle = options.prTitle ?? `Lolly delivery: ${input.name}`;
    const prBody = options.prBody ?? `Automated Lolly Work delivery \`${input.deliveryId}\` (\`sha256:${input.sha256}\`).`;
    const prRes = await requestJson(`${repoBase}/pulls`, {
      method: 'POST',
      headers,
      body: { title: prTitle, head: branchName, base: baseBranch, body: prBody },
    }, [200, 201, 422]);

    let prRecord: Record<string, unknown> | undefined;
    if (prRes.status === 422) {
      const openList = await requestJson(
        `${repoBase}/pulls?state=open&head=${encodeURIComponent(`${owner}:${branchName}`)}&base=${encodeURIComponent(baseBranch)}`,
        { headers },
        [200],
      );
      if (Array.isArray(openList.data) && openList.data[0] && typeof openList.data[0] === 'object') {
        prRecord = openList.data[0] as Record<string, unknown>;
      }
    } else if (prRes.data && typeof prRes.data === 'object' && !Array.isArray(prRes.data)) {
      prRecord = prRes.data;
    }

    const prNumber = prRecord?.number;
    if (typeof prNumber !== 'number' || !Number.isSafeInteger(prNumber) || prNumber <= 0) {
      throw new Error('git-pr github could not create or recover an open pull request');
    }
    const rawUrl = typeof prRecord?.html_url === 'string' ? prRecord.html_url : undefined;
    const remoteId = `pr#${prNumber}`;
    await input.checkpoint?.({ phase: 'completed', remoteId, branch: branchName, commitSha, ...(rawUrl ? { prUrl: rawUrl } : {}) });
    return {
      remoteId,
      ...(rawUrl ? { url: rawUrl } : {}),
      deliveredSha256: input.sha256,
      transformation: 'none',
    };
  };

  const deliverGitlab = async (input: DeliveryInput, branchName: string, assetPath: string, packetPath: string): Promise<DeliveryReceipt> => {
    const project = gitlabProject(options);
    const apiBase = (options.apiBaseUrl ?? DEFAULT_GITLAB_API).replace(/\/+$/, '');
    const projectBase = `${apiBase}/projects/${encodeURIComponent(project)}`;
    const headers = {
      authorization: `Bearer ${token}`,
      accept: 'application/json',
    };

    let commitSha = input.progress?.commitSha;
    if (!commitSha) {
      await input.authorize?.();
      const actions: Array<{ action: string; file_path: string; content: string; encoding: string }> = [
        {
          action: 'create',
          file_path: assetPath,
          content: Buffer.from(input.bytes).toString('base64'),
          encoding: 'base64',
        },
      ];
      if (input.packet) {
        actions.push({
          action: 'create',
          file_path: packetPath,
          content: Buffer.from(input.packet.bytes).toString('base64'),
          encoding: 'base64',
        });
      }
      const commitMessage = options.commitTitle ?? `Deliver ${input.name} (${input.deliveryId})`;
      const commitRes = await requestJson(`${projectBase}/repository/commits`, {
        method: 'POST',
        headers,
        body: {
          branch: branchName,
          start_branch: baseBranch,
          commit_message: commitMessage,
          actions,
        },
      }, [200, 201, 400, 409]);

      if (commitRes.status === 400 || commitRes.status === 409) {
        const branchRes = await requestJson(
          `${projectBase}/repository/branches/${encodeURIComponent(branchName)}`,
          { headers },
          [200],
        );
        const commitObj = (branchRes.data as { commit?: { id?: unknown } }).commit;
        commitSha = typeof commitObj?.id === 'string' ? commitObj.id : '';
      } else {
        commitSha = typeof (commitRes.data as { id?: unknown }).id === 'string'
          ? ((commitRes.data as { id: string }).id)
          : '';
      }
      if (!commitSha) throw new Error('git-pr gitlab commit creation returned no id');
      await input.checkpoint?.({ phase: 'committed', branch: branchName, commitSha });
    }

    await input.authorize?.();
    const mrTitle = options.prTitle ?? `Lolly delivery: ${input.name}`;
    const mrDesc = options.prBody ?? `Automated Lolly Work delivery \`${input.deliveryId}\` (\`sha256:${input.sha256}\`).`;
    const mrRes = await requestJson(`${projectBase}/merge_requests`, {
      method: 'POST',
      headers,
      body: {
        source_branch: branchName,
        target_branch: baseBranch,
        title: mrTitle,
        description: mrDesc,
      },
    }, [200, 201, 409, 422]);

    let mrRecord: Record<string, unknown> | undefined;
    if (mrRes.status === 409 || mrRes.status === 422) {
      const openList = await requestJson(
        `${projectBase}/merge_requests?state=opened&source_branch=${encodeURIComponent(branchName)}&target_branch=${encodeURIComponent(baseBranch)}`,
        { headers },
        [200],
      );
      if (Array.isArray(openList.data) && openList.data[0] && typeof openList.data[0] === 'object') {
        mrRecord = openList.data[0] as Record<string, unknown>;
      }
    } else if (mrRes.data && typeof mrRes.data === 'object' && !Array.isArray(mrRes.data)) {
      mrRecord = mrRes.data;
    }

    const mrIid = mrRecord?.iid;
    if (typeof mrIid !== 'number' || !Number.isSafeInteger(mrIid) || mrIid <= 0) {
      throw new Error('git-pr gitlab could not create or recover an open merge request');
    }
    const rawUrl = typeof mrRecord?.web_url === 'string' ? mrRecord.web_url : undefined;
    const remoteId = `mr!${mrIid}`;
    await input.checkpoint?.({ phase: 'completed', remoteId, branch: branchName, commitSha, ...(rawUrl ? { prUrl: rawUrl } : {}) });
    return {
      remoteId,
      ...(rawUrl ? { url: rawUrl } : {}),
      deliveredSha256: input.sha256,
      transformation: 'none',
    };
  };

  return {
    kind: 'git-pr',

    async deliver(input: DeliveryInput) {
      checkedDamInput(input);
      const fileName = deliveryFilename(input.name, input.format);
      const assetPath = pathPrefix ? `${pathPrefix}/${fileName}` : fileName;
      const packetPath = `${assetPath}.packet.json`;
      const branchName = `${branchPrefix}/${input.deliveryId}`;
      if (options.forge === 'github') {
        return deliverGithub(input, branchName, assetPath, packetPath);
      }
      return deliverGitlab(input, branchName, assetPath, packetPath);
    },
  };
}
