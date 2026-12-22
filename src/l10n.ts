type Translate = (message: string, ...args: (string | number)[]) => string;

// The modules that use this also run in tests, where the `vscode` module does not exist.
let translate: Translate = (message, ...args) => message.replace(/\{(\d+)\}/g, (_, i) => String(args[Number(i)]));
export function setTranslator(next: Translate): void { translate = next; }
export function t(message: string, ...args: (string | number)[]): string { return translate(message, ...args); }
