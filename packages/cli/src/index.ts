import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { Command } from 'commander';
import { runDevCommand } from './commands/dev.js';
import { runDoctorCommand } from './commands/doctor.js';
import { runInitCommand } from './commands/init.js';
import { runPolicyCommand } from './commands/policy.js';
import { runServeCommand } from './commands/serve.js';
import { runStatusCommand } from './commands/status.js';
import type { ConfigTemplate } from './config.js';

export { runDevCommand } from './commands/dev.js';
export { runDoctorCommand } from './commands/doctor.js';
export { runInitCommand } from './commands/init.js';
export { runPolicyCommand } from './commands/policy.js';
export { runServeCommand } from './commands/serve.js';
export { runStatusCommand } from './commands/status.js';
export { createHttpToolExecutor } from './executor.js';
export {
  CONFIG_FILENAME,
  MANIFEST_REL_PATH,
  POLICY_FILENAME,
  createConfigTemplate,
  createDefaultPolicy,
  readConfigFile,
  readManifestFile,
  readPolicyFile,
  writeConfigFile,
  writeManifestFile,
  writePolicyFile,
} from './config.js';

export function createProgram(): Command {
  const program = new Command();

  program
    .name('voice-mcp')
    .description('Voice Infra MCP CLI for scanning, policy, and local dev')
    .version('0.1.0');

  program
    .command('init [dir]')
    .description('Scan repository, generate MCP server, and write policy/config files')
    .option(
      '-t, --template <template>',
      'Voice provider template (modular | openai-realtime | groq-elevenlabs | elevenlabs)',
      'modular',
    )
    .option('-f, --force', 'Overwrite existing policy and config files', false)
    .action(async (dir: string | undefined, opts: { template: ConfigTemplate; force?: boolean }) => {
      const result = await runInitCommand(dir ?? '.', {
        template: opts.template,
        force: opts.force,
      });
      console.log(`Initialized Voice MCP in ${result.dir} (${result.mode})`);
      console.log(`  Policy : ${result.policyPath}`);
      console.log(`  Config : ${result.configPath}`);
      console.log(`  Tools  : ${result.manifest.tools.length}`);
    });

  program
    .command('dev')
    .description('Start local Gateway and Voice Session servers')
    .option('-d, --dir <dir>', 'Project directory', '.')
    .option('--gateway-port <port>', 'Gateway HTTP port', '4101')
    .option('--voice-port <port>', 'Voice WebSocket port', '4100')
    .option('--host <host>', 'Bind host', '127.0.0.1')
    .option('--target-url <url>', 'Target application base URL')
    .action(
      async (opts: {
        dir: string;
        gatewayPort: string;
        voicePort: string;
        host: string;
        targetUrl?: string;
      }) => {
        await runDevCommand({
          dir: opts.dir,
          gatewayPort: Number(opts.gatewayPort),
          voicePort: Number(opts.voicePort),
          host: opts.host,
          targetUrl: opts.targetUrl,
        });
      },
    );

  program
    .command('serve')
    .description('Start a policy-enforced stdio MCP server for desktop MCP clients')
    .option('-d, --dir <dir>', 'Project directory', '.')
    .option('--target-url <url>', 'Target application base URL')
    .action(async (opts: { dir: string; targetUrl?: string }) => {
      await runServeCommand({
        dir: opts.dir,
        targetUrl: opts.targetUrl,
      });
    });

  program
    .command('policy [mode]')
    .description('Read or update voice-mcp.policy.yaml mode (read-only | read-write)')
    .option('-d, --dir <dir>', 'Project directory', '.')
    .action(async (mode: string | undefined, opts: { dir: string }) => {
      const policy = await runPolicyCommand(mode, { dir: opts.dir });
      console.log(
        mode
          ? `Updated policy mode to ${policy.mode}`
          : `Current policy mode: ${policy.mode}`,
      );
    });

  program
    .command('doctor')
    .description('Check local Voice MCP configuration, policy, and manifest')
    .option('-d, --dir <dir>', 'Project directory', '.')
    .action(async (opts: { dir: string }) => {
      const result = await runDoctorCommand(opts.dir);
      for (const check of result.checks) {
        console.log(`${check.ok ? 'PASS' : 'FAIL'} ${check.name}: ${check.detail}`);
      }
      if (!result.ok) {
        process.exitCode = 1;
      }
    });

  program
    .command('status')
    .description('Show Voice MCP project and server status')
    .option('-d, --dir <dir>', 'Project directory', '.')
    .option('--gateway-url <url>', 'Gateway URL to probe')
    .option('--voice-url <url>', 'Voice session server URL to probe')
    .action(async (opts: { dir: string; gatewayUrl?: string; voiceUrl?: string }) => {
      const status = await runStatusCommand(opts);
      console.log(JSON.stringify(status, null, 2));
    });

  return program;
}

function checkIsEntrypoint(): boolean {
  if (typeof process === 'undefined' || !process.argv[1]) {
    return false;
  }
  try {
    const resolvedArgv = realpathSync(process.argv[1]);
    return import.meta.url === pathToFileURL(resolvedArgv).href;
  } catch {
    return import.meta.url === pathToFileURL(process.argv[1]).href;
  }
}

const isEntrypoint = checkIsEntrypoint();

if (isEntrypoint) {
  createProgram()
    .parseAsync(process.argv)
    .catch((err: unknown) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
