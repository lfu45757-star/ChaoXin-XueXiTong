import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('../extension/content.js', import.meta.url), 'utf8');
const answer = { answers: [{ id: '1', values: ['A'], confidence: .99 }] };

// Run the actual content script as a child frame. Explicit ticks replace real waits.
function setup({ solve = () => answer, click, image, event, old, autoSubmit = true } = {}) {
  const state = { started: 10, enabled: true, config: { confidence: .85, autoSubmit }, quizRecoveries: {} };
  const log = { calls: 0, claims: 0, releases: 0, clicks: 0, writes: 0, events: [], budgets: [] };
  let now = 1000000, route = 'lesson-1', receipt = false, timer, done;
  const local = {};
  const node = { isConnected: true, classList: { contains: () => false }, querySelector: () => ({}) };
  const adapter = {
    routeSignature: () => route, jobs: () => [], workTitle: () => 'test', all: () => [], frameState: () => ({}),
    gate: () => false, isWorkPage: () => true, platformWorkCompleted: () => false, textReading: () => null,
    parseQuestions: () => [{ data: { id: '1', type: 'single', text: route }, node, hasImages: !!image }],
    courseContext: () => ({}), submissionSuccess: () => receipt, platformWorkPending: () => false,
    validateAnswers() {}, verifyAnswers() {}, applyAnswers() { log.writes++; }, captureQuestionImages: image,
    submitButton: () => ({}), prepareClick() {}, safeClick() { log.clicks++; click?.(); receipt = true; }
  };
  async function dispatch(msg) {
    switch (msg.type) {
      case 'state': return structuredClone(state);
      case 'reports': return [];
      case 'report':
        if (!msg.value.busy) done(structuredClone(msg.value));
        return;
      case 'claimTask': log.claims++; return { ok: true };
      case 'releaseTask': log.releases++; return;
      case 'event': log.events.push(msg.value.type); return event?.();
      case 'quizRecovery': state.quizRecoveries[msg.key] = msg.value; return;
      case 'solve': log.budgets.push(msg.timeoutMs); return solve(++log.calls, state);
      default: throw Error(msg.type);
    }
  }
  const chrome = {
    storage: { local: { get: async key => ({ [key]: local[key] || old }), set: async data => Object.assign(local, data) } },
    runtime: { onMessage: { addListener() {} }, sendMessage: async msg => {
      try { return { ok: true, value: await dispatch(msg) }; }
      catch (e) { return { ok: false, error: e.message }; }
    } }
  };
  function tick(delay = 0, reload = false) {
    now += delay;
    const result = new Promise(resolve => { done = resolve; });
    if (timer && !reload) timer();
    else vm.runInNewContext(source, {
      window: { top: {} }, chrome, location: { href: 'https://example.invalid/lesson' }, crypto, URL, TextEncoder,
      performance: { timeOrigin: now }, Date: { now: () => now }, setTimeout, clearTimeout,
      setInterval(fn, ms) { if (ms === 3000) timer = fn; },
      document: { addEventListener() {} }, MutationObserver: class { observe() {} }, ChaoxingAdapter: adapter
    });
    return result;
  }
  return { tick, log, state, local, change() { route = 'lesson-2'; receipt = false; } };
}

test('错误只记录一次，后续心跳保持跳过，下一份练习正常执行', async () => {
  const f = setup({ solve(n) { if (n === 1) throw Error('答案包含不存在的选项'); return answer; } });
  for (let i = 0; i < 3; i++) {
    const r = await f.tick(3000);
    assert.equal(r.mode, 'skipped');
    assert.equal(r.progress.phase, 'skipped');
    assert.equal(r.skipReason, 'exercise-error');
  }
  assert.equal(f.log.calls, 1);
  assert.equal(f.log.releases, 1);
  assert.deepEqual(f.log.events, ['skipped']);
  f.change();
  assert.equal((await f.tick()).mode, 'complete');
  assert.equal(f.log.clicks, 1);
});

test('服务暂忙释放任务锁，刷新后保留倒计时，恢复只提交一次', async () => {
  const f = setup({ solve(n) { if (n === 1) throw Error('agent 正在处理另一请求，请稍后重试'); return answer; } });
  assert.equal((await f.tick()).mode, 'retrying');
  assert.equal(f.log.releases, 1);
  assert.equal((await f.tick(2999, true)).mode, 'retrying');
  assert.equal(f.log.calls, 1);
  assert.equal((await f.tick(1)).mode, 'complete');
  assert.equal((await f.tick(3000)).mode, 'complete');
  assert.equal(f.log.clicks, 1);
  assert.deepEqual(f.log.budgets, [240000, 237000]);
  assert.deepEqual(f.log.events, ['retry', 'submitted']);
});

test('持续超时只重试两次；刷新不再重试，新一轮可再次处理', async () => {
  const f = setup({ solve() { throw Error('signal timed out'); } });
  assert.equal((await f.tick()).mode, 'retrying');
  assert.equal((await f.tick(3000)).mode, 'retrying');
  assert.equal((await f.tick(8999)).mode, 'retrying');
  assert.equal((await f.tick(1)).skipReason, 'retry-exhausted');
  assert.equal((await f.tick(3000, true)).mode, 'skipped');
  assert.deepEqual(f.log.events, ['retry', 'retry', 'skipped']);
  assert.equal(f.log.calls, 3);
  assert.equal(f.log.releases, 3);
  f.state.started++; f.state.quizRecoveries = {};
  assert.equal((await f.tick()).mode, 'retrying');
  assert.equal(f.log.calls, 4);
});

test('等待超过总时限或用户停止，均不再发起解题', async () => {
  for (const stop of [true, false]) {
    const f = setup({ solve() { throw Error('HTTP 503'); } });
    await f.tick();
    f.state.enabled = !stop;
    assert.equal((await f.tick(240001)).mode, stop ? 'idle' : 'skipped');
    assert.equal(f.log.calls, 1);
    assert.equal(f.log.clicks, 0);
  }
});

test('图片异常不残留任务锁，日志请求无响应也不拖住队列', { timeout: 2000 }, async () => {
  const pending = Promise.withResolvers();
  const f = setup({ image() { throw Error('图片格式不支持'); }, event: () => pending.promise });
  assert.equal((await f.tick()).mode, 'skipped');
  pending.resolve();
  assert.equal(f.log.releases, 1);
  assert.equal(f.log.calls, 0);
});

test('复核未通过的练习不填写也不提交', async () => {
  for (const status of ['failed', 'disagreed', 'inconclusive']) {
    const f = setup({ solve: () => ({ ...answer, review: { attempted: true, outcomes: [{ id: '1', status }] } }) });
    assert.equal((await f.tick()).mode, 'skipped');
    assert.equal(f.log.writes, 0);
    assert.equal(f.log.clicks, 0);
  }
});

test('提交时抛错不走解题重试，后续轮询与刷新均保留原提交意图', async () => {
  const f = setup({ click() { throw Error('请求超时'); } });
  for (const reload of [false, false, true]) assert.equal((await f.tick(3000, reload)).mode, 'blocked');
  assert.equal(Object.values(f.local)[0].stage, 'submitting');
  assert.equal(f.log.calls, 1);
  assert.equal(f.log.clicks, 1);
  assert.deepEqual(f.log.events, ['blocked']);
});

test('上一轮迟到的解题结果不得写入新一轮', async () => {
  const f = setup({ solve(_n, state) { state.started++; return answer; } });
  await f.tick();
  assert.equal(f.log.writes, 0);
  assert.equal(f.log.clicks, 0);
  assert.equal(f.log.releases, 1);
});
