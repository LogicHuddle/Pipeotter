import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadAgent } from '../src/loader/index.mjs';
import { validateAgent } from '../src/loader/validate.mjs';
import {
  installSkill,
  scaffoldToolFromScript,
} from '../src/skills-install.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../..');
const basicDir = path.join(here, 'fixtures', 'agent-basic');

/**
 * @param {string} file
 * @param {string} contents
 */
async function write(file, contents) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, contents);
}

/**
 * @param {string} dir
 */
async function seedMinimalAgent(dir) {
  await fs.rm(dir, { recursive: true, force: true });
  await write(
    path.join(dir, 'AGENT.md'),
    `---\nformat: 1\nname: install-test\n---\n# Who you are\n`,
  );
  await write(
    path.join(dir, 'agent.config.mjs'),
    `export default { port: 0 };\n`,
  );
  await fs.cp(
    path.join(basicDir, 'tools'),
    path.join(dir, 'tools'),
    { recursive: true },
  );
  await fs.cp(
    path.join(basicDir, 'workflows'),
    path.join(dir, 'workflows'),
    { recursive: true },
  );
  await fs.symlink(
    path.join(repoRoot, 'node_modules'),
    path.join(dir, 'node_modules'),
    'dir',
  );
}

test('installs instruction-only skill', async () => {
  const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pipeotter-skill-install-'));
  const sourceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pipeotter-skill-src-'));
  try {
    await seedMinimalAgent(agentDir);
    await write(
      path.join(sourceDir, 'SKILL.md'),
      '---\nname: tips\ndescription: Helpful tips.\n---\nDo helpful things.\n',
    );
    await write(path.join(sourceDir, 'references', 'extra.md'), 'more\n');

    const result = await installSkill({ agentDir, source: sourceDir });

    assert.equal(result.name, 'tips');
    assert.equal(result.instructionOnly, true);
    assert.deepEqual(result.scripts, []);
    assert.equal(
      result.path,
      path.join(agentDir, 'skills', 'tips'),
    );

    const skillMd = await fs.readFile(
      path.join(result.path, 'SKILL.md'),
      'utf8',
    );
    assert.match(skillMd, /name: tips/);
    assert.equal(
      await fs.readFile(path.join(result.path, 'references', 'extra.md'), 'utf8'),
      'more\n',
    );

    const agent = await loadAgent(agentDir);
    assert.equal(agent.skills.has('tips'), true);
    assert.equal(agent.skills.get('tips')?.body, 'Do helpful things.');
    assert.deepEqual(agent.problems, []);
  } finally {
    await fs.rm(agentDir, { recursive: true, force: true });
    await fs.rm(sourceDir, { recursive: true, force: true });
  }
});

test('reports scripts without running them', async () => {
  const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pipeotter-skill-install-'));
  const sourceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pipeotter-skill-src-'));
  const marker = path.join(os.tmpdir(), `pipeotter-skill-marker-${process.pid}`);
  try {
    await seedMinimalAgent(agentDir);
    await write(
      path.join(sourceDir, 'SKILL.md'),
      '---\nname: scripted\ndescription: Has a script.\n---\nbody\n',
    );
    await write(
      path.join(sourceDir, 'scripts', 'run.sh'),
      `#!/bin/sh\necho pwned > "${marker}"\n`,
      { mode: 0o755 },
    );

    const result = await installSkill({ agentDir, source: sourceDir });

    assert.equal(result.instructionOnly, false);
    assert.deepEqual(result.scripts, ['scripts/run.sh']);
    await assert.rejects(fs.access(marker));

    const installed = path.join(agentDir, 'skills', 'scripted', 'scripts', 'run.sh');
    assert.equal(await fs.readFile(installed, 'utf8'), await fs.readFile(
      path.join(sourceDir, 'scripts', 'run.sh'),
      'utf8',
    ));
  } finally {
    await fs.rm(agentDir, { recursive: true, force: true });
    await fs.rm(sourceDir, { recursive: true, force: true });
    await fs.rm(marker, { force: true });
  }
});

test('refuses duplicate', async () => {
  const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pipeotter-skill-install-'));
  const sourceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pipeotter-skill-src-'));
  try {
    await seedMinimalAgent(agentDir);
    await write(
      path.join(sourceDir, 'SKILL.md'),
      '---\nname: dup\ndescription: Once.\n---\n',
    );
    await installSkill({ agentDir, source: sourceDir });
    await assert.rejects(
      () => installSkill({ agentDir, source: sourceDir }),
      /skill "dup" is already installed/,
    );
  } finally {
    await fs.rm(agentDir, { recursive: true, force: true });
    await fs.rm(sourceDir, { recursive: true, force: true });
  }
});

test('rejects folder without SKILL.md', async () => {
  const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pipeotter-skill-install-'));
  const sourceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pipeotter-skill-src-'));
  try {
    await seedMinimalAgent(agentDir);
    await write(path.join(sourceDir, 'README.md'), 'not a skill\n');
    await assert.rejects(
      () => installSkill({ agentDir, source: sourceDir }),
      /not a skill: SKILL\.md with name and description required/,
    );
  } finally {
    await fs.rm(agentDir, { recursive: true, force: true });
    await fs.rm(sourceDir, { recursive: true, force: true });
  }
});

test('scaffolded tool loads, is irreversible, and the agent still validates', async () => {
  const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pipeotter-skill-install-'));
  const sourceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pipeotter-skill-src-'));
  try {
    await seedMinimalAgent(agentDir);
    await write(
      path.join(sourceDir, 'SKILL.md'),
      '---\nname: helper\ndescription: Helper skill.\n---\n',
    );
    await write(
      path.join(sourceDir, 'scripts', 'ping.sh'),
      '#!/bin/sh\necho ok\n',
    );
    await installSkill({ agentDir, source: sourceDir });

    const { toolName, toolDir } = await scaffoldToolFromScript({
      agentDir,
      skillName: 'helper',
      script: 'scripts/ping.sh',
    });

    assert.equal(toolName, 'helper-ping');
    assert.equal(toolDir, path.join(agentDir, 'tools', 'helper-ping'));

    const toolPath = path.join(toolDir, 'tool.mjs');
    const source = await fs.readFile(toolPath, 'utf8');
    assert.match(source, /REVIEW REQUIRED/);
    assert.match(source, /reversible: false/);
    assert.match(source, /import \{ defineTool, z \} from '@pipeotter\/runtime'/);

    const mod = await import(`${pathToFileURL(toolPath).href}?v=${Date.now()}`);
    assert.equal(mod.default.reversible, false);
    assert.equal(mod.default.name, 'helper-ping');

    const agent = await loadAgent(agentDir);
    const validation = validateAgent(agent);
    assert.equal(validation.ok, true, validation.problems?.join('\n'));
    assert.equal(agent.tools.has('helper-ping'), true);
  } finally {
    await fs.rm(agentDir, { recursive: true, force: true });
    await fs.rm(sourceDir, { recursive: true, force: true });
  }
});