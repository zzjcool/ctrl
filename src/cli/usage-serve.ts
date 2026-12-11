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

export const SERVE_OPTIONS_DOC = `Serve options:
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

`

export const AGENT_COMMANDS_DOC = `Agent commands:
  list               every agent under <root>/agents
  new <name>         create <root>/agents/<name>/ and its empty log
  rm <name>          move the directory to <root>/trash/<name>-<stamp>/
                     (--purge deletes it for real)

`

export const COMPACTION_DOC = `Compaction command:
  compaction         run one memory compaction pass now against the agent's memory
                     database — the same pass the server's background loop runs once
                     the library holds raw memories and the agent has been idle. When
                     a server owns the agent home the pass runs there through POST
                     /api/compaction; otherwise it runs in this process, and either
                     way only one writer touches the directory. --force skips the
                     idle gate and the failure backoff; --json prints the run summary
                     as JSON.
`
