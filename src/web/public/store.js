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
  queued: null,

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

  questions: [],

  questionsLoaded: false,

  questionsBusy: false,

  questionsError: false,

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
  queueText: document.getElementById("queue-text"),
  queueCancel: document.getElementById("queue-cancel"),
  hint: document.getElementById("composer-hint"),
  toast: document.getElementById("toast"),
  focusCount: document.getElementById("focus-count"),
  focusMenuTrigger: document.getElementById("focus-menu-trigger"),
  focusForm: document.getElementById("focus-add"),
  focusInput: document.getElementById("focus-input"),
  focusList: document.getElementById("focus-list"),
  focusMore: document.getElementById("focus-more"),
  focusEmpty: document.getElementById("focus-empty"),
  focusError: document.getElementById("focus-error"),
  inboxBlock: document.getElementById("inbox-block"),
  inboxEmpty: document.getElementById("inbox-empty"),
  statusInboxItem: document.getElementById("status-inbox-item"),
  statusInbox: document.getElementById("status-inbox"),
  inboxCount: document.getElementById("inbox-count"),
  inboxList: document.getElementById("inbox-list"),
  inboxError: document.getElementById("inbox-error"),
  workerCount: document.getElementById("worker-count"),
  workerList: document.getElementById("worker-list"),
  workerEmpty: document.getElementById("worker-empty"),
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
