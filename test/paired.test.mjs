import { test as nodeTest } from 'node:test';
const test = (name, fn) => nodeTest(name, { skip: !["linux", "darwin"].includes(process.platform) }, fn);
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore } from '../src/memory-store.ts';
import { resolveProject } from '../src/project.ts';
import { category, cycle, decide, pairedCommand } from '../src/paired.ts';
import { preview } from '../src/sync.ts';
import { blockedText, needsReview, originalBatch, ledger } from '../src/originals.ts';
import { memoryTools, toolNames } from '../src/memory-tools.ts';
import { syncFolder } from '../src/sync-files.ts';

const vector = { model: 'test', values: [1, 0] };
const git = (...args) => execFileSync('git', args, { env: { PATH: '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
async function pair(t, scope = 'project') {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'psm-pair-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const remote = join(dir, 'history.git');
  git('init', '--bare', '--template=', '-q', remote);
  async function device() {
    const root = await mkdtemp(join(dir, 'pc-'));
    for (const name of ['files', 'declined', 'approved']) await mkdir(join(root, name), { mode: 0o700 });
    const cwd = join(root, 'project');
    git('init', '--template=', '-q', cwd);
    git('-C', cwd, 'remote', 'add', 'origin', 'git@example.test:org/one.git');
    const db = join(root, 'db');
    await new MemoryStore(undefined, db).initialize({ model: 'test', dimensions: 2 });
    const store = new MemoryStore(await resolveProject(cwd, db), db);
    const target = scope === 'global' ? { scope } : { scope, cwd };
    const run = { store, target, embed: async () => vector };
    const folder = await syncFolder(join(root, 'files'));
    const inspect = () => preview(store, target, folder);
    const { channel } = await inspect();
    const peer = { root, remote, channels: [channel], projects: new Map([[store.project, channel]]), autoShare: true, recheck: async () => {} };
    return { peer, run, store, channel, inspect,
      add: (text, kind = 'note') => store.add({ text, kind, scope }, vector),
      list: () => store.list(scope),
      accept: change => decide(peer, run, channel, { kind: 'approve', change, index: 0 }),
      decline: change => decide(peer, run, channel, { kind: 'decline', change }),
      sync: (auto = false) => cycle(peer, [run], new AbortController().signal, auto),
    };
  }
  return [await device(), await device()];
}

test('only approved routine notes are copied, bidirectionally and exactly once; edits and deletions wait', async t => {
  const [a, b] = await pair(t);
  const first = await a.add('Use compact fixtures');
  await a.add('A second sample', 'preference');
  await a.add('Keep this private', 'guideline');
  await a.add('Use /home/fixture/private');
  const { changes, blocked } = await a.inspect();
  assert.equal(blocked, 1);
  assert.equal(changes.length, 3);
  await a.sync(); await b.sync();
  assert.equal((await b.list()).length, 0);
  const routine = changes.filter(c => category(a.channel, c, new Set()) === 'routine');
  assert.equal(routine.length, 2);
  for (const change of routine) assert.deepEqual(await a.accept(change), { applied: 1, declined: 0, queued: false });
  await Promise.all([b.sync(true), b.sync(true)]);
  assert.equal((await b.list()).length, 2);
  assert.equal((await b.inspect()).changes.length, 0);
  await b.add('Return trip');
  for (const c of (await b.inspect()).changes) await b.accept(c);
  await a.sync();
  assert.ok((await a.list()).some(n => n.text === 'Return trip'));
  await a.store.replace(first.id, 'A revised version', vector);
  const exportChange = async () => a.accept((await a.inspect()).changes.find(c => c.action === 'Export'));
  await exportChange(); await b.sync();
  assert.ok((await b.list()).some(n => n.text === first.text));
  for (const c of (await b.inspect()).changes) await b.accept(c);
  await a.store.remove(first.id); await exportChange(); await b.sync();
  assert.ok((await b.list()).some(n => n.text === 'A revised version'));
  assert.equal((await b.inspect()).changes[0].choices[0].note, null);
});

test('global and policy changes wait for a decision on each side; decline binds only the reviewed version', async t => {
  const [a, b] = await pair(t, 'global');
  const n = await a.add('Keep this decision private until approved');
  const [change] = (await a.inspect()).changes;
  assert.equal(category(a.channel, change, new Set()), 'critical');
  await a.decline(change);
  await assert.rejects(a.accept(change), /Decision changed/);
  assert.match((await a.sync()).join(''), /1 declined/);
  await a.store.replace(n.id, 'A new global version', vector);
  assert.match((await a.sync()).join(''), /0 need individual review · 1 private/);
  for (const c of (await a.inspect()).changes) await a.accept(c);
  await b.sync();
  assert.deepEqual(await b.list(), []);
  assert.equal((await b.inspect()).changes[0].action, 'Import');
  for (const c of (await b.inspect()).changes) await b.accept(c);
  assert.equal((await b.list()).length, 1);
});

test('stale approvals leave no receipt; unpaired projects fail closed; offline approvals retry', async t => {
  const [a, b] = await pair(t);
  const n = await a.add('Sensitive fixture');
  const stale = (await a.inspect()).changes[0];
  await a.store.replace(n.id, 'Current fixture', vector);
  await assert.rejects(a.accept(stale), /Blocked memory|preview changed/);
  assert.deepEqual(await readdir(join(a.peer.root, 'approved')), []);
  const change = (await a.inspect()).changes[0];
  a.peer.projects.clear();
  await assert.rejects(a.accept(change), /Not paired/);
  a.peer.projects.set(a.store.project, a.channel);
  a.peer.remote = join(a.peer.root, 'missing');
  assert.equal((await a.accept(change)).queued, true);
  a.peer.remote = b.peer.remote;
  await a.sync(); await b.sync();
  assert.equal((await b.list())[0].text, 'Current fixture');
});

test('orphaned approval receipts are not uploads, even after a successful exchange', async t => {
  const [a] = await pair(t, 'global');
  await writeFile(join(a.peer.root,'approved',`psm-global-${'a'.repeat(64)}.json`), '');
  const ctx = {mode:'rpc', ui:{notify:text=>text}};
  for (const command of ['status global','now global','status global']) {
    const message = await pairedCommand(a.peer,command,ctx,a.store,a.run.embed);
    assert.match(message, /0 awaiting upload/);
  }
});

test('approved offline publications retry across contexts; cached routine receipts wait for their own project', async t => {
  const [a,b] = await pair(t);
  for (const pc of [a,b]) pc.peer.channels.push('global');
  a.peer.remote = join(a.peer.root, 'offline');
  await a.add('Routine fixture');
  await a.add('Policy fixture', 'guideline');
  for (const c of (await a.inspect()).changes) assert.equal((await a.accept(c)).queued, true);
  a.peer.remote = b.peer.remote;
  // Cross-scope retries respect the same device-wide backoff as the original scope.
  await utimes(join(a.peer.root, 'offline'), 1, 1);
  for (const pc of [a,b]) await cycle(pc.peer, [{ ...pc.run, target: {scope:'global'} }], new AbortController().signal, true);
  assert.deepEqual(await b.list(), []);
  const ctx = { cwd: b.run.target.cwd, mode: 'rpc', ui: { notify: text => text } };
  const status = await pairedCommand(b.peer, 'status', ctx, b.store, b.run.embed);
  assert.match(status, /1 need individual review.*1 to receive/);
  await b.sync();
  assert.deepEqual((await b.list()).map(n=>n.text), ['Routine fixture']);
});

test('notices, status and RPC never expose note text; global and guideline imports are not routine', async t => {
  const [a,b] = await pair(t);
  await a.add('Canary policy', 'guideline');
  await a.add('Canary production access');
  const messages = await a.sync(true);
  assert.deepEqual(messages, []);
  const ctx = { cwd: a.run.target.cwd, mode: 'rpc', ui: { notify: text => messages.push(text) } };
  for (const args of ['status', 'review']) await pairedCommand(a.peer, args, ctx, a.store, a.run.embed);
  assert.match(messages.join(), /0 need individual review · 2 private/);
  assert.doesNotMatch(messages.join(), /Canary/);
  for (const c of (await a.inspect()).changes) await a.accept(c);
  assert.match((await b.sync(true)).join(), /2 shared changes need individual review/);
  assert.deepEqual(await b.list(), []);
});

test('new private global notes stay quiet; one RPC child cannot consume a shared reminder for another session', async t => {
  const [a,b] = await pair(t,'global');
  const seen = new Map();
  const check = () => cycle(b.peer,[b.run],new AbortController().signal,true,seen);
  const due = () => utimes(join(b.peer.root,'checked-global'),1,1);
  await b.add('Ordinary private note');
  assert.deepEqual(await check(), []);
  await b.add('Another private note');
  await due();
  assert.deepEqual(await check(), []);
  await a.add('Only one approved change');
  for (const c of (await a.inspect()).changes) await a.accept(c);
  await due();
  assert.match((await b.sync(true)).join(), /1 shared change/);
  assert.match((await check()).join(), /1 shared change/);
  assert.deepEqual(await check(), []);
  await b.add('Local note does not repeat the reminder');
  await due();
  assert.deepEqual(await check(), []);
});

test('a failed embedding does not immediately exchange or warn again', async t => {
  const [a,b] = await pair(t);
  await a.add('Routine fixture');
  for (const c of (await a.inspect()).changes) await a.accept(c);
  b.run.embed = async () => { throw Error('local embedding unavailable'); };
  await assert.rejects(b.sync(true), /local embedding/);
  b.peer.remote = join(b.peer.root,'unreachable');
  assert.deepEqual(await b.sync(true), []);
  assert.deepEqual(await b.sync(true), []);
  assert.ok(!(await readdir(b.peer.root)).includes('offline'));
  assert.deepEqual(await b.list(), []);
  b.peer.remote = a.peer.remote;
  b.run.embed = async () => vector;
  await b.sync();
  assert.equal((await b.list()).length, 1);
});

test('approvals queue during offline backoff until an explicit now or a due retry', async t => {
  const [a,b] = await pair(t,'global');
  a.peer.remote = join(a.peer.root,'missing');
  await assert.rejects(a.sync(true));
  a.peer.remote = b.peer.remote;
  await a.add('Reviewed fixture');
  assert.equal((await a.accept(...(await a.inspect()).changes)).queued, true);
  assert.ok((await readdir(a.peer.root)).includes('offline'));
  assert.equal((await b.inspect()).revisionIds.size, 0);
  await a.sync();
  assert.ok(!(await readdir(a.peer.root)).includes('offline'));
  a.peer.remote = join(a.peer.root,'missing');
  await assert.rejects(a.sync(true));
});

test('connection failures warn once until a successful retry', async t => {
  const [a,b] = await pair(t,'global');
  a.peer.remote = join(a.peer.root,'missing');
  await assert.rejects(a.sync(true));
  await utimes(join(a.peer.root,'offline'),1,1);
  await utimes(join(a.peer.root,'checked-global'),1,1).catch(e=>{ if(e.code !== 'ENOENT') throw e; });
  assert.deepEqual(await a.sync(true), []);
  a.peer.remote = b.peer.remote;
  await a.sync();
  assert.ok(!(await readdir(a.peer.root)).includes('offline'));
});

async function autoSharePair(t) {
  const devices = await pair(t);
  for (const pc of devices) {
    pc.peer.autoShare = true;
    pc.add = async (text, kind = 'note') => {
      const batch = originalBatch(async () => pc.peer.autoShare ? ledger(pc.peer.root, pc.store.project, pc.channel) : undefined);
      const tools = memoryTools(() => pc.store, () => assert.fail(), async () => vector, batch.prepare);
      const {value: note} = await tools.find(tool => tool.name === toolNames.memoryAdd).call({scope:'project',kind,text});
      await batch.finish(false);
      return note;
    };
  }
  return devices;
}

const texts = async pc => (await pc.list()).map(n => n.text).sort();
const rpc = (pc, notify = () => {}) => ({ cwd: pc.run.target.cwd, mode: 'rpc', ui: { notify } });

test('restoring edited text or kind cannot revive an automatic receipt', async t => {
  const [a,b] = await autoSharePair(t);
  const first = await a.add('First original');
  const stale = (await a.inspect()).changes[0];
  await a.store.replace(first.id, 'Intermediate version', vector);
  await a.store.replace(first.id, first.text, vector);
  const second = await a.add('Second original');
  await a.store.reclassify([{note:second,kind:'preference'}]);
  const changed = (await a.list()).find(n => n.id === second.id);
  assert.equal(changed.kind, 'preference');
  await a.store.reclassify([{note:changed,kind:'note'}]);
  const third = await a.add('Unchanged original');
  await a.store.replace(third.id, third.text, vector);
  await a.sync(); await b.sync();
  assert.deepEqual(await texts(b), [third.text]);
  await assert.rejects(a.accept(stale), /preview changed/);
});

test('auto-share observes actual memory_add results, not replacements or ambiguous prose', async t => {
  const [a,b] = await autoSharePair(t);
  const batch = originalBatch(async () => ledger(a.peer.root, a.store.project, a.channel));
  const tools = memoryTools(() => a.store, () => assert.fail(), async () => vector, batch.prepare);
  const add = text => tools.find(tool => tool.name === toolNames.memoryAdd).call({scope:'project',kind:'note',text});
  const {value} = await add('Draft before first publication');
  await a.store.replace(value.id, 'Revised before first publication', vector);
  await add('Public fixture');
  await add('jwt: synthetic.example.value');
  await add('Example student record');
  await batch.finish(false);
  const seen = new Map();
  const check = () => cycle(a.peer,[a.run],new AbortController().signal,true,seen);
  assert.deepEqual(await check(), []);
  assert.match((await a.sync()).join(), /0 need individual review · 2 private/);
  assert.deepEqual(await check(), []);
  assert.deepEqual(await b.sync(true), []);
  assert.deepEqual(await texts(b), ['Public fixture']);
});

test('settled writes bypass a warm check once, without sending drafts or echoing imports', async t => {
  const [a,b] = await autoSharePair(t);
  const seen = new Map();
  const settle = () => cycle(a.peer, [{ ...a.run, afterTurn: true }], new AbortController().signal, true, seen);
  await settle(); // warm both the machine throttle and the session cache
  const batch = originalBatch(async () => ledger(a.peer.root, a.store.project, a.channel));
  const tools = memoryTools(() => a.store, () => assert.fail(), async () => vector, batch.prepare);
  const call = async (name, args) => (await tools.find(tool => tool.name === name).call(args)).value;
  const add = text => call(toolNames.memoryAdd, { scope:'project', kind:'note', text });
  await add('Aborted turn');
  await batch.finish(true);
  const draft = await add('Unshared draft');
  await a.sync(); // another session checks the same DB before this writer settles
  assert.equal((await a.inspect()).revisionIds.size, 0);
  await call(toolNames.memoryReplace, {id:draft.id, text:'Revised before sharing'});
  const shared = await add('Routine fixture');
  await batch.finish(false);
  assert.equal((await a.inspect()).revisionIds.size, 0);
  assert.deepEqual(await settle(), []);
  await b.sync();
  assert.deepEqual(await texts(b), ['Routine fixture']);
  assert.equal((await a.inspect()).revisionIds.size, 1);
  assert.equal(b.store.pendingWrite('project'), undefined);

  await call(toolNames.memoryReplace, {id:shared.id, text:'Review this edit'});
  assert.deepEqual(await settle(), ['Project: 1 shared change needs individual review']);
  await call(toolNames.memoryRemove, {id:shared.id});
  assert.deepEqual(await settle(), ['Project: 1 shared change needs individual review']);
  await b.sync();
  assert.deepEqual(await texts(b), ['Routine fixture']);
  a.peer.remote = join(a.peer.root,'unreachable');
  await call(toolNames.memoryRemove, {id:shared.id}); // missing, not a write
  await call(toolNames.memoryReplace, {id:shared.id, text:'Missing'});
  await call(toolNames.memoryReplace, {id:draft.id, text:'Revised before sharing'});
  await call(toolNames.memoryRead, {id:draft.id});
  assert.deepEqual(await settle(), []); // an unnecessary exchange would fail
});

test('write hints are scope-specific, survive overlapping checks and ignore failed writes', async t => {
  const [a] = await pair(t);
  const {store} = a;
  const first = await a.add('First');
  const checked = store.pendingWrite('project');
  assert.equal(store.pendingWrite('global'), undefined);
  const second = await a.add('Second');
  checked(); // a check that started before the second save
  store.pendingWrite('project')();
  await assert.rejects(store.replace(first.id, 'Invalid', {model:'wrong', values:[1,0]}));
  assert.equal(store.pendingWrite('project'), undefined);
  const global = await store.add({scope:'global',kind:'note',text:'Local only'}, vector);
  store.pendingWrite('global')();
  await store.reclassify([{note:global,kind:'preference'}]);
  store.pendingWrite('global')();
  assert.equal(store.pendingWrite('project'), undefined);
  await store.cleanGuidance([{note:first,replacement:null}]);
  store.pendingWrite('project')();
  await store.merge(second, [], 'Rewritten', vector);
  store.pendingWrite('project')();
  assert.equal(store.pendingWrite('global'), undefined);
});

test('auto-share sends a project note automatically and a preference back with now', async t => {
  const [a, b] = await autoSharePair(t);
  await a.add('Alpha fixture');
  await b.add('Beta fixture', 'preference');
  await a.sync(true);
  await pairedCommand(b.peer, 'now', rpc(b), b.store, b.run.embed);
  await a.sync();
  for (const pc of [a, b]) {
    assert.deepEqual((await pc.list()).map(n => `${n.kind}: ${n.text}`).sort(), [
      'note: Alpha fixture', 'preference: Beta fixture',
    ]);
    assert.deepEqual((await pc.inspect()).changes, []);
  }
});

test('auto-share links identical project notes without replacing either local ID', async t => {
  const [a, b] = await autoSharePair(t);
  const originalA = await a.add('Shared fixture');
  const originalB = await b.add(originalA.text);
  await a.sync(true);
  await b.sync(true);
  await a.sync();
  for (const [pc, original] of [[a, originalA], [b, originalB]]) {
    assert.deepEqual((await pc.list()).map(n => n.id), [original.id]);
    const { changes, revisionIds } = await pc.inspect();
    assert.equal(revisionIds.size, 1);
    assert.deepEqual(changes, []);
  }
});

test('auto-share does not publish on status or on opening and canceling review', async t => {
  const [a, b] = await autoSharePair(t);
  const note = await a.add('Quiet review fixture');
  const notices = [];
  const ctx = rpc(a, text => notices.push(text));
  await pairedCommand(a.peer, 'status', ctx, a.store, a.run.embed);
  await pairedCommand(a.peer, 'review', {
    ...ctx, mode: 'tui', hasUI: true, ui: { ...ctx.ui, custom: async () => -1 },
  }, a.store, a.run.embed);
  await b.sync();
  assert.ok(!notices.join('\n').includes(note.text));
  assert.equal((await a.inspect()).changes[0]?.action, 'Share');
  assert.equal((await a.inspect()).revisionIds.size, 0);
  assert.equal((await b.inspect()).revisionIds.size, 0);
  assert.deepEqual(await b.list(), []);
});

test('auto-share does not disclose global, policy, flagged, secret or declined notes', async t => {
  const [a, b] = await autoSharePair(t);
  const declined = await a.add('Declined fixture');
  await a.decline((await a.inspect()).changes.find(c => c.localId === declined.id));
  const policy = await a.add('Policy fixture', 'guideline');
  const flagged = await a.add('Canary production access');
  const secret = await a.add('token=synthetic-fixture-not-a-credential');
  const global = await a.store.add({ scope: 'global', kind: 'preference', text: 'Global fixture' }, vector);
  const notices = [];
  for (const pc of [a, b]) pc.peer.channels.push('global');
  for (const automatic of [true, false]) {
    for (const pc of [a, b]) {
      const runs = [pc.run, { ...pc.run, target: { scope: 'global' } }];
      notices.push(...await cycle(pc.peer, runs, new AbortController().signal, automatic));
    }
  }
  for (const note of [policy, flagged, secret, declined, global]) {
    assert.ok(!notices.join('\n').includes(note.text));
  }
  assert.deepEqual(await b.list(), []);
  assert.deepEqual(await b.store.list('global'), []);
  for (const pc of [a, b]) {
    assert.deepEqual(await readdir(join(pc.peer.root, 'files')), []);
  }
});

test('short credential labels do not auto-share; normal build notes remain routine', async t => {
  const [a,b] = await autoSharePair(t);
  for (const text of ['Passcode is 4821', '{"login":"demo/synthetic"}']) {
    const note = await a.add(text);
    assert.ok(blockedText(text));
    const change = (await a.inspect()).changes.find(c => c.localId === note.id);
    assert.ok(change);
    await assert.rejects(a.accept(change), /Blocked memory|preview changed/);
  }
  for (const text of ['db pass: synthetic', 'pwd for staging is synthetic', 'Login is demo / synthetic for the staging box',
    'Door code 4821', 'Laptop unlock code 482193', 'The wifi code at home is 48213977',
    'Use sk_test_' + 'syntheticFixture for local checkout']) await a.add(text);
  await a.sync(true); await b.sync();
  assert.deepEqual(await readdir(join(a.peer.root,'approved')), []);
  assert.deepEqual(await b.list(), []);
  for (const text of ['Login is optional in the demo', 'pass: synthetic']) {
    assert.ok(!blockedText(text) && needsReview({kind:'note',text}));
  }
  for (const text of ['Tests pass: all smoke checks green', 'Tests pass after rebasing', 'Run npm test', 'Exit code 1', 'Use Node 22', 'pnpm over npm']) {
    assert.ok(!blockedText(text) && !needsReview({kind:'note',text}));
  }
});

test('formatting cannot turn recovery material into routine prose', () => {
  for (const heading of ['Backup codes','Backup **codes**','__Backup__ `codes`','| Backup | codes |','Reco**very** codes']) {
    assert.ok(needsReview({kind:'note',text:heading}));
    for (const row of ['1. 123456','> - `TEST-AAAA`','> ```text\n> 123456\n> ```','| TEST-AAAA |']) {
      assert.ok(blockedText(`${heading}\n${row}`));
    }
  }
});

test('auto-share excludes recovery codes and chat records; ambiguous mentions stay reviewable', async t => {
  const [a,b] = await autoSharePair(t);
  for (const text of ['2FA recovery codes:\nTEST-AAAA\nTEST-BBBB', 'Backup codes = 123456 654321',
    'PIN is 1234', '[{"role":"user","content":"fixture"},{"role":"assistant","content":"example"}]',
    'Recovery phrase is one two three four five six', 'Backup codes are ALPHA BRAVO', 'OTP: JRWXQL',
    '- role: user\n  content: example\n- role: assistant\n  content: fixture',
    'Backup codes\n1. 123456\n2. 654321', 'Recovery codes\n```text\nTEST-AAAA\nTEST-BBBB\n```',
    'Backup codes\n- `123456`\n- `654321`', 'Backup **codes**\n1. 123456\n2. 654321',
    '> Backup codes\n> ```text\n> 123456\n> ```', '## **Recovery** _codes_\n> 1. `TEST-AAAA`',
    'The toolbar pin is optional.', 'Show recovery codes in settings.\nLook in section 123.',
    'Show **backup** `codes` in the settings menu.']) await a.add(text);
  assert.match((await a.sync()).join(), /0 routine · 0 need individual review · 3 private \(optional\) · 14 blocked/);
  for (const change of (await a.inspect()).changes) {
    if (change.local.text.startsWith('The toolbar') || change.local.text.startsWith('Show')) continue;
    await assert.rejects(a.accept(change), /Blocked memory|preview changed/);
  }
  await b.sync();
  assert.deepEqual(await b.list(), []);
  for (const dir of ['approved','files']) assert.deepEqual(await readdir(join(a.peer.root,dir)), []);
  const ordinary = await a.add('Use the role: user-facing label in changelogs.');
  await a.sync(); await b.sync();
  assert.deepEqual(await texts(b), [ordinary.text]);
});

test('ambiguous duplicates are reviewable without an unsafe approval option', async t => {
  const [a, b] = await pair(t);
  for (const device of [a, b, b]) await device.add('Same text');
  await a.accept((await a.inspect()).changes[0]);
  assert.match((await b.sync(true)).join(), /1 shared change needs/);
  const { screens } = await terminal(b, 'review', [1]);
  assert.match(screens[0], /No unique local match/);
  assert.match(screens[0], /Blocked: check for duplicates/);
  assert.doesNotMatch(screens[0], /Record match|Add local memory/);
  assert.match((await b.sync()).join(), /1 declined/);
  assert.equal((await b.list()).length, 2);
});

test('conflicts retain safe choice indices', async t => {
  const [a,b] = await autoSharePair(t);
  const original = await a.add('Shared version');
  await a.sync(); await b.sync();
  await b.store.replace((await b.list())[0].id, 'Safe peer edit', vector);
  for (const c of (await b.inspect()).changes) await b.accept(c);
  await a.store.replace(original.id, 'DB_URL=synthetic', vector);
  assert.match((await a.sync()).join(), /1 need individual review/);
  const [conflict] = (await a.inspect()).changes;
  assert.equal(conflict.action, 'Conflict');
  await assert.rejects(a.accept(conflict), /Blocked memory|preview changed/);
  const screens = [];
  const ctx = { ...rpc(a), mode:'tui', hasUI:true, ui:{notify(){}, input: () => join(a.peer.root,'files'), custom: async render => {
    const view = render({terminal:{rows:30}}, {fg:(_,text)=>text}, {}, ()=>{});
    screens.push(view.render(90).join('\n'));
    return 1;
  }}};
  await pairedCommand(a.peer,'review',ctx,a.store,a.run.embed);
  assert.doesNotMatch(screens.join(), /DB_URL|Publish local version/);
  assert.match(screens[1], /Use version 1 locally/);
  assert.deepEqual(await texts(a), ['Safe peer edit']);
});

test('auto-share leaves tracked edits, removals and conflicts for review', async t => {
  const [a, b] = await autoSharePair(t);
  const edited = await a.add('Edit fixture');
  const removed = await a.add('Removal fixture');
  const conflicted = await a.add('Conflict fixture');
  for (const c of (await a.inspect()).changes) await a.accept(c);
  await b.sync();
  const bConflict = (await b.list()).find(n => n.text === conflicted.text);
  await b.store.replace(bConflict.id, 'Version from beta', vector);
  await b.accept((await b.inspect()).changes.find(c => c.localId === bConflict.id));
  const { revisionIds } = await b.inspect();
  await a.store.replace(edited.id, 'Edited fixture', vector);
  await a.store.remove(removed.id);
  await a.store.replace(conflicted.id, 'Version from alpha', vector);
  await a.sync(true);
  await a.sync();
  await b.sync();
  assert.deepEqual(await texts(a), ['Edited fixture', 'Version from alpha']);
  assert.deepEqual(await texts(b), [edited.text, removed.text, 'Version from beta']);
  assert.deepEqual((await a.inspect()).changes.map(c => c.action).sort(), ['Conflict', 'Export', 'Export']);
  for (const pc of [a, b]) assert.deepEqual((await pc.inspect()).revisionIds, revisionIds);
});

function terminal(pc, args, answers, onSave) {
  const screens = [], notices = [];
  const ctx = { cwd: pc.run.target.cwd, mode: 'tui', hasUI: true, ui: {
    notify: text => notices.push(text),
    custom: async render => {
      const saved = Promise.withResolvers();
      const view = render({terminal:{rows:40}, requestRender(){}}, {fg:(_,text)=>text},
        {matches: (key, name) => key === 'esc' && name === 'tui.select.cancel'}, saved.resolve);
      const screen = view.render(110).join('\n');
      if (screen.startsWith('Applying...')) {
        onSave?.(view);
        return saved.promise;
      }
      screens.push(screen);
      assert.ok(answers.length, 'unexpected extra prompt');
      return answers.shift();
    },
  }};
  return pairedCommand(pc.peer, args, ctx, pc.store, pc.run.embed).then(() => {
    assert.deepEqual(answers, []);
    return { screens, notices: notices.join('\n') };
  });
}

test('private global candidates are quiet and still available for explicit individual sharing', async t => {
  const [a,b] = await pair(t, 'global');
  a.peer.autoShare = true;
  await a.add('Private fixture');
  assert.deepEqual(await a.sync(true), []);
  const empty = await terminal(a, 'global', []);
  assert.match(empty.notices, /0 need individual review · 1 private.*\nOptional: \/psm-sync private global/);
  assert.doesNotMatch(empty.notices, /Private fixture/);
  const canceled = await terminal(a, 'private global', [1, 1, -1]);
  assert.match(canceled.screens[2], /Confirm this change/);
  assert.equal((await a.inspect()).revisionIds.size, 0);
  await terminal(a, 'private global', [1, 1, 1]);
  assert.match((await b.sync(true)).join(), /1 shared change needs/);
  assert.deepEqual(await b.list(), []);
});

test('one pass advances after skip, decline and approval; Esc leaves the rest untouched', async t => {
  const [a,b] = await pair(t, 'global');
  b.peer.autoShare = true;
  await b.add('Never proposed by default');
  for (let i = 0; i < 4; i++) await a.add(`Shared fixture ${i}`);
  for (const change of (await a.inspect()).changes) await a.accept(change);
  assert.match((await b.sync(true)).join(), /4 shared changes need/);
  const {screens, notices} = await terminal(b, 'global', [0, 2, 1, 1, -1]);
  assert.equal(new Set([0,1,2,4].map(i => screens[i].match(/Shared fixture \d/)[0])).size, 4);
  assert.doesNotMatch(screens.join(), /Never proposed/);
  assert.match(notices, /1 applied · 1 declined · 1 skipped · 1 not reviewed/);
  assert.match((await b.sync()).join(), /2 need individual review · 1 private/);
  assert.equal((await b.list()).length, 2);
  const resumed = await terminal(b, 'global', [0, 0]);
  assert.equal(resumed.screens[0].match(/Shared fixture \d/)[0], screens[0].match(/Shared fixture \d/)[0]);
  assert.match(resumed.notices, /2 skipped · 0 not reviewed\nOptional: \/psm-sync private global/);
  assert.equal((await readdir(join(b.peer.root, 'declined'))).length, 1);
});

test('Esc during save ends the pass after committing only the confirmed decision', async t => {
  const [a,b] = await pair(t, 'global');
  for (const text of ['First', 'Second']) await a.add(text);
  for (const change of (await a.inspect()).changes) await a.accept(change);
  await b.sync();
  const {notices} = await terminal(b, 'global', [1,1], view => {
    view.handleInput('esc');
    assert.match(view.render(80)[0], /exiting/);
  });
  assert.match(notices, /1 applied .* 1 not reviewed/);
  assert.equal((await b.list()).length, 1);
});

test('an exchange during review defers a changed proposal without losing the next one', async t => {
  const [a,b] = await pair(t, 'global');
  for (const text of ['One', 'Two', 'Three']) await a.add(text);
  for (const change of (await a.inspect()).changes) await a.accept(change);
  await b.sync();
  const second = (await b.inspect()).changes[1].files[0].text;
  await a.store.replace((await a.list()).find(n => n.text === second).id, 'New revision', vector);
  for (const c of (await a.inspect()).changes) await a.accept(c);
  const {screens, notices} = await terminal(b, 'global', [1,1,1,1]);
  assert.match(notices, /2 applied .* 1 changed/);
  assert.ok(!screens.join().includes(`"${second}"`) && !screens.join().includes('New revision'));
  assert.equal((await b.inspect()).changes[0].files[0].text, 'New revision');
});

test('offline backoff also covers a failed upload after automatic publication', async t => {
  const [a,b] = await autoSharePair(t);
  let calls = 0;
  const peer = { ...a.peer, get remote() { return ++calls === 2 ? join(a.peer.root,'missing') : b.peer.remote; } };
  const settle = () => cycle(peer, [{ ...a.run, afterTurn:true }], new AbortController().signal, true);
  await a.add('First fixture');
  await assert.rejects(settle());
  assert.equal(calls, 2);
  await a.add('Second fixture');
  assert.deepEqual(await settle(), []);
  assert.equal(calls, 2);
  await utimes(join(peer.root,'offline'),1,1);
  await settle();
  await b.sync();
  assert.deepEqual(await texts(b), ['First fixture','Second fixture']);
});

test('write checks respect offline backoff and resolve concurrent edit/delete only on review', async t => {
  const [a,b] = await autoSharePair(t);
  const settled = pc => cycle(pc.peer, [{ ...pc.run, afterTurn:true }], new AbortController().signal, true);
  const note = await a.add('Common version');
  await settled(a);
  await settled(b);
  const [copy] = await b.list();
  const remote = a.peer.remote;
  for (const pc of [a,b]) pc.peer.remote = join(pc.peer.root,'missing');
  await a.store.replace(note.id, 'Intermediate version', vector);
  await a.store.replace(note.id, 'Final version', vector);
  await b.store.remove(copy.id);
  for (const pc of [a,b]) {
    await assert.rejects(settled(pc));
    const [change] = (await pc.inspect()).changes;
    assert.equal((await pc.accept(change)).queued, true);
    pc.peer.remote = remote;
  }
  await a.add('Added during outage');
  assert.deepEqual(await settled(a), []);
  assert.ok((await readdir(a.peer.root)).includes('offline'));
  for (const pc of [a,b]) {
    await utimes(join(pc.peer.root,'offline'),1,1);
    await settled(pc); // the pending write survives the outage even if the scope marker is still warm
    assert.equal(pc.store.pendingWrite('project'), undefined);
  }
  await a.sync();
  for (const pc of [a,b]) {
    const { changes, revisionIds } = await pc.inspect();
    assert.deepEqual(changes.map(c => c.action), ['Conflict']);
    assert.deepEqual(changes[0].choices.map(c => c.note), [null]);
    assert.equal(revisionIds.size, 4); // common, final, deletion and the new add only
  }
  assert.deepEqual(await texts(a), ['Added during outage','Final version']);
  assert.deepEqual(await texts(b), ['Added during outage']);
  for (const c of (await a.inspect()).changes) await a.accept(c);
  await b.sync();
  for (const c of (await b.inspect()).changes) await b.accept(c);
  for (const pc of [a,b,a,b]) {
    await pc.sync();
    assert.deepEqual(await texts(pc), ['Added during outage']);
    assert.deepEqual((await pc.inspect()).changes, []);
  }
});

test('auto-share publishes a pending project note after reconnect', async t => {
  const [a, b] = await autoSharePair(t);
  await a.add('Reconnect fixture');
  a.peer.remote = join(a.peer.root, 'missing');
  // Offline checks may reject or return a notice; neither reaches the other device.
  await a.sync(true).catch(error => assert.ok(error instanceof Error));
  await b.sync();
  assert.deepEqual(await b.list(), []);
  a.peer.remote = b.peer.remote;
  await a.sync();
  await b.sync();
  assert.deepEqual(await texts(b), ['Reconnect fixture']);
});

test('auto-share opt-out blocks publishing and requires individual receipt', async t => {
  const [a, b] = await autoSharePair(t);
  a.peer.autoShare = false;
  b.peer.autoShare = false;
  await a.add('Opt-out fixture');
  await a.sync(true);
  await a.sync();
  await b.sync();
  assert.deepEqual(await b.list(), []);
  assert.equal((await b.inspect()).revisionIds.size, 0);
  await a.accept((await a.inspect()).changes[0]);
  await b.sync();
  assert.deepEqual(await b.list(), []);
  await b.accept((await b.inspect()).changes[0]);
  assert.deepEqual(await texts(b), ['Opt-out fixture']);
});
