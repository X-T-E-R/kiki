import { CLI_COMMAND_NAME } from '#/constant/app';
import { Command } from 'commander';

import type { CLIOptions } from './options';
import { configureRootOptions, extractRootCliOptions } from './root-options';
import { registerAcpCommand } from './sub/acp';
import { registerDesktopCommand } from './sub/desktop';
import { registerDoctorCommand } from '#/kiki/doctor';
import { registerKikiCommands } from '#/kiki/register';
import { registerExportCommand } from './sub/export';
import { registerLoginCommand } from './sub/login';
import { registerProviderCommand } from './sub/provider';
import { registerSessionCommand } from './sub/session';
import { registerStorageCommand } from './sub/storage';
import { registerWebCommand } from './sub/web';
import { registerToolsCommand } from './sub/tools';

export type MainCommandHandler = (opts: CLIOptions) => void;
export type PluginNodeRunnerHandler = (entry: string, args: readonly string[]) => void;

export function createProgram(
  version: string,
  onMain: MainCommandHandler,
  onPluginNodeRunner: PluginNodeRunnerHandler = () => {},
): Command {
  const program = configureRootOptions(new Command(CLI_COMMAND_NAME), version);

  registerExportCommand(program);
  registerSessionCommand(program);
  registerStorageCommand(program);
  registerToolsCommand(program);
  registerProviderCommand(program);
  registerAcpCommand(program);
  registerDesktopCommand(program);
  registerWebCommand(program);
  registerLoginCommand(program);
  registerDoctorCommand(program);
  registerKikiCommands(program);

  program
    .command('__plugin_run_node', { hidden: true })
    .argument('<entry>')
    .argument('[args...]')
    .allowUnknownOption(true)
    .action((entry: string, args: string[]) => {
      onPluginNodeRunner(entry, args);
    });

  program.argument('[args...]').action((args: string[]) => {
    if (args.length > 0) {
      program.error(`unknown command '${args[0]}'. See '${CLI_COMMAND_NAME} --help'.`);
    }

    onMain(extractRootCliOptions(program));
  });

  return program;
}
