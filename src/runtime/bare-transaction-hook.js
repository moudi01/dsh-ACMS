import { spawnSync } from 'node:child_process';
import { assert } from '../core/util.js';
import { assertBareDeliveryFence, assertBareMetadataPaths, assertBareRepositoryPolicy, bareHooksArgs, barePolicyArgs } from './bare-delivery-target.js';
import { assertSourceDeliveryTarget, assertSourceReferencePolicy, sourceGitPathArgs, sourceGitPaths } from './source-delivery-target.js';
import { updateCheckedOutDelivery } from './checked-out-delivery.js';

// Git calls this helper with both the repository proof and target ref locks
// held. Read the real repository policies without the parent's private
// hooksPath override, which Git normally forwards to subprocesses.
try {
  const record = JSON.parse(process.env.ACMS_BARE_WRITE);
  const bare = record.targetMode === 'bare';
  if (bare) assertBareDeliveryFence(record);
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
    GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1' };
  const git = (args, accepted = [0]) => {
    const result = spawnSync('git', bare ? ['--git-dir=.', ...args] : args, { cwd: record.targetRoot, env,
      encoding: 'utf8', windowsHide: true, timeout: 3000 });
    assert(!result.error && accepted.includes(result.status), 'GIT_ERROR',
      result.error?.message || result.stderr || 'Unable to check the confirmed bare target.');
    return result;
  };
  if (bare) {
    assertBareMetadataPaths(record.targetRoot, record.targetRef);
    assertBareRepositoryPolicy(git(bareHooksArgs).stdout.trim(), git(barePolicyArgs, [0, 1]).status);
    assert(git(['symbolic-ref', '--quiet', record.targetRef], [0, 1]).status === 1,
      'TARGET_REF_UNSUPPORTED', 'The confirmed target is no longer a direct branch.');
  } else {
    const directories = sourceGitPaths(git(sourceGitPathArgs).stdout);
    assertSourceDeliveryTarget(record.targetRoot, record.targetIdentity, directories);
    assertBareMetadataPaths(directories.commonDir, record.targetRef);
    assertSourceReferencePolicy(git(bareHooksArgs).stdout.trim());
    if (record.targetMode === 'checkout') {
      assert(git(['symbolic-ref', '--quiet', record.targetRef], [0, 1]).status === 1, 'TARGET_CHANGED', '所选分支已改为符号引用。');
      await updateCheckedOutDelivery(record, (_command, args, cwd, options) => {
        const result = spawnSync('git', args, { cwd, env, encoding: 'utf8', windowsHide: true, timeout: 10000, maxBuffer: options.maxOutput });
        return { code: result.status, stdout: result.stdout, timedOut: !!result.error };
      });
    }
  }
} catch (error) {
  process.stderr.write(String(error.message) + '\n');
  process.exitCode = 1;
}
