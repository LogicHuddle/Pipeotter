import { z } from 'zod';
import { collectionValues, joinSections } from './text.mjs';

const SYSTEM = `You route requests for an assistant. Decide whether the request needs an
action. If it does, pick exactly one skill or workflow from the catalog whose
description fits; if none fits, answer kind "none" with the reason. If it is a
plain question or conversation, set needsAction false and kind "none".
For a workflow, fill "input" from the request so it matches the workflow's
input schema; use null for anything not stated.
Reply only in the JSON shape you are asked for.`;

/**
 * @param {unknown} a
 * @param {unknown} b
 */
function byName(a, b) {
  const left = String(/** @type {{ name?: string }} */ (a).name ?? '');
  const right = String(/** @type {{ name?: string }} */ (b).name ?? '');
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/**
 * @param {unknown} workflow
 */
function workflowMeta(workflow) {
  const record = /** @type {{ meta?: Record<string, unknown>, name?: string, description?: string, trigger?: { onRequest?: boolean }, inputSchema?: unknown }} */ (
    workflow
  );
  const meta = record.meta ?? record;
  return /** @type {{ name?: string, description?: string, trigger?: { onRequest?: boolean }, inputSchema?: import('zod').ZodType }} */ (
    meta
  );
}

/**
 * @param {unknown} workflow
 */
function isRequestTriggered(workflow) {
  const trigger = workflowMeta(workflow).trigger;
  if (trigger == null) return true;
  return trigger.onRequest !== false;
}

/**
 * Fast-role triage prompts. The catalog lists skill and workflow descriptions
 * only — never skill bodies. Schedule-only workflows are left out.
 *
 * @param {{ agent: { skills?: unknown, workflows?: unknown }, text: string }} input
 * @returns {{ system: string, prompt: string }}
 */
export function triagePrompts({ agent, text }) {
  const skills = collectionValues(agent?.skills)
    .map((skill) => /** @type {{ name: string, description: string }} */ (skill))
    .sort(byName);
  const workflows = collectionValues(agent?.workflows)
    .filter((workflow) => isRequestTriggered(workflow))
    .map((workflow) => workflowMeta(workflow))
    .sort(byName);

  /** @type {string[]} */
  const lines = [];
  for (const skill of skills) {
    lines.push(`- skill ${skill.name}: ${skill.description}`);
  }
  for (const workflow of workflows) {
    const schema = workflow.inputSchema;
    const json = schema ? JSON.stringify(z.toJSONSchema(schema)) : '{}';
    lines.push(`- workflow ${workflow.name}: ${workflow.description}\n  input schema: ${json}`);
  }

  const catalog = lines.length ? `# Catalog\n${lines.join('\n')}` : '# Catalog';
  return {
    system: SYSTEM,
    prompt: joinSections([catalog, `# Request\n${text}`]),
  };
}
