import { DEFAULT_AGENT } from "../server/agents.ts"
import {
  DEFAULT_HEARTBEAT_IDLE_MINUTES,
  DEFAULT_HEARTBEAT_MAX_PER_DAY,
  DEFAULT_HEARTBEAT_TOKEN_BUDGET,
} from "../server/heartbeat.ts"
import { DEFAULT_HOST, DEFAULT_PORT, DEFAULT_REASONING_EFFORT } from "../server/server.ts"
import {
  DEFAULT_JOB_TIMEOUT_MINUTES,
  DEFAULT_MAX_WORKERS,
  DEFAULT_PI_BIN,
  DEFAULT_STALL_MINUTES,
} from "../jobs/runner.ts"
import { REASONING_EFFORT_VALUES } from "../engine/llm.ts"

export const USAGE = `ctrl — one named agent, one log, one workspace.

Usage:
  ctrl [serve] [options]
  ctrl status [--json]
  ctrl log [--tail <n>] [--json]
  ctrl say <text> [--json]
  ctrl abort [--json]
  ctrl counts [--json]
  ctrl jobs ls [--state <state>] [--json]
  ctrl jobs show <id> [--lines <n>] [--json]
  ctrl jobs stop <id> [--json]
  ctrl focus ls [--state <state>] [--json]
  ctrl focus show <id> [--json]
  ctrl focus done <id> [--json]
  ctrl mem search <query> [--json]
  ctrl mem ls [--json]
  ctrl proposals ls [--json]
  ctrl proposals show <id> [--json]
  ctrl proposals apply <id> [--json]
  ctrl proposals discard <id> [--json]
  ctrl settings ls [--json]
  ctrl settings get <key> [--json]
  ctrl settings set <key> <value> [--json]
  ctrl doctor [--json]
  ctrl auth status [--json]
  ctrl agent list [--root <dir>] [--json]
  ctrl agent new <name> [--model <id>] [--root <dir>] [--json]
  ctrl agent rm <name> [--root <dir>] [--purge]
  ctrl compaction [--force] [--json] [--agent <name>] [--root <dir>]
  ctrl update [--yes] [--json]
  ctrl --help | --version

Server commands — they talk HTTP to a ctrl that is already running:
  status             model, turn state, open focus and running jobs in one breath
  log                the conversation tail, one line per event (--tail <n>, default 20)
  say <text>         hand the agent a message, the same queue the composer fills
  abort              stop the turn that is running now
  counts             focus, workers, open changes and memories, as the panel's rail shows them

Jobs commands:
  ls                 every job with its state, elapsed time and task (--state filters one)
  show <id>          one job plus the tail of its output (--lines <n>, default 40)
  stop <id>          stop a queued or running job

Focus commands:
  ls                 every open focus item, id and state first (--state filters one state)
  show <id>          one focus item with what blocks it and the jobs under it
  done <id>          mark a focus item done, the same DELETE the panel sends

Memory commands:
  search <query>     what the agent remembers about a phrase, newest hit first
  ls                 the newest memories with their id, kind, state and text

Proposal commands:
  ls                 every self-edit proposal with its state and diffstat
  show <id>          one proposal, its metadata and its diff
  apply <id>         merge the proposal; ctrl restarts itself afterwards
  discard <id>       throw the proposal away without touching the branch

Settings commands:
  ls                 every setting with its current value, marked when it was set
  get <key>          one setting with its fallback, range or options
  set <key> <value>  write one setting; integer settings go out as JSON numbers

Doctor command:
  doctor             the read-only diagnostic snapshot: workers, flakes, prompt
                     cache, git hygiene, loop lag, slow ops and event reads

Auth command:
  status             whether this server wants a token, and whether this one
                     is accepted (exit 1 when it is required and this one is not)

Where the server commands point:
  --host <addr>      the server to talk to (default $CTRL_HOST, else 127.0.0.1)
  --port <n>         its port (default $CTRL_PORT, else ${DEFAULT_PORT})
  CTRL_TOKEN         bearer token; failing that ~/.ctrl/token; with neither the
                     request goes out anonymous
  --json             print the endpoint's response unchanged, instead of a summary

Serve options:
  --agent <name>     the agent to serve (default ${DEFAULT_AGENT}); its directory
                     is created on first start
  --root <dir>       where agents live (default $CTRL_ROOT or ~/.ctrl)
  --workspace <dir>  directory the agent works in (default: current directory)
  --pi-bin <path>    the pi binary a worker is spawned as (default ${DEFAULT_PI_BIN})
  --pi-provider <p>  provider a worker passes to pi (default: whatever pi is
                     configured to use)
  --max-workers <n>  how many workers may run at once when the settings page
                     has no value yet (default ${DEFAULT_MAX_WORKERS}; settings win)
  --job-timeout <m>  kill a worker that has run longer than m minutes, and report it
                     (default ${DEFAULT_JOB_TIMEOUT_MINUTES}; 0 = no limit; settings win)
  --stall-minutes <m>
                     kill a worker that wrote nothing to its log for m minutes
                     (default ${DEFAULT_STALL_MINUTES}; 0 = off; settings win)
  --heartbeat <m>    wake on its own after m idle minutes to look at focus and
                     pending proposals (default ${DEFAULT_HEARTBEAT_IDLE_MINUTES}; 0 = off; settings win)
  --heartbeat-budget <tokens>
                     tokens a day the heartbeat may spend before it goes quiet
                     (default ${DEFAULT_HEARTBEAT_TOKEN_BUDGET}; settings win)
  --heartbeat-max <n>
                     heartbeats per day at most (default ${DEFAULT_HEARTBEAT_MAX_PER_DAY}; 0 = no cap;
                     settings win)
  --model <id>       model for a brand-new log (default workbuddy/deepseek-v4.1-flash,
                     or $PI_DURABLE_MODEL); afterwards the log decides
  --reasoning-effort <level>
                     thinking budget: ${REASONING_EFFORT_VALUES.join("|")}
                     (default ${DEFAULT_REASONING_EFFORT})
  --port <n>         port to listen on (default ${DEFAULT_PORT})
  --host <addr>      address to bind (default $CTRL_HOST, else ${DEFAULT_HOST})
  --help             show this message
  --version          show the version

Agent commands:
  list               every agent under <root>/agents
  new <name>         create <root>/agents/<name>/ and its empty log
  rm <name>          move the directory to <root>/trash/<name>-<stamp>/
                     (--purge deletes it for real)

Compaction command:
  compaction         run one memory compaction pass now against the agent's memory
                     database — the same pass the server's background loop runs once
                     the library holds raw memories and the agent has been idle. When
                     a server owns the agent home the pass runs there through POST
                     /api/compaction; otherwise it runs in this process, and either
                     way only one writer touches the directory. --force skips the
                     idle gate and the failure backoff; --json prints the run summary
                     as JSON.
`
