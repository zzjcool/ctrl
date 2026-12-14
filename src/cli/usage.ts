import { DEFAULT_PORT } from "../server/server.ts"
import { AGENT_COMMANDS_DOC, COMPACTION_DOC, SERVE_OPTIONS_DOC } from "./usage-serve.ts"

export const USAGE = `ctrl — one named agent, one log, one workspace.

Usage:
  ctrl [serve] [options]
  ctrl status [--json]
  ctrl log [--tail <n>] [--json]
  ctrl attach [--tail <n>] [--json]
  ctrl observe [--days <n>] [--json]
  ctrl say <text> [--idempotency-key <key>] [--json]
  ctrl abort [--json]
  ctrl inbox [--json]
  ctrl inbox cancel <seq> [--json]
  ctrl counts [--json]
  ctrl jobs ls [--state <state>] [--json]
  ctrl jobs show <id> [--lines <n>] [--json]
  ctrl jobs stop <id> [--json]
  ctrl jobs steer <id> <text> [--follow-up] [--json]
  ctrl focus ls [--state <state>] [--unread] [--json]
  ctrl focus show <id> [--json]
  ctrl focus done <id> [--json]
  ctrl focus amend <id> [--redirect] <text> [--json]
  ctrl focus say <id> <text> [--redirect] [--json]
  ctrl focus logs <id> [--json]
  ctrl focus drop <id> <reason> [--json]
  ctrl focus reopen <id> [--json]
  ctrl focus ack <id> [--json]
  ctrl focus ack --all [--json]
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
  ctrl auth login [--json]
  ctrl auth status [--json]
  ctrl agent list [--root <dir>] [--json]
  ctrl agent new <name> [--model <id>] [--root <dir>] [--json]
  ctrl agent rm <name> [--root <dir>] [--purge]
  ctrl compaction [--force] [--json] [--agent <name>] [--root <dir>]
  ctrl backup [--out <file>] [--json] [--agent <name>] [--root <dir>]
  ctrl restore <archive> [--force] [--json] [--agent <name>] [--root <dir>]
  ctrl update [--yes] [--json]
  ctrl --help | --version

Server commands — they talk HTTP to a ctrl that is already running:
  status             model, turn state, open focus and running jobs in one breath
  log                the conversation tail, one line per event (--tail <n>, default 20)
  attach             follow the event stream and print what lands; Ctrl-C ends it
                     (--tail <n> prints the last n events first, --json writes one
                     JSON object per line, exit 1 when the stream cannot be opened)
  observe            the observe readout as one summary — verdict, cost, workers,
                     scheduler, memory, latency, disk and anomalies (--days <n> sets
                     the window the readout covers, default 14, at most 90; exit 1
                     when the verdict says fail)
  say <text>         hand the agent a message, the same queue the composer fills
                     (--idempotency-key <key> makes a resend land on the same seq)
  abort              stop the turn that is running now; messages queued behind it stay
  inbox              what still waits to be consumed (seq, time, text)
  inbox cancel <seq> drop one message that has not been consumed yet
  counts             focus, workers, open changes and memories, as the panel's rail shows them

Jobs commands:
  ls                 every job with its state, elapsed time and task (--state filters one)
  show <id>          one job plus the tail of its output (--lines <n>, default 40)
  stop <id>          stop a queued or running job
  steer <id> <text>  add an instruction to a running worker (--follow-up waits for its
                     current run to end; without it the instruction cuts into the run)

Focus commands:
  ls                 every open focus item, id and state first (--state filters one state;
                     --unread lists only delivered items no one has acknowledged yet)
  show <id>          one focus item with what blocks it, its jobs and its delivery ledger
  done <id>          mark a focus item done, the same DELETE the panel sends
  amend <id> <text>  add a requirement to a focus item, or overturn it with --redirect;
                     the same POST the panel's 补充需求 sends
  say <id> <text>    send a message straight to the focus actor, or overturn it with
                     --redirect (--json prints the ack and item)
  logs <id>          the actor state and persisted message stream of one focus
  drop <id> <reason> drop a focus item with the reason that settles it
  reopen <id>        reopen a settled focus item so it can run again
  ack <id>           mark one delivered focus item as read
  ack --all          mark every unread delivery as read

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

Backup commands:
  backup             pack agent.json, sessions/, memory.db, store.sqlite, media/
                     and config.json into <root>/backups/<agent>-<stamp>.tar.gz;
                     sqlite files are snapshotted with VACUUM INTO, durable/ stays out
  restore <archive>  put an archive's contents back as the agent home after the
                     events parse and every database passes integrity_check; it
                     refuses while a writer holds the home, and replaces a home
                     that is not empty only with --force

Doctor command:
  doctor             the read-only diagnostic snapshot: workers, flakes, prompt
                     cache, git hygiene, loop lag, slow ops and event reads

Auth command:
  login              print a one-time pairing link, wait for a signed-in browser to
                     approve it, then write the long-term token to ~/.ctrl/auth-token
  status             whether this server wants a token, and whether this one
                     is accepted (exit 1 when it is required and this one is not)

Where the server commands point:
  --host <addr>      the server to talk to (default $CTRL_HOST, else 127.0.0.1)
  --port <n>         its port (default $CTRL_PORT, else ${DEFAULT_PORT})
  CTRL_TOKEN         bearer token; failing that ~/.ctrl/auth-token（兼容 ~/.ctrl/token）; with neither the
                     request goes out anonymous
  --json             print the endpoint's response unchanged, instead of a summary

${SERVE_OPTIONS_DOC}${AGENT_COMMANDS_DOC}${COMPACTION_DOC}`
