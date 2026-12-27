/** Said in the panel and beside the room's switch. */
export function NoCardNotes({ className = 'cmd-note' }: { className?: string }) {
  return (
    <>
      <p className={className}>Codex (GPT) runs commands in its own sandbox without asking you.</p>
      <p className={className}>Your own Claude settings, or a skill you installed, may already allow some commands. Those run without a card.</p>
      <p className={className}>Away mode shows no cards. It uses only its own exact list of commands.</p>
    </>
  );
}
