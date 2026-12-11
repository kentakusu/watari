// 渡の芯: 所属ごとの Chrome・セッションごとの窓・拡張。
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { launchChrome, processMemoryMB, type Browser } from './chrome.ts';
import { BINDING, WORLD, pageScript, reconfigureExpression, siteMatches, type InjectConfig, type WatchDecl } from './inject.ts';
import { openState, type ExtensionState } from './state.ts';
import { Ledger, type LedgerItemInput, type PutResult } from './ledger.ts';
import { Identity, type IdentityConfig } from './identity.ts';
import { TriggerEngine, type TriggerConfig } from './triggers.ts';
import { decodeMqtt, MqttJoiner, type MqttPacket } from './mqtt.ts';
import { Outbox, type OutboxConfig, type OutboxEntry } from './outbox.ts';
import { Patrol, type PatrolSpec, type PatrolStats, type RowState } from './patrol.ts';
import { NetworkTap, appendCapture, type Capture, type CaptureRule, type CaptureSpec } from './capture.ts';

export type WatchSpec = { name: string; selector: string; read?: string };

export type WatchEvent = {
  watch: string;
  value: string | null;
  previous: string | null | undefined;
  url: string;
};

export type Key = 'Enter' | 'Backspace' | 'Tab' | 'Escape';

/** 書いて送る手順（拡張が宣言する。サイトの読み方は拡張に残し、決まった手順だけを本体が持つ） */
export type ComposeSpec = {
  /** 入力欄（textarea・input・contenteditable） */
  editor: string;
  /** 行と行の間に押すキー（既定 Shift+Enter） */
  newline?: { key: Key; modifiers?: number };
  /** 送り方: キーを押すか、ボタンを押すか */
  send: { key: Key; modifiers?: number } | { click: string };
  /** 入れた文が入力欄に映るまで待つ時間（既定 2000ms。入力が非同期の欄のため） */
  settleMs?: number;
  /** 送ったあと入力欄が空になるまで待つ時間（既定 5000ms） */
  emptyTimeoutMs?: number;
};

export type ScrollOptions = {
  /** 一覧の中にある要素（そのスクロールできる親を送る。省くとページ全体） */
  within?: string;
  /** 送る回数の上限（既定 60） */
  max?: number;
  /** 1 回に送る量（見えている高さに対する割合・既定 0.8） */
  stepRatio?: number;
  /** 送ったあと待つ時間（既定 500ms） */
  waitMs?: number;
  /** 末尾で、続きの読み込みを待つ時間（既定 1500ms） */
  endWaitMs?: number;
};

export type ScrollResult = { found: boolean; steps: number; reachedEnd: boolean };

/** 拡張に渡す、窓を操る道具。 */
export type WindowApi = {
  session: string;
  label: string;
  /** 最初に当たる要素のテキスト。無ければ null */
  read(selector: string): Promise<string | null>;
  /** 一覧を項目ごとのオブジェクトで読む（fields: '@属性' / 'セレクタ' / 'セレクタ@属性' / '.'） */
  collect(itemSelector: string, fields: Record<string, string>): Promise<Array<Record<string, string | null>>>;
  /** 当たる要素すべてのテキスト（画面に描かれているものだけ） */
  readAll(selector: string): Promise<string[]>;
  /** 当たる要素すべての属性 */
  attrAll(selector: string, name: string): Promise<Array<string | null>>;
  /** 要素が出てくるまで待つ。出てこなければ NotFound */
  waitFor(selector: string, ms?: number): Promise<void>;
  click(selector: string): Promise<void>;
  /**
   * 見えている分しか描かない一覧を、探す要素が出るまで下へたどる。人が「今触ってる」の間は待つ。
   * within: 一覧の中にある要素（そのスクロールできる親を送る。省くとページ全体）
   */
  scrollUntil(selector: string, opt?: ScrollOptions): Promise<ScrollResult>;
  /** 一覧（within のスクロールできる親）を先頭に戻す */
  scrollToTop(within?: string): Promise<void>;
  type(selector: string, text: string): Promise<void>;
  press(key: Key, modifiers?: number): Promise<void>;
  /** 拡張の notifyTo（無ければ窓のセッション）へ知らせる */
  notify(text: string): Promise<void>;
  /** 取りこぼしたかもしれない数などを報告する（状態に出る。「0 件」を「見ていない」と区別するため） */
  report(r: { gaps?: number; note?: string }): void;
  /** よくある形を開く道具 */
  decode: {
    /** MQTT のパケット（base64）を開く。WebSocket の上の MQTT を読むため */
    /**
     * join に接続の鍵（記録の connection）を渡すと、前のフレームで切れた残りとつなぎ直して開く。
     * どんな入力でも投げない（切れたものは truncated、形が崩れたものは malformed）
     */
    mqtt(base64: string, opt?: { version?: 4 | 5; join?: string }): MqttPacket[];
  };
  /** 拡張の小さな状態（所属と拡張ごと・常駐の再起動をまたいで残る・1MB まで） */
  state: ExtensionState;
  /** この所属の設定（起こす条件・書き手の見分け・送る口）を読む。拡張に同じ値を二重に書かないため。読むたびに今の設定 */
  config(): { triggers?: TriggerConfig; identity?: IdentityConfig; outbox?: OutboxConfig };
  /** 発言の台帳（所属ごと）。put で入れると、新しい発言だけが返り、起こす条件が判定される */
  ledger: {
    /** initial: 最初の一括取り込み（起こさない） */
    put(items: LedgerItemInput[], opt?: { initial?: boolean }): PutResult;
    /** 持ち主がその部屋でどこまで読んだか（それ以下の発言では起こさない）。巡回で開いた直後の報告は無視する */
    setOwnerRead(stream: string, seq: number, at?: string | number): void;
    /** サイトが言う、その部屋の最新の番号。台帳が追いついていなければ巡回（patrol）が開きに行く */
    setLatest(stream: string, seq: number): void;
  };
  /**
   * 書いて送る: 書きかけがあれば送らない → 行ごとに入れる（行の間は newline のキー）→ 入力欄が text と同じか確かめる
   * （違えば空に戻して投げる）→ 送る → 入力欄が空になるのを待つ（ならなければ空に戻して投げる）。
   * 送れたかどうかの確かめ（台帳に自分の発言として入るか）は、送る口が別に行う
   */
  compose(text: string, spec: ComposeSpec): Promise<{ ms: number }>;
  /** 突く: その部屋を、未読の印が無くても巡回で開き直させる（画面に取り直させる）。間が短いもの・跳ね返りは断る */
  nudge(stream: string): { queued: boolean; reason?: string };
};

export type Extension = {
  name: string;
  sites: string[];
  /** 画面の見張り（通信だけを読む拡張は省ける） */
  watch?: WatchSpec[];
  /** 通知の宛先（所属/名前）。省くと、その窓のセッション */
  notifyTo?: string;
  /** 見張りの値が変わったとき（watch を省くなら、これも省ける） */
  onChange?(e: WatchEvent, w: WindowApi): Promise<void> | void;
  /** 取る通信。宣言したものだけが記録され（captures/<所属>/<日付>.jsonl）、onCapture に渡る */
  capture?: CaptureSpec[];
  onCapture?(c: Capture, w: WindowApi): Promise<void> | void;
  /**
   * 預かった本文を、画面でそのまま送る（送る口）。req.text を変えずに送ること。
   * 送れなかったら投げる。送ったことの確かめは本体が台帳で行う（自分の発言として本文が完全一致で入るか）。
   * 動いている間は、同じ窓の拡張のほかの操作は待つ。
   */
  onSend?(req: { id: number; stream: string; text: string }, w: WindowApi): Promise<void>;
  /** 巡回: 一覧の形を宣言すると、追いついていない部屋を本体が開きに行く（setLatest で最新の番号を報告する） */
  patrol?: PatrolSpec;
};

export type Notifier = (session: string, text: string) => Promise<void>;

export type AffiliationOptions = {
  name: string;
  home: string;
  notifier: Notifier;
  headless?: boolean;
  /** 見張りの要素が見つからないとき、これだけ待っても見つからなければ知らせる */
  missingGraceMs?: number;
  /** この所属の「起こす条件」（呼ぶたびに読むので、設定を書き換えればすぐ効く） */
  triggerConfig?: () => TriggerConfig | undefined;
  /** この所属の書き手の見分け（呼ぶたびに読む） */
  identityConfig?: () => IdentityConfig | undefined;
  /** この所属の送る口の設定（呼ぶたびに読む） */
  outboxConfig?: () => OutboxConfig | undefined;
  /** 閉じるボタンを押されても閉じずに裏で動かす窓か（窓を開くときに聞く） */
  closeToBackground?: (session: string) => boolean;
};

export class NotFound extends Error {}

const now = () => new Date().toISOString();

export class Affiliation {
  readonly name: string;
  readonly home: string;
  readonly notifier: Notifier;
  readonly missingGraceMs: number;
  #headless: boolean;
  #extensions: Extension[] = [];
  browser?: Browser;
  windows = new Map<string, SessionWindow>();
  startedAt = '';
  #stopping = false;
  /** 人が窓を閉じたなど、窓の顔ぶれが変わったとき（止めている最中は呼ばない） */
  onWindowsChanged?: () => void;
  closeToBackground: (session: string) => boolean;
  /** 人（か外の出来事）が窓を閉じたとき（止めている最中は呼ばない） */
  onWindowClosed?: (w: { session: string; url: string; label: string }) => void;
  /** 渡が止めていないのに Chrome が終わったとき。そのとき開いていた窓を渡す */
  onChromeExited?: (lost: Array<{ session: string; url: string; label: string }>) => void;

  /** この所属の拡張の通知先（重なりなし）。窓が閉じたことなどを知らせる先 */
  notifyTargets(): string[] {
    return [...new Set(this.#extensions.map((e) => e.notifyTo).filter((t): t is string => !!t))];
  }

  constructor(opts: AffiliationOptions) {
    this.name = opts.name;
    this.home = opts.home;
    this.notifier = opts.notifier;
    this.missingGraceMs = opts.missingGraceMs ?? 10000;
    this.#triggerConfig = opts.triggerConfig ?? (() => undefined);
    this.#identityConfig = opts.identityConfig ?? (() => undefined);
    this.#outboxConfig = opts.outboxConfig ?? (() => undefined);
    this.closeToBackground = opts.closeToBackground ?? (() => false);
    this.#headless = !!opts.headless;
    mkdirSync(join(this.home, 'log'), { recursive: true });
  }

  get extensions(): readonly Extension[] { return this.#extensions; }

  /** フレームをまたぐ MQTT のパケットをつなぎ直すための残り（接続ごと） */
  readonly mqttJoiner = new MqttJoiner();

  #states = new Map<string, ExtensionState>();
  /** 拡張の状態。所属の中で拡張ごとに 1 つ（窓が違っても同じもの） */
  stateFor(ext: string): ExtensionState {
    let s = this.#states.get(ext);
    if (!s) { s = openState(this.home, this.name, ext); this.#states.set(ext, s); }
    return s;
  }
  get running(): boolean { return !!this.browser && !this.browser.cdp.closed; }
  /** 画面の無い Chrome で動いているか（裏で動かしている） */
  get headless(): boolean { return this.#headless; }
  /**
   * 人が閉じるボタンを押した（閉じずに止めた）とき。true を返せば、窓の最小化はしない
   * （常駐が「裏で動かす」に切り替えるときなど）
   */
  onCloseRequested?: (session: string) => boolean;

  log(rec: object): void {
    const line = JSON.stringify({ at: now(), affiliation: this.name, ...rec });
    try {
      appendFileSync(join(this.home, 'log', `${this.name}.jsonl`), line + '\n');
    } catch (e: any) {
      // 記録が書けなくても渡は止めない。ただし黙らず標準エラーに出す
      process.stderr.write(`渡: 記録を書けませんでした（${e?.code ?? e}）: ${line}\n`);
    }
  }

  async start(): Promise<void> {
    this.browser = await launchChrome({ profileDir: join(this.home, 'profiles', this.name), headless: this.#headless });
    this.startedAt = now();
    this.log({ type: 'chrome-started', pid: this.browser.process.pid, waitedForLeftovers: this.browser.leftovers.waitedFor });
    this.browser.process.once('exit', (code) => {
      this.log({ type: 'chrome-exited', code });
      // 渡が止めたのでなく Chrome が終わった（人が窓を全部閉じた・落ちた）。窓は全部なくなっている
      if (!this.#stopping) {
        const lost = [...this.windows.values()].map((w) => ({ session: w.session, url: w.url, label: w.label }));
        this.windows.clear();
        this.onChromeExited?.(lost);
      }
    });
    // 人が窓を閉じたら、そのセッションの窓を一覧から外す
    this.browser.cdp.on('Target.targetDestroyed', (p) => {
      if (this.#stopping) return;
      for (const [s, w] of this.windows) if (w.targetId === p.targetId) {
        this.windows.delete(s);
        w.stopBackground();
        // 渡が開き直すために閉じた窓は、閉じられた知らせも keepOpen の開き直しも動かさない
        if (this.#reopening.has(s)) { this.log({ type: 'window-closed', session: s, by: 'recycle' }); continue; }
        this.log({ type: 'window-closed', session: s });
        this.onWindowsChanged?.();
        this.onWindowClosed?.({ session: s, url: w.url, label: w.label });
      }
    });
    await this.browser.cdp.send('Target.setDiscoverTargets', { discover: true });
    await this.#watchWorkers();
  }

  /** 拡張を差し替える。開いている窓の見張りもその場で変わる（ページは読み直さない）。 */
  async setExtensions(exts: Extension[]): Promise<void> {
    this.#extensions = [...exts];
    for (const w of this.windows.values()) await w.applyExtensions();
    for (const t of this.#workers.values()) await t.tap.setRules(this.captureRules()).catch(() => {});
  }

  captureRules(): Array<CaptureSpec & { ext: string }> {
    return this.#extensions.flatMap((e) => (e.capture ?? []).map((c) => ({ ...c, ext: e.name })));
  }

  // ---- 共有ワーカー・サービスワーカーの通信 ----
  // ワーカーは窓とは別の target なので、Chrome 全体で自動でつなぐ。
  // 起動の前で止めてもらい（waitForDebuggerOnStart）、通信の記録を有効にしてから動かす。
  // そうしないと、開いてすぐの WebSocket の接続を取り逃がす。
  #workers = new Map<string, { tap: NetworkTap; type: string; url: string }>();

  async #watchWorkers(): Promise<void> {
    const cdp = this.browser!.cdp;
    cdp.on('Target.attachedToTarget', (p, sid) => {
      if (sid) return; // 窓の中から来たものではなく、Chrome 全体の自動接続だけを扱う
      const type = p.targetInfo.type as string;
      if (type !== 'shared_worker' && type !== 'service_worker') return;
      void this.#onWorker(p.sessionId, type, p.targetInfo.url);
    });
    cdp.on('Target.detachedFromTarget', (p, sid) => { if (!sid) this.#workers.delete(p.sessionId); });
    await cdp.send('Target.setAutoAttach', {
      autoAttach: true, waitForDebuggerOnStart: true, flatten: true,
      filter: [{ type: 'shared_worker', exclude: false }, { type: 'service_worker', exclude: false }, { exclude: true }],
    });
  }

  async #onWorker(sessionId: string, type: string, url: string): Promise<void> {
    const cdp = this.browser!.cdp;
    try {
      const tap = new NetworkTap(cdp, sessionId);
      tap.onCapture = (rule, c) => this.#onWorkerCapture(type, url, rule, c);
      this.#workers.set(sessionId, { tap, type, url });
      await tap.setRules(this.captureRules());
      this.log({ type: 'worker-attached', worker: type, url });
    } catch (e: any) {
      this.log({ type: 'worker-attach-failed', worker: type, url, error: String(e?.message ?? e) });
    } finally {
      // 何があっても動かす（止めたままにするとサイトが動かなくなる）
      await cdp.send('Runtime.runIfWaitingForDebugger', {}, sessionId).catch(() => {});
    }
  }

  #onWorkerCapture(type: string, workerUrl: string, rule: CaptureRule, c: Omit<Capture, 'at' | 'session' | 'ext' | 'name'>): void {
    const ext = this.#extensions.find((e) => e.name === rule.ext);
    // ワーカーは窓をまたいで共有される。その拡張の sites に当たる窓に渡す（無ければ記録だけ）
    const win = [...this.windows.values()].find((w) => ext && siteMatches(ext.sites, w.url));
    const full: Capture = { at: now(), session: win?.session ?? `${this.name}/(ワーカー)`, ext: rule.ext, name: rule.name, source: type as Capture['source'], workerUrl, ...c };
    try { appendCapture(this.home, this.name, full); }
    catch (e: any) { this.log({ type: 'capture-write-failed', worker: type, error: String(e?.message ?? e) }); }
    win?.dispatchCapture(full);
  }

  async openWindow(session: string, url: string, label = session, opt: { holdPatrolMs?: number } = {}): Promise<SessionWindow> {
    if (!this.browser) throw new Error('先に start() を呼んでください');
    const existing = this.windows.get(session);
    if (existing) { await existing.navigate(url); return existing; }
    const w = new SessionWindow(this, session, label);
    if (opt.holdPatrolMs) w.patrolHoldUntil = Date.now() + opt.holdPatrolMs;
    await w.open(url);
    this.windows.set(session, w);
    return w;
  }

  #reopening = new Set<string>();
  /**
   * 窓を閉じて、同じ URL・名札で開き直す（描画プロセスを入れ替えて小さくするため。ログインはプロファイルに残る）。
   * 閉じられた知らせ・keepOpen の開き直しは動かさない。開き直した直後は、ページが描かれるまで巡回を待たせる。
   */
  async reopenWindow(session: string, opt: { holdPatrolMs?: number } = {}): Promise<SessionWindow> {
    const w = this.windows.get(session);
    if (!w) throw new NotFound(`窓がありません: ${session}`);
    const { url, label } = w;
    if (!url) throw new Error(`窓 ${session} の URL が分からないので開き直せません`);
    this.#reopening.add(session);
    try {
      await w.close();
      const until = Date.now() + 10_000;
      while (this.windows.get(session) === w && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
      if (this.windows.get(session) === w) throw new Error(`窓 ${session} が閉じきりません`);
    } finally { this.#reopening.delete(session); }
    const reopened = await this.openWindow(session, url, label, { holdPatrolMs: opt.holdPatrolMs ?? 60_000 });
    this.log({ type: 'window-reopened', session, why: 'recycle' });
    this.onWindowsChanged?.();
    return reopened;
  }

  /** この所属の Chrome の描画プロセスそれぞれの大きさ（MB） */
  async renderersMB(): Promise<number[]> {
    if (!this.browser) return [];
    const { processInfo } = await this.browser.cdp.send('SystemInfo.getProcessInfo');
    const pids = (processInfo as Array<{ type: string; id: number }>).filter((p) => p.type === 'renderer').map((p) => p.id);
    return [...(await processMemoryMB(pids)).values()];
  }

  #triggerConfig: () => TriggerConfig | undefined;
  #ledger?: Ledger;
  #triggers?: TriggerEngine;
  /** 発言の台帳（初めて使うときに開く） */
  ledger(): Ledger {
    this.#ledger ??= new Ledger(this.home, this.name);
    return this.#ledger;
  }
  #outboxConfig: () => OutboxConfig | undefined;
  #outbox?: Outbox;
  outbox(): Outbox {
    this.#outbox ??= new Outbox(this.ledger().db);
    return this.#outbox;
  }

  /**
   * 送る口: 関所を通し、拡張の onSend で送り、台帳で確かめる。最後の状態を返す（confirmed / unconfirmed / failed）。
   * 関所で断ったときは投げる（預けを作らない）。
   */
  async send(by: string, stream: string, text: string, opt: { allowRepeat?: boolean } = {}): Promise<OutboxEntry> {
    const cfg = this.#outboxConfig();
    const box = this.outbox();
    const refused = box.check(cfg, stream, text, this.ledger().streamInfo(stream).kind, opt);
    if (refused) throw new Error(refused);
    const ext = this.#extensions.find((e) => typeof e.onSend === 'function');
    if (!ext) throw new Error('送る拡張が入っていません（onSend を持つ拡張が無い）');
    const win = [...this.windows.values()].find((w) => siteMatches(ext.sites, w.url));
    if (!win) throw new Error(`拡張 ${ext.name} のサイトを開いている窓がありません`);
    const entry = box.create(by, stream, text);
    this.log({ type: 'send-requested', id: entry.id, by, stream, ext: ext.name, length: text.length });
    if (!box.claim(entry.id)) throw new Error(`預け ${entry.id} は、もう送り始めています`);
    try {
      await win.runSend(ext, { id: entry.id, stream, text });
      this.log({ type: 'send-done', id: entry.id, stream });
    } catch (e: any) {
      box.fail(entry.id, `送れなかった: ${e?.message ?? e}`);
      this.log({ type: 'send-failed', id: entry.id, stream, error: String(e?.message ?? e) });
      return box.get(entry.id)!;
    }
    // 台帳に「自分の発言・本文が完全一致」が入るのを待つ（入れば ledger.put の中で confirmed になる）
    const end = Date.now() + (cfg?.confirmSeconds ?? 60) * 1000;
    while (Date.now() < end && box.get(entry.id)!.status === 'sending') await new Promise((r) => setTimeout(r, 250));
    if (box.get(entry.id)!.status === 'sending') {
      box.unconfirmed(entry.id, `${cfg?.confirmSeconds ?? 60} 秒待っても、台帳に自分の発言として入らなかった（送れていても確かめられていない）`);
      this.log({ type: 'send-unconfirmed', id: entry.id, stream });
    }
    return box.get(entry.id)!;
  }

  #identityConfig: () => IdentityConfig | undefined;
  #identity?: Identity;
  /** 書き手の見分けを通してから台帳に入れる（設定で authorKind・mine を直す） */
  /** 拡張が読む設定の写し（書き換えても本体の設定は変わらない） */
  configView(): { triggers?: TriggerConfig; identity?: IdentityConfig; outbox?: OutboxConfig } {
    return structuredClone({ triggers: this.#triggerConfig(), identity: this.#identityConfig(), outbox: this.#outboxConfig() });
  }

  /** 今の「起こす条件」（巡回が大事な部屋を見分けるのに使う） */
  triggerConfigNow(): TriggerConfig | undefined { return this.#triggerConfig(); }

  /**
   * 台帳に入れる（拡張の w.ledger.put と、外から入れる口の ledger.put が同じここを通る）。
   * 書き手の見分け → 最初の取り込みの見分け → 入れる → 起こす条件 → 送った本文の突き合わせ、の順。
   */
  putItems(items: LedgerItemInput[], opt: { initial?: boolean }, log: (rec: object) => void): PutResult {
    // この所属の最初の取り込み（台帳がまだ何も見ていない）は、印が無くても一括取り込みとみなして起こさない
    const firstEver = this.ledger().neverSeen();
    const r = this.ledger().put(this.normalizeAuthors(items));
    const initial = !!opt.initial || firstEver;
    this.triggers().consider(r.added, { ...opt, initial });
    // 送った本文が自分の発言として入ったかを確かめる
    for (const c of this.outbox().matchLedger([...r.added, ...r.updated])) log({ type: 'send-confirmed', id: c.id, stream: c.stream, by: c.confirmedBy });
    if (r.added.length || r.updated.length) log({ type: 'ledger-put', added: r.added.length, updated: r.updated.length, seenBefore: r.seenBefore, initial });
    return r;
  }

  normalizeAuthors(items: LedgerItemInput[]): LedgerItemInput[] {
    this.#identity ??= new Identity(this.ledger().db);
    const r = this.#identity.apply(items, this.#identityConfig(), this.#triggerConfig()?.selfStreams ?? []);
    if (r.learned.length) this.log({ type: 'own-authors-learned', authors: r.learned });
    return r.items;
  }

  triggers(): TriggerEngine {
    this.#triggers ??= new TriggerEngine({
      db: this.ledger().db,
      config: this.#triggerConfig,
      send: (to, line) => this.notifier(to, line),
      log: (rec) => this.log(rec),
      ownerRead: (s) => this.ledger().ownerReadSeq(s),
    });
    return this.#triggers;
  }

  async stop(): Promise<void> {
    this.#stopping = true;
    for (const w of this.windows.values()) w.stopBackground();
    this.#triggers?.stop();
    this.#ledger?.close();
    this.#triggers = undefined;
    this.#ledger = undefined;
    this.#identity = undefined;
    await this.browser?.close();
    this.log({ type: 'stopped' });
  }
}

export class SessionWindow {
  readonly session: string;
  #label: string;
  #aff: Affiliation;
  targetId = '';
  #sid = '';
  #ctx = 0;
  #scriptId = '';
  #touching = false;
  #touchWaiters: Array<() => void> = [];
  #queue: Promise<unknown> = Promise.resolve();
  #tap?: NetworkTap;
  lastEventAt = '';
  url = '';
  /** 拡張が「取りこぼしたかもしれない」と言った数の合計と、最後の言葉 */
  gaps = 0;
  lastReport = '';
  /** この時刻（ms）までは巡回を始めない（開き直した直後、ページが描かれる前に一覧を探して失敗しないため） */
  patrolHoldUntil = 0;

  constructor(aff: Affiliation, session: string, label: string) {
    this.#aff = aff;
    this.session = session;
    this.#label = label;
  }

  get cdp() { return this.#aff.browser!.cdp; }
  get sessionId() { return this.#sid; }
  get touching() { return this.#touching; }
  get label() { return this.#label; }

  #injectConfig(): InjectConfig {
    const watches: WatchDecl[] = this.#aff.extensions.flatMap((e) => (e.watch ?? []).map((w) => ({ ...w, ext: e.name, sites: e.sites })));
    return { label: this.#label, watches, missingGraceMs: this.#aff.missingGraceMs };
  }

  async open(url: string): Promise<void> {
    const cdp = this.cdp;
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank', newWindow: true });
    this.targetId = targetId;
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    this.#sid = sessionId;

    cdp.on('Runtime.executionContextCreated', (p, sid) => {
      if (sid === this.#sid && p.context.name === WORLD && p.context.auxData?.isDefault === false && p.context.auxData?.frameId === this.targetId) this.#ctx = p.context.id;
    });
    cdp.on('Runtime.bindingCalled', (p, sid) => {
      if (sid !== this.#sid || p.name !== BINDING) return;
      let msg: any;
      try { msg = JSON.parse(p.payload); } catch { return; }
      this.#onMessage(msg);
    });
    cdp.on('Page.frameNavigated', (p, sid) => {
      if (sid !== this.#sid || p.frame.parentId) return;
      this.#armedThisLoad = false;
      const u = String(p.frame.url ?? '');
      if (u.startsWith('chrome-error://')) { this.#onLoadFailed(); return; }
      // 窓の URL（開き直すときの行き先）は、読み込めた http(s) のページだけで覚える（エラーの画面を覚えると、開き直してもエラーの画面になる）
      if (/^https?:\/\//.test(u)) { this.url = u; this.#onLoadOk(); }
    });

    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Runtime.enable', {}, sessionId);
    // 背景の窓でも入力が通るように「前面にある」と思わせる
    await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }, sessionId);
    // 画面の無い Chrome は、サイトに名乗る名前（UA）に「HeadlessChrome」と入る。ふつうの Chrome の名前で名乗る
    if (this.#aff.headless) {
      const v = await cdp.send('Browser.getVersion');
      const ua = String(v.userAgent).replace('HeadlessChrome', 'Chrome');
      await cdp.send('Emulation.setUserAgentOverride', { userAgent: ua }, sessionId);
    }
    await cdp.send('Runtime.addBinding', { name: BINDING, executionContextName: WORLD }, sessionId);
    await this.#installScript();
    this.#tap = new NetworkTap(cdp, sessionId);
    this.#tap.onCapture = (rule, c) => this.#onCapture(rule, c);
    await this.#syncCaptures();
    if (this.#aff.closeToBackground(this.session)) await this.#armCloseGuard();
    // 行き先を先に覚える（最初の読み込みが失敗しても、ここへ読み直しに行けるように）
    if (/^https?:\/\//.test(url)) this.url = url;
    await cdp.send('Page.navigate', { url }, sessionId);
    this.#aff.log({ type: 'window-opened', session: this.session, url, extensions: this.#aff.extensions.map((e) => e.name) });
  }

  // ---- 読み込めなかったページを読み直す ----
  // 起動直後でネットワークがまだ無いときなど、ページが Chrome のエラーの画面になることがある。
  // そのままにすると、拡張も見張りも何も受け取らないまま止まって見える。間を広げながら、覚えている URL を読み直す。
  /** 読み込めていない（エラーの画面のまま）なら、その様子 */
  loadFailed?: { since: string; url: string; retries: number };
  #retryTimer?: ReturnType<typeof setTimeout>;
  #stopped = false;

  #onLoadFailed(): void {
    if (!this.loadFailed) {
      this.loadFailed = { since: now(), url: this.url, retries: 0 };
      this.#aff.log({ type: 'page-load-failed', session: this.session, url: this.url });
    }
    this.#scheduleRetry();
  }

  #onLoadOk(): void {
    if (this.#retryTimer) { clearTimeout(this.#retryTimer); this.#retryTimer = undefined; }
    if (this.loadFailed) {
      this.#aff.log({ type: 'page-load-recovered', session: this.session, url: this.url, retries: this.loadFailed.retries, since: this.loadFailed.since });
      this.loadFailed = undefined;
    }
  }

  #scheduleRetry(): void {
    if (this.#retryTimer || this.#stopped || !this.loadFailed || !this.url) return;
    const steps = [5, 15, 30, 60, 120, 300];
    const sec = steps[Math.min(this.loadFailed.retries, steps.length - 1)];
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = undefined;
      if (this.#stopped || !this.loadFailed) return;
      this.loadFailed.retries++;
      this.#aff.log({ type: 'page-load-retry', session: this.session, url: this.url, retry: this.loadFailed.retries });
      void this.#serial(() => this.cdp.send('Page.navigate', { url: this.url }, this.#sid)).catch(() => this.#scheduleRetry());
    }, sec * 1000);
    this.#retryTimer.unref?.();
  }

  /** 窓を閉じた・所属を止めたときに、背景で動くもの（巡回・読み直し）を止める */
  stopBackground(): void {
    this.#stopped = true;
    if (this.#retryTimer) { clearTimeout(this.#retryTimer); this.#retryTimer = undefined; }
    this.stopPatrols();
  }

  async #syncCaptures(): Promise<void> {
    await this.#tap?.setRules(this.#aff.captureRules());
  }

  #onCapture(rule: CaptureRule, c: Omit<Capture, 'at' | 'session' | 'ext' | 'name'>): void {
    this.lastEventAt = now();
    const full: Capture = { at: this.lastEventAt, session: this.session, ext: rule.ext, name: rule.name, source: 'page', ...c };
    try { appendCapture(this.#aff.home, this.#aff.name, full); }
    catch (e: any) { this.#aff.log({ type: 'capture-write-failed', session: this.session, error: String(e?.message ?? e) }); }
    this.dispatchCapture(full);
  }

  /** 記録済みの通信を、この窓の拡張の onCapture に渡す（ワーカーの通信もここを通る） */
  /** 送る口: 拡張の onSend を、この窓の作業の列の中で動かす（ほかの操作は待つ） */
  runSend(ext: Extension, req: { id: number; stream: string; text: string }): Promise<void> {
    return this.#serial(async () => { await ext.onSend!(req, this.#api(ext)); });
  }

  dispatchCapture(full: Capture): void {
    this.lastEventAt = now();
    const ext = this.#aff.extensions.find((e) => e.name === full.ext);
    // 宣言していないサイトの窓では、拡張を呼ばない（記録は残す）
    if (!ext?.onCapture || !siteMatches(ext.sites, this.url)) return;
    void this.#serial(async () => {
      try { await ext.onCapture!(full, this.#api(ext)); }
      catch (e: any) {
        this.#aff.log({ type: 'extension-error', session: this.session, ext: ext.name, in: 'onCapture', error: String(e?.stack ?? e) });
        await this.#api(ext).notify(`【渡 ${ext.name}】通信の処理で失敗しました: ${e?.message ?? e}`).catch(() => {});
      }
    });
  }

  async #installScript(): Promise<void> {
    if (this.#scriptId) await this.cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: this.#scriptId }, this.#sid);
    const r = await this.cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: pageScript(this.#injectConfig()), worldName: WORLD }, this.#sid);
    this.#scriptId = r.identifier;
  }

  /** 拡張の出し入れ・名札の変更を、開いている窓に効かせる。 */
  async applyExtensions(): Promise<void> {
    // 入れ直した・外した拡張の巡回は止める（次の setLatest で新しい宣言から作り直す）
    for (const [name, p] of this.#patrols) {
      const e = this.#aff.extensions.find((x) => x.name === name);
      if (!e || e.patrol !== p.spec) { p.stop(); this.#patrols.delete(name); }
    }
    await this.#installScript();
    await this.#syncCaptures();
    if (this.#ctx) await this.#eval(reconfigureExpression(this.#injectConfig())).catch(() => {});
    this.#aff.log({ type: 'extensions-applied', session: this.session, extensions: this.#aff.extensions.map((e) => e.name) });
  }

  async setLabel(label: string): Promise<void> {
    this.#label = label;
    await this.applyExtensions();
  }

  async navigate(url: string): Promise<void> {
    // 行き先を先に覚える（読み込みに失敗しても、前のページではなくここへ読み直しに行けるように）
    if (/^https?:\/\//.test(url)) this.url = url;
    await this.#serial(() => this.cdp.send('Page.navigate', { url }, this.#sid));
    this.#aff.log({ type: 'navigate', session: this.session, url });
  }

  /**
   * 閉じるボタンを押されても閉じずに、最小化して裏で動かし続ける。
   * ページに「閉じるときに問う」仕掛け（beforeunload）を入れ、その問いに渡が答える:
   * - 直前にページ自身の移動の知らせ（frameRequestedNavigation など）が来ていれば、読み直し・移動なので通す
   * - 来ていなければ、人が閉じようとしているので止めて最小化する
   * Chrome は、人がページを一度も触っていないと問いを出さない。そのため読み込みのたびに渡が名札を 1 回押す。
   * それでも閉じてしまったときは、keepOpen の開き直しが受け止める。渡が自分で閉じるとき（Target.closeTarget）は問いを通らない。
   */
  #guarded = false;
  #armedThisLoad = false;
  /** ページ自身が移動を始めてから、その移動が終わるまで（この間の問いは読み直し・移動なので通す） */
  #navPendingSince = 0;
  async #armCloseGuard(): Promise<void> {
    const cdp = this.cdp, sid = this.#sid;
    this.#guarded = true;
    const top = (p: any, s?: string) => s === sid && p.frameId === this.targetId;
    // 移動を始めた: ページ自身が求めた移動（読み直し・リンク・location の書き換え）
    cdp.on('Page.frameRequestedNavigation', (p, s) => { if (top(p, s)) this.#navPendingSince = Date.now(); });
    cdp.on('Page.frameScheduledNavigation', (p, s) => { if (top(p, s)) this.#navPendingSince = Date.now(); });
    // 移動が終わった・取りやめた: もう移動中ではない（読み込み直後に閉じても、移動と取り違えない）
    const done = (p: any, s?: string) => { if (s === sid && (p.frameId === this.targetId || p.frame?.id === this.targetId)) this.#navPendingSince = 0; };
    cdp.on('Page.frameNavigated', (p, s) => done({ frameId: p.frame?.id }, s));
    cdp.on('Page.frameClearedScheduledNavigation', done);
    cdp.on('Page.javascriptDialogOpening', (p, s) => {
      if (s !== sid || p.type !== 'beforeunload') return;
      // 移動中と見なすのは、始まってから 10 秒まで（終わりの知らせを落としても、ずっと「移動中」にしない）
      const isNavigation = this.#navPendingSince > 0 && Date.now() - this.#navPendingSince < 10000;
      void cdp.send('Page.handleJavaScriptDialog', { accept: isNavigation }, sid).catch(() => {});
      if (!isNavigation) {
        this.#aff.log({ type: 'close-to-background', session: this.session });
        if (!this.#aff.onCloseRequested?.(this.session)) void this.minimize();
      }
    });
    // 問いの仕掛けはページの世界に入れる（読み直しても入るように）
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: `addEventListener('beforeunload', (e) => { e.preventDefault(); e.returnValue = ''; });` }, sid);
  }

  /** 読み込みのたびに、名札の名前の部分を 1 回押して「人が触った」状態にする（閉じる問いを出せるように） */
  async #activateForGuard(): Promise<void> {
    // ページ全体の読み込み 1 回につき 1 回だけ（中の枠の読み込みや、拡張の入れ替えでは押し直さない）
    if (!this.#guarded || this.#touching || this.#armedThisLoad) return;
    this.#armedThisLoad = true;
    try {
      const at = await this.#eval('globalThis.__watariTagNameRect && globalThis.__watariTagNameRect()');
      if (!at) { this.#armedThisLoad = false; return; } // まだ名札が無い: 次の機会に押し直す
      await this.#mouse(at.x, at.y);
      this.#aff.log({ type: 'close-guard-armed', session: this.session });
    } catch { this.#armedThisLoad = false; } // 読み込み中などで押せなかった: 次の機会に押し直す
  }

  /** 窓を最小化する（画面に窓が無い headless では何もしない） */
  async minimize(): Promise<boolean> {
    try {
      const { windowId } = await this.cdp.send('Browser.getWindowForTarget', { targetId: this.targetId });
      await this.cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } });
      return true;
    } catch { return false; }
  }

  async focus(): Promise<void> {
    await this.cdp.send('Target.activateTarget', { targetId: this.targetId });
  }

  async close(): Promise<void> {
    await this.cdp.send('Target.closeTarget', { targetId: this.targetId });
  }

  /** ページの JS のヒープの大きさ（MB）。描画プロセスがどの窓かを見当づけるのに使う */
  async heapMB(): Promise<number> {
    const { totalSize } = await this.cdp.send('Runtime.getHeapUsage', {}, this.#sid);
    return Math.round(Number(totalSize) / 1048576);
  }

  /** 人が「今触ってる」を押したのと同じ。トレイと試験から使う。 */
  setTouching(on: boolean): void {
    this.#touching = on;
    this.#aff.log({ type: 'touch', session: this.session, on });
    if (this.#ctx) this.#eval(`globalThis.__watariShowTouching && globalThis.__watariShowTouching(${on})`).catch(() => {});
    if (!on) { for (const f of this.#touchWaiters.splice(0)) f(); }
  }

  #onMessage(msg: any): void {
    this.lastEventAt = now();
    if (msg.type === 'touch') {
      this.#touching = !!msg.on;
      this.#aff.log({ type: 'touch', session: this.session, on: this.#touching, by: 'human' });
      if (!this.#touching) { for (const f of this.#touchWaiters.splice(0)) f(); }
      return;
    }
    if (msg.type === 'ready') {
      this.#aff.log({ type: 'page-ready', session: this.session, url: msg.url, watches: msg.watches });
      void this.#serial(() => this.#activateForGuard());
      return;
    }
    if (msg.type !== 'watch') return;
    const ext = this.#aff.extensions.find((e) => e.name === msg.ext);
    // 宣言していないサイトの出来事は拡張に渡さない（窓の中の判定に加えて、ここでも確かめる）
    if (!ext || !siteMatches(ext.sites, msg.url)) return;
    this.#aff.log({ type: 'watch', session: this.session, ext: ext.name, watch: msg.name, value: msg.value, previous: msg.previous, missing: msg.missing, url: msg.url });
    // 出来事と外からの操作は、1 つずつ順に処理する（操作どうしがぶつからないように）
    this.#serial(() => this.#dispatch(ext, msg));
  }

  #serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(fn, fn);
    this.#queue = run.catch(() => {});
    return run;
  }

  async #dispatch(ext: Extension, msg: any): Promise<void> {
    const api = this.#api(ext);
    if (msg.missing) {
      // 見つからないことを黙らせない（「何も来ていない」と区別するため）
      await api.notify(`【渡 ${ext.name}】見張っている「${msg.name}」が画面に見つかりません（サイトの作りが変わったか、まだ表示されていないか、ログインが切れたかもしれません）: ${msg.url}`).catch(() => {});
      return;
    }
    try {
      await ext.onChange?.({ watch: msg.name, value: msg.value, previous: msg.previous ?? undefined, url: msg.url }, api);
    } catch (e: any) {
      this.#aff.log({ type: 'extension-error', session: this.session, ext: ext.name, error: String(e?.stack ?? e) });
      await api.notify(`【渡 ${ext.name}】拡張が失敗しました: ${e?.message ?? e}`).catch(() => {});
    }
  }

  async #waitUntilFree(): Promise<void> {
    if (!this.#touching) return;
    this.#aff.log({ type: 'waiting-for-human', session: this.session });
    await new Promise<void>((r) => this.#touchWaiters.push(r));
  }

  async #eval(expression: string): Promise<any> {
    if (!this.#ctx) throw new Error('窓の中の見張りがまだ立っていません（ページを読み込み中かもしれません）');
    const r = await this.cdp.send('Runtime.evaluate', { expression, contextId: this.#ctx, returnByValue: true, awaitPromise: true }, this.#sid);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  }

  async #center(selector: string): Promise<{ x: number; y: number }> {
    const sel = JSON.stringify(selector);
    const r = await this.#eval(`(() => { const el = document.querySelector(${sel}); if (!el) return null;
      el.scrollIntoView({ block: 'center', inline: 'center' }); const b = el.getBoundingClientRect();
      return { x: b.left + b.width / 2, y: b.top + b.height / 2, w: b.width, h: b.height }; })()`);
    if (!r) throw new NotFound(`要素が見つかりません: ${selector}`);
    if (!r.w || !r.h) throw new NotFound(`要素が見えていません（大きさが 0）: ${selector}`);
    return r;
  }

  // ---- 窓を操る（拡張と外からの両方が使う。外からは #serial を通す） ----

  async #read(selector: string): Promise<string | null> {
    return this.#eval(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); return el ? (el.textContent || '').trim() : null; })()`);
  }

  async #mouse(x: number, y: number): Promise<void> {
    const cdp = this.cdp, sid = this.#sid;
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }, sid);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 }, sid);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 }, sid);
  }

  async #click(selector: string): Promise<void> {
    await this.#waitUntilFree();
    const { x, y } = await this.#center(selector);
    await this.#mouse(x, y);
  }

  async #type(selector: string, text: string): Promise<void> {
    await this.#waitUntilFree();
    const { x, y } = await this.#center(selector);
    await this.#mouse(x, y);
    await this.cdp.send('Input.insertText', { text }, this.#sid);
  }

  /** within のスクロールできる親（無ければページ全体）を探す式 */
  #scrollerExpr(within?: string): string {
    return `(() => {
      let el = ${within ? `document.querySelector(${JSON.stringify(within)})` : 'null'};
      while (el && el !== document.body && el !== document.documentElement) {
        const s = getComputedStyle(el);
        if (/(auto|scroll)/.test(s.overflowY) && el.scrollHeight > el.clientHeight) return el;
        el = el.parentElement;
      }
      return document.scrollingElement || document.documentElement;
    })()`;
  }

  async #scrollUntil(selector: string, opt: ScrollOptions = {}): Promise<ScrollResult> {
    const max = opt.max ?? 60, ratio = opt.stepRatio ?? 0.8, waitMs = opt.waitMs ?? 500, endWaitMs = opt.endWaitMs ?? 1500;
    const sel = JSON.stringify(selector);
    const exists = () => this.#eval(`!!document.querySelector(${sel})`);
    for (let step = 0; step <= max; step++) {
      if (await exists()) return { found: true, steps: step, reachedEnd: false };
      if (step === max) break;
      await this.#waitUntilFree();
      const r = await this.#eval(`(() => { const s = ${this.#scrollerExpr(opt.within)};
        const before = s.scrollTop; s.scrollTop = before + s.clientHeight * ${Number(ratio)};
        return { before, after: s.scrollTop, height: s.scrollHeight }; })()`);
      if (r.after === r.before) {
        // 末尾: 続きの読み込みを待って、伸びたか・出てきたかを見る
        await new Promise((res) => setTimeout(res, endWaitMs));
        if (await exists()) return { found: true, steps: step + 1, reachedEnd: false };
        const h = await this.#eval(`(${this.#scrollerExpr(opt.within)}).scrollHeight`);
        if (h <= r.height) return { found: false, steps: step + 1, reachedEnd: true };
      } else {
        await new Promise((res) => setTimeout(res, waitMs));
      }
    }
    return { found: false, steps: max, reachedEnd: false };
  }

  async #scrollToTop(within?: string): Promise<void> {
    await this.#waitUntilFree();
    await this.#eval(`(() => { const s = ${this.#scrollerExpr(within)}; s.scrollTop = 0; })()`);
  }

  async #press(key: Key, modifiers = 0): Promise<void> {
    await this.#waitUntilFree();
    const keys: Record<Key, { code: string; keyCode: number; text?: string }> = {
      Enter: { code: 'Enter', keyCode: 13, text: '\r' },
      Backspace: { code: 'Backspace', keyCode: 8 },
      Tab: { code: 'Tab', keyCode: 9 },
      Escape: { code: 'Escape', keyCode: 27 },
    };
    const k = keys[key];
    if (!k) throw new Error(`押せないキーです: ${key}`);
    await this.cdp.send('Input.dispatchKeyEvent', { type: k.text ? 'keyDown' : 'rawKeyDown', key, code: k.code, windowsVirtualKeyCode: k.keyCode, text: modifiers ? undefined : k.text, modifiers }, this.#sid);
    await this.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code: k.code, windowsVirtualKeyCode: k.keyCode, modifiers }, this.#sid);
  }

  /**
   * 一覧を、項目ごとのオブジェクトにして読む。fields の値は
   *   '@属性'        … 項目そのものの属性
   *   'セレクタ'      … 項目の中の要素のテキスト（無ければ null）
   *   'セレクタ@属性' … 項目の中の要素の属性
   *   '.'            … 項目そのもののテキスト
   */
  #collect(itemSelector: string, fields: Record<string, string>): Promise<Array<Record<string, string | null>>> {
    return this.#eval(`(() => {
      const fields = ${JSON.stringify(fields)};
      const get = (item, spec) => {
        const at = spec.lastIndexOf('@');
        const sel = at >= 0 ? spec.slice(0, at).trim() : spec.trim();
        const attr = at >= 0 ? spec.slice(at + 1) : '';
        const el = sel === '' || sel === '.' ? item : item.querySelector(sel);
        if (!el) return null;
        return attr ? el.getAttribute(attr) : (el.textContent || '').trim();
      };
      return [...document.querySelectorAll(${JSON.stringify(itemSelector)})].map((item) => Object.fromEntries(Object.entries(fields).map(([k, s]) => [k, get(item, s)])));
    })()`);
  }

  #logAct(by: string, rec: object): void { this.#aff.log({ session: this.session, by, ...rec }); }

  /** 外（MCP・トレイ）から使う道具。拡張の動きと順番に並ぶ。 */
  readonly act = {
    read: (selector: string) => this.#serial(() => this.#read(selector)),
    collect: (itemSelector: string, fields: Record<string, string>) => this.#serial(() => this.#collect(itemSelector, fields)),
    click: (selector: string) => this.#serial(async () => { await this.#click(selector); this.#logAct('outside', { type: 'click', selector }); }),
    type: (selector: string, text: string) => this.#serial(async () => { await this.#type(selector, text); this.#logAct('outside', { type: 'type', selector, length: text.length }); }),
    press: (key: Key, modifiers = 0) => this.#serial(async () => { await this.#press(key, modifiers); this.#logAct('outside', { type: 'press', key, modifiers }); }),
    info: (maxText = 4000) => this.#serial(async () => {
      const r = await this.#eval(`({ url: location.href, title: document.title, text: (document.body ? document.body.innerText : '').slice(0, ${Number(maxText)}) })`);
      return { ...r, touching: this.#touching, label: this.#label, lastEventAt: this.lastEventAt };
    }),
    screenshot: () => this.#serial(async () => (await this.cdp.send('Page.captureScreenshot', { format: 'png' }, this.#sid)).data as string),
    /**
     * 画面の作りを木で返す（拡張のセレクタを探すため）。読むだけ。
     * テキストは textChars 文字で切る（中身を読みたいときは read を使う）。
     */
    scrollUntil: (selector: string, opt: ScrollOptions = {}) => this.#serial(async () => { const r = await this.#scrollUntil(selector, opt); this.#logAct('outside', { type: 'scroll-until', selector, ...r }); return r; }),
    scrollToTop: (within?: string) => this.#serial(() => this.#scrollToTop(within)),
    outline: (selector = 'body', depth = 6, maxNodes = 400, textChars = 12) => this.#serial(() => this.#eval(`(() => {
      const root = document.querySelector(${JSON.stringify(selector)});
      if (!root) return null;
      let n = 0;
      const keep = ['id', 'class', 'role', 'aria-label', 'data-testid', 'href', 'type', 'name', 'contenteditable'];
      const walk = (el, d) => {
        if (n++ >= ${Number(maxNodes)}) return '…';
        const attrs = {};
        for (const a of el.attributes) if (keep.includes(a.name) || a.name.startsWith('data-')) attrs[a.name] = a.value.slice(0, 80);
        const own = [...el.childNodes].filter((c) => c.nodeType === 3).map((c) => c.textContent.trim()).join(' ').trim();
        const node = { tag: el.tagName.toLowerCase(), ...attrs };
        if (own) node.text = own.length > ${Number(textChars)} ? own.slice(0, ${Number(textChars)}) + '…(' + own.length + ')' : own;
        const kids = [...el.children].filter((c) => !['SCRIPT', 'STYLE', 'WATARI-TAG'].includes(c.tagName));
        if (kids.length) node.children = d >= ${Number(depth)} ? '(' + kids.length + ' 個)' : kids.map((c) => walk(c, d + 1));
        return node;
      };
      return { nodes: walk(root, 0), truncated: n > ${Number(maxNodes)} };
    })()`)),
  };

  // ---- 書いて送る ----
  async #editorText(editor: string): Promise<string | null> {
    return this.#eval(`(() => { const el = document.querySelector(${JSON.stringify(editor)}); if (!el) return null;
      return (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') ? el.value : (el.innerText ?? el.textContent ?? ''); })()`);
  }

  /** 入力欄を空に戻す（全選択して消す） */
  async #clearEditor(editor: string): Promise<void> {
    const { x, y } = await this.#center(editor);
    await this.#mouse(x, y);
    await this.cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2, commands: ['selectAll'] }, this.#sid);
    await this.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 }, this.#sid);
    await this.#press('Backspace');
  }

  async #compose(text: string, spec: ComposeSpec): Promise<{ ms: number }> {
    const started = Date.now();
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    // 比べるときは空白のまとまりを 1 つにする（リッチな入力欄は改行や空白の表し方がまちまちのため）
    const norm = (v: string | null) => (v ?? '').replace(/\s+/g, ' ').trim(); // \s は改行・ノーブレークスペースも含む
    await this.#waitUntilFree();
    const before = await this.#editorText(spec.editor);
    if (before === null) throw new NotFound(`入力欄が見つかりません: ${spec.editor}`);
    if (norm(before) !== '') throw new Error('入力欄に書きかけがあるので送りません（人が書いている途中かもしれません）');
    const { x, y } = await this.#center(spec.editor);
    await this.#mouse(x, y);
    const nl = spec.newline ?? { key: 'Enter' as Key, modifiers: 8 };
    const lines = text.replace(/\r\n?/g, '\n').split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (i) await this.#press(nl.key, nl.modifiers ?? 0);
      if (lines[i]) await this.cdp.send('Input.insertText', { text: lines[i] }, this.#sid);
    }
    const want = norm(text);
    let typed = '';
    for (const end = Date.now() + (spec.settleMs ?? 2000); ;) {
      typed = norm(await this.#editorText(spec.editor));
      if (typed === want || Date.now() >= end) break;
      await sleep(100);
    }
    if (typed !== want) {
      await this.#clearEditor(spec.editor).catch(() => {});
      throw new Error(`入力欄の文が、送る文と合いません（入力欄を空に戻しました。送っていません）: 入れた ${want.length} 字・欄には ${typed.length} 字`);
    }
    if ('click' in spec.send) await this.#click(spec.send.click);
    else await this.#press(spec.send.key, spec.send.modifiers ?? 0);
    for (const end = Date.now() + (spec.emptyTimeoutMs ?? 5000); Date.now() < end; await sleep(150)) {
      if (norm(await this.#editorText(spec.editor)) === '') return { ms: Date.now() - started };
    }
    await this.#clearEditor(spec.editor).catch(() => {});
    throw new Error('送ったあと入力欄が空になりません（送れたか分かりません。入力欄を空に戻しました）');
  }

  // ---- 巡回 ----
  #patrols = new Map<string, Patrol>();

  stopPatrols(): void {
    for (const p of this.#patrols.values()) p.stop();
    this.#patrols.clear();
  }

  patrolStats(): Record<string, PatrolStats> | undefined {
    if (!this.#patrols.size) return undefined;
    return Object.fromEntries([...this.#patrols].map(([n, p]) => [n, p.stats()]));
  }

  #patrolFor(ext: Extension): Patrol | undefined {
    if (!ext.patrol) return undefined;
    let p = this.#patrols.get(ext.name);
    if (p && p.spec !== ext.patrol) { p.stop(); p = undefined; }
    if (!p) {
      const spec = ext.patrol;
      const aff = this.#aff;
      p = new Patrol(spec, {
        ready: () => Date.now() >= this.patrolHoldUntil,
        behind: () => aff.ledger().behind(),
        important: (s) => { const c = aff.triggerConfigNow(); return !!(c?.selfStreams?.includes(s) || c?.namedStreams?.includes(s)); },
        rowState: (s) => this.#findRow(spec, s),
        open: (s, o) => this.#serial(async () => {
          await this.#waitUntilFree();
          if (o.reselect) {
            // すでに開いている部屋は、よその行を開いてから戻す
            const other = await this.#rowCenter(spec, s, true);
            if (other) { await this.#mouse(other.x, other.y); await new Promise((r) => setTimeout(r, 500)); }
          }
          const c = await this.#rowCenter(spec, s, false);
          if (!c) throw new NotFound(`巡回: 一覧に行が見つかりません: ${s}`);
          await this.#mouse(c.x, c.y);
        }),
        selectedStream: () => this.#serial(() => this.#eval(`(() => { ${rowHelpers(spec)}
          const r = rows().find((r) => has(r, ${JSON.stringify(spec.selected ?? '')})); return r ? keyOf(r) : null; })()`)),
        caughtUp: (s, latest) => (aff.ledger().maxSeq(s) ?? -1) >= latest,
        log: (rec) => aff.log({ session: this.session, ext: ext.name, ...rec }),
      });
      this.#patrols.set(ext.name, p);
    }
    return p;
  }

  async #rowState(spec: PatrolSpec, stream: string): Promise<RowState> {
    return this.#eval(`(() => { ${rowHelpers(spec)}
      const r = rows().find((r) => keyOf(r) === ${JSON.stringify(stream)});
      return r ? { present: true, selected: has(r, ${JSON.stringify(spec.selected ?? '')}), unread: has(r, ${JSON.stringify(spec.unread ?? '')}) } : { present: false }; })()`);
  }

  /**
   * 行を探す。描かれていなければ一覧をたどる（見つからなければ先頭に戻す）。
   * 1 段ずつ窓の列に並べ、待つ間は列を空ける（探している間も、拡張が通信を受け取れるように）
   */
  async #findRow(spec: PatrolSpec, stream: string): Promise<RowState> {
    let r = await this.#serial(() => this.#rowState(spec, stream));
    if (r.present) return r;
    for (let step = 0; step < 30 && !r.present; step++) {
      const moved = await this.#serial(async () => {
        await this.#waitUntilFree();
        return this.#eval(`(() => { const s = ${this.#scrollerExpr(spec.rows)}; const b = s.scrollTop; s.scrollTop = b + s.clientHeight * 0.8; return s.scrollTop !== b; })()`);
      });
      await new Promise((res) => setTimeout(res, 300));
      r = await this.#serial(() => this.#rowState(spec, stream));
      if (!moved) break;
    }
    if (!r.present) await this.#serial(() => this.#scrollToTop(spec.rows)).catch(() => {});
    return r;
  }

  /** 行（other なら、その部屋でも開いている部屋でもない行）の真ん中 */
  async #rowCenter(spec: PatrolSpec, stream: string, other: boolean): Promise<{ x: number; y: number } | null> {
    return this.#eval(`(() => { ${rowHelpers(spec)}
      const want = ${JSON.stringify(stream)};
      const r = ${other ? `rows().find((r) => keyOf(r) !== want && !has(r, ${JSON.stringify(spec.selected ?? '')}))` : 'rows().find((r) => keyOf(r) === want)'};
      if (!r) return null;
      r.scrollIntoView({ block: 'center' }); const b = r.getBoundingClientRect();
      return b.width && b.height ? { x: b.left + b.width / 2, y: b.top + b.height / 2 } : null; })()`);
  }

  /** 拡張に渡す道具。拡張の処理はもう列の中にいるので、#serial は通さない。 */
  #api(extension: Extension): WindowApi {
    const ext = extension.name;
    const log = (rec: object) => this.#logAct(ext, { ext, ...rec });
    const to = extension.notifyTo ?? this.session;
    return {
      session: this.session,
      label: this.#label,
      read: (selector) => this.#read(selector),
      collect: (itemSelector, fields) => this.#collect(itemSelector, fields),
      readAll: (selector) => this.#eval(`[...document.querySelectorAll(${JSON.stringify(selector)})].map((el) => (el.textContent || '').trim())`),
      attrAll: (selector, name) => this.#eval(`[...document.querySelectorAll(${JSON.stringify(selector)})].map((el) => el.getAttribute(${JSON.stringify(name)}))`),
      waitFor: async (selector, ms = 10000) => {
        const end = Date.now() + ms;
        while (Date.now() < end) {
          if (await this.#eval(`!!document.querySelector(${JSON.stringify(selector)})`).catch(() => false)) return;
          await new Promise((r) => setTimeout(r, 200));
        }
        throw new NotFound(`${ms}ms 待っても出てきません: ${selector}`);
      },
      click: async (selector) => { await this.#click(selector); log({ type: 'click', selector }); },
      scrollUntil: async (selector, opt) => { const r = await this.#scrollUntil(selector, opt); log({ type: 'scroll-until', selector, ...r }); return r; },
      scrollToTop: (within) => this.#scrollToTop(within),
      type: async (selector, text) => { await this.#type(selector, text); log({ type: 'type', selector, length: text.length }); },
      press: async (key, modifiers = 0) => { await this.#press(key, modifiers); log({ type: 'press', key, modifiers }); },
      notify: async (text) => {
        log({ type: 'notify', to, text });
        try {
          await this.#aff.notifier(to, text);
        } catch (e: any) {
          log({ type: 'notify-failed', error: String(e?.message ?? e) });
          throw e;
        }
      },
      state: this.#aff.stateFor(ext),
      config: () => this.#aff.configView(),
      ledger: {
        put: (items, opt = {}) => this.#aff.putItems(items, opt, log),
        setOwnerRead: (stream, seq, at) => {
          if (this.#patrols.get(ext)?.ignoreOwnerRead(stream)) { log({ type: 'owner-read-ignored', stream, seq, why: '巡回で開いた直後' }); return; }
          this.#aff.ledger().setOwnerRead(stream, seq, at);
        },
        setLatest: (stream, seq) => {
          const L = this.#aff.ledger();
          L.setLatest(stream, seq);
          if ((L.maxSeq(stream) ?? -1) < seq) this.#patrolFor(extension)?.schedule();
        },
      },
      compose: async (text, spec) => {
        try {
          const r = await this.#compose(text, spec);
          log({ type: 'compose', length: text.length, lines: text.split('\n').length, ms: r.ms });
          return r;
        } catch (e: any) {
          log({ type: 'compose-failed', length: text.length, error: String(e?.message ?? e) });
          throw e;
        }
      },
      nudge: (stream) => {
        const p = this.#patrolFor(extension);
        const r = p ? p.nudge(stream) : { queued: false, reason: '拡張に patrol が宣言されていません' };
        log({ type: 'nudge', stream, ...r });
        return r;
      },
      decode: { mqtt: (b64, opt = {}) => (opt.join ? this.#aff.mqttJoiner.feed(opt.join, b64, opt) : decodeMqtt(b64, opt)) },
      report: (r) => {
        const gaps = Math.max(0, Math.floor(r.gaps ?? 0));
        this.gaps += gaps;
        if (r.note) this.lastReport = r.note;
        log({ type: 'report', gaps, note: r.note });
      },
    };
  }
}

/** ページの中で、一覧の行・行の鍵・印を見る小さな関数（patrol の宣言から作る） */
function rowHelpers(spec: PatrolSpec): string {
  const i = spec.key.lastIndexOf('@');
  const sel = i < 0 ? spec.key : spec.key.slice(0, i);
  const attr = i < 0 ? '' : spec.key.slice(i + 1);
  return `const rows = () => [...document.querySelectorAll(${JSON.stringify(spec.rows)})];
    const keyOf = (r) => { const el = ${JSON.stringify(sel)} ? r.querySelector(${JSON.stringify(sel)}) : r; if (!el) return null;
      return ${JSON.stringify(attr)} ? el.getAttribute(${JSON.stringify(attr)}) : (el.textContent || '').trim(); };
    const has = (r, s) => !!s && (r.matches(s) || !!r.querySelector(s));`;
}
