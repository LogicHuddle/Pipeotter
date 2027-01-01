import { defineTrial } from '@pipeotter/testing';

export default defineTrial({
  name: 'basic hello',
  workflow: 'daily-note',
  input: { topic: 'hello' },
  expect: (output) =>
    output != null && typeof output === 'object' && 'text' in output
      ? true
      : 'expected a note',
});
