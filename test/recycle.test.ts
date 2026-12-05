// 育った窓の開き直しの決め方（Chrome を使わない。描画プロセスの大きさと窓は作り物）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Recycler, type RecycleWindow } from '../src/recycle.ts';

function world(opt: { above?: number; sizes: number[]; windows: Array<{ session: string; touching?: boolean; heap?: number }>; after?: number }) {
  const s = { ...opt, reopened: [] as string[], logs: [] as any[] };
  let t = 1_000_000;
  const r = new Recycler({
    aboveMB: () => s.above,
    renderersMB: async () => s.sizes,
    windows: () => s.windows.map((w): RecycleWindow => ({ session: w.session, touching: !!w.touching, heapMB: async () => w.heap ?? 0 })),
    reopen: async (session) => { s.reopened.push(session); if (s.after !== undefined) s.sizes = [s.after]; },
    log: (x) => s.logs.push(x),
    now: () => t,
    sleep: async (ms) => { t += ms; },
  });
  return { r, s, advance: (ms: number) => { t += ms; } };
}

test('しきい値が無ければ、測りも開き直しもしない', async () => {
  const { r, s } = world({ sizes: [5000], windows: [{ session: 'a/x' }] });
  await r.check();
  assert.deepEqual(s.reopened, []);
  assert.equal(r.stats().checks, 0);
});

test('一番大きい描画プロセスがしきい値以下なら、開き直さない', async () => {
  const { r, s } = world({ above: 1500, sizes: [300, 1500], windows: [{ session: 'a/x' }] });
  await r.check();
  assert.deepEqual(s.reopened, []);
  assert.equal(r.stats().checks, 1);
  assert.equal(r.stats().maxRendererMB, 1500);
});

test('超えたら開き直し、前後の大きさを状態と記録に出す', async () => {
  const { r, s } = world({ above: 1500, sizes: [200, 1600], windows: [{ session: 'a/x' }], after: 350 });
  await r.check();
  assert.deepEqual(s.reopened, ['a/x']);
  const st = r.stats();
  assert.equal(st.recycled, 1);
  assert.equal(st.last?.session, 'a/x');
  assert.equal(st.last?.beforeMB, 1600);
  assert.equal(st.last?.afterMB, 350);
  assert.ok(s.logs.some((l) => l.type === 'window-recycled' && l.beforeMB === 1600 && l.afterMB === 350));
});

test('人が触っている窓は見送り、見送った回と続いている始まりを出す。開き直せたら始まりを消す', async () => {
  const w = world({ above: 1500, sizes: [1600], windows: [{ session: 'a/x', touching: true }], after: 300 });
  await w.r.check();
  const since = w.r.stats().skippingSince;
  w.advance(600_000);
  await w.r.check();
  let st = w.r.stats();
  assert.deepEqual(w.s.reopened, []);
  assert.equal(st.skippedTouching, 2);
  assert.ok(since);
  assert.equal(st.skippingSince, since, '見送りが続いている間は、始まりを動かさない');
  assert.equal(st.lastSkip?.mb, 1600);
  assert.equal(w.s.logs.filter((l) => l.type === 'window-recycle-skipped').length, 2);
  w.s.windows[0].touching = false;
  await w.r.check();
  st = w.r.stats();
  assert.deepEqual(w.s.reopened, ['a/x']);
  assert.equal(st.skippingSince, undefined);
  assert.equal(st.skippedTouching, 2, '見送った回の合計は残す');
});

test('開き直しても下回らなければ、繰り返さずに止めて出す。下回ったら戻す', async () => {
  const w = world({ above: 1500, sizes: [1600], windows: [{ session: 'a/x' }], after: 1700 });
  await w.r.check();
  assert.equal(w.r.stats().ineffective?.afterMB, 1700);
  await w.r.check();
  assert.deepEqual(w.s.reopened, ['a/x'], '効かなかった窓を何度も開き直さない');
  w.s.sizes = [400];
  await w.r.check();
  assert.equal(w.r.stats().ineffective, undefined);
  assert.ok(w.s.logs.some((l) => l.type === 'window-recycle-resumed'));
  w.s.sizes = [1600];
  w.s.after = 300;
  await w.r.check();
  assert.deepEqual(w.s.reopened, ['a/x', 'a/x']);
});

test('窓が複数なら、JS のヒープが一番大きい窓を開き直す', async () => {
  const { r, s } = world({ above: 1500, sizes: [1600], windows: [{ session: 'a/x', heap: 30 }, { session: 'a/y', heap: 400 }, { session: 'a/z', heap: 50 }], after: 300 });
  await r.check();
  assert.deepEqual(s.reopened, ['a/y']);
});

test('開き直しに失敗したら、数えて記録に出す（黙らない）', async () => {
  const w = world({ above: 1500, sizes: [1600], windows: [{ session: 'a/x' }] });
  const r = new Recycler({
    aboveMB: () => 1500, renderersMB: async () => [1600],
    windows: () => [{ session: 'a/x', touching: false, heapMB: async () => 0 }],
    reopen: async () => { throw new Error('閉じきりません'); },
    log: (x) => w.s.logs.push(x), sleep: async () => {},
  });
  await r.check();
  assert.equal(r.stats().failed, 1);
  assert.equal(r.stats().lastError, '閉じきりません');
  assert.ok(w.s.logs.some((l) => l.type === 'window-recycle-failed'));
});
