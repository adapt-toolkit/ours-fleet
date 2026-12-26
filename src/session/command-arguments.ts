// The journal and the command transport must agree on the payload. Custom
// commands may treat leading and trailing spaces as data.
export function commandArguments(command: string, args: string) {
  return ['model', 'effort', 'compact'].includes(command) ? args.trim() : args;
}

export function commandName(command: string) {
  return command.trim().replace(/^\//, '');
}
