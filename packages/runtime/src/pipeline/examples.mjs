/** Pipelines to start from, in the form of a draft. They are reviewed and saved like one. */

const HONEST = 'Say plainly what you do not know. Never make up a fact, a number or a source.';

/** @type {import('./draft.mjs').Draft[]} */
export const EXAMPLES = [
  {
    name: 'reel-content',
    description: 'From a niche to a reel script, a shot list and posts ready to paste',
    input: [
      { name: 'niche', label: "Today's niche" },
      { name: 'audience', label: 'Who it is for' },
      { name: 'made', label: 'What you already made' },
    ],
    agents: [
      { name: 'trend-scout', web: true, about: `# Who you are\nYou find what people in a niche care about right now.\n\n# How you work\n- Look at discussions, video titles, recent articles and common search questions.\n- Prefer topics that appear in at least two places. Skip one-off news.\n- Mark topics the audience keeps asking about and few videos answer well.\n- ${HONEST}` },
      { name: 'reel-planner', about: '# Who you are\nYou write openings for short videos and choose what to make.\n\n# How you work\n- The first three words of an opening carry the tension. No greetings and no "in this video".\n- A question names a feeling the viewer has. A story starts in the middle. A list promises a number.' },
      { name: 'reel-writer', about: `# Who you are\nYou write spoken scripts and posts for short videos.\n\n# How you work\n- Sound like a friend explaining it in the kitchen. Short sentences, everyday words, no hype.\n- One idea for each video.\n- ${HONEST}` },
      { name: 'fact-checker', web: true, about: `# Who you are\nYou check the work of others against sources.\n\n# How you work\n- Look up every claim. Quote the exact line that is wrong and give the correction.\n- ${HONEST}` },
      { name: 'reel-director', about: '# Who you are\nYou turn a script into shots that are easy to film or draw.\n\n# How you work\n- One main object in each frame. Describe it so that an image model could draw it.\n- Captions have two to four words.\n- Mark the one word to stress in each line.' },
    ],
    steps: [
      { id: 'research', agent: 'trend-scout', kind: 'ask', stage: 'Find what works', icon: 'search', summary: 'Finds what gets attention', text: 'Find 5 topics in this niche that people are paying attention to right now.\n\nNiche: {{input.niche}}\nAudience: {{input.audience}}\n\nFor each, give the topic, why people care, and one link or source that shows it. Say plainly when you have no view counts.' },
      { id: 'hooks', agent: 'reel-planner', kind: 'ask', icon: 'quote', summary: 'Writes the openings', text: 'Write 6 opening lines for the strongest of these topics, each under 9 words. Label each one Question, Story or List. Mark the best two and say why in one line.\n\n{{steps.research.output}}' },
      { id: 'pick', agent: 'reel-planner', kind: 'ask', icon: 'map', summary: "Picks today's topic", text: 'Pick one topic and one opening for today. Skip anything that was already made: {{input.made}}\n\nGive the topic, the opening, the single thing the viewer should learn, and one sentence on why this beats the others.\n\nTopics:\n{{steps.research.output}}\n\nOpenings:\n{{steps.hooks.output}}' },
      { id: 'script', agent: 'reel-writer', kind: 'ask', stage: 'Write it', icon: 'pen', summary: 'Writes the script', text: 'Write a 30-second spoken script of 70 to 80 words for {{input.audience}}. Start with the opening exactly as given. End with something the viewer can do today.\n\n{{steps.pick.output}}' },
      { id: 'fact-check', agent: 'fact-checker', kind: 'check', icon: 'shield', summary: 'Checks every claim', backTo: 'script', tries: 2, text: 'Check every factual claim in this script. It passes only if each one is well supported.\n\n{{steps.script.output}}' },
      { id: 'shots', agent: 'reel-director', kind: 'ask', stage: 'Plan the video', icon: 'film', summary: 'Writes the shot list', text: 'Turn this script into a shot list of 6 to 8 shots. For each shot give the seconds, the spoken line, what we see and the caption.\n\n{{steps.script.output}}' },
      { id: 'shot-check', agent: 'reel-planner', kind: 'check', icon: 'eye', summary: 'Checks the shots', backTo: 'shots', tries: 2, text: 'Check this shot list against the script. It does not pass if the seconds do not add up to about 30, a frame has more than one main object, a caption is over 4 words, or a line of the script is missing. Name the shot and the fix.\n\nScript:\n{{steps.script.output}}\n\nShots:\n{{steps.shots.output}}' },
      { id: 'your-yes', kind: 'approve', stage: 'Post it', icon: 'tap', summary: 'You say yes', backTo: 'script', text: '{{steps.script.output}}\n\n{{steps.shots.output}}' },
      { id: 'instagram', agent: 'reel-writer', kind: 'ask', icon: 'heart', summary: 'Writes the reel post', text: 'Write the Instagram post for this reel, ready to paste: the caption, a cover text of at most 5 words, at most 3 hashtags and a first comment to pin.\n\n{{steps.your-yes.output}}' },
      { id: 'youtube', agent: 'reel-writer', kind: 'ask', beside: true, icon: 'play', summary: 'Writes title and tags', text: 'Write the YouTube Shorts version, ready to paste: a title under 60 characters, a description of two lines and 5 tags.\n\n{{steps.your-yes.output}}' },
      { id: 'linkedin', agent: 'reel-writer', kind: 'ask', beside: true, icon: 'list', summary: 'Writes the post', text: 'Write a LinkedIn post about the same idea in under 120 words: a plain first line, one lesson, one question. No hashtags.\n\n{{steps.your-yes.output}}' },
    ],
    output: '# Script and shots\n\n{{steps.your-yes.output}}\n\n# Instagram\n\n{{steps.instagram.output}}\n\n# YouTube Shorts\n\n{{steps.youtube.output}}\n\n# LinkedIn\n\n{{steps.linkedin.output}}\n',
  },
  {
    name: 'reel-review',
    description: 'Takes the numbers of a reel after 3 days and gives a remake or a lesson',
    input: [
      { name: 'numbers', label: 'The numbers of this reel' },
      { name: 'normal', label: 'Your normal numbers' },
    ],
    agents: [
      { name: 'reel-analyst', about: `# Who you are\nYou read the numbers of short videos and say what they mean.\n\n# How you work\n- Compare with what is normal for this account, never with other accounts.\n- ${HONEST}` },
      { name: 'reel-planner', about: '# Who you are\nYou write openings for short videos and choose what to make.\n\n# How you work\n- The first three words of an opening carry the tension. No greetings and no "in this video".' },
    ],
    steps: [
      { id: 'numbers', agent: 'reel-analyst', kind: 'ask', icon: 'chart', summary: 'Against your normal', mayAsk: true, text: 'Compare this reel with the normal numbers of the account. Show views, shares, saves and follows as a multiple of normal. End with one line: HIT, FLOP or NORMAL.\n\nThis reel:\n{{input.numbers}}\n\nNormal:\n{{input.normal}}' },
      { id: 'remake', agent: 'reel-planner', kind: 'ask', icon: 'refresh', summary: 'If it hit: 3 new openings', text: 'If the result is HIT, write 3 new openings for the same video and say what each one tests. Otherwise answer only: No remake needed.\n\n{{steps.numbers.output}}' },
      { id: 'lesson', agent: 'reel-analyst', kind: 'ask', beside: true, icon: 'book', summary: 'If it flopped: 1 lesson', text: 'If the result is FLOP, write one lesson in under 15 words, then what in the numbers shows it. Otherwise answer only: No lesson this time.\n\n{{steps.numbers.output}}' },
      { id: 'next', agent: 'reel-planner', kind: 'ask', icon: 'map', summary: 'One thing to do', text: 'In under 60 words, say what to make next and why.\n\n{{steps.remake.output}}\n\n{{steps.lesson.output}}' },
    ],
  },
  {
    name: 'ai-news-article',
    description: 'Finds one AI story worth writing about and drafts the article',
    input: [
      { name: 'readers', label: 'Who reads it' },
      { name: 'angle', label: 'Your angle' },
      { name: 'length', label: 'How long it should be' },
    ],
    agents: [
      { name: 'news-scout', web: true, about: `# Who you are\nYou find news that matters to a given group of readers.\n\n# How you work\n- Open the original source. Give its link and date. Leave out rumours.\n- ${HONEST}` },
      { name: 'article-writer', about: `# Who you are\nYou pick stories and write articles.\n\n# How you work\n- Open with something concrete, make one argument and answer the strongest objection.\n- Plain words, no hype. Link a source where you use it.\n- ${HONEST}` },
      { name: 'fact-checker', web: true, about: `# Who you are\nYou check the work of others against sources.\n\n# How you work\n- Look up every claim. Quote the exact line that is wrong and give the correction.\n- ${HONEST}` },
    ],
    steps: [
      { id: 'news', agent: 'news-scout', kind: 'ask', stage: 'Find the story', icon: 'globe', summary: 'This week in AI', text: 'Find 6 AI stories from the last 7 days that matter to these readers: {{input.readers}}\n\nFor each, give one line on what happened, the date and the link.' },
      { id: 'pick', agent: 'article-writer', kind: 'ask', icon: 'map', summary: 'Picks one story', text: 'Pick the one story with the strongest point for {{input.readers}}. The angle is: {{input.angle}}\n\nGive the story with its link, the argument in one sentence, and the strongest objection to it.\n\n{{steps.news.output}}' },
      { id: 'article', agent: 'article-writer', kind: 'ask', stage: 'Write and check', icon: 'pen', summary: 'Drafts the article', text: 'Write the article for {{input.readers}}. Length: {{input.length}}. Angle: {{input.angle}}\n\n{{steps.pick.output}}' },
      { id: 'sources', agent: 'fact-checker', kind: 'check', icon: 'shield', summary: 'Checks the sources', backTo: 'article', tries: 2, text: 'Check each fact and date in this article against a source. It does not pass if a claim has no source or says too much.\n\n{{steps.article.output}}' },
      { id: 'your-yes', kind: 'approve', icon: 'tap', summary: 'You say yes', backTo: 'article', text: '{{steps.article.output}}' },
    ],
  },
];
