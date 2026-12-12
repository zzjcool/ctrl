const state = {
  name: "",
  auth: { required: false, authenticated: true, checked: false, locked: false, busy: false },
  autonomyPaused: null,
  autonomyBusy: false,
  turn: { running: false },
  resumePoint: null,
  eventCount: 0,
  lastActivity: "",

  workerCount: 0,

  workersLoaded: false,

  workerJobs: [],

  jobsError: false,

  jobs: new Map(),

  jobCards: [],

  since: 0,

  oldest: null,

  seen: new Set(),

  rows: [],

  tools: new Map(),
  partialEl: null,
  optimisticRows: [],
  thinkingEl: null,
  loaded: false,
  exhausted: false,
  loadingEarlier: false,
  sending: false,
  aborting: false,
  inbox: null,

  optimisticUntil: 0,
  connected: null,
  streamLive: false,
  errors: 0,
  stickToBottom: true,
  lastTimelineScrollTop: 0,
  pendingNewCount: 0,
  jumpPillFrame: 0,
  pillAnchorTop: null,

  focus: [],

  focusLoaded: false,

  focusError: false,

  focusCollapsed: new Set(),

  focusUnread: 0,

  focusWaiting: 0,

  onFocusTally: null,

  memoryCount: null,

  selfEdit: null,
  proposalOpen: null,
  workersMax: null,
  scheduler: null,

  devMode: false,

  windowChars: null,
  windowStart: null,

  drawerQuery: "",

  drawerAll: true,
  memories: [],
  memoriesLoaded: false,
  memoriesError: "",

  proposals: [],

  proposalsLoaded: false,

  proposalsError: false,

  proposalsSignature: "",

  proposalDetailOpen: false,

  proposalDetailId: "",

  proposalDetail: null,

  proposalDiff: "",

  proposalDetailError: "",

  proposalBusy: false,

  proposalApplyState: "",

  proposalNote: "",

  proposalView: "detail",

  timeline: null,

  timelineLoaded: false,

  timelineError: "",

  timelineBusy: false,

  rollbackArmed: "",

  proposalDiscardArmed: "",

  rollbackBusy: false,

  rollbackNote: "",

  settings: [],

  settingsLoaded: false,

  settingsAdvanced: false,

  settingsFolded: [],

  settingsDrafts: {},

  settingsNotesOpen: {},

  settingsError: "",

  settingsClamped: [],

  settingsBusy: false,
}

const els = {
  name: document.getElementById("agent-name"),
  events: document.getElementById("status-events"),
  last: document.getElementById("status-last"),
  workers: document.getElementById("status-workers"),
  devModeToggle: document.getElementById("dev-mode-toggle"),
  devModeValue: document.getElementById("dev-mode-value"),
  proposalBlock: document.getElementById("proposal-block"),
  memoryItem: document.getElementById("status-memory-item"),
  memoryValue: document.getElementById("status-memory"),
  windowItem: document.getElementById("status-window-item"),
  windowValue: document.getElementById("status-window"),
  resume: document.getElementById("status-resume"),
  selfEditItem: document.getElementById("status-selfedit-item"),
  selfEditValue: document.getElementById("status-selfedit"),
  proposalsItem: document.getElementById("status-proposals-item"),
  proposalsValue: document.getElementById("status-proposals"),
  schedulerItem: document.getElementById("status-scheduler-item"),
  schedulerValue: document.getElementById("status-scheduler"),
  panelToggle: document.getElementById("panel-toggle"),
  aside: document.getElementById("aside"),
  panelDot: document.getElementById("panel-dot"),
  sideClose: document.getElementById("side-close"),
  panelBackdrop: document.getElementById("panel-backdrop"),
  connDot: document.getElementById("conn-dot"),
  connText: document.getElementById("conn-text"),
  barConn: document.getElementById("bar-conn"),
  timeline: document.getElementById("timeline"),
  rows: document.getElementById("rows"),
  jumpPill: document.getElementById("jump-pill"),
  jumpPillCount: document.getElementById("jump-pill-count"),
  empty: document.getElementById("empty"),
  emptyLine: document.getElementById("empty-line"),
  loadWrap: document.getElementById("load-earlier-wrap"),
  loadBtn: document.getElementById("load-earlier"),
  loadEnd: document.getElementById("load-earlier-end"),
  composer: document.getElementById("composer"),
  composerBox: document.getElementById("composer-box"),
  composerLine: document.getElementById("composer-line"),
  composerAttach: document.getElementById("composer-attach"),
  composerProgress: document.getElementById("composer-progress"),
  composerProgressBar: document.getElementById("composer-progress-bar"),
  composerProgressText: document.getElementById("composer-progress-text"),
  input: document.getElementById("input"),
  attach: document.getElementById("attach"),
  file: document.getElementById("file"),
  send: document.getElementById("send"),
  runPanel: document.getElementById("run-panel"),
  statusTitle: document.getElementById("status-title"),
  statusClock: document.getElementById("status-clock"),
  statusRate: document.getElementById("status-rate"),
  timer: document.getElementById("timer"),
  turnClock: document.getElementById("turn-clock"),
  turnTimer: document.getElementById("turn-timer"),
  stopButton: document.getElementById("stop-button"),
  queueBar: document.getElementById("queue-bar"),
  queueCount: document.getElementById("queue-count"),
  queueText: document.getElementById("queue-text"),
  queueCancel: document.getElementById("queue-cancel"),
  toast: document.getElementById("toast"),
  focusCount: document.getElementById("focus-count"),
  focusDot: document.getElementById("focus-dot"),
  focusForm: document.getElementById("focus-add"),
  focusInput: document.getElementById("focus-input"),
  focusList: document.getElementById("focus-list"),
  focusWait: document.getElementById("focus-wait"),
  focusWaitHead: document.getElementById("focus-wait-head"),
  focusUnreadHead: document.getElementById("focus-unread-head"),
  focusUnreadTitle: document.getElementById("focus-unread-title"),
  focusUnreadAll: document.getElementById("focus-unread-all"),
  focusUnreadList: document.getElementById("focus-unread"),
  focusUnreadPill: document.getElementById("focus-unread-pill"),
  focusMore: document.getElementById("focus-more"),
  focusEmpty: document.getElementById("focus-empty"),
  focusError: document.getElementById("focus-error"),
  focusAnswered: document.getElementById("focus-answered"),
  focusAnsweredToggle: document.getElementById("focus-answered-toggle"),
  focusAnsweredList: document.getElementById("focus-answered-list"),
  workerCount: document.getElementById("worker-count"),
  workerList: document.getElementById("worker-list"),
  workerEmpty: document.getElementById("worker-empty"),
  workerError: document.getElementById("worker-error"),
  observeStamp: document.getElementById("observe-stamp"),
  observeVerdict: document.getElementById("observe-verdict"),
  observeChecks: document.getElementById("observe-checks"),
  observeCost: document.getElementById("observe-cost"),
  observeHit: document.getElementById("observe-hit"),
  observeTrend: document.getElementById("observe-trend"),
  observeTokens: document.getElementById("observe-tokens"),
  observeBudget: document.getElementById("observe-budget"),
  observeChart: document.getElementById("observe-chart"),
  observeKinds: document.getElementById("observe-kinds"),
  observeNotes: document.getElementById("observe-notes"),
  observeFunnel: document.getElementById("observe-funnel"),
  observeTicks: document.getElementById("observe-ticks"),
  observeSkipped: document.getElementById("observe-skipped"),
  observePump: document.getElementById("observe-pump"),
  observePumpFlag: document.getElementById("observe-pump-flag"),
  observeHeartbeat: document.getElementById("observe-heartbeat"),
  observeLoops: document.getElementById("observe-loops"),
  observeClock: document.getElementById("observe-clock"),
  observeLag: document.getElementById("observe-lag"),
  observeSlow: document.getElementById("observe-slow"),
  observeReads: document.getElementById("observe-reads"),
  observeRing: document.getElementById("observe-ring"),
  observeCache: document.getElementById("observe-cache"),
  observeRecalc: document.getElementById("observe-recalc"),
  observeQueue: document.getElementById("observe-queue"),
  observeQueueError: document.getElementById("observe-queue-error"),
  observeStorage: document.getElementById("observe-storage"),
  observeWorkers: document.getElementById("observe-workers"),
  observeGit: document.getElementById("observe-git"),
  observeWindow: document.getElementById("observe-window"),
  observeAnomalies: document.getElementById("observe-anomalies"),
  observeEmpty: document.getElementById("observe-empty"),
  observeError: document.getElementById("observe-error"),
  memoryBtn: document.getElementById("open-memory"),
  memoryBtnCount: document.getElementById("memory-btn-count"),
  drawerSum: document.getElementById("drawer-sum"),
  drawerForm: document.getElementById("drawer-search"),
  drawerQuery: document.getElementById("drawer-query"),
  drawerAll: document.getElementById("drawer-all"),
  memoryList: document.getElementById("memory-list"),
  memoryProposals: document.getElementById("memory-proposals"),
  memoryEmpty: document.getElementById("memory-empty"),
  memoryError: document.getElementById("memory-error"),
  proposalCount: document.getElementById("proposal-count"),
  proposalList: document.getElementById("proposal-list"),
  proposalEmpty: document.getElementById("proposal-empty"),
  proposalError: document.getElementById("proposal-error"),
  proposalBadge: document.getElementById("proposal-badge"),
  proposalFoot: document.getElementById("proposal-foot"),
  proposalBody: document.getElementById("proposal-body"),
  proposalApply: document.getElementById("proposal-apply"),
  proposalDiscard: document.getElementById("proposal-discard"),
  proposalNote: document.getElementById("proposal-note"),
  proposalViewDetail: document.getElementById("proposal-view-detail"),
  proposalViewTimeline: document.getElementById("proposal-view-timeline"),
  proposalTimeline: document.getElementById("proposal-timeline"),
  proposalTimelineOpen: document.getElementById("proposal-timeline-open"),
  authDrawer: document.getElementById("auth-drawer"),
  authForm: document.getElementById("auth-form"),
  authToken: document.getElementById("auth-token"),
  authError: document.getElementById("auth-error"),
  authSubmit: document.getElementById("auth-submit"),
  autonomyToggle: document.getElementById("autonomy-toggle"),
  autonomyLabel: document.getElementById("autonomy-label"),
  settingsTools: document.getElementById("settings-tools"),
  settingsError: document.getElementById("settings-error"),
  settingsClamped: document.getElementById("settings-clamped"),
  settingsBody: document.getElementById("settings-body"),
  settingsRail: document.getElementById("settings-rail"),
  settingsRailExpand: document.getElementById("settings-rail-expand"),
  updateRow: document.getElementById("settings-version"),
  updateLine: document.getElementById("settings-version-line"),
  updateInstall: document.getElementById("settings-version-install"),
}

export { state, els }
