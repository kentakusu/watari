// 窓の開き直し: 大きく育った描画プロセスを、窓を閉じて開き直すことで小さくする。
// 長く開いたままのページ（チャットの画面など）は、描画プロセスのメモリが少しずつ育つ。
// 同じ URL を読み直しても小さくならず、窓を閉じて開き直すと小さくなる（ログインはプロファイルに残る）。
// - 所属ごとに、描画プロセスのうち一番大きいものが aboveMB を超えたら、その窓を閉じて開き直す
// - 人が触っている窓は開き直さず、見送った回として数える（見送りが続くと、育ったまま気づけないため）
// - どの描画プロセスがどの窓かは Chrome が教えない。窓が 1 つならその窓、複数なら JS のヒープが一番大きい窓とみなす
// - 開き直しても aboveMB を下回らなければ（見当違いの窓だった・別のものが大きい）、繰り返さずに止めて状態に出す
// 窓と Chrome を触る処理は呼ぶ側（RecycleDeps）が持つ。ここは決め方だけ（Chrome なしで試せる）。

export type RecycleStats = {
  /** しきい値（MB）。無ければ開き直さない */
  aboveMB?: number;
  checks: number;
  lastCheckAt?: string;
  /** 最後に見たときの、描画プロセスのうち一番大きいもの（MB） */
  maxRendererMB?: number;
  recycled: number;
  /** しきい値を超えていたが、人が触っていたので見送った回 */
  skippedTouching: number;
  /** 見送りが続いているなら、その始まり（開き直すか、しきい値を下回れば消える） */
  skippingSince?: string;
  lastSkip?: { at: string; session: string; mb: number };
  failed: number;
  lastError?: string;
  /** 開き直してもしきい値を下回らなかった。しきい値を下回るまで開き直さない */
  ineffective?: { since: string; session: string; afterMB: number };
  last?: { at: string; session: string; beforeMB: number; afterMB?: number };
};

export type RecycleWindow = { session: string; touching: boolean; heapMB(): Promise<number> };

export type RecycleDeps = {
  aboveMB(): number | undefined;
  /** この所属の描画プロセスそれぞれの大きさ（MB） */
  renderersMB(): Promise<number[]>;
  windows(): RecycleWindow[];
  /** 窓を閉じて、同じ URL・名札で開き直す */
  reopen(session: string): Promise<void>;
  log(rec: object): void;
  now?(): number;
  sleep?(ms: number): Promise<void>;
  /** 開き直してから「後」の大きさを測るまでの間（既定 60 秒） */
  settleMs?: number;
};

export class Recycler {
  #d: RecycleDeps;
  #running = false;
  #stats: RecycleStats = { checks: 0, recycled: 0, skippedTouching: 0, failed: 0 };

  constructor(deps: RecycleDeps) { this.#d = deps; }

  #now() { return this.#d.now?.() ?? Date.now(); }
  #iso() { return new Date(this.#now()).toISOString(); }

  stats(): RecycleStats { return structuredClone(this.#stats); }

  async check(): Promise<void> {
    if (this.#running) return;
    this.#running = true;
    try { await this.#check(); }
    catch (e: any) {
      this.#stats.failed++;
      this.#stats.lastError = String(e?.message ?? e);
      this.#d.log({ type: 'window-recycle-failed', error: this.#stats.lastError });
    } finally { this.#running = false; }
  }

  async #check(): Promise<void> {
    const above = this.#d.aboveMB();
    this.#stats.aboveMB = above;
    if (above === undefined) return;
    const max = Math.max(0, ...(await this.#d.renderersMB()));
    this.#stats.checks++;
    this.#stats.lastCheckAt = this.#iso();
    this.#stats.maxRendererMB = max;
    if (max <= above) {
      this.#stats.skippingSince = undefined;
      if (this.#stats.ineffective) {
        this.#d.log({ type: 'window-recycle-resumed', mb: max, aboveMB: above });
        this.#stats.ineffective = undefined;
      }
      return;
    }
    if (this.#stats.ineffective) return;
    const ws = this.#d.windows();
    if (!ws.length) return;
    let target = ws[0];
    if (ws.length > 1) {
      let best = -1;
      for (const w of ws) {
        const h = await w.heapMB().catch(() => -1);
        if (h > best) { best = h; target = w; }
      }
    }
    if (target.touching) {
      this.#stats.skippedTouching++;
      this.#stats.skippingSince ??= this.#iso();
      this.#stats.lastSkip = { at: this.#iso(), session: target.session, mb: max };
      this.#d.log({ type: 'window-recycle-skipped', session: target.session, mb: max, aboveMB: above, reason: '人が触っている', since: this.#stats.skippingSince });
      return;
    }
    this.#stats.skippingSince = undefined;
    this.#d.log({ type: 'window-recycling', session: target.session, mb: max, aboveMB: above });
    await this.#d.reopen(target.session);
    this.#stats.recycled++;
    const last: NonNullable<RecycleStats['last']> = { at: this.#iso(), session: target.session, beforeMB: max };
    this.#stats.last = last;
    await (this.#d.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))))(this.#d.settleMs ?? 60_000);
    last.afterMB = Math.max(0, ...(await this.#d.renderersMB()));
    this.#d.log({ type: 'window-recycled', session: target.session, beforeMB: max, afterMB: last.afterMB, aboveMB: above });
    if (last.afterMB > above) {
      this.#stats.ineffective = { since: this.#iso(), session: target.session, afterMB: last.afterMB };
      this.#d.log({ type: 'window-recycle-ineffective', session: target.session, afterMB: last.afterMB, aboveMB: above });
    }
  }
}
