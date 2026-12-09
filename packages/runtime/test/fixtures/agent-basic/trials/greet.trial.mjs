import { defineTrial } from '@logichuddle/doot-testing';
export default defineTrial({
  name: 'greets by name',
  request: 'Please greet Asha',
  expect: (output) => /asha/i.test(output.answer) || 'answer does not mention Asha',
});
