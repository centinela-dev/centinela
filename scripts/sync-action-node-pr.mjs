import { execFile as execFileCb } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { parseArgs, promisify } from 'node:util';
import { parseActionNodePin } from './update-action-node.mjs';

const execFile = promisify(execFileCb);
const SEMVER_RE = /^\d+\.\d+\.\d+$/;
const DEFAULT_BRANCH = 'chore/action-node-pin';
const DEFAULT_BASE = 'main';
const DEFAULT_ACTION = 'action.yml';
const DEFAULT_BOT_NAME = 'github-actions[bot]';
const DEFAULT_BOT_EMAIL = '41898282+github-actions[bot]@users.noreply.github.com';

async function run(cmd, args, { cwd, env, allowFailure = false } = {}) {
  try {
    const { stdout, stderr } = await execFile(cmd, args, { cwd, env });
    return { ok: true, stdout, stderr };
  } catch (error) {
    if (allowFailure) {
      return {
        ok: false,
        code: error.code,
        stdout: error.stdout ?? '',
        stderr: error.stderr ?? '',
      };
    }
    throw error;
  }
}

export async function inspectRemoteBranch({
  branch = DEFAULT_BRANCH,
  actionPath = DEFAULT_ACTION,
  cwd = process.cwd(),
  env = process.env,
} = {}) {
  const refspec = `+refs/heads/${branch}:refs/remotes/origin/${branch}`;
  const fetched = await run('git', ['fetch', '--no-tags', '--depth=1', 'origin', refspec], {
    cwd,
    env,
    allowFailure: true,
  });

  if (!fetched.ok) {
    if (/couldn't find remote ref|does not exist/i.test(fetched.stderr)) {
      return { exists: false, remoteSha: '', remotePin: null };
    }
    throw new Error(`git fetch origin ${refspec} failed: ${fetched.stderr.trim()}`);
  }

  const rev = await run('git', ['rev-parse', '--verify', `refs/remotes/origin/${branch}`], {
    cwd,
    env,
  });
  const remoteSha = rev.stdout.trim();

  let remotePin = null;
  const shown = await run('git', ['show', `refs/remotes/origin/${branch}:${actionPath}`], {
    cwd,
    env,
    allowFailure: true,
  });
  if (shown.ok) {
    try {
      remotePin = parseActionNodePin(shown.stdout);
    } catch {
      remotePin = null;
    }
  }

  return { exists: Boolean(remoteSha), remoteSha, remotePin };
}

async function listSameRepoOpenPrs({ branch, base, cwd, env }) {
  const prList = await run(
    'gh',
    [
      'pr',
      'list',
      '--head',
      branch,
      '--base',
      base,
      '--state',
      'open',
      '--limit',
      '100',
      '--json',
      'number,isCrossRepository',
    ],
    { cwd, env }
  );
  const parsed = JSON.parse(prList.stdout || '[]');
  if (!Array.isArray(parsed)) {
    throw new Error(`Unexpected gh pr list output: ${prList.stdout.trim()}`);
  }
  return parsed.filter(
    pr => pr && pr.isCrossRepository === false && Number.isInteger(pr.number) && pr.number > 0
  );
}

export async function checkSyncStatus({
  branch = DEFAULT_BRANCH,
  base = DEFAULT_BASE,
  actionPath = DEFAULT_ACTION,
  version,
  cwd = process.cwd(),
  env = process.env,
} = {}) {
  if (!SEMVER_RE.test(String(version ?? ''))) {
    throw new Error(`--version must be exact X.Y.Z, got: ${version}`);
  }
  const remote = await inspectRemoteBranch({ branch, actionPath, cwd, env });
  const openPrs = await listSameRepoOpenPrs({ branch, base, cwd, env });
  const openPrCount = openPrs.length;
  const alreadyOpenCurrent = remote.remotePin === version && openPrCount > 0;
  return { ...remote, openPrCount, alreadyOpenCurrent };
}

export async function syncActionNodePr({
  branch = DEFAULT_BRANCH,
  base = DEFAULT_BASE,
  actionPath = DEFAULT_ACTION,
  version,
  title,
  commitMessage,
  bodyFile,
  isSecurity = false,
  botName = DEFAULT_BOT_NAME,
  botEmail = DEFAULT_BOT_EMAIL,
  cwd = process.cwd(),
  env = process.env,
} = {}) {
  if (!SEMVER_RE.test(String(version ?? ''))) {
    throw new Error(`--version must be exact X.Y.Z, got: ${version}`);
  }
  if (!title || /[\r\n]/.test(title)) {
    throw new Error('--title must be a non-empty single line');
  }
  if (!commitMessage || /[\r\n]/.test(commitMessage)) {
    throw new Error('--commit-message must be a non-empty single line');
  }
  if (!bodyFile) {
    throw new Error('--body-file is required');
  }

  const remote = await inspectRemoteBranch({ branch, actionPath, cwd, env });
  const openPrs = await listSameRepoOpenPrs({ branch, base, cwd, env });
  const existingPr = openPrs[0] ? String(openPrs[0].number) : '';
  let pushed = false;

  if (!existingPr || !remote.remoteSha || remote.remotePin !== version) {
    await run('git', ['switch', '-C', branch], { cwd, env });
    await run('git', ['add', '--', actionPath], { cwd, env });
    await run(
      'git',
      [
        '-c',
        'commit.gpgsign=false',
        '-c',
        `user.name=${botName}`,
        '-c',
        `user.email=${botEmail}`,
        'commit',
        '-m',
        commitMessage,
      ],
      { cwd, env }
    );
    await run(
      'git',
      [
        'push',
        `--force-with-lease=refs/heads/${branch}:${remote.remoteSha}`,
        'origin',
        `HEAD:refs/heads/${branch}`,
      ],
      { cwd, env }
    );
    pushed = true;
  }

  let prTarget = '';
  let prAction = '';

  if (existingPr) {
    await run('gh', ['pr', 'edit', existingPr, '--title', title, '--body-file', bodyFile], {
      cwd,
      env,
    });
    prTarget = existingPr;
    prAction = 'updated';
  } else {
    const created = await run(
      'gh',
      [
        'pr',
        'create',
        '--base',
        base,
        '--head',
        branch,
        '--title',
        title,
        '--body-file',
        bodyFile,
      ],
      { cwd, env, allowFailure: true }
    );
    if (!created.ok) {
      const hint =
        'Failed to create pull request. Configure CENTINELA_APP_CLIENT_ID and CENTINELA_APP_PRIVATE_KEY, or enable "Allow GitHub Actions to create and approve pull requests" in repository Settings -> Actions -> General.';
      console.log(`::error::${hint}`);
      throw new Error(`${hint} (${created.stderr.trim() || `exit ${created.code}`})`);
    }
    prTarget = created.stdout.trim() || branch;
    prAction = 'created';
  }

  if (isSecurity) {
    // Missing "security" label is non-fatal so PR creation never fails on label absence.
    await run('gh', ['pr', 'edit', prTarget, '--add-label', 'security'], {
      cwd,
      env,
      allowFailure: true,
    });
  }

  return { pushed, prAction, prTarget, remoteSha: remote.remoteSha, remotePin: remote.remotePin };
}

export async function main(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    allowPositionals: false,
    options: {
      status: { type: 'boolean', default: false },
      branch: { type: 'string', default: DEFAULT_BRANCH },
      base: { type: 'string', default: DEFAULT_BASE },
      action: { type: 'string', default: DEFAULT_ACTION },
      version: { type: 'string' },
      title: { type: 'string' },
      'commit-message': { type: 'string' },
      'body-file': { type: 'string' },
      'is-security': { type: 'boolean', default: false },
      'bot-name': { type: 'string', default: DEFAULT_BOT_NAME },
      'bot-email': { type: 'string', default: DEFAULT_BOT_EMAIL },
      'github-output': { type: 'string' },
    },
  });

  if (values['github-output'] !== undefined && !values['github-output'].trim()) {
    throw new Error('--github-output requires a non-empty file path');
  }

  if (values.status) {
    const status = await checkSyncStatus({
      branch: values.branch,
      base: values.base,
      actionPath: values.action,
      version: values.version,
    });
    if (values['github-output']) {
      appendFileSync(
        values['github-output'],
        `already_open_current=${status.alreadyOpenCurrent}\n`,
        'utf8'
      );
    }
    console.log(JSON.stringify(status));
    return status;
  }

  const result = await syncActionNodePr({
    branch: values.branch,
    base: values.base,
    actionPath: values.action,
    version: values.version,
    title: values.title,
    commitMessage: values['commit-message'],
    bodyFile: values['body-file'],
    isSecurity: values['is-security'],
    botName: values['bot-name'],
    botEmail: values['bot-email'],
  });
  console.log(JSON.stringify(result));
  return result;
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
