const state = {
  name: "",
  auth: { required: false, authenticated: true, checked: false, locked: false, busy: false },
  autonomyPaused: null,
  autonomyBusy: false,
  turn: { running: false },
  resumePoint: null,
  eventCount: 0,

  workerCount: 0,

  workersLoaded: false,

  focusRunning: null,

  focusQueued: null,

  workerRunning: null,

  workerTotal: null,

  workerJobs: [],

  focusActors: [],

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

  answered: [],

  focusLoaded: false,

  focusError: false,

  focusErrorText: "",

  focusFetched: new Map(),

  focusCollapsed: new Set(),

  focusUnread: 0,

  focusMachineFilter: "",

  focusDoneOpen: false,

  focusDoneItems: [],

  focusDoneCursor: null,

  focusDoneTotal: 0,

  focusDoneLoaded: false,

  focusDoneLoading: false,

  focusDoneError: false,

  focusWaiting: 0,

  focusQuery: "",

  focusSearchContext: null,

  focusSearchFinished: [],

  focusSearchArchived: [],

  focusSearchHistoryLoaded: false,

  focusSearchHistoryLoading: false,

  focusSearchHistoryError: false,

  onFocusTally: null,

  memoryCount: null,

  selfEdit: null,
  proposalOpen: null,

  devMode: false,

  windowChars: null,
  windowStart: null,

  drawerQuery: "",

  drawerAll: true,
  memoryState: "",
  memories: [],
  memoriesLoaded: false,
  memoriesLoading: false,
  memoriesError: "",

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
  workers: document.getElementById("status-workers"),

  focusStatus: document.getElementById("status-focus"),
  speedItem: document.getElementById("status-speed-item"),
  speed: document.getElementById("status-speed"),
  devModeToggle: document.getElementById("dev-mode-toggle"),
  devModeValue: document.getElementById("dev-mode-value"),
  memoryItem: document.getElementById("status-memory-item"),
  memoryValue: document.getElementById("status-memory"),
  windowItem: document.getElementById("status-window-item"),
  windowValue: document.getElementById("status-window"),
  resume: document.getElementById("status-resume"),
  selfEditItem: document.getElementById("status-selfedit-item"),
  selfEditValue: document.getElementById("status-selfedit"),
  proposalsItem: document.getElementById("status-proposals-item"),
  proposalsValue: document.getElementById("status-proposals"),
  panelToggle: document.getElementById("panel-toggle"),
  aside: document.getElementById("aside"),
  panelDot: document.getElementById("panel-dot"),
  sideClose: document.getElementById("side-close"),
  panelBackdrop: document.getElementById("panel-backdrop"),
  barConn: document.getElementById("bar-conn"),
  loadState: document.getElementById("load-state"),
  loadStateText: document.getElementById("load-state-text"),
  loadStateDetail: document.getElementById("load-state-detail"),
  loadStateDetailText: document.getElementById("load-state-detail-text"),
  loadStateRetry: document.getElementById("load-state-retry"),
  timeline: document.getElementById("timeline"),
  rows: document.getElementById("rows"),
  jumpPill: document.getElementById("jump-pill"),
  jumpPillCount: document.getElementById("jump-pill-count"),
  empty: document.getElementById("empty"),
  emptyLine: document.getElementById("empty-line"),
  composer: document.getElementById("composer"),
  composerBox: document.getElementById("composer-box"),
  composerLine: document.getElementById("composer-line"),
  composerAttach: document.getElementById("composer-attach"),
  composerProgress: document.getElementById("composer-progress"),
  composerProgressBar: document.getElementById("composer-progress-bar"),
  composerProgressText: document.getElementById("composer-progress-text"),
  composerUploadFailures: document.getElementById("composer-upload-failures"),
  input: document.getElementById("input"),
  hint: document.getElementById("composer-hint"),
  attach: document.getElementById("attach"),
  expand: document.getElementById("expand"),
  file: document.getElementById("file"),
  send: document.getElementById("send"),
  runPanel: document.getElementById("run-panel"),
  statusTitle: document.getElementById("status-title"),
  statusDetail: document.getElementById("status-detail"),
  statusContext: document.getElementById("status-context"),
  statusClock: document.getElementById("status-clock"),
  timer: document.getElementById("timer"),
  stopButton: document.getElementById("stop-button"),
  queueBar: document.getElementById("queue-bar"),
  queueCount: document.getElementById("queue-count"),
  queueText: document.getElementById("queue-text"),
  queueCancel: document.getElementById("queue-cancel"),
  toast: document.getElementById("toast"),
  focusDot: document.getElementById("focus-dot"),
  focusForm: document.getElementById("focus-add"),
  focusInput: document.getElementById("focus-input"),
  focusRole: document.getElementById("focus-role"),
  focusMachine: document.getElementById("focus-machine"),
  focusCwd: document.getElementById("focus-cwd"),
  focusRoleSummary: document.getElementById("focus-role-summary"),
  focusList: document.getElementById("focus-list"),
  focusWait: document.getElementById("focus-wait"),
  focusWaitHead: document.getElementById("focus-wait-head"),
  focusRun: document.getElementById("focus-run"),
  focusRunHead: document.getElementById("focus-run-head"),
  focusQueued: document.getElementById("focus-queued"),
  focusQueuedHead: document.getElementById("focus-queued-head"),
  focusReview: document.getElementById("focus-review"),
  focusReviewHead: document.getElementById("focus-review-head"),
  focusUnreadHead: document.getElementById("focus-unread-head"),
  focusUnreadTitle: document.getElementById("focus-unread-title"),
  focusUnreadAll: document.getElementById("focus-unread-all"),
  focusUnreadList: document.getElementById("focus-unread"),
  focusUnreadPill: document.getElementById("focus-unread-pill"),
  focusPanel: document.getElementById("focus-panel"),
  focusDoneHead: document.getElementById("focus-done-head"),
  focusDoneTitle: document.getElementById("focus-done-title"),
  focusDoneMark: document.getElementById("focus-done-mark"),
  focusDoneToggle: document.getElementById("focus-done-toggle"),
  focusDoneList: document.getElementById("focus-done-list"),
  focusDoneStatus: document.getElementById("focus-done-status"),
  focusDoneEnd: document.getElementById("focus-done-end"),
  focusDoneSentinel: document.getElementById("focus-done-sentinel"),
  focusMore: document.getElementById("focus-more"),
  focusEmpty: document.getElementById("focus-empty"),
  focusError: document.getElementById("focus-error"),
  focusSearch: document.getElementById("focus-search"),
  focusSearchInput: document.getElementById("focus-search-input"),
  focusSearchClear: document.getElementById("focus-search-clear"),
  focusSearchSummary: document.getElementById("focus-search-summary"),
  focusSearchEmpty: document.getElementById("focus-search-empty"),
  focusSearchEmptyText: document.getElementById("focus-search-empty-text"),
  focusSearchReset: document.getElementById("focus-search-reset"),
  focusSearchHistory: document.getElementById("focus-search-history"),
  focusSearchDoneHead: document.getElementById("focus-search-done-head"),
  focusSearchDoneList: document.getElementById("focus-search-done-list"),
  focusSearchArchiveHead: document.getElementById("focus-search-archive-head"),
  focusSearchArchiveList: document.getElementById("focus-search-archive-list"),
  focusMachineFilter: document.getElementById("focus-machine-filter"),
  focusFilterEmpty: document.getElementById("focus-filter-empty"),
  focusFilterEmptyReset: document.getElementById("focus-filter-empty-reset"),
  focusAnswered: document.getElementById("focus-answered"),
  focusAnsweredToggle: document.getElementById("focus-answered-toggle"),
  focusAnsweredList: document.getElementById("focus-answered-list"),
  observeStamp: document.getElementById("observe-stamp"),
  observeHostStamp: document.getElementById("observe-host-stamp"),
  observeHostMachine: document.getElementById("observe-host-machine"),
  observeHostToday: document.getElementById("observe-host-today"),
  observeRange: document.getElementById("observe-range"),
  observeRefresh: document.getElementById("observe-refresh"),
  observeVerdict: document.getElementById("observe-verdict"),
  observeChecks: document.getElementById("observe-checks"),
  observeCost: document.getElementById("observe-cost"),
  observeHit: document.getElementById("observe-hit"),
  observeTrend: document.getElementById("observe-trend"),
  observeTokens: document.getElementById("observe-tokens"),
  observeCostChart: document.getElementById("observe-cost-chart"),
  observeChart: document.getElementById("observe-chart"),
  observeKinds: document.getElementById("observe-kinds"),
  observeNotes: document.getElementById("observe-notes"),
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
  drawerSum: document.getElementById("drawer-sum"),
  drawerForm: document.getElementById("drawer-search"),
  drawerQuery: document.getElementById("drawer-query"),
  drawerAll: document.getElementById("drawer-all"),
  memoryStateFilter: document.getElementById("memory-state-filter"),
  memoryList: document.getElementById("memory-list"),
  memoryWrites: document.getElementById("memory-writes"),
  memoryEmpty: document.getElementById("memory-empty"),
  memoryError: document.getElementById("memory-error"),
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
  settingsSearch: document.getElementById("settings-search"),
  settingsSearchClear: document.getElementById("settings-search-clear"),
  settingsSearchEmpty: document.getElementById("settings-search-empty"),
  updateRow: document.getElementById("settings-version"),
  updateLine: document.getElementById("settings-version-line"),
  updateInstall: document.getElementById("settings-version-install"),
  buildBanner: document.getElementById("build-banner"),
  buildRefresh: document.getElementById("build-banner-refresh"),
  buildLater: document.getElementById("build-banner-later"),
}

export { state, els }
