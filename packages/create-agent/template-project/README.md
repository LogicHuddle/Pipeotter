# {{name}}

A Pipeotter project. You type a topic, two AI agents work on it one after the other, and you get a script for a short video.

```text
topic -> researcher -> writer -> script
```

## Start it

You need Node 22.13 or newer, and Claude Code with a login or a key. Every run uses your Claude account, so it costs money or uses up part of your plan.

```sh
npm install
npx pipeotter doctor
npx pipeotter dev
```

`doctor` checks your setup. If you log in to Claude Code instead of using a key, its line about `CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY` shows a cross. That is fine.

`dev` prints an address, usually http://127.0.0.1:3000. Open it in your browser, type a topic and press **Run**. Press Ctrl+C in the terminal to stop.

Up to three runs work at the same time, which spends money faster; to change the number, make a file `pipeotter.config.mjs` with the line `export default { maxActive: 1 };`.

The researcher has no web access. It works from what the AI model already knows, and that can be wrong or out of date. Check the facts before you use the script.

## What is in here

- `agents/researcher/AGENT.md` and `agents/writer/AGENT.md`: who each agent is and the rules it follows. Edit them in plain English.
- `pipelines/reel-script.yaml`: the steps, from top to bottom.
- `data/`: your runs and their files. It is made on the first start and git ignores it. Deleting it deletes your history.

## Make a new pipeline

Run this in a second terminal, while `dev` is open or not:

```sh
npx pipeotter new pipeline
```

Claude Code opens, discusses the pipeline with you and builds it. It can also write the tools a step needs to reach a website, a file or another program. It uses your Claude account. Type `/exit` when you are done. `dev` restarts when code is added, so the steps that are working at that moment are paid for again.

## Change it

```sh
npx pipeotter new agent editor
npx pipeotter new pipeline my-pipeline --blank
npx pipeotter validate
```

The first two make files with example text for you to fill in. `validate` finds mistakes before you spend anything. While `dev` is open, it takes in your changes by itself.

## Run it on a schedule

Add this at the end of `pipelines/reel-script.yaml` to start a run at 9:00 on workdays:

```yaml
schedule:
  - cron: "0 9 * * 1-5"
    input:
      topic: Something new about octopuses
```

It works only while `dev` or `npx pipeotter start` is open and the computer is awake. Each run uses your Claude account. You can pause the schedule on the page. A tool that cannot be undone still waits for your sign-off, unless you name it under `allow` in the same file. Every run of this pipeline then uses it without asking you.

The page has no login. Keep it on your own computer.
