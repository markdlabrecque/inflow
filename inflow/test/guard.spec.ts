import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkBash, checkBashIn, checkEdit, gitCalls, normalize, otherRepoCall, runsBd, shellWrites, type GuardContext } from '../hooks/core/guard.ts';

const agent: GuardContext = { kind: 'agent', worktree: '/repo/.claude/worktrees/r1/1', integrationRoot: '/repo', cwd: '/repo/.claude/worktrees/r1/1' };
const main: GuardContext = { kind: 'main', integrationRoot: '/repo', cwd: '/repo' };

test('normalize resolves relative paths and ..', () => {
  assert.equal(normalize('src/../a.js', '/w'), '/w/a.js');
  assert.equal(normalize('/w/./x/', '/'), '/w/x');
});

test('gitCalls finds git in compound commands, past env and global options', () => {
  assert.deepEqual(
    gitCalls('cd x && FOO=1 git -C . --no-pager log -1; echo $(git push origin) | git status').map((c) => c.sub),
    ['log', 'push', 'status'],
  );
});

test('agents may commit and inspect, but not move branches or push', () => {
  for (const ok of ['git status', 'git add -A && git commit -m "x"', 'git diff main', 'git checkout -- src/a.js', 'git reset HEAD~1', 'git branch -d old', 'node --test']) {
    assert.equal(checkBash(ok, agent), null, ok);
  }
  for (const bad of ['git push', 'git checkout main', 'git switch -c x', 'git merge main', 'git rebase main', 'git reset --hard', 'git worktree add ../x', 'git branch -D x', 'npm test && git pull']) {
    assert.ok(checkBash(bad, agent), bad);
  }
});

test('agents edit only inside their worktree', () => {
  assert.equal(checkEdit('src/a.js', agent), null);
  assert.equal(checkEdit('/repo/.claude/worktrees/r1/1/README.md', agent), null);
  assert.match(checkEdit('/repo/src/a.js', agent)!, /outside/);
  assert.ok(checkEdit('../2/src/a.js', agent), 'another ticket\'s worktree');
});

test('during a run the main conversation reads but does not change the integration checkout', () => {
  assert.ok(checkEdit('src/a.js', main));
  assert.equal(checkEdit('/elsewhere/notes.md', main), null);
  for (const ok of ['git status', 'git log --oneline', 'git diff', 'git show HEAD', 'git branch', 'git fetch', 'git push origin main']) assert.equal(checkBash(ok, main), null, ok);
  for (const bad of ['git commit -m x', 'git checkout -b y', 'git merge inflow/r1/1', 'git reset --hard', 'git stash', 'git branch -D inflow/r1/1']) assert.ok(checkBash(bad, main), bad);
});

test('shellWrites finds redirections, file commands and in-place edits, following cd', () => {
  assert.deepEqual(shellWrites("printf 'q' >> README.md && git diff README.md", '/repo'), ['/repo/README.md']);
  assert.deepEqual(shellWrites('echo hi>a.txt 2>&1; cat x > /dev/null', '/w'), ['/w/a.txt']);
  assert.deepEqual(shellWrites('cd src && sed -i "" s/a/b/ math.js', '/repo'), ['/repo/src/math.js']);
  assert.deepEqual(shellWrites("perl -pi -e 's/a/b/' x.js", '/r'), ['/r/x.js']);
  assert.deepEqual(shellWrites('cp README.md /tmp/x && rm -f a b && chmod 644 c', '/r'), ['/tmp/x', '/r/a', '/r/b', '/r/c']);
  assert.deepEqual(shellWrites("grep '>' README.md | tee out.txt", '/r'), ['/r/out.txt']);
  assert.deepEqual(shellWrites('cat README.md; ls -la; node --test; sed s/a/b/ x', '/r'), []);
});

test('during a run, shell writes into the integration checkout are refused', () => {
  assert.match(checkBash("printf 'q' >> README.md", main)!, /writes \/repo\/README.md/);
  assert.ok(checkBash('cd /repo && touch x', { ...main, cwd: '/' }));
  assert.ok(checkBash('cp /tmp/a src/a.js', main));
  assert.equal(checkBash('cat README.md > /tmp/copy', main), null);
  assert.equal(checkBash('npm test 2>&1 | tail', main), null);
});

test('agents never run bd or change .beads/, even in the main worktree outside the integration checkout', () => {
  for (const bad of ['bd list', 'cd x && BEADS_DIR=/m/.beads bd close b-1', '/home/u/.claude/plugins/data/inflow/bd/1.3.4/bd ready', 'env FOO=1 bd update x', 'echo x > /main/.beads/config.yaml']) {
    assert.match(checkBash(bad, agent)!, /never run bd/, bad);
  }
  assert.match(checkEdit('/main/.beads/metadata.json', agent)!, /never run bd/);
  for (const ok of ['bdiff a b', 'echo bd', 'grep -r bd src', 'cat /main/.beads/README.md']) assert.equal(checkBash(ok, agent), null, ok);
  assert.equal(checkBash('bd list', main), null, 'the main conversation may read beads');
});

test('agents may write in their worktree and outside the repo, but not elsewhere in the checkout', () => {
  assert.equal(checkBash('echo x > notes.txt && sed -i "" s/a/b/ src/a.js', agent), null);
  assert.equal(checkBash('echo x > /tmp/scratch', agent), null);
  assert.ok(checkBash('cp CHANGELOG.md /repo/CHANGELOG.md', agent));
  assert.ok(checkBash('echo x > ../2/a.js', agent));
});

// Agents are also tried from the integration checkout, where a relative write is refused.
const agentInRoot: GuardContext = { ...agent, cwd: '/repo' };
const everyone: GuardContext[] = [agent, agentInRoot, main];
const allowed = (commands: string[]) => {
  for (const command of commands) {
    for (const ctx of everyone) assert.equal(checkBash(command, ctx), null, `${ctx.kind} in ${ctx.cwd}: ${command}`);
  }
};
const everyRefused: string[] = []; // the last test runs these again through checkBashIn
const refused = (commands: string[]) => {
  everyRefused.push(...commands);
  for (const command of commands) {
    for (const ctx of [agentInRoot, main]) assert.ok(checkBash(command, ctx), `${ctx.kind}: ${command.slice(0, 200)}`);
  }
};

test('quoted text is not shell syntax', () => {
  allowed([
    'python3 -c "print(1) if n>3 else 0"',
    'echo "first line\ngit merge main"',
    "echo 'first line\ngit merge main'",
    'echo "a > b"',
    "echo 'a; rm x' \"b && git merge main\"",
    'echo "say \\"hi\\"; git merge main > x"',
    "echo 'no $(git merge main) or `rm x` here'",
    "echo $'it\\'s; git merge main'",
    'echo a\\; git merge main \\> x',
    'echo "${x:-a > b}" ${x:-a > b}',
    "ls # don't; git merge main > x",
    'echo $((3 > 2)) "$(( (n > 3) + 1 ))"',
    'sort < in.txt 2>&1 >&2 2>&-',
    'cat <<< "n > 3"',
  ]);
  assert.equal(runsBd('echo "one\nbd list"'), false);
});

test('a heredoc body is text, unless a shell reads it', () => {
  allowed([
    'python3 <<EOF\nif n > 3: print("it\'s")\nEOF',
    "python3 - <<'EOF'\nn > 3\ngit merge main\n$(rm x)\nEOF",
    'cat <<-"EOF"\n\tgit merge main\n\tEOF\nls',
    "cat <<A <<'B'\ngit merge main\nA\nrm x\nB\nls",
    'cat <<EOF\n\\$(git merge main)\nEOF',
    "echo \"$(cat <<'EOF'\nfix (it's); git merge main > x\nEOF\n)\"",
    'cat <<EOF | grep bash\ngit merge main\nEOF',
  ]);
  refused([
    ...['sh', 'bash', 'zsh', 'dash', '/bin/bash -s', 'sudo -u me bash', 'if bash'].map((sh) => `${sh} <<'EOF'\ngit merge main\nEOF`),
    'bash <<EOF\necho x > a.js\nEOF',
    "bash <<EOF\necho '$(rm a.js)'\nEOF",
    'bash <<EOF\n\\$(git merge main)\nEOF',
    "cat <<'EOF' | bash\ngit merge main\nEOF",
    'cat > file <<EOF\nx\nEOF',
    'cat <<EOF > "file"\nx\nEOF',
    'cat <<EOF && git merge main\nx\nEOF',
    'cat <<EOF\nx\nEOF\ngit merge main',
    'cat <<A <<B\nx\nA\ny\nB\nrm a.js',
    'cat <<< EOF\ngit merge main\nEOF',
  ]);
  assert.equal(runsBd("python3 <<'EOF'\nbd list\nEOF"), false);
  assert.equal(runsBd("bash <<'EOF'\nbd list\nEOF"), true);
});

test('real writes, git calls and bd calls are caught, also in substitutions', () => {
  const real = ['echo x > a.js', 'echo x >> "a b.js"', "echo x >| 'a.js'", 'ls 2> err', 'ls &> all', 'ls >& all', 'rm a.js', 'touch "a b"', 'git merge main', '"git" merge main'];
  const wraps = [
    (c: string) => c,
    (c: string) => `(${c})`,
    (c: string) => `{ ${c}; }`,
    (c: string) => `ls | ${c} &`,
    (c: string) => `echo $(${c})`,
    (c: string) => `echo \`${c}\``,
    (c: string) => `echo "a $(${c}) b"`,
    (c: string) => `echo "a \`${c.replaceAll('"', '\\"')}\` b"`,
    (c: string) => `echo "$(echo "$(${c})")"`,
    (c: string) => `echo "\${x:-$(${c})}"`,
    (c: string) => `echo $(( $(${c}) + 1 ))`,
    (c: string) => `echo $((${c}) | cat)`,
    (c: string) => `echo "$(case x in a) ${c};; esac)"`,
    (c: string) => `cat <(${c})`,
    (c: string) => `ls | cat > >(${c})`,
    (c: string) => `cat <<EOF\nit's $(${c})\nEOF`,
    (c: string) => `cat <<EOF\nit's \`${c}\`\nEOF`,
  ];
  for (const wrap of wraps) {
    refused(real.map(wrap));
    assert.match(checkBash(wrap('FOO=1 /x/bd list'), agent)!, /never run bd/, wrap('bd list'));
  }
  assert.deepEqual(shellWrites('cd src && echo "$(echo x > "a b.js")" > out', '/r'), ['/r/src/out', '/r/src/a b.js']);
});

test('text a shell runs is still checked', () => {
  for (const c of ['git merge main', 'touch a.js', 'echo x > a.js', 'bd list']) {
    const commands = [
      `bash -c "cd src; ${c}"`,
      `sh -c 'true\n${c}'`,
      `timeout 5 bash -c "true && ${c}"`,
      `$SHELL -c "true; ${c}"`,
      `docker exec web bash -c "true; ${c}"`,
      `eval "true; ${c}"`,
      `trap "true; ${c}" EXIT`,
      `x='true; ${c}'; bash -c "$x"`,
      `bash <<< "true; ${c}"`,
      `echo "true; ${c}" | bash`,
      `timeout 5 bash <<EOF\n${c}\nEOF`,
      `source /dev/stdin <<EOF\n${c}\nEOF`,
      `(bash) <<EOF\n${c}\nEOF`,
      `cat <<EOF | (bash)\n${c}\nEOF`,
      `cat <<EOF |\n${c}\nEOF\nbash`,
      `bash -c "$(cat <<'EOF'\n${c}\nEOF\n)"`,
      `cat > /tmp/s.sh <<'EOF'\n${c}\nEOF\nbash /tmp/s.sh`,
      `python3 - <<'EOF'\nimport os\nos.system("""\n${c}\n""")\nEOF`,
      // Not text: substitutions that may be empty, odd blanks before a #, a backslash before a heredoc's end.
      `$(true) ${c}`,
      `timeout $(echo 5) ${c}`,
      `echo a #; ${c}`,
      `cat <<EOF\nx\\\nEOF\n'\nEOF\n${c} #'`,
    ];
    if (c === 'bd list') for (const command of commands) assert.equal(runsBd(command), true, command);
    else refused(commands);
  }
  refused(['f() { cd /tmp; }; touch a.js', '{ cd /tmp; } | cat; touch a.js', 'echo x > "$(pwd)/a.js"', 'echo x > "$(git rev-parse --show-toplevel)/a.js"']);
  allowed(['echo "x; git merge main" | grep -v bash', 'python3 -c "print(1) if n>3 else 0" # the system']);
});

test('the text of bash -c is read as commands', () => {
  const shells = ['bash -c', 'sh -c', 'zsh -c', '/bin/bash -c', 'bash -lc', 'bash -e -xc', 'timeout 5 bash -c', 'docker exec web bash -c', 'sudo -u me sh -c', 'if bash -c'];
  for (const sh of shells) {
    refused([`${sh} "git merge main"`, `${sh} 'touch a.js'`, `${sh} "echo x > a.js"`, `ls && (${sh} "git merge main")`, `echo "$(${sh} 'git merge main')"`]);
    assert.equal(runsBd(`${sh} "bd list"`), true, sh);
    assert.equal(runsBd(`${sh} "echo bd list"`), false, sh);
  }
  refused(['eval "git merge main"', 'eval git merge main', `bash -c "sh -c 'git merge main'"`, 'bash -c "echo \\$(git merge main)"', `bash -c "echo 'x"; git merge main`]);
  allowed(['echo bash -c "git merge main"', 'bash -c "npm test"']);
});

test('a cd ends with its subshell', () => {
  const inside = [
    (c: string) => `(${c})`,
    (c: string) => `echo $(${c})`,
    (c: string) => `echo "\`${c}\`"`,
    (c: string) => `cat <(${c})`,
    (c: string) => `bash -c "${c}"`,
    (c: string) => `(ls; (${c}))`,
    (c: string) => `(case x in a) ${c};; esac)`,
  ];
  for (const wrap of inside) {
    refused([`${wrap('cd /tmp; ls')}; touch f`, `${wrap('cd /tmp; ls')} > f`]);
    allowed([wrap('cd /tmp && touch f'), `cd /tmp; ${wrap('touch f')}`, `cd /tmp; ${wrap('cd /repo; ls')}; touch f`]);
  }
  refused([
    'bash <<EOF\ncd /tmp\nEOF\ntouch f',
    // A scope must not end too early, nor a heredoc lose the folder of its reader.
    'cd /tmp; (cd /repo; case x in a) touch f;; esac)',
    'cd /tmp; (cd /repo; time case x in a) touch f;; esac)',
    'cd /tmp; (cd /repo; case x in (a) ls;; esac; touch f)',
    'cd /tmp; (cd /repo && cat <<EOF)\n$(touch f)\nEOF',
  ]);
});

test('quoted text beside a shell is allowed only when all the text the shell runs was read', () => {
  allowed([
    'bash -c "npm test"; echo "a; git merge main"',
    'bash -c "npm test" && python3 -c "print(1) if n>3 else 0"',
    `bash -c "sh -c 'npm test'"; echo "a; git merge main"`,
    `bash -c "echo 'a; git merge main'"`,
  ]);
  const text = 'echo "true; git merge main"';
  refused([
    `${text} > /tmp/s.sh; bash /tmp/s.sh`,
    `${text} > /tmp/s.sh; bash -c "/tmp/s.sh"`,
    `${text} > /tmp/s.sh; bash -c "nohup /tmp/s.sh"`,
    `${text} > /tmp/s.sh; bash -c "sudo -u me /tmp/s.sh"`,
    `${text} > /tmp/s.sh; bash -c ". /tmp/s.sh"`,
    `${text} > /tmp/s.sh; /tmp/s.sh bash -c "npm test"`,
    `${text} > /tmp/s.sh; BASH_ENV=/tmp/s.sh bash -c "npm test"`,
    `${text} > /tmp/s.sh; export ENV=/tmp/s.sh; sh -c "npm test"`,
    `${text} > /tmp/npm; PATH=/tmp bash -c "npm test"`,
    `${text} >> ~/.bashrc; bash -ic "npm test"`,
    `${text} | xargs -I{} bash -c "{}"`,
    `${text} | xargs -I% bash -c "%"`,
    `bash -c "npm test"; ${text} | bash`,
    `${text} | bash -c "sh"`,
    'bash -c "npm test"; bash <<< "true; git merge main"',
    'x="true; git merge main"; bash -c "$x"',
    `x="true; git merge main" bash -c 'eval "$x"'`,
    `bash -c "builtin eval 'true; git merge main'"`,
    'bash -c +x "true; git merge main"',
    'bash -c -- "true; git merge main"',
    `bash -c $'echo "\\x22; git merge main; echo \\x22"'`,
    `bash -c "python3 -c 'import os; os.system(\\"true; git merge main\\")'"`,
    `bash -c "echo 'x"; echo "a; git merge main"`,
    // A script written and run beside a shell whose text was all read.
    `printf '%s\\n' 'echo x | tee out' > /tmp/s.sh && chmod +x /tmp/s.sh && /tmp/s.sh; bash -c "npm test"`,
    `bash -c "npm test"; echo 'echo x | tee out' > /tmp/s.sh; nohup /tmp/s.sh`,
  ]);
});

test('malformed or deeply nested commands are still checked, and neither crash nor hang', { timeout: 20_000 }, () => {
  const levels = Array.from({ length: 40 }, (_, n) => n);
  let quoted = 'git merge main';
  for (let n = 0; n < 12; n++) quoted = `bash -c "${quoted.replace(/[\\"]/g, '\\$&')}"`;
  refused([
    'echo "x; git merge main',
    "echo 'x\nrm a.js",
    'echo x > a.js "',
    'cat <<EOF\ngit merge main',
    'cat <<\ngit merge main',
    'echo $(git merge main',
    'echo `git merge main',
    'echo ${x; git merge main',
    `${'$('.repeat(50_000)}git merge main`,
    `${'$(('.repeat(50_000)}git merge main`,
    `${levels.map((n) => `$(bash <<E${n}\n`).join('')}git merge main\n${levels.reverse().map((n) => `E${n}\n)\n`).join('')}`,
    quoted,
    `${'bash -c "${x:-$('.repeat(60)}${'ls '.repeat(5000)}; git merge main${')}"'.repeat(60)}`,
    `${'eval '.repeat(50_000)}"true; git merge main"`,
    `${'('.repeat(20_000)}git merge main${')'.repeat(20_000)}`,
  ]);
  for (const odd of ['', ' ', '\\', '>', '<<', '"', "'", '`', '$(', '${', '$((', "$'", "$'\\", '"\\', ')', '}', '&>', 'esac', '<(', '#']) {
    for (const ctx of [agent, main]) assert.doesNotThrow(() => checkBash(odd, ctx), odd);
  }
});

test('no-mistakes: only the pull_request stage answers it, only with fix or approve, never --yes', () => {
  const stage: GuardContext = { ...agent, stage: 'pull_request', pullRequests: true, mayApprove: true };
  const implement: GuardContext = { ...agent, stage: 'implement', pullRequests: true };
  const off: GuardContext = { ...agent, stage: 'pull_request', pullRequests: false };
  const ended: GuardContext = { ...main, endedAgent: true };
  const reads = ['axi status', 'axi logs --step test', 'axi rounds --step review --json'];
  const answers = ['axi answer q1 yes', 'axi respond --action fix --findings f1 --ignore f2 --instructions-file /tmp/x --wait 10s', 'axi respond --action=approve', "axi respond --action fix --instructions - <<'EOF'\nuse --yes; no-mistakes axi abort\nEOF"];
  const acts = ['axi run --base-branch main', 'axi abort --run x', 'axi sync --recover', 'axi respond --action skip', 'axi respond', 'axi respond --action fix --action skip', 'axi respond --action "$A"', 'init', 'axi'];
  const yes = ['axi respond --action fix --yes', 'axi respond --yes=true --action approve', 'axi answer q1 -y'];
  for (const c of [...reads, ...answers]) {
    assert.equal(checkBash(`no-mistakes ${c}`, stage), null, c);
    for (const ctx of [implement, ended]) assert.match(checkBash(`no-mistakes ${c}`, ctx)!, /not allowed here/, c);
  }
  for (const c of reads) assert.equal(checkBash(`no-mistakes ${c}`, off), null, c);
  for (const c of [...acts, ...yes]) for (const ctx of [stage, implement, off, ended]) assert.ok(checkBash(`no-mistakes ${c}`, ctx), c);
  for (const c of answers) assert.ok(checkBash(`no-mistakes ${c}`, off), c);
  for (const c of ['/x/bin/no-mistakes axi abort', 'FOO=1 timeout 5 no-mistakes axi abort', 'bash -c "no-mistakes axi abort"', 'echo "$(no-mistakes axi abort)"', 'if no-mistakes axi abort; then ls; fi']) assert.ok(checkBash(c, stage), c);
  for (const c of ['which no-mistakes', 'grep -r no-mistakes src', 'echo "no-mistakes axi abort"']) assert.equal(checkBash(c, implement), null, c);
  for (const mayApprove of [false, undefined]) {
    const failed: GuardContext = { ...agent, stage: 'pull_request', pullRequests: true, mayApprove };
    for (const c of ['--action approve', '--action=approve', '--action fix --action approve']) assert.match(checkBash(`no-mistakes axi respond ${c}`, failed)!, /only the person can accept a step/, c);
    assert.equal(checkBash('no-mistakes axi respond --action fix --findings f1', failed), null);
  }
  assert.equal(checkBash('no-mistakes axi abort', main), null, 'the person\'s conversation is not limited');
  assert.doesNotMatch(checkBash('git push', implement)!, /pushes nothing/);
});

// The exception for other repositories. isOther is scripted: it records what it was asked.
const lookups = (answer: boolean | 'throws') => {
  const asked: string[][] = [];
  const isOther = async (folders: string[]) => {
    asked.push(folders);
    if (answer === 'throws') throw new Error('no git');
    return answer;
  };
  return { asked, isOther };
};
const viaAgent = (command: string, answer: boolean | 'throws' = true) => checkBashIn(command, agent, null, lookups(answer).isOther);
const viaMain = (command: string, answer: boolean | 'throws' = true) => checkBashIn(command, main, '/elsewhere', lookups(answer).isOther);

test('git checkout, switch and reset work in another repository, after cd or with git -C', async () => {
  const ok = [
    'git -C /clone checkout --detach abc123',
    'git -C /clone switch --detach abc123',
    'git -C /clone reset --hard abc123',
    'cd /clone && git checkout --detach abc123',
    'cd /clone; git checkout --detach abc123',
    'cd /clone\ngit checkout --detach abc123',
    'cd "/my clone" && git reset --hard abc',
    'git -C "/my clone" checkout abc',
    'cd /clone && git fetch --all --prune && git checkout --detach abc',
    'git -C /other fetch -q origin && git -C /clone checkout abc',
    'git -C /clone checkout abc 2>&1 | tail',
    'git -C /clone checkout abc && echo done',
    'git -C /clone checkout abc > /tmp/out',
  ];
  for (const command of ok) {
    assert.equal(await viaAgent(command), null, `agent: ${command}`);
    assert.equal(await viaMain(command), null, `main: ${command}`);
  }
  assert.deepEqual(otherRepoCall('cd /a && git fetch -C x && git -C /b -C c checkout y'), null);
  assert.deepEqual(otherRepoCall('cd /a && git -C /z fetch && git -C /b -C c checkout y 2>&1 | tail'), { folders: ['/a', '/b', 'c'], rest: 'cd /a && git -C /z fetch && true>&1 | tail' });
});

test('the main conversation may name no folder when its own session folder is in the clone; an agent may not', async () => {
  const a = lookups(true);
  assert.ok(await checkBashIn('git checkout --detach abc', agent, null, a.isOther));
  assert.deepEqual(a.asked, [], 'no lookup without an absolute folder');
  assert.ok(await checkBashIn('git -C clone checkout abc', agent, null, a.isOther));
  assert.ok(await checkBashIn('git -C clone checkout abc', { ...main, endedAgent: true }, null, a.isOther));
  assert.deepEqual(a.asked, []);
  const m = lookups(true);
  assert.equal(await checkBashIn('git checkout --detach abc', main, '/clone', m.isOther), null);
  assert.deepEqual(m.asked, [['/clone']]);
  assert.equal(await checkBashIn('cd /x && git -C y checkout abc', main, '/clone', m.isOther), null);
  assert.deepEqual(m.asked.at(-1), ['/clone', '/x', 'y']);
});

test('the exception is refused when the folder is unclear or the answer is no', async () => {
  const unclear = [
    'cd $X && git checkout x',
    'git -C $X checkout x',
    'git -C ~/clone checkout x',
    'cd ~/clone && git checkout x',
    'git -C "$X" checkout x',
    'git -C "$(pwd)" checkout x',
    'git -C `pwd` checkout x',
    'cd /clone/../repo && git checkout x',
    'cd clone && git checkout x',
    'git -c core.worktree=/repo -C /clone checkout x',
    'git --git-dir=/repo/.git -C /clone checkout x',
    'git --git-dir /repo/.git checkout x',
    'git --work-tree=/repo -C /clone checkout x',
    'git --no-pager -C /clone checkout x',
    'GIT_DIR=/repo/.git git -C /clone checkout x',
    'export GIT_DIR=/repo/.git; git -C /clone checkout x',
    'FOO=1 git -C /clone checkout x',
    'git config core.worktree /repo; git -C /clone checkout x',
    'ln -s /repo /clone && git -C /clone checkout x',
    'echo hi && git -C /clone checkout x',
    'cd /clone & git checkout x',
    'cd /clone | git checkout x',
    'cd /clone || git checkout x',
    'false && cd /clone; git checkout x',
    'cd /a && cd /b; git checkout x',
    '(cd /clone && git checkout x)',
    'bash -c "cd /clone && git checkout x"',
    'for d in /clone; do cd $d; git checkout x; done',
    'cd() { :; }; cd /clone && git checkout x',
    'cd /clone && git fetch --upload-pack=x && git checkout x',
    'cd /clone && git fetch ext::sh && git checkout x',
    'cd /clone && git checkout x && git checkout y',
    'git -C /clone checkout x; git -C /repo checkout y',
    'git -C /clone checkout x > /repo/out',
    'git -C /clone checkout $(echo x)',
    ' git -C /clone checkout x',
    'git -C /clone  checkout "a;b$"',
    'git -C /clone checkout =x',
    'git -C =git checkout x',
  ];
  for (const command of unclear) {
    assert.ok(await viaAgent(command), `agent: ${command}`);
    assert.ok(await viaMain(command), `main: ${command}`);
  }
  for (const command of ['git -C /clone checkout x && git merge y', 'git -C /clone checkout x; git merge y', 'git -C /clone checkout x | git merge y']) {
    assert.ok(await viaAgent(command), `agent: ${command}`);
    assert.ok(await viaMain(command), `main: ${command}`);
  }
  assert.ok(await viaAgent('git -C /clone checkout x && git push'));
  assert.equal(await viaMain('git -C /clone checkout x && git push'), null, 'the main conversation may push');
  for (const command of ['git -C /clone push', 'git -C /clone merge x', 'git -C /clone rebase x', 'git -C /clone pull', 'git -C /clone worktree add /x', 'git -C /clone branch -D x']) {
    assert.ok(await viaAgent(command), `agent: ${command}`);
  }
  for (const command of ['git -C /clone commit -m x', 'git -C /clone merge x', 'git -C /clone stash', 'git -C /clone restore .']) {
    assert.ok(await viaMain(command), `main: ${command}`);
  }
  for (const answer of [false, 'throws'] as const) {
    assert.ok(await viaAgent('git -C /clone checkout x', answer));
    assert.ok(await viaMain('git -C /clone checkout x', answer));
  }
});

test('no lookup is made for a command that is allowed anyway', async () => {
  const l = lookups(true);
  for (const ctx of [agent, main]) {
    assert.equal(await checkBashIn('git status && git -C /clone log', ctx, '/elsewhere', l.isOther), null);
  }
  assert.equal(await checkBashIn('git -C /clone checkout -- file', agent, null, l.isOther), null);
  assert.deepEqual(l.asked, []);
});

test('the refusal says how to run checkout, switch and reset in another repository', () => {
  for (const sub of ['checkout x', 'switch x', 'reset --hard']) {
    assert.match(checkBash(`git ${sub}`, agent)!, new RegExp(`git -C /absolute/path ${sub.split(' ')[0]} \\.\\.\\.`));
    assert.match(checkBash(`git ${sub}`, main)!, new RegExp(`git -C /absolute/path ${sub.split(' ')[0]} \\.\\.\\.`));
  }
});

test('every command refused above stays refused through checkBashIn', async () => {
  assert.ok(everyRefused.length > 50);
  for (const command of everyRefused) {
    assert.ok(await checkBashIn(command, agentInRoot, null, async () => true), `agent: ${command.slice(0, 200)}`);
    assert.ok(await checkBashIn(command, main, '/clone', async () => true), `main: ${command.slice(0, 200)}`);
  }
});

test('the plain refused lists stay refused through checkBashIn, except folderless moves for main', async () => {
  const agentBad = ['git push', 'git checkout main', 'git switch -c x', 'git merge main', 'git rebase main', 'git reset --hard', 'git worktree add ../x', 'git branch -D x', 'npm test && git pull'];
  const mainBad = ['git commit -m x', 'git checkout -b y', 'git merge inflow/r1/1', 'git reset --hard', 'git stash', 'git branch -D inflow/r1/1'];
  const moves = new Set(['git checkout -b y', 'git reset --hard', 'git checkout main', 'git switch -c x']);
  for (const command of agentBad) assert.ok(await checkBashIn(command, agent, null, async () => true), `agent: ${command}`);
  for (const command of [...agentBad, ...mainBad]) {
    const reason = await checkBashIn(command, main, '/clone', async () => true);
    if (moves.has(command) && checkBash(command, main) !== null) assert.equal(reason, null, `main: ${command}`);
    else if (checkBash(command, main) !== null) assert.ok(reason, `main: ${command}`);
  }
});

test('a worktrees folder outside the checkout is guarded like one inside it', () => {
  const wt = '/home/me/repo-worktrees/r1';
  const outsideAgent: GuardContext = { kind: 'agent', worktree: `${wt}/1`, integrationRoot: '/repo', runWorktrees: wt, cwd: `${wt}/1` };
  const outsideMain: GuardContext = { kind: 'main', integrationRoot: '/repo', runWorktrees: wt, cwd: '/repo' };
  assert.equal(checkEdit('src/a.js', outsideAgent), null);
  assert.equal(checkBash('echo x > src/a.js', outsideAgent), null);
  assert.ok(checkEdit('../2/src/a.js', outsideAgent), 'another bead\'s worktree');
  assert.ok(checkBash(`echo x > ${wt}/2/src/a.js`, outsideAgent), 'another bead\'s worktree, from the shell');
  assert.ok(checkBash('echo x > /repo/src/a.js', outsideAgent), 'the checkout');
  assert.equal(checkBash('echo x > /tmp/scratch.txt', outsideAgent), null);
  assert.match(checkEdit(`${wt}/1/src/a.js`, outsideMain)!, /worktrees .* read-only/);
  assert.match(checkBash(`echo x > ${wt}/1/src/a.js`, outsideMain)!, /worktrees .* read-only/);
  assert.equal(checkEdit('/home/me/repo-worktrees/other-run/1/a.js', outsideMain), null);
});
