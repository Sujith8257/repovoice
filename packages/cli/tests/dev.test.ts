import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, afterEach } from 'vitest';
import { runInitCommand } from '../src/commands/init.js';
import { runDoctorCommand } from '../src/commands/doctor.js';
import { runStatusCommand } from '../src/commands/status.js';

describe('CLI doctor and status commands', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
    tempDirs.length = 0;
  });

  it('doctor passes after init and status reports project metadata', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'voice-mcp-cli-'));
    tempDirs.push(dir);

    await runInitCommand(dir, { template: 'modular' });
    const doctor = await runDoctorCommand(dir);
    expect(doctor.ok).toBe(true);

    const status = await runStatusCommand({ dir });
    expect(status.provider).toBe('modular');
    expect(status.policyMode).toBe('read-only');
  });
});
