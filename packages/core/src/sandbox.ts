/**
 * Where a session's processes run when it is isolated: the agent, its tool commands and setup
 * all start inside the session's container instead of on the host.
 */
export interface Sandbox {
  /**
   * Turns a host command into one that runs inside the sandbox. Environment values travel in
   * the returned environment (the container runtime reads them from there), never on the command
   * line, so they do not show up in process listings.
   */
  wrap(
    command: string,
    args: string[],
    opts: { cwd?: string | undefined; env: Record<string, string | undefined> },
  ): { command: string; args: string[]; env: Record<string, string> };
  /** For logs and the session page, e.g. "container everlit-01J… (node:22-bookworm)". */
  describe: string;
}
