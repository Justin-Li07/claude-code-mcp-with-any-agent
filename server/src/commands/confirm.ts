import { createInterface } from 'node:readline/promises';

/**
 * Both owner commands need a person at an interactive terminal who types a confirmation word.
 * Agents run commands without a terminal, so this makes misuse harder (not impossible), and each
 * use shows a notice in the app.
 */
export async function confirmAtTerminal(what: string, word: string): Promise<boolean> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.error(`This command needs an interactive terminal, so that only you can ${what}. Run it yourself in a terminal.`);
    return false;
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(`This will ${what}. The app will show a notice. Type ${word} to continue: `);
    if (answer.trim() !== word) {
      console.error('Cancelled.');
      return false;
    }
    return true;
  } finally {
    rl.close();
  }
}
