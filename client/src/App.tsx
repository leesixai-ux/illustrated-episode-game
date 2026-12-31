// 文字插圖劇集遊戲。
//
// 開始畫面揀寫作類型（科幻／格鬥／文藝／成人色情，可多選，
// 係成局劇情風格指引）同輸入背景劇情、任務、主角（預填 KOF
// 不知火舞例子，可編輯）；遊戲畫面頂部情景插圖、劇情文字、3 個選項加自由
// 輸入，歷史可以捲返上去睇，Reset 常駐要確認、保留輸入欄。
// 右邊「情景圖回顧」list（桌面 sticky sidebar、手機右側抽屜）：
// 頂部常駐「現在」格跳返最新回合，撳任何一格捲去嗰回合並
// 短暫 highlight，唔改變進度。
// 每回合情景圖有 Play 掣，用 Fish Audio 設定聲線讀嗰回合兩句對白
// （合成中／停止／cache 重播；切回合同 reset 停播），同「⚡️
// 動起來」掣：用情景圖做 ref 生成 3 秒 loop 動畫（以分鐘計，
// 顯示已等時間，生成期間照揀選項），好咗自動 muted loop 播，
// 可以切返靜態圖，再撳播返 cache 唔重新生成。
// 情景圖先行 ComfyUI，ComfyUI 連唔到／失敗／等超過 90 秒自動轉
// 本機 anima-cpu backup（約 2–3 分鐘，顯示已等時間），出圖後
// 有來源標籤（ComfyUI／本機 backup），回顧同歷史都保留。
// 狀態全部喺 server（getState poll），重開 space 接返進度。
import { useEffect, useRef, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { SafeAreaTopScrim, useSpaceViewer } from "@hatch/space-sdk/client";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { api, type ApiResponse } from "./api";
import { playAudioUrl, stopAudio, unlockAudio } from "./audio";

const FIELDS = actionFields<typeof Actions>();

type GameState = ApiResponse<typeof api, "getState">;
type Turn = GameState["turns"][number];
type Genre = "科幻" | "格鬥" | "文藝" | "成人色情";

const GENRES: { label: Genre; hint: string }[] = [
  { label: "科幻", hint: "未來科技、未知文明、世界觀探索" },
  { label: "格鬥", hint: "招式攻防、宿敵、明快節奏" },
  { label: "文藝", hint: "心理描寫、意象氛圍、留白" },
  { label: "成人色情", hint: "成年角色，大膽露骨、直接描述" },
];

const DEFAULT_SETUP: {
  background: string;
  mission: string;
  heroName: string;
  heroDesc: string;
  storyStart: string;
  genres: Genre[];
} = {
  background:
    "KOF 大賽開幕典禮，夜晚嘅競技場煙花同歡呼聲震天。主角表面上係參賽選手，企喺擂台中央接受全場注目，暗地裏已經收到警方聯絡人嘅警告：最近幾宗襲擊案都同大會工作人員有關，疑犯可能已經混入大會內部。",
  mission:
    "暗中捉拿隱藏喺大會入面嘅罪犯，保護受害者，唔好驚動人群。任務非常危險，對方熟悉大會流程，仲可能一直監視住主角。",
  heroName: "不知火舞",
  heroDesc:
    "KOF 選手，成年日本忍者，長啡髮高馬尾，紅白忍者服，手持摺扇；身手敏捷、觀察力強，表面笑容燦爛，暗地裏冷靜果斷。",
  storyStart:
    "KOF 開幕典禮啱啱開始，煙花升空，不知火舞企喺擂台中央向觀眾揮扇致意嗰一刻。",
  genres: ["格鬥"],
};

function isBusy(state: GameState | undefined): boolean {
  if (!state) return false;
  return state.turns.some(
    (t) =>
      t.status === "pending" ||
      t.imageStatus === "pending" ||
      t.audioStatus === "pending",
  );
}

function isAnimBusy(state: GameState | undefined): boolean {
  if (!state) return false;
  return state.turns.some((t) => t.animStatus === "pending");
}

export function App() {
  const queryClient = useQueryClient();
  const state = useQuery({
    queryKey: ["state"],
    queryFn: () => api.getState({}),
    // 劇情／圖／聲快 poll；⚡️ 動畫以分鐘計，5 秒 poll 一次夠。
    refetchInterval: (query) =>
      isBusy(query.state.data)
        ? 2000
        : isAnimBusy(query.state.data)
          ? 5000
          : false,
  });
  const data = state.data;
  const viewer = useSpaceViewer();
  const viewOnly =
    viewer !== null && viewer.you.role === "view" && !viewer.you.owner;
  const [notice, setNotice] = useState("");
  const applyState = (next: GameState) =>
    queryClient.setQueryData(["state"], next);
  const onError = (error: unknown) =>
    setNotice(error instanceof Error ? error.message : "出咗問題，請再試一次。");

  const start = useMutation({
    mutationFn: (setup: typeof DEFAULT_SETUP) => api.startGame(setup),
    onSuccess: (next) => {
      setNotice("");
      applyState(next);
    },
    onError,
  });
  const choose = useMutation({
    mutationFn: (action: string) => api.chooseAction({ action }),
    onSuccess: (next) => {
      setNotice("");
      applyState(next);
    },
    onError,
  });
  const retryTurn = useMutation({
    mutationFn: (turnId: number) => api.retryTurn({ turnId }),
    onSuccess: applyState,
    onError,
  });
  const retryImage = useMutation({
    mutationFn: (args: { turnId: number; reanalyze?: boolean }) =>
      api.retryImage(args),
    onSuccess: applyState,
    onError,
  });
  const playDialogue = useMutation({
    mutationFn: (turnId: number) => api.playDialogue({ turnId }),
    onSuccess: applyState,
    onError,
  });
  const animateScene = useMutation({
    mutationFn: (turnId: number) => api.animateScene({ turnId }),
    onSuccess: applyState,
    onError,
  });
  const reset = useMutation({
    mutationFn: () => api.resetGame({}),
    onSuccess: (next) => {
      setNotice("");
      applyState(next);
    },
    onError,
  });

  if (state.isPending) {
    return (
      <div className="min-h-screen bg-[var(--bg)] text-[var(--text)]">
        <SafeAreaTopScrim backgroundColor="var(--bg)" />
        <p className="px-4 py-16 text-center text-[var(--dim)]">載入緊…</p>
      </div>
    );
  }
  if (state.error || !data) {
    return (
      <div className="min-h-screen bg-[var(--bg)] text-[var(--text)]">
        <SafeAreaTopScrim backgroundColor="var(--bg)" />
        <div className="px-4 py-16 text-center">
          <p className="text-[var(--dim)]">載入唔到遊戲狀態。</p>
          <button
            type="button"
            className="mt-4 rounded-full bg-[var(--accent)] px-5 py-2 font-medium text-[var(--on-accent)]"
            onClick={() => state.refetch()}
          >
            再試一次
          </button>
        </div>
      </div>
    );
  }

  const inGame = data.turns.length > 0;
  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text)]">
      <SafeAreaTopScrim backgroundColor="var(--bg)" />
      {inGame ? (
        <GameScreen
          data={data}
          notice={notice}
          busy={choose.isPending}
          onChoose={(action) => choose.mutate(action)}
          onRetryTurn={(id) => retryTurn.mutate(id)}
          onRetryImage={(id, reanalyze) =>
            retryImage.mutate({ turnId: id, reanalyze })
          }
          onPlayDialogue={(id) => playDialogue.mutate(id)}
          onAnimate={(id) => animateScene.mutate(id)}
          onReset={() => reset.mutate()}
          resetting={reset.isPending}
        />
      ) : (
        <SetupScreen
          saved={data.setup}
          notice={notice}
          starting={start.isPending}
          viewOnly={viewOnly}
          onStart={(setup) => start.mutate(setup)}
        />
      )}
    </div>
  );
}

function SetupScreen(props: {
  saved: GameState["setup"];
  notice: string;
  starting: boolean;
  viewOnly: boolean;
  onStart: (setup: typeof DEFAULT_SETUP) => void;
}) {
  const [form, setForm] = useState(props.saved ?? DEFAULT_SETUP);
  const [error, setError] = useState("");
  const [generating, setGenerating] = useState(false);
  const randomTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(randomTimer.current), []);
  // 只喺第一次有 saved 設定嗰陣填入，唔覆蓋用戶打緊嘅嘢。
  const filled = useRef(false);
  useEffect(() => {
    if (!filled.current && props.saved) {
      filled.current = true;
      setForm(props.saved);
    }
  }, [props.saved]);

  const toggleGenre = (genre: Genre) => {
    setError("");
    setForm((prev) => ({
      ...prev,
      genres: prev.genres.includes(genre)
        ? prev.genres.filter((g) => g !== genre)
        : GENRES.map((g) => g.label).filter(
            (g) => g === genre || prev.genres.includes(g),
          ),
    }));
  };

  // 隨機生成：按已剔風格用 Grok 腦生成五欄，填入輸入框俾用戶
  // 檢查修改，唔自動開局；失敗保留原本欄位。
  const randomize = async () => {
    if (generating) return;
    if (form.genres.length === 0) {
      setError("請先剔至少一個寫作類型，先隨機生成。");
      return;
    }
    if (props.viewOnly) {
      setError(
        "你而家係觀看模式，開唔到新局；請主人將你嘅權限改做「可使用」先玩到。",
      );
      return;
    }
    setError("");
    setGenerating(true);
    try {
      const started = await api.randomSetup({ genres: form.genres });
      if (started.status === "error") {
        setGenerating(false);
        setError(started.error ?? "隨機生成失敗，原本欄位保留住，再撳一次啦。");
        return;
      }
      const jobId = started.jobId;
      const deadline = Date.now() + 120_000;
      const poll = async () => {
        try {
          const result = await api.randomSetupResult({ jobId });
          if (result.status === "done") {
            setGenerating(false);
            setForm((prev) => ({
              ...prev,
              background: result.background,
              mission: result.mission,
              heroName: result.heroName,
              heroDesc: result.heroDesc,
              storyStart: result.storyStart,
            }));
            return;
          }
          if (result.status === "error") {
            setGenerating(false);
            setError(
              result.error ?? "隨機生成失敗，原本欄位保留住，再撳一次啦。",
            );
            return;
          }
        } catch {
          // poll 失敗當未好，繼續等到 deadline。
        }
        if (Date.now() > deadline) {
          setGenerating(false);
          setError("隨機生成等太耐，原本欄位保留住，再撳一次啦。");
          return;
        }
        randomTimer.current = window.setTimeout(poll, 2000);
      };
      randomTimer.current = window.setTimeout(poll, 1500);
    } catch (e) {
      setGenerating(false);
      setError(
        e instanceof Error
          ? e.message
          : "隨機生成失敗，原本欄位保留住，再撳一次啦。",
      );
    }
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (form.genres.length === 0)
      return setError("請至少揀一個寫作類型。");
    if (!form.background.trim()) return setError("請輸入背景劇情。");
    if (!form.mission.trim()) return setError("請輸入任務。");
    if (!form.heroName.trim()) return setError("請輸入主角名稱。");
    if (props.viewOnly)
      return setError(
        "你而家係觀看模式，開唔到新局；請主人將你嘅權限改做「可使用」先玩到。",
      );
    setError("");
    props.onStart({
      background: form.background.trim(),
      mission: form.mission.trim(),
      heroName: form.heroName.trim(),
      heroDesc: form.heroDesc.trim(),
      storyStart: form.storyStart.trim(),
      genres: form.genres,
    });
  };

  const fieldClass =
    "w-full rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5 text-base text-[var(--text)] outline-none focus:border-[var(--accent)]";
  const labelClass = "mb-1.5 block text-sm font-medium text-[var(--dim)]";

  return (
    <main className="mx-auto w-full max-w-xl px-4 pb-32 pt-4">
      <p className="story-serif text-2xl font-bold leading-snug">
        設定你嘅劇集
      </p>
      <p className="mt-2 text-sm leading-relaxed text-[var(--dim)]">
        揀寫作類型做成局劇情嘅風格指引，再輸入背景劇情、任務、主角同故事起點；
        之後每一回合揀選項或者自由輸入行動，劇情會一集一集推進，
        仲有情景插圖，撳「⚡️ 動起來」仲可以將情景圖變 3 秒 loop 動畫。
      </p>
      <form onSubmit={submit} className="mt-5 space-y-4">
        <fieldset>
          <legend className={labelClass}>
            寫作類型（可多選，至少一個）
          </legend>
          <div className="grid grid-cols-2 gap-2">
            {GENRES.map(({ label, hint }) => {
              const selected = form.genres.includes(label);
              return (
                <button
                  key={label}
                  type="button"
                  aria-pressed={selected}
                  aria-label={`寫作類型 ${label}${selected ? "（已揀）" : ""}`}
                  className={`rounded-[var(--radius)] border-2 px-3 py-2.5 text-left transition-colors ${
                    selected
                      ? "border-[var(--accent)] bg-[var(--surface)]"
                      : "border-[var(--border)] bg-[var(--surface)]/60"
                  }`}
                  onClick={() => toggleGenre(label)}
                >
                  <span className="flex items-center gap-1.5 font-bold">
                    <span
                      aria-hidden="true"
                      className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-xs ${
                        selected
                          ? "bg-[var(--accent)] text-[var(--on-accent)]"
                          : "border border-[var(--border)] text-transparent"
                      }`}
                    >
                      ✓
                    </span>
                    {label}
                  </span>
                  <span className="mt-1 block text-xs leading-relaxed text-[var(--dim)]">
                    {hint}
                  </span>
                </button>
              );
            })}
          </div>
          <p className="mt-1.5 text-xs text-[var(--dim)]">
            {form.genres.length > 0
              ? `已揀：${form.genres.join("＋")}，成局劇情、對白、選項同情景圖氛圍都會跟呢個風格。`
              : "未揀類型，揀至少一個先開到局。"}
          </p>
        </fieldset>
        <button
          type="button"
          aria-label="按已選寫作類型隨機生成開局設定"
          disabled={generating}
          className="w-full rounded-full border-2 border-[var(--gold)] bg-[var(--surface)] py-3 text-base font-bold text-[var(--text)] disabled:opacity-50"
          onClick={() => void randomize()}
        >
          {generating
            ? "🎲 隨機生成緊…"
            : `🎲 隨機生成${form.genres.length > 0 ? `（${form.genres.join("＋")}）` : ""}`}
        </button>
        <div>
          <label htmlFor="background" className={labelClass}>
            背景劇情
          </label>
          <textarea
            id="background"
            {...FIELDS.startGame.background}
            className={fieldClass}
            rows={4}
            value={form.background}
            onChange={(e) => setForm({ ...form, background: e.target.value })}
          />
        </div>
        <div>
          <label htmlFor="mission" className={labelClass}>
            任務
          </label>
          <textarea
            id="mission"
            {...FIELDS.startGame.mission}
            className={fieldClass}
            rows={3}
            value={form.mission}
            onChange={(e) => setForm({ ...form, mission: e.target.value })}
          />
        </div>
        <div>
          <label htmlFor="heroName" className={labelClass}>
            主角名稱
          </label>
          <input
            id="heroName"
            {...FIELDS.startGame.heroName}
            className={fieldClass}
            value={form.heroName}
            onChange={(e) => setForm({ ...form, heroName: e.target.value })}
          />
        </div>
        <div>
          <label htmlFor="heroDesc" className={labelClass}>
            主角設定（外觀、性格、能力）
          </label>
          <textarea
            id="heroDesc"
            {...FIELDS.startGame.heroDesc}
            className={fieldClass}
            rows={3}
            value={form.heroDesc}
            onChange={(e) => setForm({ ...form, heroDesc: e.target.value })}
          />
        </div>
        <div>
          <label htmlFor="storyStart" className={labelClass}>
            故事起點（可留空）
          </label>
          <textarea
            id="storyStart"
            {...FIELDS.startGame.storyStart}
            className={fieldClass}
            rows={3}
            placeholder="例如：某個地點、時刻，或者事件啱啱發生嗰一刻…"
            value={form.storyStart}
            onChange={(e) => setForm({ ...form, storyStart: e.target.value })}
          />
          <p className="mt-1.5 text-xs text-[var(--dim)]">
            第一回合會由呢個場面開始寫；留空就照舊由背景劇情開局。
          </p>
        </div>
        {(error || props.notice) && (
          <p role="alert" className="text-sm text-[var(--accent)]">
            {error || props.notice}
          </p>
        )}
        <div className="sticky bottom-0 bg-[var(--bg)]/95 pt-3 pb-safe backdrop-blur">
          <button
            type="submit"
            disabled={props.starting || props.viewOnly || generating}
            className="w-full rounded-full bg-[var(--accent)] py-3.5 text-lg font-bold text-[var(--on-accent)] disabled:opacity-50"
          >
            {props.starting
              ? "開局緊…"
              : props.viewOnly
                ? "觀看模式，開唔到局"
                : "開始遊戲"}
          </button>
        </div>
      </form>
    </main>
  );
}


function GameScreen(props: {
  data: GameState;
  notice: string;
  busy: boolean;
  onChoose: (action: string) => void;
  onRetryTurn: (turnId: number) => void;
  onRetryImage: (turnId: number, reanalyze?: boolean) => void;
  onPlayDialogue: (turnId: number) => void;
  onAnimate: (turnId: number) => void;
  onReset: () => void;
  resetting: boolean;
}) {
  const { data } = props;
  const latest = data.turns[data.turns.length - 1];
  const history = data.turns.slice(0, -1);
  const [freeText, setFreeText] = useState("");
  const [confirmReset, setConfirmReset] = useState(false);
  // 手機右側回顧抽屜開關；highlightId 係回顧跳轉後短暫標示嗰回合。
  const [reviewOpen, setReviewOpen] = useState(false);
  const [highlightId, setHighlightId] = useState<number | null>(null);
  const highlightTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(highlightTimer.current), []);
  const topRef = useRef<HTMLDivElement>(null);
  const latestId = latest?.id;
  useEffect(() => {
    topRef.current?.scrollIntoView({ block: "start" });
  }, [latestId]);

  // 對白播放：playingId 播緊、waitingId 撳咗 Play 等合成好自動播。
  // 切換回合（新 latest）同 reset 都停咗當前播放。
  const [playingId, setPlayingId] = useState<number | null>(null);
  const [waitingId, setWaitingId] = useState<number | null>(null);
  const [playError, setPlayError] = useState("");
  const playSeq = useRef(0);
  const stopPlayback = () => {
    playSeq.current += 1;
    stopAudio();
    setPlayingId(null);
    setWaitingId(null);
  };
  const prevLatestId = useRef(latestId);
  useEffect(() => {
    if (prevLatestId.current !== latestId) {
      prevLatestId.current = latestId;
      stopPlayback();
    }
    // stopPlayback 只用 ref 同 setState，唔使入 deps。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [latestId]);
  useEffect(() => () => stopAudio(), []);

  const startPlay = (turn: Turn) => {
    if (!turn.audioUrl) return;
    const seq = ++playSeq.current;
    setWaitingId(null);
    setPlayingId(turn.id);
    setPlayError("");
    playAudioUrl(turn.audioUrl)
      .then(() => {
        if (playSeq.current === seq) setPlayingId(null);
      })
      .catch(() => {
        if (playSeq.current === seq) {
          setPlayingId(null);
          setPlayError("對白播放失敗，再撳一次播放試吓啦。");
        }
      });
  };

  // 等緊合成嗰回合聲好（poll 到 done）就自動播；失敗就停等，
  // 錯誤訊息跟回合 audioError 顯示，再撳 Play 重試。
  useEffect(() => {
    if (waitingId === null) return;
    const turn = data.turns.find((t) => t.id === waitingId);
    if (!turn) {
      setWaitingId(null);
      return;
    }
    if (turn.audioStatus === "done" && turn.audioUrl) startPlay(turn);
    else if (turn.audioStatus === "error") setWaitingId(null);
    // startPlay 只跟 waitingId 觸發，唔使入 deps。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data.turns, waitingId]);

  const handlePlay = (turn: Turn) => {
    // 播緊或者等緊合成嗰陣再撳 = 停止／取消。
    if (playingId === turn.id || waitingId === turn.id) {
      stopPlayback();
      return;
    }
    // 手勢入面先解鎖音訊（iPhone），合成好自動播先出到聲。
    void unlockAudio();
    stopPlayback();
    setPlayError("");
    if (turn.audioStatus === "done" && turn.audioUrl) {
      startPlay(turn); // cache 重播，唔重新合成
    } else {
      setWaitingId(turn.id);
      props.onPlayDialogue(turn.id);
    }
  };
  const playStateOf = (turn: Turn): PlayState =>
    playingId === turn.id
      ? "playing"
      : waitingId === turn.id || turn.audioStatus === "pending"
        ? "synthesizing"
        : turn.audioStatus === "error"
          ? "error"
          : "idle";

  // ⚡️ 動畫顯示：生成好預設自動 loop 播；用戶撳「睇返情景圖」
  // 先收起（hiddenAnimIds），再撳「⚡️ 播放動畫」播返 cache。
  const [hiddenAnimIds, setHiddenAnimIds] = useState<ReadonlySet<number>>(
    new Set(),
  );
  const showAnimOf = (turn: Turn): boolean =>
    turn.animStatus === "done" &&
    !!turn.animUrl &&
    !hiddenAnimIds.has(turn.id);
  const handleAnim = (turn: Turn) => {
    if (turn.animStatus === "done" && turn.animUrl) {
      setHiddenAnimIds((prev) => {
        const next = new Set(prev);
        if (next.has(turn.id)) next.delete(turn.id);
        else next.add(turn.id);
        return next;
      });
      return;
    }
    if (turn.animStatus === "pending") return;
    props.onAnimate(turn.id);
  };

  if (!latest) return null;
  const pending = latest.status === "pending";
  const canAct = latest.status === "done" && !props.busy;
  const pendingTooLong =
    pending && Date.now() - new Date(latest.createdAt).getTime() > 90_000;
  // 情景圖生成緊嗰陣，頂部先顯示上一回合幅圖（暗少少），唔好空白。
  const heroTurn =
    latest.imageUrl || latest.imageStatus !== "pending"
      ? latest
      : ([...history].reverse().find((t) => t.imageUrl) ?? latest);

  // 回顧 list 跳轉：捲去嗰回合（最新回合捲返頂部情景圖）並短暫
  // highlight；只捲動，唔改變進度、唔觸發新回合。
  const jumpToTurn = (turn: Turn) => {
    setReviewOpen(false);
    setHighlightId(turn.id);
    window.clearTimeout(highlightTimer.current);
    highlightTimer.current = window.setTimeout(
      () => setHighlightId(null),
      2200,
    );
    if (turn.id === latest.id) {
      topRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    } else {
      document
        .getElementById(`turn-${turn.id}`)
        ?.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  };
  const jumpToNow = () => jumpToTurn(latest);

  const submitFree = (event: FormEvent) => {
    event.preventDefault();
    const text = freeText.trim();
    if (!text || !canAct) return;
    setFreeText("");
    props.onChoose(text);
  };

  return (
    <div className="mx-auto w-full max-w-6xl lg:flex lg:items-start lg:gap-6 lg:px-4">
      <div
        ref={topRef}
        className="mx-auto w-full min-w-0 max-w-xl flex-1 scroll-mt-2 lg:mx-0"
      >
      <header className="sticky top-0 z-20 flex items-center justify-between gap-3 bg-[var(--bg)]/95 px-4 pb-2 pt-safe backdrop-blur lg:px-0">
        <div className="min-w-0">
          <p className="truncate text-sm font-medium text-[var(--dim)]">
            第 {latest.round} 回合
            {data.setup ? ` · ${data.setup.heroName}` : ""}
          </p>
          {data.setup && data.setup.genres.length > 0 && (
            <p
              aria-label={`寫作類型：${data.setup.genres.join("＋")}`}
              className="mt-1 flex flex-wrap gap-1"
            >
              {data.setup.genres.map((genre) => (
                <span
                  key={genre}
                  className="rounded-full bg-[var(--accent)] px-2 py-0.5 text-xs font-bold text-[var(--on-accent)]"
                >
                  {genre}
                </span>
              ))}
            </p>
          )}
        </div>
        <div className="flex shrink-0 gap-2">
          <button
            type="button"
            aria-label="開啟情景圖回顧"
            className="rounded-full border border-[var(--border)] bg-[var(--surface)] px-4 py-1.5 text-sm font-medium lg:hidden"
            onClick={() => setReviewOpen(true)}
          >
            回顧
          </button>
          <button
            type="button"
            aria-label="Reset 重新開始"
            className="rounded-full border border-[var(--border)] bg-[var(--surface)] px-4 py-1.5 text-sm font-medium"
            onClick={() => setConfirmReset(true)}
          >
            Reset
          </button>
        </div>
      </header>

      <main className="px-4 pb-6 lg:px-0">
        {/* 情景插圖／⚡️ 3 秒 loop 動畫 */}
        <SceneFigure
          turn={heroTurn}
          highlighted={highlightId === latest.id}
          dimmed={heroTurn.id !== latest.id}
          mediaClassName="aspect-[896/1152] max-h-[62vh] w-full object-cover"
          placeholder={
            latest.imageStatus === "error"
              ? "情景圖生成唔到"
              : latest.imageStatus === "done"
                ? "情景圖唔見咗，撳下面「重新分析生圖」再生成啦"
                : imageStageLabel(latest)
          }
          topCaption={
            latest.imageStatus === "pending" && heroTurn.imageUrl
              ? imageStageLabel(latest)
              : null
          }
          showAnim={showAnimOf(heroTurn)}
          onAnim={() => handleAnim(heroTurn)}
          playState={playStateOf(heroTurn)}
          onPlay={() => handlePlay(heroTurn)}
        />
        <AnimStatusNote turn={heroTurn} onRetry={() => handleAnim(heroTurn)} />
        {heroTurn.status === "done" && heroTurn.dialogueLines.length > 0 && (
          <DialogueCaption turn={heroTurn} />
        )}
        <SceneAnalysisNote turn={latest} />
        {latest.status === "done" && latest.imageStatus === "done" && (
          <div className="mt-2 flex justify-end">
            <button
              type="button"
              aria-label={`重新分析第 ${latest.round} 回合情景再生成情景圖`}
              className="rounded-full border border-[var(--border)] bg-[var(--surface)] px-3.5 py-1.5 text-sm font-medium"
              onClick={() => props.onRetryImage(latest.id, true)}
            >
              重新分析生圖
            </button>
          </div>
        )}
        {(heroTurn.audioStatus === "error" && heroTurn.audioError) || playError ? (
          <p role="alert" className="mt-2 text-sm text-[var(--accent)]">
            {playError || heroTurn.audioError}
          </p>
        ) : null}
        {latest.imageStatus === "error" && (
          <div className="mt-3 flex items-center justify-between gap-3 rounded-[var(--radius)] bg-[var(--surface)] px-3 py-2.5">
            <p className="text-sm text-[var(--dim)]">
              {latest.imageError ?? "情景圖生成失敗，劇情保留住。"}
            </p>
            <div className="flex shrink-0 gap-2">
              <button
                type="button"
                className="rounded-full border border-[var(--border)] bg-[var(--bg)] px-3.5 py-1.5 text-sm font-medium"
                onClick={() => props.onRetryImage(latest.id, true)}
              >
                重新分析
              </button>
              <button
                type="button"
                className="rounded-full bg-[var(--accent)] px-4 py-1.5 text-sm font-medium text-[var(--on-accent)]"
                onClick={() => props.onRetryImage(latest.id)}
              >
                重試生圖
              </button>
            </div>
          </div>
        )}

        {/* 最新回合劇情 */}
        <section className="mt-5">
          {latest.playerAction && (
            <p className="mb-2 inline-block rounded-full bg-[var(--surface-2)] px-3 py-1 text-sm text-[var(--dim)]">
              你嘅行動：{latest.playerAction}
            </p>
          )}
          {pending && (
            <div className="py-8 text-center">
              <p className="pulse-soft story-serif text-lg text-[var(--dim)]">
                劇情生成緊…
              </p>
              {pendingTooLong && (
                <button
                  type="button"
                  className="mt-4 rounded-full border border-[var(--border)] bg-[var(--surface)] px-5 py-2 font-medium"
                  onClick={() => props.onRetryTurn(latest.id)}
                >
                  等太耐？再試一次
                </button>
              )}
            </div>
          )}
          {latest.status === "error" && (
            <div className="py-8 text-center">
              <p role="alert" className="text-[var(--accent)]">
                {latest.error ?? "劇情生成失敗。"}
              </p>
              <button
                type="button"
                className="mt-4 rounded-full bg-[var(--accent)] px-5 py-2 font-medium text-[var(--on-accent)]"
                onClick={() => props.onRetryTurn(latest.id)}
              >
                再試一次
              </button>
            </div>
          )}
          {latest.status === "done" && (
            <>
              <h1 className="story-serif text-2xl font-bold leading-snug">
                {latest.title}
              </h1>
              <div className="story-serif mt-3 space-y-3 text-[17px] leading-[1.85]">
                {(latest.story ?? "").split(/\n+/).map((para, i) => (
                  <p key={i}>{para}</p>
                ))}
              </div>
            </>
          )}
        </section>

        {/* 歷史劇情 */}
        {history.length > 0 && (
          <section className="mt-10 border-t border-[var(--border)] pt-6">
            <h2 className="text-sm font-medium text-[var(--dim)]">之前嘅劇情</h2>
            <div className="mt-4 space-y-8">
              {history.map((turn) => (
                <HistoryTurn
                  key={turn.id}
                  turn={turn}
                  highlighted={highlightId === turn.id}
                  onRetryImage={props.onRetryImage}
                  playState={playStateOf(turn)}
                  onPlay={() => handlePlay(turn)}
                  showAnim={showAnimOf(turn)}
                  onAnim={() => handleAnim(turn)}
                />
              ))}
            </div>
          </section>
        )}
      </main>

      {/* 選項 + 自由輸入，貼底方便撳 */}
      <div className="sticky bottom-0 z-20 border-t border-[var(--border)] bg-[var(--bg)]/95 px-4 pt-3 pb-safe backdrop-blur lg:px-0">
        {props.notice && (
          <p role="alert" className="mb-2 text-sm text-[var(--accent)]">
            {props.notice}
          </p>
        )}
        {latest.status === "done" && (
          <div className="space-y-2">
            {latest.options.map((option, i) => (
              <button
                key={i}
                type="button"
                disabled={!canAct}
                className="flex w-full items-start gap-3 rounded-[var(--radius)] bg-[var(--surface)] px-4 py-3 text-left text-base leading-snug shadow-sm disabled:opacity-50"
                onClick={() => props.onChoose(option)}
              >
                <span className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[var(--accent)] text-sm font-bold text-[var(--on-accent)]">
                  {i + 1}
                </span>
                <span>{option}</span>
              </button>
            ))}
            <form onSubmit={submitFree} className="flex gap-2 pt-1">
              <input
                {...FIELDS.chooseAction.action}
                aria-label="自由輸入行動"
                placeholder="或者自己打想做嘅事…"
                className="min-w-0 flex-1 rounded-full border border-[var(--border)] bg-[var(--surface)] px-4 py-2.5 text-base outline-none focus:border-[var(--accent)]"
                value={freeText}
                onChange={(e) => setFreeText(e.target.value)}
              />
              <button
                type="submit"
                disabled={!canAct || !freeText.trim()}
                className="shrink-0 rounded-full bg-[var(--accent)] px-5 py-2.5 font-bold text-[var(--on-accent)] disabled:opacity-50"
              >
                送出
              </button>
            </form>
          </div>
        )}
        {pending && (
          <p className="pulse-soft py-2 text-center text-sm text-[var(--dim)]">
            等劇情生成好，就可以揀下一步…
          </p>
        )}
      </div>
      </div>

      {/* 右邊情景圖回顧：桌面 sticky sidebar，自己捲 */}
      <aside
        aria-label="情景圖回顧"
        className="sticky top-0 hidden h-screen w-72 shrink-0 flex-col border-l border-[var(--border)] py-4 pl-5 pt-safe pb-safe lg:flex"
      >
        <ReviewPanel
          turns={data.turns}
          latestId={latest.id}
          nowImageUrl={latest.imageUrl}
          onJump={jumpToTurn}
          onNow={jumpToNow}
        />
      </aside>

      {/* 手機：右上角「回顧」掣開出右側抽屜 */}
      {reviewOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="情景圖回顧"
          className="fixed inset-0 z-40 lg:hidden"
        >
          <button
            type="button"
            aria-label="關閉情景圖回顧"
            className="absolute inset-0 h-full w-full bg-black/55"
            onClick={() => setReviewOpen(false)}
          />
          <aside className="drawer-in absolute inset-y-0 right-0 flex w-[min(20rem,85vw)] flex-col bg-[var(--bg)] px-4 py-4 pt-safe pb-safe shadow-xl">
            <ReviewPanel
              turns={data.turns}
              latestId={latest.id}
              nowImageUrl={latest.imageUrl}
              onJump={jumpToTurn}
              onNow={jumpToNow}
              onClose={() => setReviewOpen(false)}
            />
          </aside>
        </div>
      )}

      {confirmReset && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="確認 Reset"
          className="fixed inset-0 z-30 flex items-end justify-center bg-black/55 p-4 sm:items-center"
        >
          <div className="w-full max-w-sm rounded-[var(--radius)] bg-[var(--surface)] p-5 pb-safe">
            <p className="story-serif text-lg font-bold">Reset 重新開始？</p>
            <p className="mt-2 text-sm leading-relaxed text-[var(--dim)]">
              劇情歷史、情景圖、⚡️ 動畫同進度會清除，返去開始畫面；
              寫作類型、背景劇情、任務、主角同故事起點嘅輸入會保留，改完可以再開局。
            </p>
            <div className="mt-5 flex gap-2">
              <button
                type="button"
                className="flex-1 rounded-full border border-[var(--border)] py-2.5 font-medium"
                onClick={() => setConfirmReset(false)}
              >
                取消
              </button>
              <button
                type="button"
                disabled={props.resetting}
                className="flex-1 rounded-full bg-[var(--accent)] py-2.5 font-bold text-[var(--on-accent)] disabled:opacity-50"
                onClick={() => {
                  setConfirmReset(false);
                  stopPlayback();
                  props.onReset();
                }}
              >
                確認 Reset
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

type PlayState = "idle" | "synthesizing" | "playing" | "error";

/** 回顧 list 縮圖；圖未好／失敗顯示狀態 placeholder，唔出爛圖。 */
function TurnThumb(props: { turn: Turn; imageUrl?: string | null }) {
  const url = props.imageUrl === undefined ? props.turn.imageUrl : props.imageUrl;
  if (url) {
    return (
      <img
        src={url}
        alt=""
        loading="lazy"
        className="h-[72px] w-14 shrink-0 rounded-lg object-cover"
      />
    );
  }
  const label =
    props.turn.imageStatus === "pending"
      ? props.turn.imageStage === "analyzing"
        ? "分析情景中…"
        : props.turn.imageSource === "vm"
          ? "本機 backup 生成中…約2–3分鐘"
          : "生成情景圖中…（ComfyUI）"
      : props.turn.imageStatus === "error"
        ? "生圖失敗"
        : "未有圖";
  return (
    <span className="flex h-[72px] w-14 shrink-0 items-center justify-center rounded-lg bg-[var(--surface-2)] px-1 text-center text-[11px] leading-tight text-[var(--dim)]">
      {label}
    </span>
  );
}

/**
 * 右邊「情景圖回顧」：頂部常駐「現在」格（最新回合縮圖，撳跳返
 * 最新），下面每回合一格縮圖＋回合＋標題，最新嗰格 highlight
 * 標明係現在；list 自己捲，新回合自動加格並捲到底。
 */
function ReviewPanel(props: {
  turns: Turn[];
  latestId: number;
  nowImageUrl: string | null;
  onJump: (turn: Turn) => void;
  onNow: () => void;
  onClose?: () => void;
}) {
  const latest = props.turns[props.turns.length - 1];
  const listRef = useRef<HTMLDivElement>(null);
  const turnCount = props.turns.length;
  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [props.latestId, turnCount]);
  if (!latest) return null;
  return (
    <>
      <div className="flex items-center justify-between gap-2">
        <h2 className="story-serif text-lg font-bold">情景圖回顧</h2>
        {props.onClose && (
          <button
            type="button"
            aria-label="關閉情景圖回顧"
            className="shrink-0 rounded-full border border-[var(--border)] bg-[var(--surface)] px-3 py-1 text-sm font-medium"
            onClick={props.onClose}
          >
            關閉
          </button>
        )}
      </div>
      <button
        type="button"
        aria-label="跳返現在回合"
        className="mt-3 flex w-full items-center gap-3 rounded-[var(--radius)] border-2 border-[var(--accent)] bg-[var(--surface)] p-2 text-left"
        onClick={props.onNow}
      >
        <TurnThumb turn={latest} imageUrl={props.nowImageUrl} />
        <span className="min-w-0">
          <span className="inline-block rounded-full bg-[var(--accent)] px-2 py-0.5 text-xs font-bold text-[var(--on-accent)]">
            現在
          </span>
          <span className="mt-1 block truncate font-medium">
            第 {latest.round} 回合
            {latest.title ? ` · ${latest.title}` : ""}
          </span>
          <span className="block text-xs text-[var(--dim)]">
            {latest.status === "pending"
              ? "劇情生成緊…"
              : latest.imageStatus === "pending"
                ? imageStageLabel(latest)
                : imageSourceLabel(latest)
                  ? `來源：${imageSourceLabel(latest)} · 撳去跳返最新回合`
                  : "撳去跳返最新回合"}
          </span>
        </span>
      </button>
      <div
        ref={listRef}
        className="mt-3 min-h-0 flex-1 space-y-2 overflow-y-auto pr-1"
      >
        {props.turns.map((turn) => {
          const isNow = turn.id === props.latestId;
          return (
            <button
              key={turn.id}
              type="button"
              aria-label={`回顧第 ${turn.round} 回合${turn.title ? `：${turn.title}` : ""}`}
              aria-current={isNow ? "true" : undefined}
              className={`flex w-full items-center gap-3 rounded-[var(--radius)] border-2 p-2 text-left ${
                isNow
                  ? "border-[var(--accent)] bg-[var(--surface)]"
                  : "border-transparent bg-[var(--surface)]/60"
              }`}
              onClick={() => props.onJump(turn)}
            >
              <TurnThumb turn={turn} />
              <span className="min-w-0">
                <span className="flex items-center gap-1.5 text-sm font-medium">
                  第 {turn.round} 回合
                  {isNow && (
                    <span className="rounded-full bg-[var(--accent)] px-1.5 py-px text-[11px] font-bold text-[var(--on-accent)]">
                      現在
                    </span>
                  )}
                </span>
                <span className="mt-0.5 block truncate text-sm text-[var(--dim)]">
                  {turn.title ??
                    (turn.status === "pending"
                      ? "劇情生成緊…"
                      : turn.status === "error"
                        ? "劇情生成失敗"
                        : "（未有標題）")}
                </span>
                {turn.imageStatus === "pending" && (
                  <span className="pulse-soft block text-xs text-[var(--dim)]">
                    {imageStageLabel(turn)}
                  </span>
                )}
                {turn.imageStatus === "error" && (
                  <span className="block text-xs text-[var(--accent)]">
                    情景圖生成失敗
                  </span>
                )}
                {imageSourceLabel(turn) && (
                  <span className="block text-xs text-[var(--dim)]">
                    來源：{imageSourceLabel(turn)}
                  </span>
                )}
                {turn.animStatus === "pending" && (
                  <span className="pulse-soft block text-xs text-[var(--dim)]">
                    ⚡️ 生成動畫中…
                  </span>
                )}
                {turn.animStatus === "done" && (
                  <span className="block text-xs text-[var(--gold)]">
                    ⚡️ 有 3 秒 loop 動畫
                  </span>
                )}
              </span>
            </button>
          );
        })}
      </div>
    </>
  );
}

/**
 * 情景圖去到邊一步：先分析情景，後生成情景圖。生成分兩條
 * 路線——ComfyUI 主路線（等超過 90 秒未出圖就自動轉），轉咗
 * 本機 backup 要老實講約 2–3 分鐘同已等幾耐（poll 每 2 秒
 * 更新一次顯示）。
 */
function imageStageLabel(turn: Turn): string {
  if (turn.imageStage === "analyzing") return "分析情景中…";
  if (turn.imageSource === "vm") {
    const elapsed = turn.imageStartedAt
      ? `，${formatElapsed(turn.imageStartedAt, Date.now())}`
      : "";
    return `ComfyUI 連唔到，轉 本機 backup 生成中…（約 2–3 分鐘）${elapsed}`;
  }
  return "生成情景圖中…（ComfyUI，等超過 90 秒自動轉 本機 backup）";
}

/** 情景圖來源標籤文字；未有圖／舊圖未知來源就冇標籤。 */
function imageSourceLabel(turn: Turn): string | null {
  if (!turn.imageUrl) return null;
  if (turn.imageSource === "vm") return "本機 backup";
  if (turn.imageSource === "pc") return "ComfyUI";
  return null;
}

/**
 * 情景分析摘要：API model 分析該回合後先寫 prompt 生圖，
 * 呢度顯示關鍵瞬間／地點／人物／道具，展開仲睇到英文 prompt，
 * 方便對照張圖啱唔啱劇情。分析失敗用後備 prompt 會標示。
 */
function SceneAnalysisNote(props: { turn: Turn }) {
  const { turn } = props;
  if (turn.analysisFallback && turn.imageStatus !== "pending") {
    return (
      <p className="mt-2 text-sm text-[var(--dim)]">
        情景分析失敗，呢張圖用後備 prompt 生成；撳「重新分析生圖」可以再分析一次。
      </p>
    );
  }
  const analysis = turn.sceneAnalysis;
  if (!analysis) return null;
  return (
    <details className="mt-2 text-sm text-[var(--dim)]">
      <summary className="cursor-pointer font-medium">
        情景分析：{analysis.keyMoment}
      </summary>
      <div className="mt-1.5 space-y-1 leading-relaxed">
        <p>
          地點：{analysis.location} · {analysis.timeLighting} ·{" "}
          {analysis.camera}
        </p>
        <p>在場人物：{analysis.characters.join("、")}</p>
        {analysis.props.length > 0 && (
          <p>道具：{analysis.props.join("、")}</p>
        )}
        {turn.scenePrompt && (
          <p className="break-words text-[13px]">{turn.scenePrompt}</p>
        )}
      </div>
    </details>
  );
}

/**
 * 情景圖／⚡️ 動畫共用 figure：生成好動畫就換成 muted loop
 * video 自動播（iPhone 要 playsInline + muted），左下「⚡️
 * 動起來／睇返情景圖」掣同右下播放對白掣並排，唔遮圖中心。
 */
function SceneFigure(props: {
  turn: Turn;
  highlighted?: boolean;
  dimmed?: boolean;
  mediaClassName: string;
  placeholder?: string;
  topCaption?: string | null;
  showAnim: boolean;
  onAnim: () => void;
  playState: PlayState;
  onPlay: () => void;
}) {
  const { turn } = props;
  return (
    <figure
      className={`relative overflow-hidden rounded-[var(--radius)] bg-[var(--surface-2)] transition-shadow ${
        props.highlighted ? "shadow-[0_0_0_3px_var(--accent)]" : ""
      }`}
    >
      {props.showAnim && turn.animUrl ? (
        <AnimVideo
          turn={turn}
          className={`${props.mediaClassName} ${props.dimmed ? "opacity-60" : ""}`}
        />
      ) : turn.imageUrl ? (
        <img
          src={turn.imageUrl}
          alt={`第 ${turn.round} 回合情景插圖`}
          loading="lazy"
          className={`${props.mediaClassName} ${props.dimmed ? "opacity-60" : ""}`}
        />
      ) : (
        <div className="flex aspect-[896/1152] max-h-[62vh] w-full items-center justify-center px-6 text-center">
          <p className="pulse-soft text-[var(--dim)]">{props.placeholder}</p>
        </div>
      )}
      {props.topCaption && (
        <figcaption className="pulse-soft absolute left-3 top-3 max-w-[calc(100%-8rem)] rounded-2xl bg-black/60 px-3 py-1 text-xs leading-snug text-white">
          {props.topCaption}
        </figcaption>
      )}
      {imageSourceLabel(turn) && (
        <span
          aria-label={`情景圖來源：${imageSourceLabel(turn)}`}
          className="absolute right-3 top-3 rounded-full bg-black/60 px-2.5 py-1 text-[11px] font-medium text-white"
        >
          {imageSourceLabel(turn)}
        </span>
      )}
      {turn.status === "done" && turn.imageUrl && (
        <AnimButton turn={turn} showAnim={props.showAnim} onAnim={props.onAnim} />
      )}
      {turn.status === "done" && turn.dialogueLines.length > 0 && (
        <DialoguePlayButton
          turn={turn}
          state={props.playState}
          onPlay={props.onPlay}
        />
      )}
    </figure>
  );
}

/** ⚡️ 3 秒 loop video：muted + playsInline 先喺 iPhone 自動播到。 */
function AnimVideo(props: { turn: Turn; className: string }) {
  const ref = useRef<HTMLVideoElement>(null);
  const url = props.turn.animUrl;
  useEffect(() => {
    const video = ref.current;
    if (!video) return;
    video.muted = true;
    void video.play().catch(() => {
      // 自動播俾瀏覽器擋住就停喺 poster，用戶撳掣切換再播。
    });
  }, [url]);
  if (!url) return null;
  return (
    <video
      ref={ref}
      key={url}
      src={url}
      poster={props.turn.imageUrl ?? undefined}
      aria-label={`第 ${props.turn.round} 回合 ⚡️ 3 秒 loop 動畫`}
      autoPlay
      muted
      loop
      playsInline
      preload="auto"
      className={props.className}
    />
  );
}

/** 左下 ⚡️ 掣：動起來／生成中／睇返情景圖／播放動畫 cache／重試。 */
function AnimButton(props: {
  turn: Turn;
  showAnim: boolean;
  onAnim: () => void;
}) {
  const { turn } = props;
  const pending = turn.animStatus === "pending";
  const label = pending
    ? "⚡️ 生成動畫中…"
    : turn.animStatus === "done"
      ? props.showAnim
        ? "睇返情景圖"
        : "⚡️ 播放動畫"
      : turn.animStatus === "error"
        ? "⚡️ 重試動起來"
        : "⚡️ 動起來";
  return (
    <button
      type="button"
      disabled={pending}
      aria-label={
        pending
          ? `第 ${turn.round} 回合 ⚡️ 動畫生成緊`
          : turn.animStatus === "done"
            ? props.showAnim
              ? `睇返第 ${turn.round} 回合情景圖`
              : `播放第 ${turn.round} 回合 ⚡️ 動畫`
            : `用 ⚡️ 令第 ${turn.round} 回合情景動起來，生成 3 秒 loop 動畫`
      }
      className={`absolute bottom-3 left-3 rounded-full px-4 py-2 text-sm font-bold shadow ${
        props.showAnim
          ? "bg-black/65 text-white"
          : "bg-[var(--gold)] text-black"
      } ${pending ? "pulse-soft" : ""}`}
      onClick={props.onAnim}
    >
      {label}
    </button>
  );
}

function formatElapsed(startedAt: string | null, now: number): string {
  if (!startedAt) return "";
  const seconds = Math.max(
    0,
    Math.floor((now - new Date(startedAt).getTime()) / 1000),
  );
  if (seconds < 60) return `已等 ${seconds} 秒`;
  return `已等 ${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
}

/**
 * ⚡️ 狀態說明：生成中老實講約幾分鐘同已等時間（唔扮即時），
 * 失敗顯示錯誤加重試掣，生成好顯示尺寸同 motion prompt。
 */
function AnimStatusNote(props: { turn: Turn; onRetry: () => void }) {
  const { turn } = props;
  const [now, setNow] = useState(() => Date.now());
  const pending = turn.animStatus === "pending";
  useEffect(() => {
    if (!pending) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [pending]);
  if (pending) {
    return (
      <p className="pulse-soft mt-2 text-sm text-[var(--dim)]" role="status">
        ⚡️ 生成動畫中…（約幾分鐘）
        {turn.animStartedAt
          ? `，${formatElapsed(turn.animStartedAt, now)}`
          : ""}
        。可以照揀選項推進劇情，生成好會自動 loop 播。
      </p>
    );
  }
  if (turn.animStatus === "error") {
    return (
      <div className="mt-2 flex items-center justify-between gap-3">
        <p role="alert" className="text-sm text-[var(--accent)]">
          {turn.animError ?? "⚡️ 動畫生成失敗，劇情同情景圖保留住。"}
        </p>
        <button
          type="button"
          aria-label={`重試用 ⚡️ 令第 ${turn.round} 回合情景動起來`}
          className="shrink-0 rounded-full bg-[var(--gold)] px-4 py-1.5 text-sm font-bold text-black"
          onClick={props.onRetry}
        >
          重試動起來
        </button>
      </div>
    );
  }
  if (turn.animStatus === "done") {
    return (
      <details className="mt-2 text-sm text-[var(--dim)]">
        <summary className="cursor-pointer font-medium">
          ⚡️ 3 秒 loop 動畫
          {turn.animWidth && turn.animHeight
            ? `（${turn.animWidth}×${turn.animHeight}）`
            : ""}
        </summary>
        {turn.animPrompt && (
          <p className="mt-1.5 break-words text-[13px] leading-relaxed">
            {turn.animPrompt}
          </p>
        )}
      </details>
    );
  }
  return null;
}

/** 情景圖角落 Play 掣：播當回合兩句對白（設定聲線）；播緊變停止。 */
function DialoguePlayButton(props: {
  turn: Turn;
  state: PlayState;
  onPlay: () => void;
}) {
  const { turn, state } = props;
  const label =
    state === "playing"
      ? "■ 停止"
      : state === "synthesizing"
        ? "合成緊…"
        : state === "error"
          ? "▶ 再試播放對白"
          : "▶ 播放對白";
  return (
    <button
      type="button"
      aria-label={
        state === "playing"
          ? `停止播放第 ${turn.round} 回合對白`
          : `播放第 ${turn.round} 回合對白`
      }
      className={`absolute bottom-3 right-3 rounded-full px-4 py-2 text-sm font-bold shadow ${
        state === "playing"
          ? "bg-[var(--accent)] text-[var(--on-accent)]"
          : "bg-black/65 text-white"
      } ${state === "synthesizing" ? "pulse-soft" : ""}`}
      onClick={props.onPlay}
    >
      {label}
    </button>
  );
}

/** 情景圖下面顯示嗰兩句對白，撳 Play 就係讀呢兩句。 */
function DialogueCaption(props: { turn: Turn }) {
  return (
    <p className="story-serif mt-2.5 text-[15px] leading-relaxed text-[var(--dim)]">
      {props.turn.dialogueLines.map((line, i) => (
        <span key={i} className="block">
          「{line}」
        </span>
      ))}
    </p>
  );
}

function HistoryTurn(props: {
  turn: Turn;
  highlighted: boolean;
  onRetryImage: (id: number, reanalyze?: boolean) => void;
  playState: PlayState;
  onPlay: () => void;
  showAnim: boolean;
  onAnim: () => void;
}) {
  const { turn } = props;
  return (
    <article
      id={`turn-${turn.id}`}
      className={`scroll-mt-20 rounded-[var(--radius)] transition-shadow ${
        props.highlighted ? "shadow-[0_0_0_3px_var(--accent)]" : ""
      }`}
    >
      <p className="text-xs font-medium text-[var(--gold)]">
        第 {turn.round} 回合
      </p>
      {turn.playerAction && (
        <p className="mt-1 text-sm text-[var(--dim)]">
          你嘅行動：{turn.playerAction}
        </p>
      )}
      {turn.imageUrl && (
        <div className="mt-3">
          <SceneFigure
            turn={turn}
            mediaClassName="aspect-[896/1152] max-h-[50vh] w-full object-cover"
            showAnim={props.showAnim}
            onAnim={props.onAnim}
            playState={props.playState}
            onPlay={props.onPlay}
          />
          <AnimStatusNote turn={turn} onRetry={props.onAnim} />
        </div>
      )}
      {!turn.imageUrl &&
        turn.status === "done" &&
        turn.dialogueLines.length > 0 && (
          <div className="relative mt-3 h-12">
            <DialoguePlayButton
              turn={turn}
              state={props.playState}
              onPlay={props.onPlay}
            />
          </div>
        )}
      {turn.status === "done" && turn.dialogueLines.length > 0 && (
        <DialogueCaption turn={turn} />
      )}
      {turn.audioStatus === "error" && turn.audioError && (
        <p role="alert" className="mt-2 text-sm text-[var(--accent)]">
          {turn.audioError}
        </p>
      )}
      <SceneAnalysisNote turn={turn} />
      {turn.status === "done" && turn.imageStatus === "done" && (
        <div className="mt-2 flex justify-end">
          <button
            type="button"
            aria-label={`重新分析第 ${turn.round} 回合情景再生成情景圖`}
            className="rounded-full border border-[var(--border)] bg-[var(--surface)] px-3.5 py-1.5 text-sm font-medium"
            onClick={() => props.onRetryImage(turn.id, true)}
          >
            重新分析生圖
          </button>
        </div>
      )}
      {turn.imageStatus === "pending" && (
        <p className="pulse-soft mt-3 text-sm text-[var(--dim)]">
          {imageStageLabel(turn)}
        </p>
      )}
      {turn.imageStatus === "error" && (
        <div className="mt-3 flex items-center justify-between gap-3">
          <p className="text-sm text-[var(--dim)]">
            {turn.imageError ?? "情景圖生成失敗。"}
          </p>
          <div className="flex shrink-0 gap-2">
            <button
              type="button"
              className="rounded-full border border-[var(--border)] bg-[var(--surface)] px-3.5 py-1.5 text-sm font-medium"
              onClick={() => props.onRetryImage(turn.id, true)}
            >
              重新分析
            </button>
            <button
              type="button"
              className="rounded-full border border-[var(--border)] bg-[var(--surface)] px-4 py-1.5 text-sm font-medium"
              onClick={() => props.onRetryImage(turn.id)}
            >
              重試生圖
            </button>
          </div>
        </div>
      )}
      {turn.title && (
        <h3 className="story-serif mt-3 text-lg font-bold">{turn.title}</h3>
      )}
      <div className="story-serif mt-2 space-y-2.5 leading-[1.8] text-[var(--text)]/90">
        {(turn.story ?? "").split(/\n+/).map((para, i) => (
          <p key={i}>{para}</p>
        ))}
      </div>
    </article>
  );
}
