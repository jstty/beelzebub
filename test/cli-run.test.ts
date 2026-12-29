import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import bz, { BzCLI, BzTasks } from '../src/index.js';
import { createTestConfig } from './helpers.js';

const testGlobal = globalThis as typeof globalThis & {
  __beelzebubTestTasksBase?: typeof BzTasks;
};
testGlobal.__beelzebubTestTasksBase = BzTasks;

class ExposedCLI extends BzCLI {
  parse(args: string[]): Record<string, unknown> {
    return this._looseParse(args);
  }

  split(args: string[]) {
    return this._breakApartTasksVarsInArgs(args);
  }

  load(currentDir: string, tasks: unknown[], file: string, displayError = false) {
    return this._loadFile(currentDir, tasks, file, displayError);
  }

  convert(taskOptions: Record<string, string[]>) {
    return this._convertCLIArgsToTasks(taskOptions);
  }

  safeParse(args: string[], options: Record<string, Record<string, unknown>>) {
    return this._safeParse(args, options as never, true);
  }

  show(options: Record<string, Record<string, unknown>>): void {
    this._showRootHelp(options as never);
  }
}

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
  version: string;
};

const temporaryDirectories: string[] = [];
const originalExitCode = process.exitCode;
const originalArgv = process.argv;

function createTemporaryDirectory(): string {
  const directory = mkdtempSync(path.join(tmpdir(), 'beelzebub-cli-run-'));
  temporaryDirectories.push(directory);
  return directory;
}

function writeTasksModule(directory: string, filename = 'tasks.mjs'): string {
  const file = path.join(directory, filename);
  writeFileSync(
    file,
    `const BzTasks = globalThis.__beelzebubTestTasksBase;
if (!BzTasks) throw new Error('test task base is unavailable');
export default class FileTasks extends BzTasks {
  constructor(config) {
    super(config);
    this.$setTaskHelpDocs('run', 'Run the file task');
    this.$setDefault('run');
    this.$defineTaskVars('run', {
      count: { type: 'number', default: 1 },
      label: { type: 'string', describe: 'Task label' },
      nested: { type: 'object', properties: { enabled: { type: 'boolean' } } }
    });
  }
  run(vars) { this.logger.log('file-task', JSON.stringify(vars)); }
}
`
  );
  return file;
}

afterEach(() => {
  bz.delete();
  vi.restoreAllMocks();
  process.exitCode = originalExitCode;
  process.argv = originalArgv;
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

afterAll(() => {
  delete testGlobal.__beelzebubTestTasksBase;
});

describe('BzCLI run behavior', () => {
  it('prints the package version without loading tasks', async () => {
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    await expect(new BzCLI().run({ args: ['--version'] })).resolves.toBeUndefined();

    expect(stdout).toHaveBeenCalledWith(`${manifest.version}\n`);
  });

  it('uses process arguments when an explicit argument list is omitted', async () => {
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    process.argv = ['node', 'bz', '--version'];

    await expect(new BzCLI().run()).resolves.toBeUndefined();

    expect(stdout).toHaveBeenCalledWith(`${manifest.version}\n`);
  });

  it('prints help when no task file exists', async () => {
    const directory = createTemporaryDirectory();
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    await expect(new BzCLI().run({ cwd: directory, args: ['--help'] })).resolves.toBeUndefined();

    expect(stdout.mock.calls.flat().join('')).toContain('Beelzebub Options:');
    expect(process.exitCode).not.toBe(1);
  });

  it('sets a failing exit code when no tasks can be loaded', async () => {
    const directory = createTemporaryDirectory();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(new BzCLI().run({ cwd: directory, args: [] })).resolves.toBeUndefined();

    expect(error).toHaveBeenCalledWith('No Tasks Loaded');
    expect(process.exitCode).toBe(1);
  });

  it('loads an explicit file, applies CLI variables, and runs its task', async () => {
    const directory = createTemporaryDirectory();
    writeTasksModule(directory);
    const { config, logger } = createTestConfig();

    const app = await new BzCLI().run({
      cwd: directory,
      config,
      args: ['--file=tasks.mjs', 'FileTasks.run', '--count=4', '--nested.enabled=true']
    });

    expect(app).toBeDefined();
    expect(logger.messages('log')).toContain(
      'file-task {"count":4,"nested":{"enabled":true},"label":""}'
    );
  });

  it('loads TypeScript task files without a manual Node loader', async () => {
    const directory = createTemporaryDirectory();
    const { config, logger } = createTestConfig();
    writeFileSync(
      path.join(directory, 'tasks.ts'),
      `const BzTasks = globalThis.__beelzebubTestTasksBase;
export default class TypeScriptTasks extends BzTasks {
  run(value: { count?: number }) { this.logger.log('typescript-task', value.count); }
}
`
    );

    await expect(
      new BzCLI().run({
        cwd: directory,
        file: 'tasks.ts',
        config,
        args: ['TypeScriptTasks.run', '--count=3']
      })
    ).resolves.toBeDefined();
    expect(logger.messages('log')).toContain('typescript-task 3');
  });

  it.each(['--file', '-f'])(
    'loads an explicit file when %s and its value are separate arguments',
    async (fileFlag) => {
      const directory = createTemporaryDirectory();
      writeTasksModule(directory);
      const { config, logger } = createTestConfig();

      const app = await new BzCLI().run({
        cwd: directory,
        config,
        args: [fileFlag, './tasks.mjs', 'FileTasks.run', '--count=4']
      });

      expect(app).toBeDefined();
      expect(logger.messages('log')).toEqual(
        expect.arrayContaining([expect.stringContaining('file-task {"count":4')])
      );
    }
  );

  it('loads positional files and prints nested task options in help', async () => {
    const directory = createTemporaryDirectory();
    writeTasksModule(directory);
    const { config } = createTestConfig();
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    const app = await new BzCLI().run({
      cwd: directory,
      config,
      args: ['./tasks.mjs', '--help', 'FileTasks.run', 'Missing']
    });

    expect(app).toBeDefined();
    const output = stdout.mock.calls.flat().join('');
    expect(output).toContain('FileTasks.run Options:');
    expect(output).toContain('--nested.enabled');
    expect(process.exitCode).not.toBe(1);
  });

  it.each(['Missing', 'FileTasks.typo', 'FileTasks.run.extra'])(
    'prints help and fails before running any task when %s is unknown',
    async (name) => {
      const directory = createTemporaryDirectory();
      writeTasksModule(directory);
      const { config, logger, helpLogger } = createTestConfig();
      const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});

      await new BzCLI().run({
        cwd: directory,
        config,
        file: 'tasks.mjs',
        args: ['FileTasks.run', name]
      });

      expect(error).toHaveBeenCalledWith(`task name not found: "${name}"`);
      expect(process.exitCode).toBe(1);
      expect(stdout).toHaveBeenCalledWith(expect.stringContaining('Beelzebub Options:'));
      expect(helpLogger.messages('log').join(' ')).toContain('Run the file task');
      expect(logger.messages('log').join(' ')).not.toContain('file-task');
    }
  );

  it('accepts a task group with a default task', async () => {
    const directory = createTemporaryDirectory();
    writeTasksModule(directory);
    const { config, logger } = createTestConfig();

    await new BzCLI().run({ cwd: directory, config, file: 'tasks.mjs', args: ['FileTasks'] });

    expect(logger.messages('log').join(' ')).toContain('file-task');
    expect(process.exitCode).not.toBe(1);
  });

  it('reports initialization errors from loaded task classes', async () => {
    const directory = createTemporaryDirectory();
    writeFileSync(
      path.join(directory, 'broken.mjs'),
      `const BzTasks = globalThis.__beelzebubTestTasksBase;
export default class BrokenTasks extends BzTasks {
  $init() { throw new Error('broken init'); }
}
`
    );
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(
      new BzCLI().run({ cwd: directory, file: 'broken.mjs', args: [] })
    ).resolves.toBeUndefined();
    expect(error.mock.calls.flat().join(' ')).toContain('broken init');
  });

  it('returns a loaded application when no task was requested', async () => {
    const directory = createTemporaryDirectory();
    writeTasksModule(directory);
    const { config } = createTestConfig();

    await expect(
      new BzCLI().run({ cwd: directory, file: 'tasks.mjs', config, args: [] })
    ).resolves.toBeDefined();
  });

  it('runs the root default task when no task is named', async () => {
    const directory = createTemporaryDirectory();
    const { config, logger } = createTestConfig();
    writeFileSync(
      path.join(directory, 'root-default.mjs'),
      `const BzTasks = globalThis.__beelzebubTestTasksBase;
export default class RootTasks extends BzTasks {
  constructor(config) {
    super(config);
    this.$useAsRoot();
    this.$setDefault('build');
  }
  build() { this.logger.log('root-default-build'); }
}
`
    );

    await expect(
      new BzCLI().run({ cwd: directory, file: 'root-default.mjs', config, args: [] })
    ).resolves.toBeDefined();

    expect(logger.messages('log')).toContain('root-default-build');
    expect(process.exitCode).not.toBe(1);
  });

  it('parses global variables like task variables and keeps reserved options', async () => {
    const directory = createTemporaryDirectory();
    const { config, logger } = createTestConfig();
    writeFileSync(
      path.join(directory, 'globals.mjs'),
      `const BzTasks = globalThis.__beelzebubTestTasksBase;
export default class GlobalTasks extends BzTasks {
  show() { this.logger.log('globals', JSON.stringify(this.$getGlobalVars())); }
}
`
    );

    await new BzCLI().run({
      cwd: directory,
      config,
      args: [
        '--file=globals.mjs',
        '-v',
        '--enabled=false',
        '--count=3',
        '--db.host=local',
        '--tag=a',
        '--tag=b',
        'GlobalTasks.show'
      ]
    });

    const line = logger.messages('log').find((message) => message.startsWith('globals '));
    expect(JSON.parse(line!.slice('globals '.length))).toEqual({
      enabled: false,
      count: 3,
      db: { host: 'local' },
      tag: ['a', 'b'],
      file: 'globals.mjs',
      verbose: true
    });
  });

  it('loads the conventional beelzebub.js file when no file is specified', async () => {
    const directory = createTemporaryDirectory();
    writeFileSync(path.join(directory, 'package.json'), '{"type":"module"}\n');
    writeTasksModule(directory, 'beelzebub.js');
    const { config, logger } = createTestConfig();

    await expect(
      new BzCLI().run({ cwd: directory, config, args: ['FileTasks.run', '--count=2'] })
    ).resolves.toBeDefined();

    expect(logger.messages('log')).toContain('file-task {"count":2,"label":"","nested":{}}');
  });

  it('reports task failures and sets a failing process exit code', async () => {
    const directory = createTemporaryDirectory();
    const { config, logger } = createTestConfig();
    writeFileSync(
      path.join(directory, 'failing-task.mjs'),
      `const BzTasks = globalThis.__beelzebubTestTasksBase;
export default class FailingTasks extends BzTasks {
  run() { throw new Error('CLI task failed'); }
}
`
    );
    await expect(
      new BzCLI().run({
        cwd: directory,
        file: 'failing-task.mjs',
        config,
        args: ['FailingTasks.run']
      })
    ).resolves.toBeDefined();

    expect(logger.messages('error').join(' ')).toContain('CLI task failed');
    expect(process.exitCode).toBe(1);
  });
});

describe('BzCLI parsing and loading edges', () => {
  it('parses short flags, coercion, empty values, and repeated dotted values', () => {
    const parsed = new ExposedCLI().parse([
      '-x',
      '5',
      '-abc',
      '-n=3',
      '--truth=true',
      '--falsy=false',
      '--empty=',
      '--negative=-2.5',
      '--nested.value=one',
      '--nested.value=two',
      '--nested.value=three',
      '--separate',
      'value',
      'ignored'
    ]);

    expect(parsed).toEqual({
      x: 5,
      a: true,
      b: true,
      c: true,
      n: 3,
      truth: true,
      falsy: false,
      empty: '',
      negative: -2.5,
      nested: { value: ['one', 'two', 'three'] },
      separate: 'value'
    });
  });

  it('splits positional files and converts task option blocks', () => {
    const cli = new ExposedCLI();
    expect(cli.split(['./one.mjs', '--verbose', 'Build', '--watch', './two.mjs'])).toEqual({
      files: ['./one.mjs', './two.mjs'],
      rootOptions: ['--verbose'],
      taskOptions: { Build: ['--watch'] }
    });
    expect(cli.convert({ Build: [], Test: ['--count=2'] })).toEqual([
      { task: 'Build', vars: {} },
      { task: 'Test', vars: { count: 2 } }
    ]);
    expect(cli.split(['--file'])).toEqual({
      files: [],
      rootOptions: ['--file'],
      taskOptions: {}
    });
  });

  it('supports parser defaults and ungrouped help options', () => {
    const cli = new ExposedCLI();
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    expect(
      cli.safeParse([], {
        plain: { type: 'string', default: 'fallback' },
        aliased: { type: 'boolean', alias: 'a' }
      }).values
    ).toMatchObject({ plain: 'fallback' });
    cli.show({ plain: { type: 'string', describe: 'Plain option' } });

    expect(stdout.mock.calls.flat().join('')).toContain('Options:');
    expect(stdout.mock.calls.flat().join('')).toContain('--plain');
  });

  it('handles missing, empty, and failing modules', async () => {
    const directory = createTemporaryDirectory();
    const cli = new ExposedCLI();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(cli.load(directory, ['existing'], 'missing.mjs', true)).resolves.toEqual([
      'existing'
    ]);
    expect(error).toHaveBeenCalledWith(
      expect.stringMatching(/File \(.+missing\.mjs\) Load Error: not found/)
    );

    writeFileSync(path.join(directory, 'empty.mjs'), 'export default [];\n');
    await expect(cli.load(directory, [], 'empty.mjs')).resolves.toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('needs to export a module'));

    writeFileSync(path.join(directory, 'failing.mjs'), "throw new Error('module exploded');\n");
    await expect(cli.load(directory, [], 'failing.mjs', true)).resolves.toEqual([]);
    expect(error.mock.calls.flat().join(' ')).toContain('module exploded');

    writeFileSync(path.join(directory, 'missing-import.mjs'), "import './dependency.mjs';\n");
    await expect(cli.load(directory, [], 'missing-import.mjs', true)).resolves.toEqual([]);
    expect(error.mock.calls.flat().join(' ')).toContain('Load Error:');

    error.mockClear();
    await expect(cli.load(directory, [], 'missing-import.mjs')).resolves.toEqual([]);
    expect(error).not.toHaveBeenCalled();

    writeFileSync(path.join(directory, 'named.mjs'), 'export const task = 1;\n');
    await expect(cli.load(directory, [], 'named.mjs')).resolves.toEqual([
      expect.objectContaining({ task: 1 })
    ]);

    writeFileSync(path.join(directory, 'commonjs.cjs'), "module.exports = ['one', 'two'];\n");
    await expect(cli.load(directory, ['existing'], 'commonjs.cjs')).resolves.toEqual([
      'existing',
      'one',
      'two'
    ]);
  });

  it('prints help and exits when native argument parsing fails', () => {
    const cli = new ExposedCLI();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number | string | null) => {
      throw new Error(`exit:${String(code)}`);
    }) as never);

    expect(() => cli.safeParse([], { file: { type: 'string', alias: 'invalid' } })).toThrow(
      'exit:1'
    );
    expect(error).toHaveBeenCalledWith('Error:', expect.stringContaining('short'));
    expect(stdout.mock.calls.flat().join('')).toContain('--file');
    expect(exit).toHaveBeenCalledWith(1);
  });
});
