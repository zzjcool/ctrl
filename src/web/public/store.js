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
  queued: [],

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

  memoryCount: null,
  lastDreamAt: "",

  selfEdit: null,
  proposalOpen: null,
  workersMax: null,
  scheduler: null,

  devMode: false,

  windowChars: null,
  windowStart: null,

  drawerOpen: false,
  drawerQuery: "",

  drawerAll: true,
  memories: [],
  memoriesLoaded: false,
  memoriesError: "",

  proposals: [],

  proposalsLoaded: false,

  proposalsError: false,

  proposalsSignature: "",

  proposalDrawerOpen: false,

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

  rollbackBusy: false,

  rollbackNote: "",

  settingsOpen: false,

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
  composer: document.getElementById("composer"),
  composerBox: document.getElementById("composer-box"),
  input: document.getElementById("input"),
  attach: document.getElementById("attach"),
  file: document.getElementById("file"),
  send: document.getElementById("send"),
  sendLabel: document.getElementById("send-label"),
  runPanel: document.getElementById("run-panel"),
  statusTitle: document.getElementById("status-title"),
  statusClock: document.getElementById("status-clock"),
  statusRate: document.getElementById("status-rate"),
  timer: document.getElementById("timer"),
  stopButton: document.getElementById("stop-button"),
  queueBar: document.getElementById("queue-bar"),
  queueCount: document.getElementById("queue-count"),
  queueText: document.getElementById("queue-text"),
  queueCancel: document.getElementById("queue-cancel"),
  hint: document.getElementById("composer-hint"),
  toast: document.getElementById("toast"),
  focusCount: document.getElementById("focus-count"),
  focusForm: document.getElementById("focus-add"),
  focusInput: document.getElementById("focus-input"),
  focusList: document.getElementById("focus-list"),
  focusWait: document.getElementById("focus-wait"),
  focusWaitHead: document.getElementById("focus-wait-head"),
  focusMore: document.getElementById("focus-more"),
  focusEmpty: document.getElementById("focus-empty"),
  focusError: document.getElementById("focus-error"),
  workerCount: document.getElementById("worker-count"),
  workerList: document.getElementById("worker-list"),
  workerEmpty: document.getElementById("worker-empty"),
  observeStamp: document.getElementById("observe-stamp"),
  observeVerdict: document.getElementById("observe-verdict"),
  observeChecks: document.getElementById("observe-checks"),
  observeCost: document.getElementById("observe-cost"),
  observeDays: document.getElementById("observe-days"),
  observeKinds: document.getElementById("observe-kinds"),
  observeNotes: document.getElementById("observe-notes"),
  observeFunnel: document.getElementById("observe-funnel"),
  observeBudget: document.getElementById("observe-budget"),
  observeTicks: document.getElementById("observe-ticks"),
  observeSkipped: document.getElementById("observe-skipped"),
  observePump: document.getElementById("observe-pump"),
  observePumpFlag: document.getElementById("observe-pump-flag"),
  observeHeartbeat: document.getElementById("observe-heartbeat"),
  observeClock: document.getElementById("observe-clock"),
  observeLag: document.getElementById("observe-lag"),
  observeSlow: document.getElementById("observe-slow"),
  observeReads: document.getElementById("observe-reads"),
  observeRing: document.getElementById("observe-ring"),
  observeDreams: document.getElementById("observe-dreams"),
  observeCache: document.getElementById("observe-cache"),
  observeRecalc: document.getElementById("observe-recalc"),
  observeQueue: document.getElementById("observe-queue"),
  observeQueueError: document.getElementById("observe-queue-error"),
  observeStorage: document.getElementById("observe-storage"),
  observeWorkers: document.getElementById("observe-workers"),
  observeGit: document.getElementById("observe-git"),
  observeAudit: document.getElementById("observe-audit"),
  observeWindow: document.getElementById("observe-window"),
  observeAnomalies: document.getElementById("observe-anomalies"),
  observeEmpty: document.getElementById("observe-empty"),
  observeError: document.getElementById("observe-error"),
  dreamLine: document.getElementById("dream-line"),
  memoryBtn: document.getElementById("open-memory"),
  memoryBtnCount: document.getElementById("memory-btn-count"),
  drawer: document.getElementById("drawer"),
  drawerSum: document.getElementById("drawer-sum"),
  drawerClose: document.getElementById("drawer-close"),
  drawerForm: document.getElementById("drawer-search"),
  drawerQuery: document.getElementById("drawer-query"),
  drawerAll: document.getElementById("drawer-all"),
  memoryList: document.getElementById("memory-list"),
  memoryEmpty: document.getElementById("memory-empty"),
  memoryError: document.getElementById("memory-error"),
  proposalCount: document.getElementById("proposal-count"),
  proposalList: document.getElementById("proposal-list"),
  proposalEmpty: document.getElementById("proposal-empty"),
  proposalError: document.getElementById("proposal-error"),
  proposalDrawer: document.getElementById("proposal-drawer"),
  proposalTitle: document.getElementById("proposal-title"),
  proposalBadge: document.getElementById("proposal-badge"),
  proposalClose: document.getElementById("proposal-close"),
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
  settingsToggle: document.getElementById("settings-toggle"),
  settingsDrawer: document.getElementById("settings-drawer"),
  settingsClose: document.getElementById("settings-close"),
  settingsTools: document.getElementById("settings-tools"),
  settingsError: document.getElementById("settings-error"),
  settingsClamped: document.getElementById("settings-clamped"),
  settingsBody: document.getElementById("settings-body"),
  settingsPanel: document.getElementById("settings-panel"),
  settingsBack: document.getElementById("settings-back"),
  settingsSlot: document.querySelector("#settings-drawer > .drawer-box"),
  updateRow: document.getElementById("update-row"),
  updateLine: document.getElementById("update-line"),
  updateInstall: document.getElementById("update-install"),
  aside: document.getElementById("aside"),
  asideScroll: document.querySelector("#aside .aside-scroll"),
}

export { state, els }
