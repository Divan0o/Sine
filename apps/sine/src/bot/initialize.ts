import { JobCli } from "./cli.ts";
import { need, unavailable } from "./guards.ts";
import type { BotEngine } from "./orchestrator.ts";
import type { Projects } from "./worktree.ts";

// A nullable service must not retain any leases until the app eventually exits.
// acquireRelease in the RPC layer still owns normal shutdown and interruption.
export async function initialize(
  engine: BotEngine,
  projects: Projects | null,
  tool: string,
  refresh: (signal: AbortSignal) => Promise<void>,
  signal: AbortSignal,
) {
  let started = false;
  try {
    need(projects, unavailable);
    engine.projects = projects;
    // A trial stays queued until the first claim. Its root is already
    // running once consent commits, so cold recovery must refresh then.
    // Waiting roots and reserved children alone need no provider.
    const pending = engine.s.get<{ refresh: number }>(
      `SELECT max(CASE WHEN t.engine='model' AND t.status='queued'
                        AND j.status IN ('needs_approval','queued') THEN 0 ELSE 1 END) refresh
       FROM job_runs j LEFT JOIN harness_trials t ON t.root_job_id=j.root_job_id
       WHERE j.status IN ('queued','running','needs_approval','needs_verification')
       HAVING count(*)>0`,
    );
    if (pending?.refresh) await refresh(signal);
    need(!signal.aborted && !engine.closing, unavailable);
    if (tool) {
      const cli = new JobCli(engine, tool, refresh);
      engine.cli = cli;
      await cli.listen();
      if (signal.aborted || engine.closing) {
        cli.close();
        return false;
      }
    }
    if (pending) engine.recover();
    engine.cleanup.recover(engine);
    started = true;
    return true;
  } finally {
    if (!started) engine.close();
  }
}
