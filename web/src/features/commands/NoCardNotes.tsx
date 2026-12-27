/** What never reaches a card (docs/contract/commands.md). Said in the side panel and beside the room's switch. */
export function NoCardNotes({ hint = 'cmd-note', warn = 'cmd-note cmd-note-warn' }: { hint?: string; warn?: string }) {
  return (
    <>
      <p className={warn}>
        <strong>Not every command asks.</strong> With Read and edit access, Claude can change, move and delete files inside the project folder without a card.
      </p>
      <p className={hint}>These run without a card too:</p>
      <ul className={`cmd-free ${hint}`}>
        <li>Claude&rsquo;s own commands that only read, such as listing files or looking at the project&rsquo;s history.</li>
        <li>Anything your own Claude settings, or a skill you installed, already allow.</li>
        <li>Whatever an allowed command starts. npm test, for example, can run anything.</li>
        <li>Commands of other agents. Codex (GPT) runs them in its own sandbox and cannot ask you. Grok Bots work in their own cloud.</li>
      </ul>
      <p className={hint}>Away mode shows no cards. For commands that would need your answer, it uses only its own exact list.</p>
    </>
  );
}
