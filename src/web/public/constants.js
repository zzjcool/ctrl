const API_ROOT = "/api/v1"

const API = "/api/v1/agent"

const JOBS_API = "/api/v1/jobs"

const FOCUS_API = "/api/v1/focus"
const QUESTIONS_API = "/api/v1/questions"
const MEMORIES_API = "/api/v1/memories"
const MEMORY_OPS_API = "/api/v1/memory-ops"

const DEV_MODE_API = "/api/v1/dev-mode"
const SETTINGS_API = "/api/v1/settings"
const UPLOAD_API = "/api/v1/agent/images"
const FILES_API = "/api/v1/agent/files"
const AUTH_STATUS_API = "/api/v1/auth/status"
const AUTH_LOGIN_API = "/api/v1/auth/login"
const AUTONOMY_API = "/api/v1/autonomy"
const ONBOARDING_API = "/onboarding"
const PROVIDERS_API = "/providers"
const AGENT_MESSAGES_API = "/api/v1/agent/messages"

const ROLES_API = "/api/v1/roles"
const CAPABILITIES_API = "/api/v1/capabilities"
const TRIGGERS_API = "/api/v1/triggers"
const MACHINES_API = "/api/v1/machines"
const ROLE_TEMPLATES_API = "/api/v1/roles/templates"

const VERSION_API = "/api/v1/version"

const TAIL = 100
const POLL_RUNNING_MS = 700
const POLL_IDLE_MS = 2500

const POLL_CATCHUP_MS = 60
const POLL_STUCK_MS = 45_000
const POLL_HIDDEN_MS = 30_000
const OPTIMISTIC_USER_TTL_MS = 60_000

const STICK_POLL_MS = 200

const JUMP_PILL_MIN_ROWS = 2

const NEAR_TOP_PX = 320

const MAX_INPUT_HEIGHT = 200

const FOCUS_MAX = 50

const WORKER_TASK_CHARS = 40


const MEMORY_LIMIT = 20

const MEMORY_SEARCH_MS = 320

const AGENT_SNAPSHOT_MS = 5000

const VERSION_POLL_MS = 30_000

export { API_ROOT, API, JOBS_API, FOCUS_API, QUESTIONS_API, MEMORIES_API, MEMORY_OPS_API, DEV_MODE_API, SETTINGS_API, UPLOAD_API, FILES_API, AUTH_STATUS_API, AUTH_LOGIN_API, AUTONOMY_API, ONBOARDING_API, PROVIDERS_API, AGENT_MESSAGES_API, ROLES_API, CAPABILITIES_API, TRIGGERS_API, MACHINES_API, ROLE_TEMPLATES_API, VERSION_API, TAIL, POLL_RUNNING_MS, POLL_IDLE_MS, POLL_CATCHUP_MS, POLL_STUCK_MS, POLL_HIDDEN_MS, OPTIMISTIC_USER_TTL_MS, STICK_POLL_MS, JUMP_PILL_MIN_ROWS, NEAR_TOP_PX, MAX_INPUT_HEIGHT, FOCUS_MAX, WORKER_TASK_CHARS, MEMORY_LIMIT, MEMORY_SEARCH_MS, AGENT_SNAPSHOT_MS, VERSION_POLL_MS }
