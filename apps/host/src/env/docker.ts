import { exec } from '@everlit/core';

/** Runs a repo's services with Docker Compose, one project per repo. */
export interface ServiceRunner {
  available(): Promise<boolean>;
  up(project: string, file: string, projectDir: string, log: (line: string) => void): Promise<void>;
  down(project: string): Promise<void>;
}

export class DockerCompose implements ServiceRunner {
  constructor(private bin = 'docker') {}

  async available(): Promise<boolean> {
    const r = await exec(this.bin, ['info', '--format', '{{.ServerVersion}}'], {
      check: false,
      timeoutMs: 15_000,
    }).catch(() => null);
    return !!r && r.code === 0;
  }

  async up(
    project: string,
    file: string,
    projectDir: string,
    log: (line: string) => void,
  ): Promise<void> {
    const args = [
      'compose',
      '-p',
      project,
      '-f',
      file,
      '--project-directory',
      projectDir,
      'up',
      '-d',
      '--wait',
      '--quiet-pull',
    ];
    log(`$ docker ${args.join(' ')}`);
    const r = await exec(this.bin, args, { check: false, timeoutMs: 15 * 60_000 });
    for (const line of `${r.stdout}${r.stderr}`.split('\n').filter(Boolean)) log(line);
    if (r.code !== 0) throw new Error(`services did not start (docker compose exited ${r.code})`);
  }

  async down(project: string): Promise<void> {
    await exec(this.bin, ['compose', '-p', project, 'down', '--remove-orphans'], {
      check: false,
      timeoutMs: 5 * 60_000,
    });
  }
}
