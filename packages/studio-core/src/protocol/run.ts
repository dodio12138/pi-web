// What Studio needs from a host to let an agent work on an attempt (M4-ADR-0052),
// and what the host gets for it. A host's adapter implements `RunHost`; whoever
// puts the two together hands it over. Types only.

/** What an agent wants to do: something with files, or a command. Nothing else can be asked for. */
export type AgentAction = "read" | "list" | "search" | "change" | "run";

/** A command as the agent wrote it. */
export interface AgentCommand {
  /** For the shell that Studio names. */
  text: string;
  /** Where it runs. Without it, the project's folder. */
  directory?: string;
  timeoutSeconds?: number;
}
export interface CommandEnd {
  /** Null when it was ended by a signal, or could not be started. */
  exitCode: number | null;
  /** What it printed, both streams together, without the middle of a long one. */
  output: string;
  /** What else there is to know, in Studio's words or, where that is said, in those of a person. */
  notes: string[];
}

export interface AgentCall {
  /** The host's own ID of the call. */
  callId: string;
  tool: string;
  action: AgentAction;
  /** Needed for `run`, and only there. */
  command?: AgentCommand;
}

export interface TextSearch {
  path: string;
  pattern: string;
  /** Which files, by their path below `path`. */
  glob?: string;
  isLiteral?: boolean;
  ignoreCase?: boolean;
  /** Lines before and after each that matches. */
  context?: number;
  limit: number;
}
export interface TextMatches {
  /** `isMatch` is false for the lines around one. Paths are below the folder that was searched. */
  lines: { path: string; line: number; text: string; isMatch: boolean }[];
  /** There are more, or the search took too long. */
  isCut: boolean;
}

/**
 * The only way to the files, for one call. Each path is judged by where it
 * leads, at the moment it is used. What is not allowed is an error whose message
 * is for the model; a file that is not there has the code ENOENT.
 */
export interface Hands {
  kindOf(path: string): Promise<"file" | "directory">;
  read(path: string): Promise<Uint8Array>;
  list(path: string): Promise<string[]>;
  /** Absolute paths. */
  glob(pattern: string, path: string, limit: number): Promise<string[]>;
  grep(search: TextSearch): Promise<TextMatches>;
  /** Puts the whole file there, and the folders on the way to it. */
  write(path: string, text: string): Promise<void>;
  /** Runs the command that these hands were given for, once. */
  run(): Promise<CommandEnd>;
}

/** The one gate: no call of a tool does anything without the hands that it gives. */
export interface Gate {
  /** Fails with the reason, for the model, when the call is refused. For a command it can take hours, because a person is asked. */
  enter(call: AgentCall): Promise<Hands>;
  /** Refuses a tool that there is not, and gives the reason. */
  refuse(tool: string): string;
}

export interface RunModel {
  provider: string;
  id: string;
  name: string;
  contextWindow: number;
  /** The longest answer that it gives. */
  maxOutput: number;
  /** The host has a price for it. Without one it may cost money, too. */
  isPriced: boolean;
  /** Where the host says it has the credentials from, never what they are. Null when it has none. */
  credentials: string | null;
}

export interface RequestEnd {
  /** All tokens of the request, as the provider counted them. Null when it did not say. */
  tokens: number | null;
  /** How many bytes the answer had, as far as it came. */
  answerBytes: number;
  stopReason: string;
}

/** Something that happened, by a key that is the same each time it is told. */
export interface HostEvent {
  key: string;
  type: string;
  occurredAt: string;
  payload?: Record<string, string | number | boolean | null>;
}

export interface RunOptions {
  model: string;
  /** Absolute: where the agent works. */
  folder: string;
  title: string;
  /** Stands in the session, so that it leads back here. */
  link: Record<string, string>;
  instructions: string;
  /** Absolute: folders of the Skills it may use. */
  skills: readonly string[];
  gate: Gate;
  /** Before each request to a model, of whatever kind. When it fails, the request is not sent. */
  beforeRequest(request: { bytes: number; isSummary: boolean }): Promise<(end: RequestEnd) => void>;
  onEvent(event: HostEvent): void;
}
export interface RunSession {
  sessionId: string;
  /** Where its file is, or will be with the first message. */
  path: string;
  /** Works until the agent stops by itself, or is stopped. Never fails because of the model. */
  prompt(text: string): Promise<{ outcome: "finished" } | { outcome: "failed"; reason: string }>;
  /** Stops what is at work. May take long, or for ever. */
  abort(): Promise<void>;
  close(): void;
}
export interface RunHost {
  name: string;
  version: string;
  /** Null when there is no such model. Asks none. */
  describe(model: string): Promise<RunModel | null>;
  open(options: RunOptions): Promise<RunSession>;
}
