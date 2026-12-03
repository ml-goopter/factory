/**
 * @fileoverview CLI entry point: runs one agent with the given prompt.
 */

import {runAgent} from './agent.js';

async function main(): Promise<void> {
  const prompt = process.argv.slice(2).join(' ').trim();
  if (!prompt) {
    console.error('Usage: npm start -- "<prompt>"');
    process.exitCode = 2;
    return;
  }
  const result = await runAgent({prompt, cwd: process.cwd()});
  console.log(result.text);
  console.error(
    `[session ${result.sessionId}] turns=${result.numTurns} ` +
      `cost=$${result.costUsd.toFixed(4)}`,
  );
  if (!result.ok) process.exitCode = 1;
}

await main();
