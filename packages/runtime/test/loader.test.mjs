import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadAgent } from '../src/loader/index.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtures = path.join(here, 'fixtures');
const basicDir = path.join(fixtures, 'agent-basic');
const oddRoot = path.join(fixtures, 'skills-odd');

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
 * @param {string} [name]
 */
async function seedAgent(dir, name = 'odd') {
  await fs.rm(dir, { recursive: true, force: true });
  await write(
    path.join(dir, 'AGENT.md'),
    `---\nformat: 1\nname: ${name}\n---\n# Who you are\n`,
  );
}

/**
 * @param {string} dir
 * @param {string} folder
 * @param {string} markdown
 */
async function writeSkill(dir, folder, markdown) {
  await write(path.join(dir, 'skills', folder, 'SKILL.md'), markdown);
}

test('loads basic agent', async () => {
  const agent = await loadAgent(basicDir);
  assert.equal(agent.tools.size, 2);
  assert.equal(agent.skills.size, 1);
  assert.equal(agent.workflows.size, 1);
  assert.equal(agent.meta.name, 'hello-agent');
  assert.equal(agent.meta.format, 1);
  assert.deepEqual(agent.meta.brains, {
    maker: 'claude-code/sonnet',
    checker: 'claude-code/opus',
    fast: 'claude-code/haiku',
  });
  assert.ok(agent.identity.startsWith('# Who you are'));
  assert.equal(agent.identity.includes('format:'), false);
  assert.deepEqual([...agent.tools.keys()].sort(), ['echo', 'write-note']);
  assert.deepEqual(agent.skills.get('greeter')?.tools, ['echo']);
  assert.equal(agent.skills.get('greeter')?.hands, 'none');
  assert.equal(agent.skills.get('greeter')?.strategy, 'plan-and-act');
  assert.equal(agent.workflows.has('note-day'), true);
  assert.equal(agent.config.port, 3000);
  assert.deepEqual(agent.problems, []);
});

test('plain third-party skill gets defaults', async () => {
  const dir = path.join(oddRoot, 'plain');
  await seedAgent(dir, 'plain-agent');
  await writeSkill(dir, 'plain', '---\nname: plain\ndescription: d\n---\nbody');
  try {
    const agent = await loadAgent(dir);
    const skill = agent.skills.get('plain');
    assert.ok(skill);
    assert.equal(skill.body, 'body');
    assert.deepEqual(skill.tools, []);
    assert.equal(skill.hands, 'none');
    assert.equal(skill.strategy, 'plan-and-act');
    assert.deepEqual(skill.brains, {});
    assert.deepEqual(skill.scripts, []);
    assert.deepEqual(agent.problems, []);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('CRLF skill loads', async () => {
  const dir = path.join(oddRoot, 'crlf');
  await seedAgent(dir, 'crlf-agent');
  await writeSkill(
    dir,
    'crlf',
    '---\r\nname: crlf\r\ndescription: d\r\n---\r\nbody',
  );
  try {
    const agent = await loadAgent(dir);
    const skill = agent.skills.get('crlf');
    assert.ok(skill);
    assert.equal(skill.body, 'body');
    assert.deepEqual(skill.tools, []);
    assert.equal(skill.hands, 'none');
    assert.equal(skill.strategy, 'plan-and-act');
    assert.deepEqual(agent.problems, []);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('unknown frontmatter keys ignored', async () => {
  const dir = path.join(oddRoot, 'extra');
  await seedAgent(dir, 'extra-agent');
  await writeSkill(
    dir,
    'extra',
    '---\nname: extra\ndescription: d\nlicense: MIT\n---\nbody',
  );
  try {
    const agent = await loadAgent(dir);
    const skill = agent.skills.get('extra');
    assert.ok(skill);
    assert.equal(skill.name, 'extra');
    assert.equal(skill.description, 'd');
    assert.equal(skill.body, 'body');
    assert.equal('license' in skill, false);
    assert.deepEqual(agent.problems, []);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('skill without frontmatter is a problem, not a crash', async () => {
  const dir = path.join(oddRoot, 'nofront');
  await seedAgent(dir, 'nofront-agent');
  await writeSkill(dir, 'nofront', 'just instructions\n');
  try {
    const agent = await loadAgent(dir);
    assert.ok(agent.problems.includes('skills/nofront: missing name/description'));
    assert.equal(agent.skills.has('nofront'), false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('lists bundled scripts', async () => {
  const dir = path.join(oddRoot, 'scripts');
  await seedAgent(dir, 'scripts-agent');
  await writeSkill(
    dir,
    'bundled',
    '---\nname: bundled\ndescription: d\n---\nbody',
  );
  await write(path.join(dir, 'skills', 'bundled', 'scripts', 'sub', 'b.sh'), 'echo b\n');
  await write(path.join(dir, 'skills', 'bundled', 'scripts', 'a.py'), 'print(1)\n');
  try {
    const agent = await loadAgent(dir);
    assert.deepEqual(agent.skills.get('bundled')?.scripts, [
      'scripts/a.py',
      'scripts/sub/b.sh',
    ]);
    assert.deepEqual(agent.problems, []);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('missing AGENT.md recorded', async () => {
  const dir = path.join(oddRoot, 'no-agent-md');
  await fs.rm(dir, { recursive: true, force: true });
  await fs.mkdir(dir, { recursive: true });
  try {
    const agent = await loadAgent(dir);
    assert.ok(agent.problems.includes('AGENT.md missing'));
    assert.equal(agent.identity, '');
    assert.equal(agent.tools.size, 0);
    assert.equal(agent.skills.size, 0);
    assert.equal(agent.workflows.size, 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('tool module throwing is recorded', async () => {
  const dir = path.join(oddRoot, 'bad-tool');
  await seedAgent(dir, 'bad-tool-agent');
  await write(
    path.join(dir, 'tools', 'norev', 'tool.mjs'),
    [
      "import { defineTool, z } from '@logichuddle/doot-runtime';",
      'export default defineTool({',
      "  name: 'norev',",
      "  description: 'd',",
      '  inputSchema: z.object({}),',
      '  run() {},',
      '});',
      '',
    ].join('\n'),
  );
  try {
    const agent = await loadAgent(dir);
    assert.equal(agent.tools.size, 0);
    assert.equal(agent.problems.length, 1);
    assert.match(agent.problems[0], /^tools\/norev: .*reversible/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('comma-separated skill tools and yaml list', async () => {
  const dir = path.join(oddRoot, 'tools-field');
  await seedAgent(dir, 'tools-agent');
  await writeSkill(
    dir,
    'csv',
    '---\nname: csv\ndescription: d\ntools: echo, write-note\n---\nbody',
  );
  await writeSkill(
    dir,
    'list',
    '---\nname: list\ndescription: d\ntools: [echo, write-note]\n---\nbody',
  );
  try {
    const agent = await loadAgent(dir);
    assert.deepEqual(agent.skills.get('csv')?.tools, ['echo', 'write-note']);
    assert.deepEqual(agent.skills.get('list')?.tools, ['echo', 'write-note']);
    assert.deepEqual(agent.problems, []);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('missing brains filled with defaults', async () => {
  const dir = path.join(oddRoot, 'brains');
  await fs.rm(dir, { recursive: true, force: true });
  await write(
    path.join(dir, 'AGENT.md'),
    '---\nformat: 1\nname: partial\nbrains:\n  maker: other/model\n---\n# Who you are\n',
  );
  try {
    const agent = await loadAgent(dir);
    assert.deepEqual(agent.meta.brains, {
      maker: 'other/model',
      checker: 'claude-code/opus',
      fast: 'claude-code/haiku',
    });
    assert.deepEqual(agent.problems, []);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('skill name, hands, and strategy problems', async () => {
  const dir = path.join(oddRoot, 'skill-problems');
  await seedAgent(dir, 'problems-agent');
  await writeSkill(
    dir,
    'mismatch',
    '---\nname: other\ndescription: d\n---\nbody',
  );
  await writeSkill(
    dir,
    'hands',
    '---\nname: hands\ndescription: d\nhands: sometimes\n---\nbody',
  );
  await writeSkill(
    dir,
    'strategy',
    '---\nname: strategy\ndescription: d\nstrategy: yolo\n---\nbody',
  );
  try {
    const agent = await loadAgent(dir);
    assert.ok(
      agent.problems.includes('skills/mismatch: name "other" differs from folder name'),
    );
    assert.ok(agent.problems.includes('skills/hands: invalid hands "sometimes"'));
    assert.ok(agent.problems.includes('skills/strategy: invalid strategy "yolo"'));
    assert.equal(agent.skills.size, 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('skill extensions override defaults', async () => {
  const dir = path.join(oddRoot, 'rich');
  await seedAgent(dir, 'rich-agent');
  await writeSkill(
    dir,
    'rich',
    [
      '---',
      'name: rich',
      'description: d',
      'tools: echo',
      'hands: files',
      'strategy: freeform',
      'brains:',
      '  maker: custom/maker',
      '  checker: custom/checker',
      '---',
      'Do the thing.',
      '',
    ].join('\n'),
  );
  try {
    const agent = await loadAgent(dir);
    const skill = agent.skills.get('rich');
    assert.ok(skill);
    assert.equal(skill.dir, path.join(dir, 'skills', 'rich'));
    assert.deepEqual(skill.tools, ['echo']);
    assert.equal(skill.hands, 'files');
    assert.equal(skill.strategy, 'freeform');
    assert.deepEqual(skill.brains, {
      maker: 'custom/maker',
      checker: 'custom/checker',
    });
    assert.equal(skill.body, 'Do the thing.');
    assert.deepEqual(agent.problems, []);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('invalid AGENT.md frontmatter recorded', async () => {
  const dir = path.join(oddRoot, 'bad-fm');
  await fs.rm(dir, { recursive: true, force: true });
  await write(path.join(dir, 'AGENT.md'), '---\nformat: [\nname: x\n---\nbody\n');
  try {
    const agent = await loadAgent(dir);
    assert.equal(agent.problems.length, 1);
    assert.match(agent.problems[0], /^AGENT\.md: invalid frontmatter \(.+\)$/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('broken agent.config.mjs is recorded, not thrown', async () => {
  const dir = path.join(oddRoot, 'bad-config');
  await seedAgent(dir, 'bad-config-agent');
  await write(path.join(dir, 'agent.config.mjs'), 'export default ;\n');
  try {
    const agent = await loadAgent(dir);
    assert.equal(agent.config.port, 3000);
    assert.equal(agent.config.host, '127.0.0.1');
    assert.equal(agent.problems.length, 1);
    assert.match(agent.problems[0], /^agent\.config\.mjs: /);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('workflow module throwing is recorded', async () => {
  const dir = path.join(oddRoot, 'bad-wf');
  await seedAgent(dir, 'bad-wf-agent');
  await write(
    path.join(dir, 'workflows', 'broken', 'workflow.mjs'),
    [
      "import { defineWorkflow, z } from '@logichuddle/doot-runtime';",
      'export default defineWorkflow({',
      '  meta: {',
      "    name: 'Broken',",
      "    description: 'd',",
      '    tools: [],',
      '    inputSchema: z.object({}),',
      '  },',
      '  run() {},',
      '});',
      '',
    ].join('\n'),
  );
  try {
    const agent = await loadAgent(dir);
    assert.equal(agent.workflows.size, 0);
    assert.equal(agent.problems.length, 1);
    assert.match(agent.problems[0], /^workflows\/broken: /);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
