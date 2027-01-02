import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { disk, versionOf } from '../loader/disk.mjs';
import { changeBody, changePipeline, changeWeb, copyName, copyPipeline, editError, newAgent, newPipeline } from './edit-text.mjs';
import { draftFiles } from './draft.mjs';
import { loadProject, NAME, preapprovedIn } from './load.mjs';

const MAX_UNDO = 50;
const NOT_WRITABLE = new Set(['EACCES', 'EPERM', 'EROFS', 'ENOSPC']);

/** @typedef {import('./load.mjs').Project} Project */
/** @typedef {{ file: string, text: string | null, version: string | null }} Write
 *   `file` is from the project folder. A null text deletes it; a null version means it must not exist. */
/** @typedef {{ id: string, label: string, files: Array<{ file: string, before: string | null, after: string | null }> }} Edit */

/** @param {unknown} err */
function isMissing(err) {
  return /** @type {NodeJS.ErrnoException} */ (err).code === 'ENOENT';
}

/** @param {string} file */
async function readIfThere(file) {
  try {
    return await disk.read(file);
  } catch (err) {
    if (isMissing(err)) return null;
    throw err;
  }
}

/**
 * The disk as it would be after one write.
 * @param {string} target
 * @param {string | null} text
 * @param {import('../loader/disk.mjs').Disk} from
 * @returns {import('../loader/disk.mjs').Disk}
 */
function diskWith(target, text, from) {
  return {
    async read(file) {
      if (file !== target) return from.read(file);
      if (text === null) throw Object.assign(new Error('deleted'), { code: 'ENOENT' });
      return text;
    },
    async list(dir) {
      const found = await from.list(dir);
      const [name, ...deeper] = path.relative(dir, target).split(path.sep);
      // A folder inside comes and goes only with its AGENT.md.
      if (name === '..' || deeper.length > 1) return found;
      const others = found.filter((entry) => entry.name !== name);
      if (text === null) return others;
      return [...others, { name, isDirectory: () => deeper.length > 0 }].sort((a, b) => a.name.localeCompare(b.name));
    },
  };
}

/**
 * Keeps a running project in step with its files: takes in changes made in an
 * editor, and makes those asked for on the page. Only pipelines, AGENT.md and
 * SKILL.md can change. A state with problems is never taken in, so the last
 * good one goes on. Runs keep the pipeline they started with.
 *
 * @param {object} options
 * @param {Project} options.project Changed in place.
 * @param {Map<string, { agent: import('../loader/index.mjs').Agent }>} options.agents The running ones.
 * @param {(name: string) => Promise<void>} options.startAgent Adds to `agents`.
 * @param {() => void} options.onChange
 * @param {NodeJS.ProcessEnv} [options.env]
 */
export function createLiveProject({ project, agents, startAgent, onChange, env }) {
  /** @type {string[]} What keeps the files from being taken in. */
  let problems = [];
  /** @type {Edit[]} */
  const edits = [];
  /** @type {Promise<unknown>} */
  let last = Promise.resolve();
  let closed = false;

  /**
   * One after the other, so that none works with files another is changing.
   * @template T
   * @param {() => Promise<T>} work
   * @returns {Promise<T>}
   */
  function inTurn(work) {
    const result = last.then(() => {
      if (closed) throw editError('stopping', 'the project is stopping');
      return work();
    });
    last = result.catch(() => {});
    return result;
  }

  /** @param {import('../loader/disk.mjs').Disk} [from] */
  function load(from) {
    const running = new Map([...agents].map(([name, { agent }]) => [name, agent]));
    return loadProject(project.dir, { env, from, running });
  }

  /** The versions of its texts. @param {import('../loader/index.mjs').Agent | undefined} agent */
  function stampAgent(agent) {
    return JSON.stringify(agent && [agent.version, [...agent.skills].map(([name, skill]) => [name, skill.version])]);
  }

  /** @param {Project} state */
  function stamp({ sources, agents: known }) {
    return JSON.stringify([[...sources], [...known].map(([name, agent]) => [name, stampAgent(agent)])]);
  }

  /** @param {Project} next Without problems. */
  async function take(next) {
    for (const name of next.agents.keys()) if (!agents.has(name)) await startAgent(name);
    const changed = problems.length > 0 || stamp(next) !== stamp(project);
    for (const [name, { meta, identity, version, skills }] of next.agents) {
      Object.assign(/** @type {*} */ (agents.get(name)).agent, { meta, identity, version, skills });
    }
    const { agents: loaded, pipelines, sources, resting, warnings } = next;
    Object.assign(project, { agents: loaded, pipelines, sources, resting, warnings });
    problems = [];
    if (changed) onChange();
  }

  /**
   * The pipelines that are not as the files say: their own file or an agent of theirs is broken, or
   * was changed and not taken in.
   * @param {Project} next
   */
  function outOfStep(next) {
    const names = [...project.pipelines].filter(([name, { steps }]) =>
      next.sources.get(name)?.version !== project.sources.get(name)?.version
      || !next.pipelines.has(name)
      || steps.some(({ agent }) => stampAgent(next.agents.get(agent)) !== stampAgent(project.agents.get(agent))
        || next.problems.some((problem) => problem.startsWith(`agents/${agent}: `))));
    return new Set(names.map(([name]) => name));
  }

  /**
   * @param {string[]} found
   * @param {Project} next What the files hold.
   */
  function keepOld(found, next) {
    const resting = outOfStep(next);
    if (JSON.stringify([found, ...resting]) === JSON.stringify([problems, ...project.resting])) return;
    problems = found;
    project.resting = resting;
    onChange();
  }

  async function readAgain() {
    const next = await load();
    if (next.problems.length > 0) return keepOld(next.problems, next);
    try {
      await take(next);
    } catch (err) {
      keepOld([err instanceof Error ? err.message : String(err)], next);
    }
  }

  /**
   * @param {string} target
   * @param {string | null} text
   * @param {boolean} isNew
   */
  async function write(target, text, isNew) {
    if (text === null) {
      await fs.unlink(target);
      // Without its AGENT.md, an empty folder would be a broken agent.
      if (path.basename(target) === 'AGENT.md') await fs.rmdir(path.dirname(target));
      return;
    }
    if (isNew) {
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, text, { flag: 'wx' });
      return;
    }
    // Written beside it and then swapped in, so that it is never half there.
    const beside = path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}.tmp`);
    try {
      await fs.writeFile(beside, text, { mode: (await fs.stat(target)).mode });
      await fs.rename(beside, target);
    } catch (err) {
      await fs.rm(beside, { force: true });
      throw err;
    }
  }

  /** @param {string} file */
  async function locate(file) {
    const target = path.join(project.dir, file);
    /** @type {string} */
    let real;
    try {
      real = await fs.realpath(target);
    } catch (err) {
      if (isMissing(err)) return { target, real: target };
      throw err;
    }
    // A link may lead to another file of the same kind here, but not out of the project or to code.
    const root = await fs.realpath(project.dir);
    if (!real.startsWith(root + path.sep) || path.extname(real) !== path.extname(target)) {
      throw editError('edit_by_hand', `${file} is a link to another place. Change it in an editor`);
    }
    return { target, real };
  }

  /**
   * Check an edit of one or more files, write them and take them in. Either all
   * of them change or none.
   * @param {string} label
   * @param {Write[]} writes In the order to write them.
   * @param {(next: Project) => boolean} [isRight] Whether the edit came out as meant.
   * @returns {Promise<Edit>}
   */
  async function save(label, writes, isRight) {
    const changes = [];
    let after = disk;
    for (const { file, text, version } of writes) {
      const { target, real } = await locate(file);
      const before = await readIfThere(target);
      if ((before === null ? null : versionOf(before)) !== version) {
        await readAgain();
        if (problems.length > 0) throw Object.assign(editError('not_valid', problems.join('\n')), { problems });
        throw editError('file_changed', `${file} was changed in another place`);
      }
      if (text === null && path.basename(file) === 'AGENT.md' && (await fs.readdir(path.dirname(target))).length > 1) {
        throw editError('edit_by_hand', `${path.dirname(file)} has more files by now. Delete it in the file manager`);
      }
      after = diskWith(target, text, after);
      changes.push({ file, real, before, text });
    }
    const next = await load(after);
    if (next.problems.length > 0) {
      throw Object.assign(editError('not_valid', next.problems.join('\n')), { problems: next.problems });
    }
    if (isRight && !isRight(next)) throw editError('edit_by_hand', 'this text cannot be saved from the page. Change it in an editor');

    /** @type {typeof changes} */
    const written = [];
    const takeBack = async () => {
      for (const { real, before, text } of written.reverse()) await write(real, before, text === null);
    };
    for (const change of changes) {
      try {
        await write(change.real, change.text, change.before === null);
        written.push(change);
      } catch (err) {
        await takeBack();
        const { code } = /** @type {NodeJS.ErrnoException} */ (err);
        if (code === 'EEXIST') throw editError('file_changed', `${change.file} was changed in another place`);
        if (NOT_WRITABLE.has(String(code))) throw editError('not_writable', `${change.file} cannot be written (${code})`);
        throw err;
      }
    }
    try {
      await take(next);
    } catch (err) {
      await takeBack();
      throw err;
    }
    return { id: randomUUID(), label, files: changes.map(({ file, before, text }) => ({ file, before, after: text })) };
  }

  /**
   * @param {string} label
   * @param {Write[]} writes
   * @param {(next: Project) => boolean} [isRight]
   */
  async function saveNew(label, writes, isRight) {
    const made = await save(label, writes, isRight);
    edits.push(made);
    if (edits.length > MAX_UNDO) edits.shift();
    return made;
  }

  /** @param {string} name */
  function sourceOf(name) {
    const source = project.pipelines.has(name) ? project.sources.get(name) : undefined;
    if (!source) throw editError('unknown_pipeline', `unknown pipeline: ${name}`);
    return source;
  }

  /**
   * The loader names what is wrong in the file. To a person on the page that
   * says little when it follows from a step they change or delete.
   * @param {unknown} err
   * @param {string} file
   */
  function inPlainWords(err, file) {
    const { problems: found } = /** @type {{ problems?: string[] }} */ (err);
    if (!found) return err;
    const unused = `${file}: allow: no step can use the tool `;
    const words = found.map((problem) => (problem.startsWith(unused)
      ? `no other step can use ${problem.slice(unused.length)}, which "allow" in ${file} names. Take it out of "allow" in the file first`
      : problem));
    return Object.assign(editError('not_valid', words.join('\n')), { problems: words });
  }

  /**
   * The tools that the changed or added step may use without asking, and could
   * not use before. One of the same name of another agent is another tool.
   * @param {import('./load.mjs').Pipeline} before
   * @param {import('./load.mjs').Pipeline} after
   * @param {import('./edit-text.mjs').Change} change
   */
  function newlyAllowed(before, after, change) {
    const was = before.steps.find((step) => change.type === 'step' && step.id === change.id);
    const step = after.steps.find(({ id }) => (change.type === 'step' ? id === change.step.id : !before.steps.some((old) => old.id === id)));
    if (!step) return [];
    const known = was?.agent === step.agent ? preapprovedIn(was, before.allow, project) : [];
    return preapprovedIn(step, after.allow, project).filter((tool) => !known.includes(tool));
  }

  /** @param {unknown} name */
  function checkName(name) {
    if (typeof name !== 'string' || !NAME.test(name)) {
      throw editError('not_valid', 'a name may only use small letters, digits and -, and starts with a letter');
    }
    return name;
  }

  /** @param {string} name */
  async function checkFree(name) {
    if (project.agents.has(name)) throw editError('name_taken', `there is already an agent "${name}"`);
    const dir = path.join(project.dir, 'agents', name);
    if (await fs.stat(dir).then(() => true, () => false)) throw editError('name_taken', `there is already a folder agents/${name}`);
  }

  /** @param {string} file */
  async function textOf(file) {
    const text = await readIfThere(path.join(project.dir, file));
    if (text !== null) return text;
    await readAgain();
    throw editError('file_changed', `${file} was deleted in another place`);
  }

  return {
    get problems() {
      return problems;
    },

    /** Take in what was changed on disk. */
    reload: () => inTurn(readAgain),

    /**
     * @param {string} name
     * @param {string} version
     * @param {import('./edit-text.mjs').Change} change
     * @returns {Promise<{ allowed: string[] }>} The tools that the step may use without asking since this change.
     */
    changePipeline: (name, version, change) => inTurn(async () => {
      const { file } = sourceOf(name);
      const before = /** @type {import('./load.mjs').Pipeline} */ (project.pipelines.get(name));
      const text = changePipeline(await textOf(file), change);
      const what = change.type === 'info' ? '' : `${change.type === 'step' ? change.step.id : change.id} in `;
      const verb = { info: 'Saved', step: change.type === 'step' && change.id === null ? 'Added' : 'Saved', 'copy-step': 'Duplicated', 'remove-step': 'Deleted' }[change.type];
      try {
        await saveNew(`${verb} ${what}${name}`, [{ file, text, version }]);
      } catch (err) {
        throw inPlainWords(err, file);
      }
      return { allowed: newlyAllowed(before, /** @type {typeof before} */ (project.pipelines.get(name)), change) };
    }),

    /**
     * @param {unknown} newName Null takes the next free one; only for a copy.
     * @param {string} [copyOf]
     */
    addPipeline: (newName, copyOf) => inTurn(async () => {
      const taken = new Set((await disk.list(path.join(project.dir, 'pipelines'))).map((entry) => entry.name.replace(/\.ya?ml$/, '')));
      const name = checkName(newName === null && copyOf !== undefined ? copyName(copyOf, taken) : newName);
      if (taken.has(name)) throw editError('name_taken', `there is already a pipeline "${name}"`);
      const [agent] = project.agents.keys();
      if (agent === undefined) throw editError('not_valid', 'the project has no agent yet. Add one first');
      const text = copyOf === undefined ? newPipeline(name, agent) : copyPipeline(await textOf(sourceOf(copyOf).file), name);
      const label = copyOf === undefined ? `Added ${name}` : `Duplicated ${copyOf} as ${name}`;
      await saveNew(label, [{ file: `pipelines/${name}.yaml`, text, version: null }]);
      return { name };
    }),

    /**
     * @param {string} name
     * @param {string} version
     */
    removePipeline: (name, version) => inTurn(async () =>
      saveNew(`Deleted ${name}`, [{ file: sourceOf(name).file, text: null, version }])),

    /**
     * What would be wrong with the project if this draft was saved.
     * @param {import('./draft.mjs').Draft} draft
     */
    checkDraft: (draft) => inTurn(async () => {
      let after = disk;
      try {
        for (const { file, text } of draftFiles(draft)) after = diskWith(path.join(project.dir, file), text, after);
      } catch (err) {
        return [err instanceof Error ? err.message : String(err)];
      }
      return (await load(after)).problems;
    }),

    /**
     * Save a draft with its new agents, as one edit.
     * @param {import('./draft.mjs').Draft} draft
     */
    addDraft: (draft) => inTurn(async () => {
      const files = draftFiles(draft);
      if (project.pipelines.has(draft.name)) throw editError('name_taken', `there is already a pipeline "${draft.name}"`);
      for (const { name } of draft.agents) await checkFree(name);
      await saveNew(`Added ${draft.name}`, files.map(({ file, text }) => ({ file, text, version: null })), (next) =>
        draft.agents.every(({ name, about, web }) => next.agents.get(name)?.identity === about.trim() && Boolean(next.agents.get(name)?.meta.web) === Boolean(web)));
      return { name: draft.name };
    }),

    /**
     * @param {unknown} newName
     * @param {string} body
     * @param {boolean} [web]
     */
    addAgent: (newName, body, web) => inTurn(async () => {
      const name = checkName(newName);
      await checkFree(name);
      return saveNew(
        `Added the agent ${name}`,
        [{ file: `agents/${name}/AGENT.md`, text: newAgent(name, body, web), version: null }],
        (next) => next.agents.get(name)?.identity === body.trim(),
      );
    }),

    /**
     * @param {string} name
     * @param {string | null} skill Null for the text of the agent itself.
     * @param {string} version
     * @param {string} body
     * @param {boolean} [web] Whether the agent may use the web; left out, that stays.
     */
    changeText: (name, skill, version, body, web) => inTurn(async () => {
      const agent = project.agents.get(name);
      if (!agent) throw editError('unknown_agent', `unknown agent: ${name}`);
      if (skill !== null && !agent.skills.has(skill)) throw editError('unknown_skill', `unknown skill: ${skill}`);
      const file = skill === null ? `agents/${name}/AGENT.md` : `agents/${name}/skills/${skill}/SKILL.md`;
      const wanted = body.replace(/\r?\n/g, '\n').trim();
      const text = changeBody(await textOf(file), body);
      const sets = skill === null && web !== undefined && web !== Boolean(agent.meta.web);
      return saveNew(
        skill === null ? `Saved the agent ${name}` : `Saved the skill ${skill} of ${name}`,
        [{ file, text: sets ? changeWeb(text, web) : text, version }],
        ({ agents: known }) => {
          const now = skill === null ? known.get(name)?.identity : known.get(name)?.skills.get(skill)?.body;
          return now?.replaceAll('\r\n', '\n') === wanted && (!sets || Boolean(known.get(name)?.meta.web) === web);
        },
      );
    }),

    /**
     * Take back the newest edit.
     * @param {string} id
     */
    undo: (id) => inTurn(async () => {
      const edit = edits.at(-1);
      if (!edit || edit.id !== id) throw editError('undo_gone', 'this can no longer be undone');
      await save('', edit.files.toReversed().map(({ file, before, after }) => ({ file, text: before, version: after === null ? null : versionOf(after) })));
      edits.pop();
    }),

    /** The newest edit that can be undone. */
    get newest() {
      const edit = edits.at(-1);
      return edit ? { id: edit.id, label: edit.label } : null;
    },

    /** Let the change being made finish, and make no more. */
    async close() {
      closed = true;
      await last;
    },
  };
}
