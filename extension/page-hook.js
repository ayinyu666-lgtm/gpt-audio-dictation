/*
 * GPT Audio Dictation —— 页面侧核心逻辑（MAIN world，document_start 注入）
 *
 * 做四件事：
 *  1. 挂钩 navigator.mediaDevices.getUserMedia。ChatGPT 的「听写」正是用这个取麦克风，
 *     我们在它拿到的那一路 MediaStream 上挂 AnalyserNode，于是能读到它"正在录的那一路"音频电平。
 *     选择共享音频时只向听写传递所选音轨，不打开麦克风。
 *  2. 读页面状态、点按钮（听写 / 转录并发送 / 发送）。
 *  3. 跑自动循环：开录 → 判断该收口 → 发送 → 立刻开下一段。
 *  4. 通过 window.postMessage 和扩展的界面侧通信。
 *
 * 采样窗口自适应：前台 100ms 采一次，用 4096 点窗（约 85ms）；
 * 标签页被浏览器降频到 1s 时自动换成 32768 点窗（约 683ms），保证不把"没看到的音频"误判成静音。
 */
(() => {
  if (window.__gadMain && window.__gadMain.version >= 1) return;
  const gemini = location.hostname === 'gemini.google.com' ? window.__gadGeminiAdapter : null;
  if (location.hostname === 'gemini.google.com' && !gemini) return;

  const DEFAULTS = {
    preset: 'normal',
    maxSegmentSec: 300,
    minSpeechSec: 4,
    minSegmentSec: 6,
    pauseFloorMs: 0,
    pauseCeilMs: 0,
    silenceThreshold: 0,
    floorFactor: 2.5,
    loudCap: 0.45,
    smooth: 0.08,
    settleAfterSendMs: 400,
    // 默认停着：扩展自己会起来，但录音要人点。面板比页面脚本晚加载几秒，
    // 那几秒里必须用"停"这个默认值，否则用户还没说话工具就开始录了。
    autoStart: false,
    // 只有用户在面板上亲手拨过开关，才记为 true。旧版默认是开，
    // 老用户存档里的 autoStart:true 不算数，见 panel.js 的加载逻辑。
    autoStartPreferenceSet: false,
    autoJumpNewSession: true,
    autoInjectPrompt: true,
    newSessionPrompt: '回忆关于会议记录/翻译相关的任务要求，根据要求开始任务。',
    // 落盘子文件夹；空串 = 直接放课程目录（writer 侧按这个语义处理）
    saveSubDir: '原始录音',
    autoOpenTab: false,
    finishOnStop: true,
    saveEnabled: true,
    savePreferenceSet: false
  };

  // 上下文上限相关的节奏参数（毫秒）
  const LIMIT_CONFIRM_GAP_MS = 3000;      // 两次疑似命中之间至少隔这么久才算"连续"
  const LIMIT_SUSPECT_TTL_MS = 15000;     // 单次疑似过这么久没二次命中就忘掉
  const JUMP_COOLDOWN_MS = 45000;         // 自动跳转后，暂不再判断上下文上限
  const INJECT_COOLDOWN_MS = 60000;       // 两次注入至少隔这么久
  const INJECT_SETTLE_MS = 600;           // 判定进入新会话后等页面稳定再注入（原来 2.5 秒太慢，注入还没发出去就先开录了）
  const INJECT_POST_WAIT_MS = 1200;       // 注入发出去之后再压一小会儿，等 GPT 真正开始回答
  const INJECT_COMPOSER_WAIT_MS = 8000;   // 等输入框就绪的上限
  const INJECT_SEND_WAIT_MS = 6000;       // 等「发送」按钮出现并点中的上限

  /*
   * 点了「发送」之后，输入框多久才清空。
   * 实测（2026-10-21 新版 UI）：+1.75s 按钮就恢复可点了，但输入框要到 +3.5s 才清。
   * 以前只等 700ms，必然看到文字还在，把已发出的段误判成"没发出去"→ 不落盘。
   * 给到 8 秒是为了覆盖慢网络，正常 3.5 秒就命中退出。
   */
  const SEND_CLEAR_WAIT_MS = 8000;
  // 新会话发出第一句话或提示词后，服务器分配 /c/<id> 或 /g/.../c/<id> 在慢网速下可能超过 8 秒
  const FIRST_SUBMISSION_ROUTE_WAIT_MS = 30000;
  const TAB_SESSION_ID = 't-' + Math.random().toString(36).slice(2) + '-' + Date.now().toString(36);

  /*
   * 上下文已满的判据：中英双语都要覆盖，用户界面可能切换语言。
   *
   * 这里只放"这个会话装不下了"的说法。**绝不能**出现「新聊天 / New chat」——
   * 侧边栏左上角那个常驻按钮的文本就是它，body.innerText 里永远存在，
   * 放进这条正则会导致每轮都命中、开课几秒就把整节课跳走。
   */
  const CONTEXT_LIMIT_RE = new RegExp(
    '达到上限|已达上限|上限已满|上下文已满|上下文已达|上下文超|上下文长度|' +
    '对话太[长多]|对话过长|此对话已达|此对话已?超|已达.{0,4}上限|已达到.{0,6}限制|' +
    '请开启?新对话|请开始新对话|需要新对话|换[一]?个新对话|' +
    'reached the (?:limit|maximum)|hit the (?:limit|context)|context (?:length|limit|window)|' +
    'maximum context|too long to continue|conversation (?:is )?too long|' +
    'start a new (?:chat|conversation) to continue|' +
    'message limit|length limit|out of context',
    'i'
  );

  /*
   * 「新聊天」这类说法只在横幅节点里才算数，用来兜住没写"上限"两个字的横幅。
   * 正文扫描绝不使用这条正则。
   */
  const NEW_CHAT_HINT_RE = new RegExp(
    '开启?新对话|开始新对话|新的对话|新建聊天|新聊天|new chat|new conversation', 'i'
  );

  const PRESETS = {
    normal: {},
    // 快速测试：把偏置推满、停顿门槛直接钉短，几十秒就能看完一轮循环
    test: { bias: 3, maxSegmentSec: 45, minSpeechSec: 2, minSegmentSec: 4, settleAfterSendMs: 300, pauseCeilMs: 1400, pauseFloorMs: 400 }
  };

  const STATE_LABEL = {
    off: '已停止',
    waiting: '等待页面',
    idle: '待命',
    recording: '录音中',
    finalizing: '转录中',
    error: '异常'
  };

  const lerp = (a, b, t) => a + (b - a) * t;
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const now = () => Date.now();

  const S = {
    version: 1,
    settings: { ...DEFAULTS },
    running: false,
    state: 'off',
    stateSince: now(),
    logs: [],
    segments: [],
    sentCount: 0,
    segmentIndex: 0,
    lastReason: '',
    error: '',
    micError: '',
    level: { rms: 0, peak: 0, t: 0 },
    floor: 0.006,
    loud: 0.05,
    threshold: 0.012,
    hist: [],
    // 自动调整：工具自己学到的激进程度基准，以及量到的停顿分布
    autoBase: null,          // null = 还没学到，先用默认 4
    pauses: [],              // 每次真实停顿的时长（毫秒），滚动保留
    recentSegs: [],          // 最近几段的说话时长与是否被硬上限逼发
    autoBaseLog: [],
    windowMs: 85,
    sampleDt: 100,
    segment: null,
    pending: null,
    pendingComposerText: '',
    saveQueue: [],
    lastQueuedUserOrdinalByRoute: Object.create(null),
    // 新会话跟随 / 上下文上限 / 提示词注入
    limitSuspectAt: 0,      // 第一次疑似"上下文已满"的时刻
    limitSuspectCount: 0,   // 连续疑似次数
    jumpedAt: 0,            // 上一次自动跳到新会话的时刻
    injectAt: 0,            // 上一次注入提示词的时刻
    injectedText: '',       // 上一次注入的文本，用来把这条消息从落盘认领里排除
    lastConversationId: '', // 上一次看到的会话 id，用来判断"是不是换了会话"
    limitHitLoggedFor: '',  // 已经打过日志的命中片段，避免每轮刷屏
    limitWarnedAt: 0,       // 自动跳转关闭时，手动提醒的节流时刻
  };
  window.__gadMain = S;
  let recordingPath = location.pathname;
  let recordingHref = location.href;
  let saveRouteVisit = 0;
  let routeMic = { pending: 0 };
  let activeRun = null;
  let queuedPrompt = null;
  let activePrompt = null;
  let rootSubmissionAt = 0;
  let ownedProvisionalPath = '';
  let openChatIntent = null;
  let expectedNewChat = false;
  let pageStartupAllowed = true;
  const sharedAudio = window.__gadCreateAudioSource?.({
    onChange: postStatus,
    onLost: reason => api.stop(reason)
  });
  if (sharedAudio) {
    window.addEventListener('gad:choose-audio', () => {
      if (!S.running && navigator.userActivation?.isActive) void sharedAudio.choose();
    });
    window.addEventListener('gad:refresh-mics', () => {
      if (!S.running && navigator.userActivation?.isActive) void sharedAudio.refreshMics(true);
    });
    for (const type of ['gad:app-selecting', 'gad:app-ready', 'gad:app-error']) {
      window.addEventListener(type, event => {
        if (!S.running || type === 'gad:app-error') sharedAudio.appEvent(event);
      });
    }
    void sharedAudio.refreshMics();
    window.addEventListener('pagehide', () => {
      if (S.running && sharedAudio.status().shared) api.stop();
      else sharedAudio.release();
    });
  }

  // 页面刷新/关闭不会重建扩展面板的 outbox；把尚未交给面板的轻量任务留在本机
  // localStorage 里。只保存任务元数据，不保存回答正文；回答由页面恢复后重新读取。
  const SAVE_QUEUE_STORAGE_KEY = 'gad.pageSaveQueue.v1';
  const SAVE_QUEUE_ITEM_PREFIX = 'gad.pageSaveJob.v1:';
  const SAVE_ANSWER_TIMEOUT_MS = 10 * 60 * 1000;
  // 匹配不到对应轮次时的容忍时间：长会话被虚拟化后旧轮次会离开 DOM，这种段落等下去也没用
  const SAVE_TURN_MISS_TIMEOUT_MS = 2 * 60 * 1000;
  const SAVE_ROUTE_MIGRATION_MAX_AGE_MS = 10 * 60 * 1000;
  let lastPersistedPageQueueIds = new Set();
  const queueRouteKey = (value) => {
    try {
      const u = new URL(String(value || location.href), location.href);
      u.hash = '';
      if (!gemini && conversationIdFromHref(u.href)) u.search = '';
      return u.href;
    } catch {
      return String(value || location.href);
    }
  };
  function routeScopePrefix(pathname) {
    const m = /^(\/g\/[^/?#]+)/.exec(String(pathname || ''));
    return m ? m[1] : '';
  }

  function isProvisionalConversationPath(pathname) {
    return /^(?:\/g\/[^/?#]+)?\/c\/local-[^/?#]+$/i.test(String(pathname || ''));
  }

  /**
   * 取 URL 里的会话 id（/c/<id> 或 /g/<slug>/c/<id>）。取不到返回空串。
   * 换会话的判断必须靠它：只看 href 全串的话，同一会话里改了个 query 也会被当成换会话。
   */
  function conversationIdFromHref(href) {
    if (gemini) return gemini.conversationIdFromHref(href);
    try {
      const u = new URL(String(href || ''), location.href);
      const m = /^(?:\/g\/[^/?#]+)?\/c\/([^/?#]+)/.exec(u.pathname);
      return m ? m[1] : '';
    } catch {
      return '';
    }
  }

  function isNewChatUrl(href) {
    if (gemini) return gemini.isRootUrl(href);
    try {
      const p = new URL(href, location.href).pathname;
      return p === '/' || /^\/g\/[^/?#]+(?:\/project)?\/?$/.test(p);
    } catch { return false; }
  }

  function rootToConversationRoute(fromRoute, toRoute) {
    try {
      const from = new URL(fromRoute);
      const to = new URL(toRoute);
      return from.origin === to.origin &&
        isNewChatUrl(from.href) &&
        !!conversationIdFromHref(to.href) &&
        routeScopePrefix(from.pathname) === routeScopePrefix(to.pathname);
    } catch {
      return false;
    }
  }
  function migrateRootQueueJobs(fromHref, toHref, fromOwnedProvisional = false) {
    const fromRoute = queueRouteKey(fromHref);
    const toRoute = queueRouteKey(toHref);
    if (!fromOwnedProvisional && !rootToConversationRoute(fromRoute, toRoute)) return false;
    let changed = 0;
    for (const job of S.saveQueue) {
      if (job.blocked || job.tabSessionId !== TAB_SESSION_ID || job.routeVisit !== saveRouteVisit - 1) continue;
      if ((job.routeKey || queueRouteKey(job.url)) !== fromRoute) continue;
      if (now() - (Number(job.queuedAt) || 0) > SAVE_ROUTE_MIGRATION_MAX_AGE_MS) continue;
      job.routeKey = toRoute;
      job.url = location.href;
      job.routeVisit = saveRouteVisit;
      changed += 1;
    }
    if (changed) persistSaveQueue();
    return changed > 0;
  }
  function persistSaveQueue() {
    try {
      const snapshot = S.saveQueue.map((job) => ({
        saveId: job.saveId,
        index: job.index,
        at: job.at,
        url: job.url,
        routeKey: job.routeKey || queueRouteKey(job.url),
        tabSessionId: job.tabSessionId || '',
        queuedAt: job.queuedAt,
        sessionStart: job.sessionStart,
        durationSec: job.durationSec,
        speechSec: job.speechSec,
        course: job.course || '',
        subDir: job.subDir,
        userOrdinal: Number(job.userOrdinal) || 0,
        previousUserId: job.previousUserId || '',
        excludedUserIds: job.excludedUserIds || [],
        userMessageId: job.userMessageId || '',
        userFingerprint: job.userFingerprint || '',
        userLooseFingerprint: job.userLooseFingerprint || '',
        userFingerprintSource: job.userFingerprintSource || '',
        blocked: job.blocked === true,
        lastError: job.lastError || ''
      }));
      const currentIds = new Set(snapshot.map((job) => job.saveId));
      for (const job of snapshot) {
        localStorage.setItem(SAVE_QUEUE_ITEM_PREFIX + job.saveId, JSON.stringify(job));
      }
      for (const oldId of lastPersistedPageQueueIds) {
        if (!currentIds.has(oldId)) {
          localStorage.removeItem(SAVE_QUEUE_ITEM_PREFIX + oldId);
        }
      }
      lastPersistedPageQueueIds = currentIds;
      localStorage.removeItem(SAVE_QUEUE_STORAGE_KEY);
    } catch (e) {
      log('warn', '页面待保存队列无法写入本地存储：' + String(e.message || e));
    }
    postSaveQueueState();
  }
  let lastSaveQueueState = '';
  function postSaveQueueState(force = false) {
    const state = {
      waitingIds: S.saveQueue.filter((job) => !job.blocked).map((job) => job.saveId),
      blockedIds: S.saveQueue.filter((job) => job.blocked).map((job) => job.saveId)
    };
    const signature = JSON.stringify(state);
    if (!force && signature === lastSaveQueueState) return;
    lastSaveQueueState = signature;
    post('saveQueueState', state);
  }
  function restoreSaveQueue() {
    try {
      const raw = localStorage.getItem(SAVE_QUEUE_STORAGE_KEY);
      let list = [];
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) list.push(...parsed);
      }
      for (const key of Object.keys(localStorage)) {
        if (!key.startsWith(SAVE_QUEUE_ITEM_PREFIX)) continue;
        try {
          const item = JSON.parse(localStorage.getItem(key) || 'null');
          if (item && typeof item === 'object') list.push(item);
        } catch { /* 单条损坏不影响其他保存任务 */ }
      }
      if (!list.length) return;
      const seen = new Set();
      S.saveQueue = list
        .filter((job) => job && typeof job === 'object' && typeof job.saveId === 'string' && job.saveId)
        .filter((job) => {
          if (seen.has(job.saveId)) return false;
          seen.add(job.saveId);
          return true;
        })
        .map((job) => ({
          ...job,
          routeKey: queueRouteKey(job.routeKey || job.url),
          tabSessionId: String(job.tabSessionId || ''),
          queuedAt: Number(job.queuedAt) || now(),
          submittedAt: Number(job.submittedAt) || 0,
          course: String(job.course || ''),
          userOrdinal: Number(job.userOrdinal) || 0,
          previousUserId: String(job.previousUserId || ''),
          excludedUserIds: Array.isArray(job.excludedUserIds) ? job.excludedUserIds : [],
          userMessageId: String(job.userMessageId || ''),
          userFingerprint: String(job.userFingerprint || ''),
          userFingerprintSource: String(job.userFingerprintSource || ''),
          blocked: job.blocked === true,
          lastError: String(job.lastError || ''),
          lastSeen: '',
          stable: 0,
          busy: false
        }));
      if (S.saveQueue.length) {
        for (const job of S.saveQueue) {
          const route = job.routeKey || queueRouteKey(job.url);
          S.lastQueuedUserOrdinalByRoute[route] = Math.max(
            Number(S.lastQueuedUserOrdinalByRoute[route]) || 0,
            Number(job.userOrdinal) || 0
          );
        }
        log('info', '已从页面刷新前的会话队列恢复 ' + S.saveQueue.length + ' 个待保存段落');
      }
      lastPersistedPageQueueIds = new Set(S.saveQueue.map((job) => job.saveId));
      persistSaveQueue();
      postSaveQueueState();
    } catch (e) {
      log('warn', '页面待保存队列读取失败：' + String(e.message || e));
    }
  }
  restoreSaveQueue();

  /* ------------------------------ 通信 ------------------------------ */

  function post(type, payload) {
    try {
      window.postMessage({ __gad: true, dir: 'ui', type, payload }, location.origin);
    } catch { /* 忽略 */ }
  }

  function log(level, message) {
    const rec = { t: new Date().toTimeString().slice(0, 8), level, message: String(message) };
    S.logs.push(rec);
    if (S.logs.length > 300) S.logs.shift();
    post('log', rec);
  }

  S.setSettings = function setSettings(patch) {
    if (!patch) return;
    const preset = PRESETS[patch.preset || S.settings.preset] || {};
    S.settings = { ...S.settings, ...preset, ...patch };
    // Old panel versions sent saveEnabled=false without an explicit preference.
    // Migrate that state once so a reload does not silently discard transcripts.
    if (patch.savePreferenceSet !== true && patch.saveEnabled === false) {
      S.settings.saveEnabled = true;
    }
    if (patch.preset) S.settings.preset = patch.preset;
    // 偏置：你滑的那一格，叠在工具自己学到的基准上
    if (patch.bias !== undefined) S.settings.bias = clamp(Number(patch.bias) || 0, -3, 3);
    // 分类切换：把该分类已学到的基准和停顿样本接过来
    if (patch.courseBase !== undefined) {
      S.autoBase = (patch.courseBase === null || patch.courseBase === '' || patch.courseBase === undefined)
        ? null : clamp(Number(patch.courseBase), 1, 10);
    }
    if (Array.isArray(patch.coursePauses)) {
      S.pauses = patch.coursePauses.filter((v) => Number.isFinite(v) && v > 0).slice(-200);
    }
    if (patch.courseBaseLog !== undefined && Array.isArray(patch.courseBaseLog)) {
      S.autoBaseLog = patch.courseBaseLog.slice(-20);
    }
    post('settings', S.settings);
  };

  window.addEventListener('message', (ev) => {
    const d = ev.data;
    if (!d || d.__gad !== true || d.dir !== 'main') return;
    switch (d.type) {
      case 'config':
        S.setSettings(d.payload);
        // 如果用户把"自动开始"关了，而这一轮是我们自动开的，就停下来
        if (S.autoStarted && S.running && !S.settings.autoStart) {
          api.stop();
          log('info', '自动开始已关闭，本轮停止');
        }
        api.pushStatus();
        break;
      case 'start':
        api.start(d.payload && d.payload.reason);
        break;
      case 'stop':
        api.stop(d.payload && d.payload.reason);
        break;
      case 'setAudioMode':
      case 'setMicDevice':
        if (!S.running && sharedAudio) {
          pageStartupAllowed = false;
          S.micError = '';
          if (d.type === 'setAudioMode') sharedAudio.setMode(d.payload?.mode);
          else sharedAudio.setMicDevice(d.payload?.deviceId);
        }
        break;
      case 'releaseSharedAudio':
        if (!S.running) sharedAudio?.release();
        break;
      case 'ping':
        postSaveQueueState(true);
        api.pushStatus();
        break;
      case 'calibrate': {
        const lvl = readLevel();
        if (!lvl) { log('warn', '还没挂上麦克风，先点一次「开始」再校准'); break; }
        S.floor = Math.max(0.0005, lvl.rms);
        S.threshold = Math.max(0.008, S.floor * 3.5);
        log('ok', '已按当前环境校准：本底 ' + S.floor.toFixed(4) + '，判定阈值 ' + S.threshold.toFixed(4) +
          (S.settings.silenceThreshold > 0 ? '（注意：手动阈值会覆盖自动值）' : ''));
        api.pushStatus();
        break;
      }
      case 'saveResult': {
        const result = d.payload || {};
        const idx = S.saveQueue.findIndex((job) => job.saveId === result.saveId);
        if (idx < 0) break;
        if (result.ok) {
          const job = S.saveQueue[idx];
          S.saveQueue.splice(idx, 1);
          persistSaveQueue();
          log('ok', '第 ' + job.index + ' 段已确认落盘' + (result.duplicate ? '（重复请求已去重）' : ''));
        } else if (result.retryable === false) {
          const job = S.saveQueue[idx];
          job.blocked = true;
          job.submittedAt = 0;
          job.busy = false;
          job.lastError = String(result.error || '未知原因');
          persistSaveQueue();
          log('error', '第 ' + job.index + ' 段落盘失败且已保留，等待手动重试：' + job.lastError);
        } else {
          S.saveQueue[idx].submittedAt = 0;
          S.saveQueue[idx].busy = false;
          S.saveQueue[idx].lastError = String(result.error || '未知原因');
          persistSaveQueue();
          log('warn', '第 ' + S.saveQueue[idx].index + ' 段落盘待重试：' + String(result.error || '未知原因'));
        }
        break;
      }
      case 'clearBlockedSaves': {
        // 长会话被虚拟化后，旧轮次离开 DOM，这些段落再也匹配不上了。
        // 允许一键清掉这些永远不可能成功的记录，避免面板上挂着一长串失败。
        const before = S.saveQueue.length;
        S.saveQueue = S.saveQueue.filter((job) => !job.blocked);
        persistSaveQueue();
        postSaveQueueState(true);
        log('info', '已清空 ' + (before - S.saveQueue.length) + ' 条失败记录');
        break;
      }
      case 'retryPageSaves': {
        let changed = 0;
        let missingCourse = 0;
        for (const job of S.saveQueue) {
          if (!job.blocked) continue;
          if (!job.course) {
            job.lastError = '这段没有分类名，不能用当前分类猜测；请先在面板明确选择分类';
            missingCourse += 1;
            continue;
          }
          // 上一次若因输入框指纹不准而失败，重试时回到稳定的页面轮次匹配。
          if (job.userFingerprintSource === 'composer') {
            job.userFingerprint = '';
            job.userLooseFingerprint = '';
            job.userFingerprintSource = '';
          }
          job.blocked = false;
          job.submittedAt = 0;
          job.busy = false;
          job.stable = 0;
          job.lastError = '';
          changed += 1;
        }
        if (changed) {
          persistSaveQueue();
          log('info', '已重新检查 ' + changed + ' 个失败的页面保存任务');
        }
        if (missingCourse) {
          persistSaveQueue();
          log('error', missingCourse + ' 个页面保存任务缺少分类，未使用当前分类猜测目录');
        }
        break;
      }
      case 'autoJump':
        // 面板勾选框变化时只送这一个开关，不整体覆盖设置
        S.settings.autoJumpNewSession = !!(d.payload && d.payload.enabled);
        post('settings', S.settings);
        break;
      case 'autoInject':
        S.settings.autoInjectPrompt = !!(d.payload && d.payload.enabled);
        post('settings', S.settings);
        break;
      case 'injectPromptNow':
        // 面板上的"立即注入"按钮：不管开关状态，执行一次
        injectPrompt();
        api.pushStatus();
        break;
      case 'assignBlockedCourse': {
        const course = String(d.payload && d.payload.course || '').trim();
        if (!course) break;
        let changed = 0;
        for (const job of S.saveQueue) {
          if (!job.blocked) continue;
          if (!job.course) job.course = course;
          if (job.userFingerprintSource === 'composer') {
            job.userFingerprint = '';
            job.userLooseFingerprint = '';
            job.userFingerprintSource = '';
          }
          job.blocked = false;
          job.submittedAt = 0;
          job.busy = false;
          job.stable = 0;
          job.lastError = '';
          changed += 1;
        }
        if (changed) {
          persistSaveQueue();
          log('info', '已为用户明确选择的分类重新检查 ' + changed + ' 个页面保存任务');
        }
        break;
      }
      default:
        break;
    }
  });

  /* ------------------------- 1. 麦克风电平 ------------------------- */

  function micRequestError(error) {
    switch (error?.name) {
      case 'NotAllowedError': return '无法访问麦克风，请检查浏览器给当前站点的麦克风权限。';
      case 'NotFoundError': return '没有找到可用的麦克风。';
      case 'NotReadableError': return '浏览器无法读取麦克风，请检查设备连接及占用情况。';
      default: return '无法启动麦克风（' + (error?.name || '未知错误') + '）。';
    }
  }

  function installMicHook() {
    if (S.micWrapped) return true;
    const md = navigator.mediaDevices;
    if (!md || typeof md.getUserMedia !== 'function') return false;
    const original = md.getUserMedia.bind(md);
    md.getUserMedia = async function (constraints) {
      if (!constraints?.audio) return original(constraints);
      syncRecordingRoute();
      const mic = routeMic;
      const run = activeRun;
      const source = sharedAudio?.status();
      const useShared = run && source && source.mode !== 'mic';
      let stream;
      mic.pending += 1;
      try {
        if (useShared) {
          if (constraints.video) throw new DOMException('Audio only', 'NotSupportedError');
          stream = sharedAudio.createInput();
        } else {
          const device = run && source?.deviceId;
          stream = await original(device ? {
            ...constraints, audio: { ...constraints.audio, deviceId: { exact: device } }
          } : constraints);
          if (run && run !== activeRun && sharedAudio) {
            stream.getTracks?.().forEach(track => track.stop());
            throw new DOMException('Recording stopped', 'AbortError');
          }
          if (run) sharedAudio?.watchMic(stream);
        }
      } catch (error) {
        syncRecordingRoute();
        if (mic === routeMic && run && run === activeRun) {
          const message = useShared ? '共享音频无法读取，请重新选择音源。' : micRequestError(error);
          if (S.micError !== message) log('warn', message);
          S.micError = message;
          S.nextStartAt = now() + 2000;
          if (useShared || source?.deviceId) {
            sharedAudio.release(message);
            api.stop(message);
          }
        }
        throw error;
      } finally {
        mic.pending -= 1;
      }
      syncRecordingRoute();
      if (mic !== routeMic) return stream;
      S.micError = '';
      try {
        // 每段听写都有新流，同步接好分析器，别让 Web Audio 的恢复阻塞页面取得录音流。
        const AC = window.AudioContext || window.webkitAudioContext;
        const ac = S.audioContext || new AC();
        const src = ac.createMediaStreamSource(stream);
        const an = ac.createAnalyser();
        an.fftSize = 4096;
        an.smoothingTimeConstant = 0;
        src.connect(an);
        const oldAnalyser = S.analyser;
        const oldSource = S.sourceNode;
        S.analyser = an;
        S.sourceNode = src;
        S.buffer = new Float32Array(an.fftSize);
        S.audioContext = ac;
        S.micReadyAt = now();
        S.zeroRunSince = 0;
        try { if (oldSource) oldSource.disconnect(); } catch { /* 忽略 */ }
        try { if (oldAnalyser) oldAnalyser.disconnect(); } catch { /* 忽略 */ }
        log('info', '已挂上' + (useShared ? '共享音频' : '麦克风') + '通道（第 ' + (S.streams = (S.streams || 0) + 1) + ' 条流）');
        post('mic', { ready: true, sampleRate: ac.sampleRate });
        void ac.resume().catch(() => {});
      } catch (e) {
        S.error = '挂接分析器失败: ' + e;
        log('error', S.error);
      }
      return stream;
    };
    S.micWrapped = true;
    return true;
  }
  installMicHook();

  /** 采样窗口跟随实际采样间隔走，避免被降频时把没看到的音频当成静音。 */
  function tuneWindow(dtMs, sampleRate) {
    const rate = sampleRate || 48000;
    // 向上取整到 2 的幂：窗口必须覆盖整个采样间隔，否则会漏掉音频、把说话当成静音
    const wanted = clamp(Math.round((dtMs / 1000) * rate), 2048, 32768);
    const pow = Math.pow(2, Math.ceil(Math.log2(wanted)));
    if (!S.analyser) return;
    if (S.analyser.fftSize !== pow) {
      S.analyser.fftSize = pow;
      S.buffer = new Float32Array(pow);
    }
    S.windowMs = (pow / rate) * 1000;
  }

  function readLevel() {
    const an = S.analyser;
    if (!an) return null;
    an.getFloatTimeDomainData(S.buffer);
    const b = S.buffer;
    let sum = 0;
    let peak = 0;
    for (let i = 0; i < b.length; i++) {
      const v = b[i];
      sum += v * v;
      const a = v < 0 ? -v : v;
      if (a > peak) peak = a;
    }
    return { rms: Math.sqrt(sum / b.length), peak, t: now(), samples: b.length, rate: S.audioContext ? S.audioContext.sampleRate : 48000 };
  }

  S.read = readLevel;

  /*
   * 自适应本底与阈值。
   *
   * 教室里底噪是变的：有时安静，有时投影仪/空调/远处说话的底噪明显更大。
   * 固定阈值不行；只取"最低值"也不行——一直有人讲话时它会一路爬到说话声上，
   * 于是说话声够不到阈值、说话时长永远是 0、门槛永远不会下降，**彻底不发送**（死锁）。
   *
   * 所以同时估两边：
   *   本底 floor = 最近 60 秒的 5% 分位  → 贴着"当前环境最安静时"的水平，随底噪涨落
   *   大声 loud  = 最近 60 秒的 90% 分位 → 近似"说话时有多大"
   * 阈值 = min(floor × 本底倍数, loud × 大声上限)，再夹在 [0.006, 0.06]：
   *   - 底噪变大 → floor 上升 → 阈值跟着上升，不会把底噪当说话
   *   - 底噪变小 → floor 下降 → 阈值跟着下降
   *   - 但永远不超过"最近大声"的那个比例，**保证说得再轻也一定能被判定为说话**，死锁不可能发生
   *
   * 三个系数（本底倍数 / 大声上限 / 平滑）都在面板上可调。
   */
  function updateFloor(rms) {
    const ff = clamp(Number(S.settings.floorFactor) || 2.5, 1, 10);
    const lc = clamp(Number(S.settings.loudCap) || 0.45, 0.1, 1);
    const sm = clamp(Number(S.settings.smooth) || 0.08, 0.02, 0.5);
    const manual = Number(S.settings.silenceThreshold) || 0;
    if (manual > 0) {
      S.floor = manual / ff;
      S.loud = manual * 2.2;
      S.threshold = manual;
      return;
    }

    S.hist.push(rms);
    if (S.hist.length > 600) S.hist.shift();      // 约 60 秒

    if (S.hist.length >= 20) {
      const sorted = S.hist.slice().sort((a, b) => a - b);
      S.floor = clamp(sorted[Math.floor(sorted.length * 0.05)], 0.0003, 0.05);
      S.loud = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.9))];
    }

    let target = clamp(S.floor * ff, 0.007, 0.06);
    if (S.loud > 0.015) target = Math.min(target, S.loud * lc);
    target = clamp(target, 0.006, 0.06);
    // 平滑：底噪缓慢漂移时不跟得太急，突然变吵/变静时也能在几秒内跟上
    S.threshold = S.threshold * (1 - sm) + target * sm;
  }

  /* ------------------------- 2. 页面状态与点击 ------------------------- */

  /*
   * 工具只看"按钮状态"和"输入框是否为空"，不读会话内容、不读 ChatGPT 的回答。
   * 需要知道的只有四件事：现在在录音吗、在转录吗、麦克风按钮可用吗、输入框里还有没有文字。
   */
  const BUTTON_LABELS = {
    dictate: ['听写', '开始听写', 'Dictate', 'Start dictation', 'Diktieren'],
    /*
     * 旧版一键收口：点它=停止录音并直接把转写文字发出去。
     * 2026-10-21 起 ChatGPT 改了版，这个按钮在所有会话里都不见了，
     * 现在收口是「停止听写」+「发送」两步（且「停止听写」是"放弃"语义，点了文字就没了）。
     * 保留旧标签是为了哪天它回来还能用，不是死代码。
     */
    transcribeSend: ['转录并发送', '发送转录', 'Transcribe and send', 'Transcribe & send', 'Transkribieren und senden'],
    cancelTranscribe: ['取消转录', '停止转录', 'Cancel transcription', 'Stop transcription', 'Transkription abbrechen'],
    cancelDictate: [
      '取消听写', '正在启动听写；点击可取消',
      'Cancel dictation', 'Starting dictation; click to cancel',
      'Diktat abbrechen', 'Diktat wird gestartet'
    ],
    /* 新版录音中的常驻按钮。注意语义：点它=放弃，不是收口。 */
    stopDictate: ['停止听写', 'Stop dictation'],
    /* 新版点了「发送」之后的中间态：正在把转写文字收尾，这时候必须等，不能判定。 */
    finishingDictate: ['正在完成听写', 'Finishing dictation'],
    send: ['发送', '发送提示词', '发送消息', 'Send', 'Send prompt', 'Send message', 'Senden']
  };

  function isElementInteractable(node) {
    if (!node) return false;
    if (typeof node.getClientRects === 'function' && node.getClientRects().length === 0) return false;
    if (typeof node.closest === 'function' && node.closest('[hidden], [aria-hidden="true"], [inert]')) return false;
    if (typeof node.getBoundingClientRect === 'function') {
      const rect = node.getBoundingClientRect();
      if (rect && (rect.width <= 0 || rect.height <= 0)) return false;
    }
    if (typeof window.getComputedStyle === 'function') {
      try {
        const cs = window.getComputedStyle(node);
        if (cs && (
          cs.display === 'none' ||
          cs.visibility === 'hidden' ||
          cs.visibility === 'collapse' ||
          cs.opacity === '0' ||
          cs.pointerEvents === 'none'
        )) {
          return false;
        }
      } catch { /* 忽略测试替身 */ }
    }
    return true;
  }

  function visibleMatch(selector, root = document) {
    if (!root || typeof root.querySelector !== 'function') return null;
    const first = root.querySelector(selector);
    if (!first) return null;
    if (isElementInteractable(first)) return first;
    if (typeof root.querySelectorAll !== 'function') return null;
    return Array.from(root.querySelectorAll(selector)).find(isElementInteractable) || null;
  }

  function chatgptComposer() {
    return visibleMatch(COMPOSER_SELECTOR) || visibleMatch('[contenteditable="true"]');
  }

  function buttonInScope(list, scope) {
    for (const label of list) {
      const exact = visibleMatch('button[aria-label="' + label + '"]', scope);
      if (exact) return exact;
    }
    if (list === BUTTON_LABELS.send) {
      const byTestId = visibleMatch('[data-testid="send-button"]', scope);
      if (byTestId) return byTestId;
    }
    return null;
  }

  function buttonFor(labels) {
    const list = Array.isArray(labels) ? labels : [labels];
    const formScope = typeof chatgptComposer()?.closest === 'function'
      ? chatgptComposer().closest('form')
      : null;
    if (formScope) {
      const scoped = buttonInScope(list, formScope);
      if (scoped) return scoped;
    }
    return buttonInScope(list, document);
  }

  const btn = (kind) => gemini ? gemini.button(kind) : buttonFor(BUTTON_LABELS[kind] || kind);

  function readUi() {
    if (gemini) return gemini.readUi();
    const pm = chatgptComposer();
    /*
     * 录音中 = 旧版「转录并发送」在，或新版「停止听写」在，或新版正在收尾（正在完成听写）。
     * 「停止听写」在旧版只是"启动中、可取消"，在新版是录音期的常驻按钮，两种都算在录音。
     */
    const transcribeSend = !!btn('transcribeSend');
    const cancelDictate = !!btn('cancelDictate');
    const stopDictate = !!btn('stopDictate');
    /*
     * 收尾中（新版点了发送之后那几秒）：这时候输入框里的文字还没清掉，
     * 既不能当成"还在录"，也不能当成"已经发完"，必须判成 transcribing 让主循环等着。
     */
    const finishing = !!btn('finishingDictate');
    return {
      hasComposer: !!pm,
      composerText: pm ? (pm.innerText || '').replace(/\s+/g, '') : '',
      recording: (transcribeSend || cancelDictate || stopDictate) && !finishing,
      dictationStarting: cancelDictate && !transcribeSend && !stopDictate && !finishing,
      transcribing: !!btn('cancelTranscribe') || finishing,
      /*
       * 麦克风"可以开录" = 「听写」按钮在且没被禁用。
       * 实测（2026-10-21）：GPT 生成答案期间这个按钮存在但 disabled，点了没反应。
       * 只判存在会不停空点；只判不存在又会在禁用期干等。两个都要看。
       */
      micIdle: !isDisabled(btn('dictate')) && !!btn('dictate')
    };
  }

  /** 按钮是不是被页面禁用了（生成答案期间「听写」就是禁的）。 */
  function isDisabled(b) {
    return !!b && (!!b.disabled || b.getAttribute('aria-disabled') === 'true');
  }

  /*
   * 点按钮。禁用的按钮点了也没反应（实测：GPT 生成答案期间点「听写」完全没用），
   * 所以这里直接返回 false，让调用方下一轮再试，而不是白等一整轮退避。
   */
  const click = (label) => {
    if (gemini) {
      if (isNewChatUrl(location.href) && label === 'send') rootSubmissionAt = now();
      return gemini.click(label);
    }
    const b = btn(label);
    if (!b || isDisabled(b)) return false;
    if (isNewChatUrl(location.href) && (label === 'send' || label === 'transcribeSend')) {
      rootSubmissionAt = now();
    }
    b.click();
    return true;
  };

  /* ------------------------- 3. 参数与决策 ------------------------- */

  /** 生效激进程度 = 工具学到的自动基准 + 你的偏置。 */
  function effectiveAgg() {
    const base = (S.autoBase == null) ? 4 : clamp(Number(S.autoBase), 1, 10);
    const bias = clamp(Number(S.settings.bias) || 0, -3, 3);
    return Math.round(clamp(base + bias, 1, 10) * 10) / 10;
  }

  /** 从量到的停顿里取分位；样本不够返回 null（那时退回默认值）。 */
  function pausePercentile(p) {
    const arr = S.pauses;
    if (!arr || arr.length < 12) return null;
    const s = arr.slice().sort((a, b) => a - b);
    return s[clamp(Math.floor(s.length * p), 0, s.length - 1)];
  }

  /**
   * 分段节奏曲线：给三个锚点（激进 1 / 默认 4 / 最激进 10），中间线性插值。
   *
   * 为什么要分两段：2026-10-21 用户要求"最低档要比原来保守 3 倍以上，上限不变"。
   * 如果整条线一起拉伸，默认档（4）会被带着一起变保守，那不是他要的。
   * 所以锚点定在 1 / 4 / 10：两端各自插值，默认档这点的值保持原样。
   */
  function curve3(eff, vLow, vMid, vHigh) {
    const e = clamp(Number(eff) || 1, 1, 10);
    if (e <= 4) return vLow + (vMid - vLow) * ((e - 1) / 3);
    return vMid + (vHigh - vMid) * ((e - 4) / 6);
  }

  /**
   * 把生效激进程度 + 量到的停顿节奏换算成一组阈值。
   *
   * 两件事分开：
   *   - 停顿门槛（多长的停顿算"该收口"）优先用**这位讲师自己的节奏**（实测分位），
   *     样本不够才退回按激进程度插值的默认值；
   *   - 激进程度决定"多快开始收紧"（rampStart / softTarget），并作为一个整体缩放
   *     作用在实测门槛上：偏置调快，门槛就变短。
   */
  function tuning() {
    const st = S.settings;
    const eff = effectiveAgg();
    const t = (eff - 1) / 9;
    const rampStartSec = Math.round(curve3(eff, 72, 18, 6));
    const softTargetSec = Math.round(curve3(eff, 420, 107, 40));
    const maxSegmentMs = clamp((Number(st.maxSegmentSec) || 300) * 1000, 20000, 540000);
    const minSpeechMs = clamp((Number(st.minSpeechSec) || 4) * 1000, 1000, 60000);
    const minSegmentMs = clamp((Number(st.minSegmentSec) || 6) * 1000, 2000, 120000);

    /*
     * 保守侧（1～4）的斜率是原来的约 8.6 倍：最低档 1.36 → 4.09，正好 3 倍。
     * 激进侧（4～10）沿用原来的 0.12，最激进档还是 0.6，跟改之前一模一样。
     */
    const aggScale = eff <= 4
      ? clamp(1 + (4 - eff) * 1.03, 1, 4.2)
      : clamp(1 + (4 - eff) * 0.12, 0.6, 1);
    const p50 = pausePercentile(0.5);
    const p90 = pausePercentile(0.9);
    const p30 = pausePercentile(0.3);

    let maxPauseMs, minPauseMs, ultimateMs, learned;
    if (p90 != null) {
      learned = true;
      // 上限跟着放宽，否则最低档算出来的长停顿会被 4000/1800/900 这些旧天花板削平
      maxPauseMs = clamp(Math.round(p90 * 1.1 * aggScale), 900, 12000);
      minPauseMs = clamp(Math.round(p50 * 1.3 * aggScale), 350, 6000);
      ultimateMs = clamp(Math.round(p30 * 1.1 * aggScale), 250, 3000);
    } else {
      learned = false;
      maxPauseMs = Math.round(curve3(eff, 9600, 2433, 900));
      minPauseMs = Math.round(curve3(eff, 2850, 760, 380));
      ultimateMs = clamp(Math.round(minPauseMs * 0.5), 300, minPauseMs);
    }

    // 手动覆盖永远优先
    if (Number(st.pauseCeilMs) > 0) maxPauseMs = clamp(Number(st.pauseCeilMs), 200, 30000);
    if (Number(st.pauseFloorMs) > 0) minPauseMs = clamp(Number(st.pauseFloorMs), 150, 20000);
    minPauseMs = Math.min(minPauseMs, maxPauseMs);
    ultimateMs = Math.min(ultimateMs, minPauseMs);

    return {
      basePauseMs: maxPauseMs,
      minPauseMs,
      rampStartSec,
      softTargetSec,
      maxSegmentMs,
      minSpeechMs,
      minSegmentMs,
      maxPauseMs,
      ultimateMs,
      extraRampSec: 60,
      effectiveAgg: eff,
      autoBase: (S.autoBase == null ? null : S.autoBase),
      bias: clamp(Number(S.settings.bias) || 0, -3, 3),
      learned,
      pauseN: S.pauses ? S.pauses.length : 0,
      pauseP50: p50,
      pauseP90: p90
    };
  }

  /** 本段现在要求的「连续静音多久就收口」。 */
  function requiredPauseMs(speechMs) {
    const t = tuning();
    const s = speechMs / 1000;
    if (s <= t.rampStartSec) return t.maxPauseMs;
    const k1 = clamp((s - t.rampStartSec) / Math.max(1, t.softTargetSec - t.rampStartSec), 0, 1);
    if (k1 < 1) return Math.round(lerp(t.maxPauseMs, t.minPauseMs, k1));
    const k2 = clamp((s - t.softTargetSec) / t.extraRampSec, 0, 1);
    return Math.round(lerp(t.minPauseMs, t.ultimateMs, k2));
  }

  /*
   * 两种结局：send（收口发送）/ wait。
   * 空段不管：没人说话就一直录着，等真有人说话、并且攒够 minSpeech 之后才可能发送。
   */
  function evaluate(seg) {
    const t = tuning();
    const age = now() - seg.startTs;
    if (seg.speechMs < t.minSpeechMs) return { action: 'wait' };
    const need = requiredPauseMs(seg.speechMs);

    if (age >= t.maxSegmentMs) {
      return { action: 'send', why: '到达硬上限 ' + Math.round(t.maxSegmentMs / 1000) + 's（兜底，正常不该走到这里）' };
    }
    if (age < t.minSegmentMs) return { action: 'wait' };
    if (seg.silenceMs >= need) {
      return {
        action: 'send',
        why: '停顿 ' + (seg.silenceMs / 1000).toFixed(1) + 's ≥ 门槛 ' + (need / 1000).toFixed(1) +
          's（已说 ' + Math.round(seg.speechMs / 1000) + 's）'
      };
    }
    return { action: 'wait' };
  }

  /* ------------------------- 4. 主循环 ------------------------- */

  function setState(next, note) {
    if (S.state === next) return;
    S.state = next;
    S.stateSince = now();
    if (note) log('info', '状态 → ' + STATE_LABEL[next] + '：' + note);
    post('state', { state: next, label: STATE_LABEL[next] });
    // 状态一变就推一次：早先只在"运行时"每 250ms 推，一停止面板就永远停在旧状态，
    // 看起来就像"点了停止没反应"。
    postStatus();
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function cancelPromptWork() {
    if (queuedPrompt !== null) clearTimeout(queuedPrompt);
    queuedPrompt = null;
    activePrompt = null;
  }

  function stopRecording(reason = '已停止') {
    if (!S.running) return;
    S.running = false;
    S.autoStarted = false;
    activeRun = null;
    S.nextStartAt = 0;
    S.segment = null;
    S.pending = null;
    S.pendingComposerText = '';
    cancelPromptWork();
    if (sharedAudio?.status().shared) sharedAudio.release();
    log('info', '■ ' + reason);
    setState('off');
    post('running', { running: false });
  }

  const api = {
    start(reason, automatic = false) {
      syncRecordingRoute();
      pageStartupAllowed = false;
      if (S.running || (sharedAudio && !sharedAudio.status().ready)) return;
      const input = sharedAudio?.status();
      if (input && (input.mode !== 'mic' || input.deviceId)) {
        const ui = readUi();
        if (routeMic.pending || ui.recording || ui.dictationStarting) {
          // A manual recording already owns a different stream. Never adopt it
          // as though it came from the user's newly selected source.
          sharedAudio.release('网页已有录音，请先结束该录音再选择音源。');
          return;
        }
      }
      S.running = true;
      S.autoStarted = automatic;
      activeRun = {};
      S.sessionStart = now();      // 这节课的起点，落盘文件名用它
      S.segmentIndex = 0;
      S.sentCount = 0;
      S.lastReason = '';
      S.segments = [];
      S.error = '';
      S.micError = '';
      S.floor = 0.006;
      log('info', '▶ 自动听写已开启' + (reason ? '（' + reason + '）' : ''));
      setState('waiting');
      post('running', { running: true });
      /*
       * 刚打开页面就停在空白新会话（地址还是 /）时，没有任何"进入新会话"的跳转
       * 可供触发，提示词就会永远不发。这里补一个入口：开始跑的时候如果人就在
       * 空白新会话上，先把提示词发出去，再开录。
       */
      if (isNewChatUrl(location.href)) queuePromptInjection('空白新会话');
    },
    stop(reason) {
      syncRecordingRoute();
      pageStartupAllowed = false;
      if (S.running && readUi().recording) click('cancelDictate') || click('stopDictate');
      stopRecording(reason || '已停止');
    },
    pushStatus() { postStatus(); },
    snapshot() { return buildStatus(); }
  };
  S.api = api;

  let tickCount = 0;

  async function tick(myTick = activeTickToken) {
    tickCount += 1;
    lastProgress = now();      // 心跳：看门狗靠这个判断主循环是不是真的卡住了
    try {
      syncRecordingRoute();
      if (!S.analyser) installMicHook();

      maybeHandleContextLimit();

      const ui = readUi();
      if (!ui.hasComposer) {
        if (S.running) setState('waiting', '输入框还没出现（可能没登录）');
        return;
      }

      if (!S.running) {
        if (S.state !== 'off') setState('off');
        return;
      }

      switch (S.state) {
        case 'waiting':
        case 'error':
          setState('idle');
          return;
        case 'idle':
          await tryStart(ui, myTick);
          return;
        case 'recording':
          await recordingTick(ui, myTick);
          return;
        case 'finalizing':
          await finalizingTick(ui, myTick);
          return;
        default:
          setState('idle');
      }
    } catch (e) {
      S.error = String(e && e.message ? e.message : e);
      log('error', '循环出错：' + S.error);
    } finally {
      lastProgress = now();
    }
  }

  async function tryStart(ui, myTick = activeTickToken) {
    if (expectedNewChat && now() - S.jumpedAt < JUMP_COOLDOWN_MS) return;
    // 页面显示「正在启动」时可能仍在等设备或权限。启动完成后再采样，避免误取消。
    if (!ui.transcribing && (ui.dictationStarting || routeMic.pending)) return;
    if (queuedPrompt !== null || activePrompt) return;
    // 页面已经在录音了（用户自己点的，或上一轮留下的），直接接管，不要干等
    if (ui.recording) {
      S.segmentIndex += 1;
      S.segment = {
        index: S.segmentIndex,
        ...saveTurnBaseline(),
        saveCourse: String(S.settings.saveCourse || ''),
        startTs: now(),
        lastTs: now(),
        speechMs: 0,
        silenceMs: 0,
        rms: 0,
        peak: 0,
        samples: 0,
        lostSamples: 0,
        speaking: false,
        silenceRunMs: 0,
      };
      S.pendingComposerText = '';
      setState('recording', '接管已在进行的录音');
      log('info', '页面本来就在录音，直接接管这一段');
      return;
    }
    if (!ui.micIdle) return;
    if (S.injectAt && now() - S.injectAt < INJECT_POST_WAIT_MS) return;
    /*
     * 只剩"真失败"才退避。早先这里不分青红皂白退避 2 秒，等于每段白等 2 秒；
     * 而按钮被禁用（GPT 还在生成答案）的情况现在由 micIdle / click() 挡住，
     * 不会空点也不会刷日志，所以这里只保留点击失败后的退避。
     */
    if (S.nextStartAt && now() < S.nextStartAt) return;
    const run = activeRun;
    if (!click('dictate')) return;
    syncRecordingRoute();
    if (run !== activeRun) return;
    let after = readUi();
    for (let i = 0; i < 8 && !after.transcribing; i += 1) {
      if (after.recording && !after.dictationStarting && !routeMic.pending) break;
      await sleep(250);
      lastProgress = now();
      if (myTick !== activeTickToken) return;
      syncRecordingRoute();
      if (run !== activeRun) return;
      after = readUi();
    }
    if (!after.transcribing && (after.dictationStarting || routeMic.pending)) return;
    if (!after.recording && !after.transcribing) {
      S.nextStartAt = now() + 2000;
      log('warn', '点了「听写」但 2 秒内没进入录音状态，稍后重试');
      return;
    }
    S.nextStartAt = 0;
    S.segmentIndex += 1;
    S.segment = {
      index: S.segmentIndex,
      ...saveTurnBaseline(),
      saveCourse: String(S.settings.saveCourse || ''),
      startTs: now(),
      lastTs: now(),
      speechMs: 0,
      silenceMs: 0,
      rms: 0,
      peak: 0,
      samples: 0,
      lostSamples: 0,
      speaking: false,
        silenceRunMs: 0,
    };
    S.pendingComposerText = '';
    setState('recording', '第 ' + S.segmentIndex + ' 段');
  }

  async function recordingTick(ui, myTick = activeTickToken) {
    const seg = S.segment;
    if (!seg) { setState('idle'); return; }

    if (!ui.recording && !ui.transcribing) {
      log('warn', '录音被页面自己结束了（本段 ' + Math.round((now() - seg.startTs) / 1000) + 's）');
      if (ui.composerText) beginFinalize('页面自动结束录音', ui, false);
      else { S.segment = null; setState('idle'); }
      return;
    }

    const lvl = readLevel();
    if (!lvl) {
      // 探针挂晚了：ChatGPT 已经拿到麦克风流，我们没拦住。只能重开这一段。
      seg.lostSamples += 1;
      log('warn', '读不到麦克风电平（探针挂晚了），重开这一段');
      click('cancelDictate');
      await sleep(700);
      lastProgress = now();
      if (myTick !== activeTickToken) return;
      syncRecordingRoute();
      if (S.segment !== seg) return;
      S.segment = null;
      setState('idle');
      return;
    }
    seg.lostSamples = 0;

    /*
     * 安全网：如果分析器读出来的一直是绝对零（不是"很小"，是 0），
     * 说明我们挂在那条已经结束的流上。这时候不管怎么等都等不到声音，
     * 直接取消这一段并把分析器置空，下次 ChatGPT 开新流时会重新挂上。
     */
    if (lvl.rms === 0 && lvl.peak === 0) {
      if (!S.zeroRunSince) S.zeroRunSince = now();
      if (now() - S.zeroRunSince > 8000) {
        log('warn', '麦克风那一路连续 8 秒全是绝对零（挂到了已结束的流），重开这一段');
        click('cancelDictate');
        await sleep(700);
        lastProgress = now();
        if (myTick !== activeTickToken) return;
        syncRecordingRoute();
        if (S.segment !== seg) return;
        S.analyser = null;
        S.sourceNode = null;
        S.zeroRunSince = 0;
        S.segment = null;
        setState('idle');
        return;
      }
    } else {
      S.zeroRunSince = 0;
    }

    const t0 = seg.lastTs;
    seg.lastTs = lvl.t;
    const dt = clamp(lvl.t - t0, 10, 4000);
    S.sampleDt = dt;
    tuneWindow(dt, lvl.rate);

    /*
     * 判定"在说话"只看 rms，并带迟滞：已经判定说话的，要掉到阈值的 70% 以下才算停。
     * 常态下不用峰值——实测峰值会把键盘声、翻页声、咳嗽都算成说话，那样"连续静音"永远攒不起来，永远发不出去。
     */
    const wasSpeaking = seg.speaking;
    const speaking = seg.speaking ? lvl.rms > S.threshold * 0.7 : lvl.rms > S.threshold;
    seg.speaking = speaking;
    const credited = Math.min(dt, S.windowMs);
    updateFloor(lvl.rms);

    seg.samples += 1;
    seg.rms = lvl.rms;
    if (lvl.peak > seg.peak) seg.peak = lvl.peak;
    S.level = { rms: lvl.rms, peak: lvl.peak, t: lvl.t };

    if (speaking) {
      // 刚从静音转回说话：刚刚那一段静音就是一次真实停顿，记下来当"这位讲师的节奏"
      if (!wasSpeaking) {
        const run = seg.silenceRunMs || 0;
        if (run >= 200 && run <= 8000) {
          S.pauses.push(Math.round(run));
          if (S.pauses.length > 200) S.pauses.shift();
        }
      }
      seg.silenceRunMs = 0;
      seg.speechMs += credited;
      seg.silenceMs = 0;
    } else {
      seg.silenceRunMs = (seg.silenceRunMs || 0) + credited;
      seg.silenceMs += credited;
    }

    /*
     * 保险丝：录了很久却一次都没判定到说话，说明阈值估偏了（死锁）。
     * 这时候不能干等——直接把阈值压到"最近大声"的 35% 以下，并把原因写进日志。
     * 这是"发送完全不发生"这个故障的兜底，正常情况下永远不会触发。
     */
    if (seg.speechMs === 0 && !seg.thresholdForced && now() - seg.startTs > 40000) {
      seg.thresholdForced = true;
      const before = S.threshold;
      S.threshold = Math.max(0.006, Math.min(S.threshold, S.loud * 0.35));
      log('warn', '录了 40 秒一次都没判定到说话（本底 ' + S.floor.toFixed(3) + '，大声 ' + S.loud.toFixed(3) +
        '，阈值 ' + before.toFixed(3) + ' → ' + S.threshold.toFixed(3) + '）——已强制下调阈值');
    }

    const verdict = evaluate(seg);
    if (verdict.action === 'send') beginFinalize(verdict.why, ui, true);
  }

  function beginFinalize(reason, ui, viaClick) {
    const seg = S.segment;
    if (!seg) return;
    S.lastReason = reason;
    /*
     * 收口动作：旧版一键「转录并发送」优先；新版没有这个按钮，改成点「发送」。
     * 新版「停止听写」是"放弃"语义（点了转写文字就没了），绝不能拿来收口。
     */
    const geminiBefore = gemini ? outerMatches(USER_MESSAGE_SELECTOR) : null;
    if (viaClick && !gemini && S.settings.saveEnabled) {
      Object.assign(seg, saveTurnBaseline());
      const text = ui.composerText;
      if (text) S.pendingComposerText = text;
    }
    const dispatchAttempted = viaClick ? (click('transcribeSend') || click('send')) : false;
    syncRecordingRoute();
    if (S.segment !== seg) return;
    S.pending = { seg, reason, t0: now(), dispatchAttempted, geminiBefore };
    S.segment = null;
    setState('finalizing', reason);
    log('info', '第 ' + seg.index + ' 段收口：' + reason +
      '（时长 ' + Math.round((now() - seg.startTs) / 1000) + 's，说话 ' + Math.round(seg.speechMs / 1000) + 's）');
    if (viaClick && !dispatchAttempted) {
      log('error', '找不到“转录并发送”或“发送”按钮，本段不会判定为已发送');
    }
  }

  async function finalizingTick(ui, myTick = activeTickToken) {
    const p = S.pending;
    if (!p) { setState('idle'); return; }

    if (ui.recording || ui.transcribing) {
      const limit = clamp(Number(S.settings.finalizeTimeoutMs) || 90000, 15000, 600000);
      if (now() - p.t0 > limit) {
        log('error', '转录超过 ' + Math.round(limit / 1000) + 's 还没结束，放弃这一段重新开始');
        S.pending = null;
        setState('idle');
      }
      return;
    }

    /*
     * 转录结束。判断方式只用"输入框是否已清空"——这是输入框状态，不是 ChatGPT 的输出。
     * 空了就说明「转录并发送」已经把文字发出去了；还留着文字，就说明没自动发出去，补点一次「发送」。
     */
    let sent = !!p.dispatchAttempted && !ui.composerText;
    if (gemini && p.dispatchAttempted) {
      const users = outerMatches(USER_MESSAGE_SELECTOR);
      const lastUser = users[users.length - 1];
      sent = !!lastUser && !p.geminiBefore.includes(lastUser) && !!gemini.userText(lastUser);
      if (!sent && now() - p.t0 < SEND_CLEAR_WAIT_MS) return;
      if (sent) S.pendingComposerText = gemini.userText(lastUser);
      else log('warn', 'Gemini 未提交可见转录，本段未归档。');
    } else if (!sent) {
      if (ui.composerText) {
        log(gemini ? 'info' : 'warn', gemini ? 'Gemini 转录已完成，发送当前段' : '文字留在输入框里没自动发出去，补点一次“发送”');
        captureComposerTextForSave();
        if (!gemini && S.settings.saveEnabled) Object.assign(p.seg, saveTurnBaseline());
        const fallbackDispatched = click('send');
        syncRecordingRoute();
        if (S.pending !== p) return;
        /*
         * 实测（2026-10-21）：点了「发送」之后输入框要 3.5 秒才清空，
         * 中间还会短暂出现「正在完成听写」。只等 700ms 就查必然看到文字还在，
         * 于是把已经发出去的段误判成"没发出去"，直接不落盘。
         * 这里改成轮询等清空，最多等 8 秒，清空即判定已发送。
         */
        const deadline = now() + SEND_CLEAR_WAIT_MS;
        let cleared = !readUi().composerText;
        while (!cleared && now() < deadline) {
          await sleep(200);
          lastProgress = now();
          if (myTick !== activeTickToken) return;
          syncRecordingRoute();
          if (S.pending !== p) return;
          cleared = !readUi().composerText;
        }
        if (fallbackDispatched && cleared) {
          log('ok', '补发成功（输入框已清空）');
        }
        sent = fallbackDispatched && cleared;
      } else {
        log('error', '输入框为空且没有确认发送动作，本段保持未发送');
      }
      if (!sent) log('error', '第 ' + p.seg.index + ' 段没能发出去，需要你手动看一下');
    }
    recordSegment(p, sent);

    /*
     * 这里原本固定等 settleAfterSendMs（默认 400ms）再进入下一轮找「听写」。
     * 不删掉它：它是"给页面一个喘息"的兜底。真正省时间的是上面两处——
     * 不再用 2 秒退避去等一个还没回来的按钮，而是每 100ms 看它是不是可点了。
     * 实测（2026-10-21）：生成结束的同一时刻按钮就可点，之后 0.4s 进入录音，
     * 空窗不再是固定几秒，而是被压到 GPT 答完的那一刻。
     */
    S.pending = null;
    setState('idle');
    await sleep(clamp(Number(S.settings.settleAfterSendMs) || 400, 0, 5000));
    lastProgress = now();
  }

  /*
   * 段长反馈：让工具自己微调"自动基准"。
   * 每次最多动 0.1，并且只在真有证据时动——宁可不动，也不要瞎调。
   *   - 最近 5 段里有 ≥2 段是被硬上限逼着发的 → 太慢，基准 +0.1
   *   - 最近 5 段的说话时长中位数 < 25s       → 太碎，基准 −0.1
   */
  function updateAutoBase(speechSec, reason) {
    S.recentSegs.push({ speechSec: Number(speechSec) || 0, capped: /硬上限/.test(String(reason || '')) });
    if (S.recentSegs.length > 12) S.recentSegs.shift();
    const last5 = S.recentSegs.slice(-5);
    if (last5.length < 5) return;

    const cappedCount = last5.filter((x) => x.capped).length;
    const sorted = last5.map((x) => x.speechSec).sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];

    let delta = 0;
    let why = '';
    if (cappedCount >= 2) { delta = 0.1; why = '最近 5 段里有 ' + cappedCount + ' 段被硬上限逼着发'; }
    else if (median < 25) { delta = -0.1; why = '最近 5 段说话时长中位数只有 ' + median.toFixed(0) + 's，偏碎'; }
    if (!delta) return;

    const before = (S.autoBase == null) ? 4 : S.autoBase;
    const after = clamp(Math.round((before + delta) * 10) / 10, 1, 10);
    if (after === before) return;
    S.autoBase = after;
    S.autoBaseLog.push({ at: new Date().toTimeString().slice(0, 8), from: before, to: after, why });
    if (S.autoBaseLog.length > 20) S.autoBaseLog.shift();
    log('info', '自动基准 ' + before + ' → ' + after + '（' + why + '）');
  }

  function recordSegment(p, sent) {
    const item = {
      index: p.seg.index,
      at: new Date(p.seg.startTs).toLocaleTimeString(),
      durationSec: Math.round((now() - p.seg.startTs) / 100) / 10,
      speechSec: Math.round(p.seg.speechMs / 100) / 10,
      reason: p.reason,
      sent: !!sent
    };
    S.segments.push(item);
    if (S.segments.length > 100) S.segments.shift();
    if (sent) {
      S.sentCount += 1;
      log('ok', '第 ' + p.seg.index + ' 段已发送');
      queueSave(p.seg);
    } else {
      log('error', '第 ' + p.seg.index + ' 段没发出去');
    }
    updateAutoBase(item.speechSec, item.reason);
      // 把量到的停顿和当前基准一起交给界面侧持久化（按分类存）
    post('segment', {
      item,
      course: S.settings.saveCourse || '',
      autoBase: S.autoBase,
      bias: clamp(Number(S.settings.bias) || 0, -3, 3),
      autoBaseLog: S.autoBaseLog.slice(-20),
      pauses: S.pauses.slice(-200)
    });
  }

  /* ------------------- 4b. 落盘采集（只在开关打开时工作） ------------------- */

  /*
   * 这是整个工具里唯一读会话内容的地方，而且必须在"自动落盘"开关打开时才工作。
   * 它完全跑在自己的定时器上，不参与主循环，慢一点、失败都无所谓——
   * 录音和发送的节奏一秒都不会被它影响。
   */
  const USER_MESSAGE_SELECTOR = gemini?.userSelector || '[class~="group/user-message"]';
  const ANSWER_TEXT_SELECTOR = gemini?.answerSelector || '[class*="MarkdownRoot"]';
  const CHATGPT_USER_SELECTORS = [
    '[data-user-message-bubble]',
    '[class~="group/user-message"]',
    '[data-accepted-prompt-id]',
    '[data-message-author-role="user"]',
    '[data-content-search-unit-key$=":user"]'
  ];
  const CHATGPT_ANSWER_SELECTORS = [
    '[data-response-body]',
    '[class*="MarkdownRoot"]',
    '[data-message-author-role="assistant"] .markdown',
    '[data-chatgpt-assistant-response]',
    '[data-message-author-role="assistant"]'
  ];
  const COMPOSER_SELECTOR = 'div.ProseMirror[contenteditable="true"]';
  const TEXT_EXCLUDED_SELECTOR = 'button, [role="button"], svg, .sr-only, [hidden], [aria-hidden="true"], [data-conversation-role], [data-markdown-copy="exclude"]';
  const ANSWER_PARAGRAPHS = new Set([
    'P', 'DIV', 'SECTION', 'BLOCKQUOTE', 'PRE', 'UL', 'OL',
    'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'TABLE'
  ]);
  const ANSWER_LINES = new Set(['LI', 'TR']);

  function outerMatches(selector) {
    return Array.from(document.querySelectorAll(selector)).filter((node) => {
      const parent = node.parentElement;
      return !(parent && parent.closest(selector));
    });
  }

  function preferredMessageNodes(selectors) {
    const chosen = new Set();
    const ancestors = new Set();
    for (const selector of selectors) {
      for (const node of outerMatches(selector)) {
        if (chosen.has(node) || ancestors.has(node)) continue;
        let parent = node.parentElement;
        while (parent && !chosen.has(parent)) parent = parent.parentElement;
        if (parent) continue;
        chosen.add(node);
        for (parent = node.parentElement; parent; parent = parent.parentElement) ancestors.add(parent);
      }
    }
    return [...chosen].sort((a, b) => follows(a, b) ? 1 : -1);
  }

  function userMessageNodes() {
    return gemini ? outerMatches(USER_MESSAGE_SELECTOR) : preferredMessageNodes(CHATGPT_USER_SELECTORS);
  }

  function acceptedPromptId(node) {
    const owner = node?.closest?.('[data-accepted-prompt-id]') || node?.querySelector?.('[data-accepted-prompt-id]');
    return owner?.getAttribute('data-accepted-prompt-id') || '';
  }

  function saveTurnBaseline() {
    if (!S.settings.saveEnabled) return { userTurnBase: 0 };
    const users = userMessageNodes();
    return { userTurnBase: users.length, previousUserId: gemini ? '' : acceptedPromptId(users.at(-1)) };
  }

  function cleanNodeText(node) {
    if (!node) return '';
    try {
      const clone = node.cloneNode(true);
      clone.querySelectorAll(TEXT_EXCLUDED_SELECTOR)
        .forEach((item) => item.remove());
      return String(clone.innerText || clone.textContent || '').trim();
    } catch {
      return String(node.innerText || node.textContent || '').trim();
    }
  }

  function cleanAnswerText(node) {
    if (!node.childNodes) return cleanNodeText(node);
    // Detached clones lose the browser's paragraph and line-break boundaries.
    let result = '';
    let newlines = 0;
    function append(text, preserveSpace = false) {
      if (!preserveSpace) {
        text = text.replace(/[ \t\r\n\f]+/g, ' ');
        if (newlines || !result || result.endsWith(' ')) text = text.trimStart();
      }
      if (!text) return;
      if (newlines && result) result = result.replace(/[ \t]+$/, '') + '\n'.repeat(newlines);
      newlines = 0;
      result += text;
    }
    function visit(element, lists = [], inCode = false, firstListParagraph = false) {
      if (element.nodeType === 3) {
        append(element.nodeValue || '', inCode);
        return;
      }
      if (element.nodeType !== 1 || (element !== node && element.matches(TEXT_EXCLUDED_SELECTOR))) return;
      if (typeof getComputedStyle === 'function') {
        const style = getComputedStyle(element);
        if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return;
      }
      const tag = element.tagName;
      if (tag === 'BR') {
        newlines += 1;
        return;
      }
      const list = tag === 'UL' || tag === 'OL';
      const breaks = (list && lists.length) || firstListParagraph ? 1
        : ANSWER_PARAGRAPHS.has(tag) ? 2 : ANSWER_LINES.has(tag) ? 1 : 0;
      if (breaks && !firstListParagraph) newlines = Math.max(newlines, breaks);
      if (tag === 'LI' && lists.length) {
        const current = lists.at(-1);
        append('  '.repeat(lists.length - 1) + (current.ordered ? current.next++ + '. ' : '- '), true);
      }
      if ((tag === 'TH' || tag === 'TD') && element.previousElementSibling) append(' | ');
      const childrenLists = list
        ? [...lists, { ordered: tag === 'OL', next: element.hasAttribute('start') ? element.start : 1 }]
        : lists;
      for (const child of element.childNodes) {
        const startsListItem = tag === 'LI' && child.tagName === 'P' && child === element.firstElementChild;
        visit(child, childrenLists, inCode || tag === 'PRE', startsListItem);
      }
      if (breaks) newlines = Math.max(newlines, breaks);
    }
    visit(node);
    return result.replace(/[\r\n]+$/, '').trimEnd();
  }

  function textFingerprint(text) {
    const value = String(text || '').replace(/\s+/g, ' ').trim();
    let hash = 2166136261;
    for (let i = 0; i < value.length; i += 1) {
      hash ^= value.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return value.length + ':' + (hash >>> 0).toString(16);
  }

  /*
   * 宽松指纹：只保留字母数字、忽略大小写和标点空白。
   * 输入框里的文本和真正发出去的消息常常差几个标点/空格，精确指纹会认不出来；
   * 宽松指纹用来做第二层兜底。
   */
  function looseFingerprint(text) {
    const value = String(text || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
    let hash = 2166136261;
    for (let i = 0; i < value.length; i += 1) {
      hash ^= value.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return value.length + ':' + (hash >>> 0).toString(16);
  }

  const follows = (later, earlier) =>
    !!(earlier.compareDocumentPosition(later) & Node.DOCUMENT_POSITION_FOLLOWING);

  /*
   * 新版 ChatGPT 使用 accepted prompt ID，旧版按用户消息位置和文本指纹配对。
   * 每个子树只取一个优先匹配的正文节点，并把“用户消息 -> 它之后、下一条用户消息之前的回答”
   * 配成一轮。保存队列按轮次取值，积压多段时也不会全部拿最后一条回答。
   */
  function chatTurns() {
    const users = userMessageNodes();
    const answers = gemini ? outerMatches(ANSWER_TEXT_SELECTOR) : preferredMessageNodes(CHATGPT_ANSWER_SELECTORS);
    // 我们注入的任务提示词也是一条用户消息，绝不能让它被当成一段转录落盘
    const injectedFp = S.injectedText ? textFingerprint(S.injectedText) : '';
    const injectedLoose = S.injectedText ? looseFingerprint(S.injectedText) : '';
    const promptText = effectiveSessionPrompt();
    const promptFp = promptText ? textFingerprint(promptText) : '';
    const promptLoose = promptText ? looseFingerprint(promptText) : '';
    return users.map((node, index) => {
      const nextUser = users[index + 1] || null;
      const userMessageId = gemini ? '' : acceptedPromptId(node);
      const answerNodes = answers.filter((answer) => {
        if (!follows(answer, node) || (nextUser && !follows(nextUser, answer))) return false;
        if (!userMessageId) return true;
        const key = answer.closest('[data-chatgpt-search-unit-key]')?.getAttribute('data-chatgpt-search-unit-key');
        const owner = /^(.+):\d+:assistant$/.exec(key || '');
        return !owner || owner[1] === userMessageId;
      });
      const userText = (gemini?.userText || cleanNodeText)(node);
      const answerText = answerNodes.map(gemini?.answerText || cleanAnswerText).filter(Boolean).join('\n\n');
      const fp = textFingerprint(userText);
      const loose = looseFingerprint(userText);
      const isInjected =
        (injectedFp && fp === injectedFp) || (injectedLoose && loose === injectedLoose) ||
        (promptFp && fp === promptFp) || (promptLoose && loose === promptLoose);
      return {
        ordinal: index + 1,
        userMessageId,
        userText,
        answerText,
        fingerprint: fp,
        loose,
        isInjected: !!isInjected
      };
    });
  }

  /*
   * 录音转写会短暂出现在输入框里，然后由 ChatGPT 自己发送。保存功能只旁听
   * 这个短暂文本，用它的指纹认出“本段自己的用户消息”，用于避开手动插入消息。
   * 这个观察器不点击、不修改输入框，也不参与任何发送判断。
   */
  function capturePendingComposerText() {
    if (!S.settings.saveEnabled || !S.pending || S.pendingComposerText) return;
    const ui = readUi();
    if (!ui.transcribing) return;
    captureComposerTextForSave();
  }

  function captureComposerTextForSave() {
    if (!S.settings.saveEnabled || !S.pending || S.pendingComposerText) return;
    const text = gemini ? gemini.composerText() : String(chatgptComposer()?.innerText || '').trim();
    if (text) S.pendingComposerText = text;
  }

  function installSaveTextObserver() {
    if (S.saveTextObserver || typeof MutationObserver !== 'function') return;
    const attach = () => {
      if (S.saveTextObserver || !document.documentElement) return;
      S.saveTextObserver = new MutationObserver(capturePendingComposerText);
      S.saveTextObserver.observe(document.documentElement, {
        subtree: true,
        childList: true,
        characterData: true
      });
    };
    attach();
    if (!S.saveTextObserver) document.addEventListener('DOMContentLoaded', attach, { once: true });
  }

  installSaveTextObserver();

  function queueSave(seg) {
    if (!S.settings.saveEnabled) return;
    const saveId = ['s', TAB_SESSION_ID, S.sessionStart || seg.startTs, seg.index].join('-');
    const routeKey = queueRouteKey(location.href);
    const turns = chatTurns();
    const previousOrdinal = Number(S.lastQueuedUserOrdinalByRoute[routeKey]) || 0;
    const userOrdinal = Math.max(previousOrdinal, Number(seg.userTurnBase) || 0) + 1;
    S.lastQueuedUserOrdinalByRoute[routeKey] = userOrdinal;
    const composerText = S.pendingComposerText;
    const job = {
      saveId,
      index: seg.index,
      at: seg.startTs,
      url: location.href,
      routeKey,
      routeVisit: saveRouteVisit,
      tabSessionId: TAB_SESSION_ID,
      queuedAt: now(),
      // 这节课的起始时刻：本地服务用它来定文件名，所以它中途重启也不会换文件
      sessionStart: S.sessionStart || seg.startTs,
      durationSec: Math.round((now() - seg.startTs) / 100) / 10,
      speechSec: Math.round(seg.speechMs / 100) / 10,
      // 分类在入队时冻结；之后切换分类不会把旧段写成新分类。
      course: String(seg.saveCourse || ''),
      subDir: saveTarget().subDir,
      userOrdinal,
      previousUserId: seg.previousUserId || '',
      excludedUserIds: S.saveQueue
        .filter((item) => item.routeKey === routeKey && item.userMessageId)
        .map((item) => item.userMessageId),
      userMessageId: '',
      userFingerprint: composerText ? textFingerprint(composerText) : '',
      userLooseFingerprint: composerText ? looseFingerprint(composerText) : '',
      userFingerprintSource: composerText ? 'composer' : '',
      blocked: false,
      lastError: '',
      lastSeen: '',
      stable: 0,
      busy: false,
      submittedAt: 0
    };
    const visibleTurn = resolveJobTurn(job, turns);
    if (visibleTurn) bindJobTurn(job, visibleTurn);
    S.saveQueue.push(job);
    S.pendingComposerText = '';
    persistSaveQueue();
    if (S.saveQueue.length > 100) {
      log('warn', '待保存队列超过 100 段，继续保留，不丢弃旧段；请检查本地落盘服务');
    }
  }

  // A delayed DOM update must not assign the previous transcript or the startup prompt.
  function resolveJobTurn(job, turns) {
    let usable = turns.filter((item) => !item.isInjected && item.userText);
    if (!usable.length) return null;
    if (job.userMessageId) {
      return usable.find((item) => item.userMessageId === job.userMessageId &&
        (!job.userFingerprint || item.fingerprint === job.userFingerprint)) || null;
    }
    usable = usable.filter((item) => !item.userMessageId || !job.excludedUserIds?.includes(item.userMessageId));
    if (job.previousUserId) {
      const anchor = turns.find((item) => item.userMessageId === job.previousUserId);
      if (!anchor) return null;
      usable = usable.filter((item) => item.userMessageId && item.ordinal > anchor.ordinal);
      if (!job.userFingerprint && !job.userLooseFingerprint) return usable.length === 1 ? usable[0] : null;
    }
    const byOrdinal = usable.find((item) => item.ordinal === job.userOrdinal);
    const exact = job.userFingerprint
      ? usable.filter((item) => item.fingerprint === job.userFingerprint) : [];
    const loose = job.userLooseFingerprint
      ? usable.filter((item) => item.loose === job.userLooseFingerprint) : [];
    const matches = exact.length ? exact : loose;
    if (matches.length) {
      if (matches.length === 1) return matches[0];
      return !job.previousUserId && matches.includes(byOrdinal) ? byOrdinal : null;
    }
    if (job.userFingerprint || job.userLooseFingerprint) return null;
    return now() - (Number(job.queuedAt) || 0) <= 90000 ? (byOrdinal || null) : null;
  }

  function bindJobTurn(job, turn) {
    job.userFingerprint = turn.fingerprint;
    job.userLooseFingerprint = turn.loose;
    job.userFingerprintSource = 'message';
    if (!turn.userMessageId) return;
    job.userMessageId = turn.userMessageId;
    for (const other of S.saveQueue) {
      if (other.routeKey !== job.routeKey || other.userMessageId) continue;
      if (!other.excludedUserIds.includes(turn.userMessageId)) other.excludedUserIds.push(turn.userMessageId);
    }
  }
  /*
   * 处理待保存队列。
   *
   * 旧实现只拿"队列里第一个还没失败的"那一段：一旦它匹配不上（会话太长被虚拟化，
   * 原始轮次已经不在 DOM 里），它就会占着位置等满 10 分钟才被标记失败，后面的段落
   * 全部堵死。实测积压 84 段时落盘彻底停摆，而每 10 分钟才前进一段。
   *
   * 现在改成扫描所有候选、挑"此刻真的能保存"的那一段；匹配不上的先跳过并单独计时，
   * 超时才标记失败。一段卡住不会再拖住其它段。
   */
  function processSaveQueue() {
    if (!S.settings.saveEnabled) return;
    const currentRoute = queueRouteKey(location.href);

    const candidates = S.saveQueue.filter((item) =>
      !item.blocked && (item.routeKey || queueRouteKey(item.url)) === currentRoute);

    if (!candidates.length) return;

    const turns = chatTurns();
    const generating = gemini
      ? gemini.readUi().generating
      : !!(buttonFor(['停止', '停止生成', '停止流式传输', 'Stop', 'Stop generating', 'Stop streaming', 'Stopp'])
        || visibleMatch('[data-testid="stop-button"]'));
    let dirty = false;

    for (const job of candidates) {
      if (job.submittedAt) {
        if (now() - job.submittedAt < 30000) continue;   // 刚提交过，等本地服务回执
        job.submittedAt = 0;
        dirty = true;
      }

      const turn = resolveJobTurn(job, turns);
      if (!turn) {
        if (!job.missedAt) { job.missedAt = now(); dirty = true; }
        if (now() - job.missedAt > SAVE_TURN_MISS_TIMEOUT_MS) {
          job.blocked = true;
          job.lastError = '找不到这段对应的用户消息（会话太长，原始轮次已不在页面上）';
          dirty = true;
          log('error', '第 ' + job.index + ' 段' + job.lastError);
        }
        continue;
      }
      if (job.missedAt) { job.missedAt = 0; dirty = true; }
      if ((!job.userMessageId && turn.userMessageId) || job.userFingerprint !== turn.fingerprint) {
        bindJobTurn(job, turn);
        dirty = true;
      }

      const answer = turn.answerText;
      if (generating || !answer) {
        job.lastSeen = '';
        job.stable = 0;
        if (now() - job.queuedAt > SAVE_ANSWER_TIMEOUT_MS) {
          job.blocked = true;
          job.lastError = '对应回答超过 10 分钟仍未完整出现，已保留待处理记录';
          dirty = true;
          log('error', '第 ' + job.index + ' 段' + job.lastError);
        }
        continue;
      }
      if (job.lastSeen !== answer) {
        job.lastSeen = answer;
        job.stable = 0;
        dirty = true;
        continue;
      }
      job.stable += 1;
      dirty = true;
      if (job.stable < 2) continue;      // 连续两次没变，约 3 秒，才算答完

      if (dirty) persistSaveQueue();
      post('save', {
        saveId: job.saveId,
        course: job.course || '',
        index: job.index,
        at: job.at,
        sessionStart: job.sessionStart,
        durationSec: job.durationSec,
        speechSec: job.speechSec,
        url: job.url,
        user: turn.userText,
        assistant: answer,
        // 空串有意义：writer 收到 '' 就把文件直接放课程目录，不要替换成默认值
        subDir: job.subDir ?? saveTarget().subDir
      });
      job.submittedAt = now();
      persistSaveQueue();
      log('info', '第 ' + job.index + ' 段的回答已交给本地归档');
      return;
    }

    if (dirty) persistSaveQueue();
  }
  setInterval(() => { try { processSaveQueue(); } catch { /* 忽略 */ } }, 1500);

  /* ------------------------- 5. 状态上报 ------------------------- */

  /**
   * 子文件夹名清洗。writer 收到含路径分隔符的名字会直接回 invalid_subdir，
   * 那样每一段都失败，而面板只显示"落盘失败"，看不出是路径问题。
   * 这里在送出去之前先折掉非法字符，保证落盘不会因为一个脏值全线停摆。
   */
  function cleanSubDir(v) {
    return String(v == null ? '' : v)
      .replace(/[\\/:*?"<>|\r\n\t]/g, '-')
      .replace(/\s+/g, ' ')
      .replace(/^[.\s-]+|[.\s-]+$/g, '')
      .trim();
  }

  /** 本段的落盘参数。 */
  function saveTarget() {
    const clean = cleanSubDir(S.settings.saveSubDir);
    // 清洗后为空 = 用户确实想直接放课程目录，不要再塞回默认值
    return { subDir: clean };
  }

  function buildStatus() {
    const t = tuning();
    const seg = S.segment;
    return {
      state: S.state,
      stateLabel: STATE_LABEL[S.state] || S.state,
      running: S.running,
      rms: S.level.rms,
      peak: S.level.peak,
      floor: S.floor,
      loud: S.loud,
      threshold: S.threshold,
      micReady: !!S.analyser,
      micStarting: S.running && routeMic.pending > 0,
      micError: S.micError,
      sharedAudio: sharedAudio?.status(),
      sampleDt: Math.round(S.sampleDt),
      windowMs: Math.round(S.windowMs),
      tuning: t,
      needPauseMs: seg ? requiredPauseMs(seg.speechMs) : t.maxPauseMs,
      segMs: seg ? now() - seg.startTs : 0,
      speechMs: seg ? seg.speechMs : 0,
      silenceMs: seg ? seg.silenceMs : 0,
      segmentIndex: S.segmentIndex,
      sentCount: S.sentCount,
      lastReason: S.lastReason,
      segments: S.segments.slice(-8).reverse(),
      settings: S.settings,
      error: S.error,
      url: location.href
    };
  }

  function postStatus() { post('status', buildStatus()); }

  /* ------------------------- 启动 ------------------------- */

  /*
   * 主循环用"自调度 + 心跳看门狗"：
   * 正常情况下每 100ms 跑一次（停止时 400ms）；万一某次卡死，看门狗 5 秒后重新起一条，
   * 保证不需要任何人来手动重启。
   */
  let timer = null;
  let loopToken = 0;
  let activeTickToken = 0;
  let tickInFlight = false;
  let lastProgress = now();

  function loop() {
    const my = ++loopToken;
    const myTick = ++activeTickToken;
    tickInFlight = true;
    tick(myTick).finally(() => {
      if (myTick === activeTickToken) tickInFlight = false;
      if (my !== loopToken) return;              // 已有更新的循环接管，本链退出
      timer = setTimeout(loop, S.running ? 100 : 400);
    });
  }

  setInterval(() => {
    const stagnantMs = now() - lastProgress;
    if (S.running && ((!tickInFlight && stagnantMs > 5000) || stagnantMs > 15000)) {
      log('warn', '主循环长时间未响应，自动重启');
      lastProgress = now();
      loop();
    }
  }, 3000);

  setInterval(() => { if (S.running) postStatus(); }, 250);

  /* ------------------- 6. 上下文上限检测与自动跳新会话 ------------------- */

  /*
   * 上下文满了以后 ChatGPT 会在页面上挂一条横幅，但横幅的文案随版本变。
   * 分两段扫，规则不同：
   *   - 正文：只用 CONTEXT_LIMIT_RE。侧边栏常驻的「新聊天」按钮也在 body 里，
   *     所以正文不能用 NEW_CHAT_HINT_RE，否则每轮都命中、开课几秒就被跳走。
   *   - 横幅节点：CONTEXT_LIMIT_RE || NEW_CHAT_HINT_RE，兜住没写"上限"两个字的横幅。
   * 只取正文前 6000 字符：横幅在页面上部，取全页既慢又会把旧回答里的
   * "对话太长"之类字眼算进来。
   */
  function scanLimitText() {
    let hits = 0;
    try {
      let body = String(document.body ? document.body.innerText || '' : '').slice(0, 6000);
      // 双保险：把侧边栏整块从正文里剔掉再扫，就算以后按钮文案改成"已达上限"也不误判
      const rails = document.querySelectorAll(
        'nav, aside, [data-testid*="sidebar"], [aria-label*="侧边栏"], [aria-label*="Sidebar"]'
      );
      for (const node of rails) {
        const rail = String(node.innerText || node.textContent || '');
        if (rail) body = body.split(rail).join('');
      }
      const m = CONTEXT_LIMIT_RE.exec(body);
      if (m) {
        hits += 1;
        // 只在"还没确认"的阶段打一次（首次疑似）：真出误判时能从遥测里直接看到命中了哪句话
        if (S.limitSuspectCount <= 1) {
          const snippet = body.slice(Math.max(0, m.index - 30), m.index + 60).replace(/\s+/g, ' ');
          if (S.limitHitLoggedFor !== snippet) {
            S.limitHitLoggedFor = snippet;
            log('info', '上下文上限疑似命中：…' + snippet + '…');
          }
        }
      }
    } catch { /* 忽略 */ }
    try {
      const banners = document.querySelectorAll('[role="alert"], [aria-live], [data-testid*="banner"]');
      for (const node of banners) {
        const text = String(node.innerText || node.textContent || '');
        if (text && (CONTEXT_LIMIT_RE.test(text) || NEW_CHAT_HINT_RE.test(text))) hits += 1;
      }
    } catch { /* 忽略 */ }
    return hits;
  }

  /**
   * 判定"上下文已满"。必须连续两次命中（间隔 ≥3s）才算，
   * 一次误判就把整节课跳走是不可接受的；单次疑似 15 秒后自动忘掉。
   */
  function detectContextLimit() {
    if (S.limitSuspectAt && now() - S.limitSuspectAt > LIMIT_SUSPECT_TTL_MS) {
      S.limitSuspectAt = 0;
      S.limitSuspectCount = 0;
    }
    if (!scanLimitText()) return false;
    if (!S.limitSuspectAt || now() - S.limitSuspectAt >= LIMIT_CONFIRM_GAP_MS) {
      if (S.limitSuspectCount >= 1 && S.limitSuspectAt && now() - S.limitSuspectAt >= LIMIT_CONFIRM_GAP_MS) {
        // 第二次命中：确认
        S.limitSuspectCount = 2;
        S.limitSuspectAt = now();
        return true;
      }
      S.limitSuspectAt = now();
      S.limitSuspectCount = 1;
      log('info', '疑似出现上下文上限提示，等待二次确认');
      return false;
    }
    return false;
  }

  /** 切走之前把还没发出去的这段抢救一下：点「转录并发送」，让它跟着旧会话发出去。 */
  function rescuePendingSegment() {
    const p = S.pending;
    if (!p) return true;
    const dispatched = click('transcribeSend') || click('send');
    if (dispatched) {
      log('warn', '会话即将切换，已补发未发送的段落，本段不再计入新会话');
      return true;
    }
    log('warn', '会话切换时第 ' + p.seg.index + ' 段还没发出去，且找不到发送按钮——这段内容丢了');
    return false;
  }

  /** 优先点侧边栏的「新聊天」，点不到才退回落地点首页；域名一律动态取。 */
  function openNewChat() {
    if (gemini) return gemini.openNewChat();
    try {
      const candidates = Array.from(document.querySelectorAll('a[href="/"], a[href="' + location.origin + '/"]'));
      for (const node of candidates) {
        if (node && typeof node.click === 'function') { node.click(); return true; }
      }
      const byLabel = Array.from(document.querySelectorAll('a, button'));
      for (const node of byLabel) {
        const label = String(node.getAttribute('aria-label') || node.innerText || node.textContent || '');
        if (/新聊天|新的聊天|New chat/i.test(label)) {
          node.click();
          return true;
        }
      }
    } catch { /* 落到下面的硬跳转 */ }
    try {
      location.href = location.origin + '/';
      return true;
    } catch { /* 忽略 */ }
    return false;
  }

  /*
   * 把提示词写进输入框并发送。这段文本之后会被 chatTurns() 标成 isInjected，
   * 不会被落盘认领成转录段。
   */
  function queuePromptInjection(reason) {
    if (!S.running || S.state === 'off') return false;
    if (S.settings.autoInjectPrompt === false) return false;
    if (activePrompt || queuedPrompt !== null) return false;
    if (S.injectAt && now() - S.injectAt < INJECT_COOLDOWN_MS) return false;
    if (S.state === 'idle' || S.state === 'waiting') setState('idle');
    log('info', '准备注入提示词（' + reason + '）');
    const timer = setTimeout(() => {
      syncRecordingRoute();
      if (queuedPrompt !== timer) return;
      queuedPrompt = null;
      if (!S.running) return;
      injectPrompt().catch(() => {});
    }, INJECT_SETTLE_MS);
    queuedPrompt = timer;
    return true;
  }

  function effectiveSessionPrompt() {
    return String(gemini
      ? S.settings.geminiSessionPrompt ?? window.__gadGeminiSessionPrompt(S.settings.language)
      : S.settings.newSessionPrompt || '').trim();
  }

  async function injectPrompt() {
    syncRecordingRoute();
    if (activePrompt) return false;
    const text = effectiveSessionPrompt();
    if (!text) {
      log('warn', '提示词为空，跳过注入');
      return false;
    }
    if (queuedPrompt !== null) clearTimeout(queuedPrompt);
    queuedPrompt = null;
    const job = {};
    activePrompt = job;
    const isCurrent = () => {
      syncRecordingRoute();
      return activePrompt === job;
    };
    S.injectAt = now();
    S.injectedText = text;
    try {
      const composer = await waitForComposer(INJECT_COMPOSER_WAIT_MS, isCurrent);
      if (!isCurrent()) return false;
      if (!composer) {
        log('warn', '找不到输入框，提示词没注入');
        return false;
      }
      // 输入框里还有别的文字（上一段没发干净的转录），先清掉，否则会跟提示词粘在一起
      const before = String(composer.innerText || composer.textContent || '').trim();
      if (before) {
        composer.focus();
        try { document.execCommand('selectAll', false, null); document.execCommand('delete', false, null); } catch { /* 忽略 */ }
        if (String(composer.innerText || composer.textContent || '').trim()) {
          composer.textContent = '';
          composer.dispatchEvent(new InputEvent('input', { bubbles: true }));
        }
        await sleep(120);
        if (!isCurrent()) return false;
      }
      let written = false;
      try {
        composer.focus();
        // execCommand 是这条路径上唯一能让 ProseMirror 认账的写入方式
        written = document.execCommand('insertText', false, text);
      } catch { written = false; }
      const has = String(composer.innerText || composer.textContent || '').includes(text);
      if (!written || !has) {
        // 退路：直接写内容再补一个 input 事件，让 React/ProseMirror 同步状态
        try {
          composer.textContent = text;
          composer.dispatchEvent(new InputEvent('input', { bubbles: true, data: text }));
        } catch { /* 忽略 */ }
      }
      /*
       * 发送按钮不是写完就立刻在的：实测要等页面把输入框状态同步过去（几十到几百毫秒）。
       * 早先固定 sleep(400) 再点一次，点空就放弃，于是提示词永远留在输入框里，
       * 等下一段录音的补发把它连同转录一起送出去——这就是"第二轮才发"的由来。
       */
      const sendDeadline = now() + INJECT_SEND_WAIT_MS;
      let sent = false;
      while (!sent && now() < sendDeadline) {
        if (!isCurrent()) return false;
        if (click('send')) sent = true;
        else await sleep(150);
      }
      if (!sent) {
        log('warn', '提示词已写入，但「发送」按钮一直没出现，请手动发送');
        return false;
      }
      // 等输入框真的清空，确认这条发出去了
      const clearDeadline = now() + INJECT_SEND_WAIT_MS;
      let cleared = false;
      while (!cleared && now() < clearDeadline) {
        await sleep(150);
        if (!isCurrent()) return false;
        const pm = gemini ? gemini.composer() : chatgptComposer();
        cleared = !pm || !String(pm.innerText || pm.textContent || '').trim();
      }
      log('ok', (gemini ? '已向 Gemini 提交本会话处理规则' : '已在新会话注入提示词，请等待 ChatGPT 回忆任务要求') + (cleared ? '' : '（文字还在输入框里，可能没发出去）'));
      // 发出去之后再压一小会儿：让 GPT 真正开始回答，避免紧接着开录把答话录进去
      await sleep(INJECT_POST_WAIT_MS);
      return cleared;
    } finally {
      if (activePrompt === job) activePrompt = null;
    }
  }

  /** 等输入框出现（新会话刚加载时它比别的东西晚一步）。 */
  async function waitForComposer(timeoutMs, isCurrent) {
    const deadline = now() + Math.max(500, Number(timeoutMs) || 0);
    while (isCurrent()) {
      const pm = gemini ? gemini.composer() : chatgptComposer();
      if (pm) return pm;
      if (now() >= deadline) return null;
      await sleep(120);
    }
    return null;
  }

  /** 检测到上下文满之后的整套动作：抢救未发送段 → 跳新会话 → 记冷却。 */
  function jumpToNewSession() {
    if (S.pending) rescuePendingSegment();
    log('warn', '检测到上下文已满，自动跳转新会话');
    S.jumpedAt = now();
    S.limitSuspectAt = 0;
    S.limitSuspectCount = 0;
    S.pending = null;
    S.segment = null;
    expectedNewChat = true;
    if (!openNewChat()) {
      expectedNewChat = false;
      log('error', '跳转新会话失败：既没有「新聊天」入口，也无法改写地址');
    }
    syncRecordingRoute();
    if (S.running) setState('idle');
  }

  // 主循环里每轮问一次：满了就跳，跳完有 45 秒冷却，不会连跳
  function maybeHandleContextLimit() {
    if (!S.running || S.state === 'off') return;
    if (S.jumpedAt && now() - S.jumpedAt < JUMP_COOLDOWN_MS) return;
    if (!detectContextLimit()) return;
    // 开关关掉时也照样检测：只提醒，不跳转，别让整节课悄悄卡死
    if (S.settings.autoJumpNewSession === false) {
      if (now() - (S.limitWarnedAt || 0) > 60000) {
        S.limitWarnedAt = now();
        log('warn', '上下文似乎已满，自动跳转已关闭，请手动开一个新会话');
      }
      return;
    }
    jumpToNewSession();
  }

  function syncRecordingRoute(navigationType) {
    const path = location.pathname;
    if (path === recordingPath) {
      recordingHref = location.href;
      return;
    }
    const manualNavigation = navigationType === 'traverse' ||
      (openChatIntent?.path === path && now() - openChatIntent.at <= FIRST_SUBMISSION_ROUTE_WAIT_MS);
    const sameScope = routeScopePrefix(recordingPath) === routeScopePrefix(path);
    const firstSubmission = sameScope && isNewChatUrl(recordingPath) && conversationIdFromHref(location.href) &&
      rootSubmissionAt && now() - rootSubmissionAt <= FIRST_SUBMISSION_ROUTE_WAIT_MS && !manualNavigation;
    // ChatGPT may briefly put its optimistic conversation ID in the URL before
    // replacing it with the server ID. Only a local ID created by our own send qualifies.
    const provisionalResolved = !gemini && sameScope && ownedProvisionalPath === recordingPath &&
      navigationType !== 'traverse' && !manualNavigation &&
      !!conversationIdFromHref(location.href) && !isProvisionalConversationPath(path);
    const continuedJump = S.running && expectedNewChat && isNewChatUrl(location.href) &&
      now() - S.jumpedAt < JUMP_COOLDOWN_MS && !manualNavigation;
    const oldHref = recordingHref;
    recordingPath = path;
    recordingHref = location.href;
    saveRouteVisit += 1;
    rootSubmissionAt = 0;
    openChatIntent = null;
    expectedNewChat = false;
    pageStartupAllowed = false;
    ownedProvisionalPath = '';
    if (firstSubmission) {
      migrateRootQueueJobs(oldHref, location.href);
      if (!gemini && isProvisionalConversationPath(path)) ownedProvisionalPath = path;
      return;
    }
    if (provisionalResolved) {
      migrateRootQueueJobs(oldHref, location.href, true);
      return;
    }

    routeMic = { pending: 0 };
    try { S.sourceNode?.disconnect(); } catch { /* 忽略 */ }
    try { S.analyser?.disconnect(); } catch { /* 忽略 */ }
    S.sourceNode = null;
    S.analyser = null;
    S.buffer = null;
    S.micReadyAt = 0;
    S.zeroRunSince = 0;
    S.micError = '';
    S.nextStartAt = 0;
    S.injectAt = 0;
    S.injectedText = '';
    S.limitSuspectAt = 0;
    S.limitSuspectCount = 0;
    cancelPromptWork();
    if (!continuedJump) {
      S.jumpedAt = 0;
      stopRecording('会话已切换，自动听写已停止');
      return;
    }

    activeRun = {};
    S.sessionStart = now();
    S.segmentIndex = 0;
    S.pendingComposerText = '';
    setState('waiting');
    queuePromptInjection('上下文已满，进入空白新会话');
  }

  // 在第一页的发送仍等待地址更新时，用户也可能从侧栏打开另一场聊天。
  document.addEventListener('click', (event) => {
    if (!event.isTrusted || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    const link = event.target?.closest?.('a[href]');
    if (link?.origin !== location.origin || (link.target && link.target !== '_self')) return;
    openChatIntent = { path: link.pathname, at: now() };
  }, true);
  window.navigation?.addEventListener('currententrychange', (event) => syncRecordingRoute(event.navigationType));

  let lastHref = location.href;
  S.lastConversationId = conversationIdFromHref(lastHref);
  setInterval(() => {
    syncRecordingRoute();
    if (location.href !== lastHref) {
      lastHref = location.href;
      S.lastConversationId = conversationIdFromHref(lastHref);
      postStatus();
    }
  }, 600);

  /*
   * 全自动：页面加载后如果"自动开始"是开的，就自己跑起来，不需要人点任何东西。
   * 等 5 秒是为了让界面侧把用户存的设置送过来（界面比页面脚本晚一步加载）。
   *
   * 必须同时看到 autoStartPreferenceSet 才认：旧版默认就是开，凡是存过设置的人
   * 都被动带上了 autoStart:true，光看 autoStart 会让老用户升级后照样自己开录。
   */
  setTimeout(() => {
    syncRecordingRoute();
    if (pageStartupAllowed && document.visibilityState !== 'hidden' && S.settings.autoStart && S.settings.autoStartPreferenceSet === true) {
      api.start('自动开始', true);
    }
  }, 5000);

  loop();
  post('ready', { version: S.version });
  log('info', '页面探针已就绪');
})();
