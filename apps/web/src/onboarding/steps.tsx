export interface StepDef {
  targetKey: string;
  heading: string;
  body: string;
}

export const STEPS: StepDef[] = [
  {
    targetKey: 'sandbox-list',
    heading: 'Welcome to Outpost',
    body: 'Outpost runs Claude Code in isolated, browser-accessible sandboxes on your own cloud infrastructure.',
  },
  {
    targetKey: 'create-button',
    heading: 'Spin up a sandbox',
    body: 'Every sandbox is a clean, isolated environment. Hit "New sandbox" to create one in seconds.',
  },
  {
    targetKey: 'terminal',
    heading: 'A full terminal, anywhere',
    body: 'Work directly in the sandbox terminal. Sessions survive a browser refresh, so you never lose your place.',
  },
  {
    targetKey: 'usage-bar',
    heading: 'Track your usage',
    body: 'Pick an account per sandbox and keep an eye on estimated token spend right from the usage bar.',
  },
];
